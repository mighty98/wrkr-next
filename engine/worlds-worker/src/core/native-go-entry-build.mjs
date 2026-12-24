import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash,randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {assuranceDigest} from '@thewrkr/worlds-core/assurance/assurance-intent';
import {createAssuranceSourceLease} from '@thewrkr/worlds-worker/assurance/assurance-source-lease';
import {archivePinnedSource} from '@thewrkr/worlds-worker/build/source-archive';
import {validatePinnedSourceTree} from '@thewrkr/worlds-worker/build/source-build';
const execute=promisify(execFile);
const hash=bytes=>'sha256:'+createHash('sha256').update(bytes).digest('hex');
const fail=message=>{throw Object.assign(Error(message),{code:'NATIVE_GO_ENTRY_BUILD_UNAVAILABLE'});};
const relative=value=>typeof value==='string'&&value.length<=512&&value!==''&&!value.startsWith('/')&&!/[\\\0\r\n]/u.test(value)&&value.split('/').every(part=>part&&part!=='.'&&part!=='..');
const instrumentation=fileURLToPath(new URL('../instrumentation/',import.meta.url));

/** Trusted compiler-only profile: static Linux/arm64, standard-library and
 * same-module Go source only. Target scripts, Dockerfiles and code never run. */
export async function prepareNativeGoEntryBuild({source,backend,selection,toolchainImage,signal,limits}) {
 source=structuredClone(source);selection=structuredClone(selection);limits=structuredClone(limits);
 if(!source||!path.isAbsolute(source.repository??'')||!path.isAbsolute(source.cacheDirectory??'')||typeof source.repositoryId!=='string'||!source.repositoryId||!/^[a-f0-9]{40,64}$/u.test(source.revision??''))fail('Exact source repository identity is required.');
 if(!selection||Object.keys(selection).some(k=>!['modulePath','packagePath'].includes(k))||!relative(selection.modulePath)||path.posix.basename(selection.modulePath)!=='go.mod'||!(selection.packagePath==='.'||relative(selection.packagePath)))fail('Select a repository-relative go.mod and module-relative package directory.');
 if(typeof backend?.run!=='function'||typeof toolchainImage!=='string'||!(/^[a-zA-Z0-9._/:+-]+@sha256:[a-f0-9]{64}$/u.test(toolchainImage)||/^sha256:[a-f0-9]{64}$/u.test(toolchainImage)))fail('An operator-pinned trusted compiler image is required.');
 for(const k of ['sourceBytes','outputBytes','artifactBytes','memoryMiB','pids','timeoutMs'])if(!Number.isSafeInteger(limits?.[k])||limits[k]<1)fail(`An explicit positive ${k} limit is required.`);
 if(!Number.isFinite(limits.cpus)||limits.cpus<=0)fail('An explicit CPU limit is required.');
 const deadline=AbortSignal.timeout(limits.timeoutMs);signal=signal?AbortSignal.any([signal,deadline]):deadline;
 const run=(args,options={})=>backend.run(args,{signal,timeout:limits.timeoutMs,maxBuffer:limits.outputBytes,...options});
 const git=async args=>(await execute('git',['-C',source.repository,...args],{signal,timeout:limits.timeoutMs,maxBuffer:limits.sourceBytes,encoding:'buffer'})).stdout;
 const lease=await createAssuranceSourceLease({cacheDirectory:source.cacheDirectory,revision:source.revision});
 const name='pw-native-go-build-'+randomUUID(),imageName='worlds-native-go:'+randomUUID(),compilerName='worlds-native-go-compiler:'+randomUUID(),toolchainName='worlds-native-go-toolchain:'+randomUUID();
 let containerAllocated=false,imageAllocated=false,compilerAllocated=false,toolchainAllocated=false,disposed=false;
 const dispose=async()=>{
  if(disposed)return;const errors=[];
  if(containerAllocated){try{await backend.run(['rm','-f',name],{timeout:30000,maxBuffer:8192});containerAllocated=false;}catch(e){errors.push(e);}}
  if(imageAllocated){try{await backend.run(['image','rm',imageName],{timeout:30000,maxBuffer:8192});imageAllocated=false;}catch(e){errors.push(e);}}
  for(const [allocated,image]of [[compilerAllocated,compilerName],[toolchainAllocated,toolchainName]])if(allocated){try{await backend.run(['image','rm',image],{timeout:30000,maxBuffer:8192});if(image===compilerName)compilerAllocated=false;else toolchainAllocated=false;}catch(e){errors.push(e);}}
  if(errors.length)throw Object.assign(Error('Native Go build resource cleanup is unconfirmed.'),{code:'CLEANUP_UNCONFIRMED',cause:errors[0]});
  await lease.close();disposed=true;
 };
 try {
  const imageInfo=JSON.parse(await run(['image','inspect',toolchainImage,'--format','{{json .}}']));
  if(imageInfo.Os!=='linux'||imageInfo.Architecture!=='arm64'||!/^sha256:[a-f0-9]{64}$/u.test(imageInfo.Id??''))fail('Trusted compiler must resolve to Linux arm64.');
  await validatePinnedSourceTree({source:source.repository,revision:source.revision,run:(file,args,options={})=>execute(file,args,{...options,signal,timeout:limits.timeoutMs,maxBuffer:Math.min(options.maxBuffer??limits.sourceBytes,limits.sourceBytes)})});
  const rows=(await git(['ls-tree','-r','-l','-z',source.revision])).toString('utf8').split('\0').filter(Boolean);
  const tree=new Map();let sourceBytes=0;
  for(const row of rows){const match=row.match(/^(100644|100755) blob ([a-f0-9]+)\s+(\d+)\t(.+)$/u);if(!match||!relative(match[4]))fail('Source archive has unsupported links, submodules, or paths.');sourceBytes+=Number(match[3]);tree.set(match[4],{object:match[2],bytes:Number(match[3])});}
  if(sourceBytes>limits.sourceBytes||!tree.has(selection.modulePath))fail('Committed source exceeds its bound or selected module is absent.');
  const stage=lease.directory;await archivePinnedSource({source:source.repository,revision:source.revision,file:path.join(stage,'source.tar'),maxBytes:limits.sourceBytes,signal,timeoutMs:limits.timeoutMs});
  const archive=await fs.readFile(path.join(stage,'source.tar'));
  const helperFiles={mapper:'native-go-map.go',launcher:'native-static-cli-launcher.c',observer:'native-uprobe-observer.go'},helperSources={};
  await fs.mkdir(path.join(stage,'trusted'),{mode:0o700});
  for(const [kind,file]of Object.entries(helperFiles)){const bytes=await fs.readFile(path.join(instrumentation,file));helperSources[kind]=hash(bytes);await fs.writeFile(path.join(stage,'trusted',file),bytes,{mode:0o600});}
  // COPY only: no target recipe or RUN step is accepted. The compiler image
  // contains immutable archive/helper inputs; compilation writes only tmpfs.
  await run(['image','tag',imageInfo.Id,toolchainName]);toolchainAllocated=true;
  await fs.writeFile(path.join(stage,'Dockerfile'),`FROM ${toolchainName}\nCOPY source.tar /trusted-source.tar\nCOPY trusted /trusted\n`,{mode:0o600});
  compilerAllocated=true;await run(['build','--network','none','--pull=false','-t',compilerName,stage]);
  const compilerImage=(await run(['image','inspect',compilerName,'--format','{{.Id}}'])).trim();
  if(!/^sha256:[a-f0-9]{64}$/u.test(compilerImage))fail('Compiler staging image identity unavailable.');
  containerAllocated=true;
  await run(['create','--name',name,'--label','dev.worlds.native-go-build=true','--network','none','--cap-drop','ALL','--security-opt','no-new-privileges','--read-only','--memory',`${limits.memoryMiB}m`,'--memory-swap',`${limits.memoryMiB}m`,'--cpus',String(limits.cpus),'--pids-limit',String(limits.pids),'--tmpfs',`/work:rw,exec,nosuid,size=${limits.memoryMiB}m`,'--entrypoint','/bin/sleep',compilerImage,'infinity']);
  await run(['start',name]);
  await run(['exec',name,'/bin/sh','-ec','mkdir /work/src /work/out /work/cache /work/home /work/tmp; tar -xf /trusted-source.tar -C /work/src']);
  const moduleDir=path.posix.dirname(selection.modulePath),workdir=path.posix.join('/work/src',moduleDir);
  const env=['/usr/bin/env','-i','PATH=/usr/local/go/bin:/usr/bin:/bin','HOME=/work/home','TMPDIR=/work/tmp','GOCACHE=/work/cache','GOMODCACHE=/work/modules','GOPATH=/work/gopath','GOENV=off','GOWORK=off','GOTOOLCHAIN=local','CGO_ENABLED=0','GOOS=linux','GOARCH=arm64','GOPROXY=off','GOSUMDB=off','GOFLAGS='];
  const compile=args=>run(['exec','--workdir',workdir,name,...env,...args]);
  const version=(await compile(['go','version'])).trim();
  const packages=parseJsonSequence(await compile(['go','list','-mod=readonly','-deps','-json',selection.packagePath==='.'?'.':'./'+selection.packagePath]));
  const selectedSources=[],mapSources=[];const seen=new Set();let selectedBytes=0,mainCount=0;
  for(const manifest of [selection.modulePath,path.posix.join(moduleDir,'go.sum')]){const entry=tree.get(manifest);if(!entry)continue;const bytes=await git(['cat-file','blob',entry.object]);if(bytes.length<1||bytes.length>1048576)fail('Module manifest exceeds native witness bounds.');selectedSources.push({path:manifest,digest:hash(bytes),bytes:bytes.length});seen.add(manifest);selectedBytes+=bytes.length;}
  for(const pkg of packages){
   if(pkg.Error||pkg.Incomplete||pkg.DepsErrors?.length)fail('The trusted compiler could not resolve the selected package closure.');
   if(pkg.Standard===true)continue;
   if(!pkg.Module?.Main||pkg.Module.Dir!==workdir||!pkg.Dir?.startsWith(workdir+'/')&&pkg.Dir!==workdir)fail('External module dependency authority is unsupported by this native-entry profile.');
   if(pkg.Name==='main'&&pkg.Dir===path.posix.join(workdir,selection.packagePath))mainCount++;
   if(['CgoFiles','CFiles','CXXFiles','MFiles','HFiles','FFiles','SFiles','SwigFiles','SwigCXXFiles','SysoFiles'].some(k=>pkg[k]?.length))fail('Target cgo, assembly or foreign compiler inputs are unsupported.');
   for(const filename of [...(pkg.GoFiles??[]),...(pkg.EmbedFiles??[])]){
    if(!relative(filename))fail('Compiler selected an unsupported source path.');
    const absolute=path.posix.join(pkg.Dir,filename),relativePath=path.posix.relative('/work/src',absolute),entry=tree.get(relativePath);
    if(!entry)fail('Compiler-selected source is outside the committed repository archive.');if(seen.has(relativePath))continue;
    const bytes=await git(['cat-file','blob',entry.object]);if(bytes.length!==entry.bytes)fail('Selected committed source bytes changed.');
    if(bytes.length<1||bytes.length>1048576||selectedSources.length>=256)fail('Selected source exceeds the native witness contract bound.');selectedBytes+=bytes.length;if(selectedBytes>limits.sourceBytes)fail('Selected source exceeds its bound.');seen.add(relativePath);
    const digest=hash(bytes);selectedSources.push({path:relativePath,digest,bytes:bytes.length});
    if((pkg.GoFiles??[]).includes(filename))mapSources.push({path:relativePath,file:absolute,compiledPath:path.posix.join(pkg.ImportPath,filename),package:pkg.Name==='main'?'main':pkg.ImportPath,digest});
   }
  }
  if(mainCount!==1||!mapSources.length||mapSources.length>256)fail('Select one executable Go main package within the mapper source bound.');
  const targetArg=selection.packagePath==='.'?'.':'./'+selection.packagePath;
  const argv=['go','build','-mod=readonly','-trimpath','-buildvcs=false','-o','/work/out/target',targetArg];
  await compile(argv);
  for(const [output,file]of [['observer',helperFiles.observer],['map',helperFiles.mapper]])await compile(['go','build','-trimpath','-buildvcs=false','-o',`/work/out/${output}`,`/trusted/${file}`]);
  await compile(['gcc','-static-pie','-O2','-Wall','-Wextra','-Werror','-o','/work/out/launcher',`/trusted/${helperFiles.launcher}`]);
  const mapInput=JSON.stringify({executable:'/work/out/target',sources:mapSources});if(Buffer.byteLength(mapInput)>65536)fail('Mapper manifest exceeds bounded argument transport.');
  await run(['exec',name,'/bin/sh','-ec','printf %s "$1" > /work/map-input.json','native-map-input',mapInput]);
  const sourceMap=JSON.parse(await run(['exec',name,'/work/out/map','/work/map-input.json']));
  const out=path.join(stage,'native');await fs.mkdir(out,{mode:0o700});const artifacts={};
  for(const kind of ['target','launcher','observer']){
   const size=Number((await run(['exec',name,'stat','-c','%s',`/work/out/${kind}`])).trim());
   if(!Number.isSafeInteger(size)||size<1||size>limits.artifactBytes)fail('Native output exceeds its byte bound.');
   // Docker cp does not consistently expose tmpfs artifacts. Transfer only the
   // bounded named binary through the trusted image's base64 executable.
   const encoded=(await run(['exec',name,'base64','-w','0',`/work/out/${kind}`],{maxBuffer:Math.ceil(size/3)*4+1024})).trim();
   const bytes=Buffer.from(encoded,'base64');if(bytes.length!==size||bytes.toString('base64')!==encoded)fail('Native binary transport changed.');
   await fs.writeFile(path.join(out,kind),bytes,{mode:0o555});artifacts[kind]={digest:hash(bytes),bytes:bytes.length};
  }
  await fs.writeFile(path.join(out,'source-map.json'),JSON.stringify(sourceMap),{mode:0o600});
  await run(['rm','-f',name]);containerAllocated=false;
  const context=path.join(stage,'image');await fs.mkdir(context,{mode:0o700});await fs.rename(out,path.join(context,'native'));
  await fs.writeFile(path.join(context,'Dockerfile'),`FROM ${toolchainName}\nCOPY --chown=0:0 --chmod=0555 native /native\nWORKDIR /native\nENTRYPOINT []\nCMD ["/bin/sleep","infinity"]\n`,{mode:0o600});
  imageAllocated=true;await run(['build','--network','none','--pull=false','--label','dev.worlds.native-go-entry=true','-t',imageName,context]);
  const image=(await run(['image','inspect',imageName,'--format','{{.Id}}'])).trim();if(!/^sha256:[a-f0-9]{64}$/u.test(image))fail('Native output image identity is unavailable.');
  const value={kind:'NativeGoEntryBuild',version:1,source:{repositoryId:source.repositoryId,revision:source.revision,archiveDigest:hash(archive)},selection:{...selection},compiler:{image:imageInfo.Id,version,target:'linux/arm64',argv:[...env,...argv]},selectedSources:selectedSources.sort((a,b)=>a.path.localeCompare(b.path)),artifacts,helperSources,image,sourceMapDigest:assuranceDigest(sourceMap)};
  const buildReceipt={...value,digest:assuranceDigest(value)};
  await run(['image','rm',compilerName]);compilerAllocated=false;await run(['image','rm',toolchainName]);toolchainAllocated=false;await lease.close();
  return {image,sourceMap,buildReceipt,dispose};
 }catch(error){try{await dispose();}catch(cleanup){throw Object.assign(cleanup,{cause:error});}throw error;}
}
function parseJsonSequence(text){const result=[];let start=-1,depth=0,string=false,escape=false;for(let i=0;i<text.length;i++){const c=text[i];if(start<0){if(/\s/u.test(c))continue;if(c!=='{')fail('Invalid compiler inventory.');start=i;depth=1;continue;}if(string){if(escape)escape=false;else if(c==='\\')escape=true;else if(c==='"')string=false;}else if(c==='"')string=true;else if(c==='{')depth++;else if(c==='}'&&!--depth){result.push(JSON.parse(text.slice(start,i+1)));start=-1;}}if(start>=0||!result.length)fail('Incomplete compiler inventory.');return result;}
