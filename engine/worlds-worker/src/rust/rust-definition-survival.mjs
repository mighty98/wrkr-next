import fs from 'node:fs/promises';
import {createReadStream,constants} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash,randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {archivePinnedSource} from '@thewrkr/worlds-worker/build/source-archive';
import {validatePinnedSourceTree,extractSourceArchive} from '@thewrkr/worlds-worker/build/source-build';
import {createAssuranceContainerLease} from '@thewrkr/worlds-worker/assurance/assurance-container-lease';
import {acquireAssuranceImageLease} from '@thewrkr/worlds-worker/assurance/assurance-image-lease';
import {acquireBuildStorageAdmission} from '@thewrkr/worlds-worker/build/build-storage-admission';
import {isMissingDockerImageError,runOwnedImageWrite} from '@thewrkr/worlds-worker/container/image-write-operation';
import {assuranceDigest} from '@thewrkr/worlds-contracts/assurance-json';
import {validateRustDefinitionSurvivalInput} from '@thewrkr/worlds-contracts/rust-definition-survival';
import {rustDefinitionCompilerProfile as profile} from '@thewrkr/worlds-worker/rust/rust-compiler-profile';
import {normalizeRustDefinitionSurvival,rustDefinitionContext} from '@thewrkr/worlds-worker/rust/rust-definition-survival-normalize';
const exec=promisify(execFile),sha=v=>'sha256:'+createHash('sha256').update(v).digest('hex');
const driverPath=fileURLToPath(new URL('../instrumentation/rust-definition-survival-1.98.rs',import.meta.url));
const jsonRows=(bytes,limit)=>{const lines=bytes.toString().trim().split('\n');if(lines.length>limit)throw Error('Rust compiler record count exceeds bound');return lines.map(JSON.parse);};
const quote=v=>"'"+v.replaceAll("'","'\\''")+"'";
async function fileHash(file,maxBytes,signal){const stat=await fs.lstat(file);if(!stat.isFile()||stat.isSymbolicLink()||stat.size>maxBytes)throw Error('Rust compiler artifact exceeds bound');const h=createHash('sha256');let n=0;for await(const bytes of createReadStream(file)){signal?.throwIfAborted();if((n+=bytes.length)>maxBytes)throw Error('Rust compiler artifact exceeds bound');h.update(bytes);}return 'sha256:'+h.digest('hex');}
async function boundedRead(file,maxBytes,signal){const h=await fs.open(file,constants.O_RDONLY|constants.O_NOFOLLOW);try{const s=await h.stat();if(!s.isFile()||s.size>maxBytes)throw Error('Rust compiler output exceeds bound');const b=Buffer.alloc(s.size+1);let n=0;while(n<b.length){signal?.throwIfAborted();const r=await h.read(b,n,b.length-n,n);if(!r.bytesRead)break;n+=r.bytesRead;}const after=await h.stat();if(n!==s.size||after.size!==s.size||after.mtimeMs!==s.mtimeMs)throw Error('Rust compiler output changed');return b.subarray(0,n);}finally{await h.close();}}
async function developmentArchive({directory,allowBuildNetwork,signal}){
 await fs.mkdir(directory,{recursive:true,mode:0o700});const file=path.join(directory,profile.developmentDigest.slice(7)+'.tar.xz');
 try{if(await fileHash(file,profile.maximumDevelopmentBytes,signal)!==profile.developmentDigest)throw Error('Rust compiler development archive differs');return file;}catch(e){if(e.code!=='ENOENT')throw e;}
 if(!allowBuildNetwork)throw Object.assign(Error('Pinned Rust compiler development component is unavailable offline'),{code:'RUST_COMPILER_COMPONENT_UNAVAILABLE'});
 const temporary=file+'.'+randomUUID();let handle;try{
  const response=await fetch(profile.developmentUrl,{signal:AbortSignal.any([...(signal?[signal]:[]),AbortSignal.timeout(300000)])});if(!response.ok||!response.body)throw Error('Pinned compiler component download failed');handle=await fs.open(temporary,'wx',0o600);let bytes=0;const hash=createHash('sha256');for await(const chunk of response.body){signal?.throwIfAborted();if((bytes+=chunk.length)>profile.maximumDevelopmentBytes)throw Error('Compiler component download exceeds bound');hash.update(chunk);await handle.writeFile(chunk);}if('sha256:'+hash.digest('hex')!==profile.developmentDigest)throw Error('Pinned compiler component digest differs');await handle.sync();await handle.close();handle=undefined;await fs.rename(temporary,file);return file;
 }finally{await handle?.close();await fs.rm(temporary,{force:true});}
}
/** Version-pinned compiler execution in an owned OCI cell. No application action
 * is run. Macro/build-script I/O is not claimed to be an exhaustive input set. */
export async function collectRustDefinitionSurvival({source,input,backend,allowBuildNetwork=false,storagePolicy,scheduler,schedulerOwner,signal}){
 input=structuredClone(validateRustDefinitionSurvivalInput(input));if(!path.isAbsolute(source?.repository??'')||!path.isAbsolute(source?.cacheDirectory??'')||typeof backend?.run!=='function'||!storagePolicy||!scheduler||!schedulerOwner)throw Error('Rust collector needs source-granted repository and owned OCI backend');
 const timeout=AbortSignal.timeout(600000),workSignal=signal?AbortSignal.any([signal,timeout]):timeout;
 await fs.mkdir(source.cacheDirectory,{recursive:true,mode:0o700});const root=await fs.mkdtemp(path.join(source.cacheDirectory,'rust-definition-')),directory=path.join(root,'source'),archive=path.join(root,'source.tar');
 const run=(cmd,args,options={})=>exec(cmd,args,{...options,signal:workSignal,timeout:120000,maxBuffer:options.maxBuffer??33554432});let lease,imageLease,storage;
 try{
  const component=await developmentArchive({directory:path.join(source.cacheDirectory,'compiler-components'),allowBuildNetwork,signal:workSignal});
  let image;try{image=JSON.parse(await backend.run(['image','inspect',profile.image],{signal:workSignal}))[0];}catch(e){if(!isMissingDockerImageError(e,profile.image)||!allowBuildNetwork)throw e;if(storagePolicy)await runOwnedImageWrite({backend,operation:{kind:'pull',reference:profile.image},storagePolicy,scheduler,schedulerOwner,signal:workSignal,timeoutMs:300000});else await backend.run(['pull',profile.image],{signal:workSignal,timeout:300000,discardOutput:true});image=JSON.parse(await backend.run(['image','inspect',profile.image],{signal:workSignal}))[0];}
  if(!image.RepoDigests?.includes(profile.image))throw Error('Rust compiler registry identity differs');
  imageLease=await acquireAssuranceImageLease({backend,cacheDirectory:source.cacheDirectory,image:image.Id,ttlMs:720000,signal:workSignal,storagePolicy});
  if(storagePolicy)storage=await acquireBuildStorageAdmission({backend,storagePolicy,scheduler,schedulerOwner,cacheDirectory:source.cacheDirectory,receiptFile:path.join(root,'build.json'),timeout:600000,signal:workSignal});
  await storage.preflightResources({memoryMB:2048,cpus:1});
  await validatePinnedSourceTree({source:source.repository,revision:source.revision,run});
  const archived=await archivePinnedSource({source:source.repository,revision:source.revision,file:archive,maxBytes:536870912,signal:workSignal});
  await fs.mkdir(directory);await extractSourceArchive({archive,destination:directory,maxBytes:536870912,run,removeOwnedDestinationOnFailure:true});
  await fs.chmod(archive,0o644);const stagedComponent=path.join(root,'component.tar.xz');await fs.copyFile(component,stagedComponent);await fs.chmod(stagedComponent,0o644);
  const tree=(await run('git',['-C',source.repository,'rev-parse',source.revision+'^{tree}'])).stdout.trim();
  const driver=await fs.readFile(driverPath),implementationFiles=[new URL('./rust-definition-survival.mjs',import.meta.url),new URL('./rust-definition-survival-normalize.mjs',import.meta.url),new URL('./rust-definition-survival-assurance-adapter.mjs',import.meta.url),new URL('./rust-compiler-profile.mjs',import.meta.url),new URL('../../../worlds-contracts/src/rust-definition-survival.mjs',import.meta.url)];const implementationHashes=await Promise.all(implementationFiles.map(async f=>sha(await fs.readFile(f)))),collectorDigest=assuranceDigest({driver:sha(driver),modules:implementationHashes});await fs.writeFile(path.join(root,'driver.rs'),driver,{mode:0o644});
  const args=['check','--locked','--manifest-path',input.manifestPath,'--package',input.packageName,'--lib','--profile',input.profile,'--jobs','1','--message-format=json',...(!allowBuildNetwork?['--offline']:[]),...(!input.defaultFeatures?['--no-default-features']:[]),...(input.features.length?['--features',input.features.join(',')]:[])];
  const script=`set -eu\nmkdir -p /src /out /usr/local/rustup/downloads\ntar xf /source.tar -C /src\necho '${profile.developmentDigest.slice(7)}  /component.tar.xz' | sha256sum -c - >/dev/null\ncp /component.tar.xz /usr/local/rustup/downloads/${profile.developmentDigest.slice(7)}\nrustup component add rustc-dev --toolchain ${profile.version} >/out/component.stdout 2>/out/component.stderr\nexport LD_LIBRARY_PATH="$(rustc --print sysroot)/lib"\nrustc -vV >/out/compiler.txt\nRUSTC_BOOTSTRAP=1 rustc /driver.rs -L native="$(rustc --print sysroot)/lib" -C prefer-dynamic -o /collector >/out/compile.stdout 2>/out/compile.stderr\ncd /src\nexport PW_RUST_SELECTED_CRATE=${quote(input.crateName)} PW_RUST_DEFINITION_OUTPUT=/out/definitions.jsonl RUSTC_WRAPPER=/collector\ncargo ${args.map(quote).join(' ')} >/out/cargo.jsonl 2>/out/cargo.stderr\nfind /worlds-target -type f -name '*.so' -exec sha256sum '{}' ';' >/out/proc-macros.txt\nrustc -vV >/out/compiler-after.txt\n`;
  await fs.writeFile(path.join(root,'collect.sh'),script,{mode:0o644});const name='pw-assurance-rust-definitions-'+randomUUID();lease=await createAssuranceContainerLease({backend,source,name,ttlMs:720000});
  await backend.run(['create',...lease.createArguments,'--name',name,'--network',allowBuildNetwork?'bridge':'none','--memory','2g','--memory-swap','2g','--cpus','1','--pids-limit','256','--cap-drop','ALL','--security-opt','no-new-privileges','--env','CARGO_TARGET_DIR=/worlds-target','--entrypoint','sh',image.Id,'/collect.sh'],{signal:workSignal});
  for(const [from,to]of [[archive,'/source.tar'],[stagedComponent,'/component.tar.xz'],[path.join(root,'driver.rs'),'/driver.rs'],[path.join(root,'collect.sh'),'/collect.sh']])await backend.run(['cp',from,name+':'+to],{signal:workSignal,timeout:120000});
  await backend.run(['start','--attach',name],{signal:workSignal,timeout:600000,maxBuffer:1048576});
  const state=JSON.parse(await backend.run(['inspect','--format','{{json .State}}',name],{signal:workSignal}));if(state.Running||state.ExitCode!==0||state.OOMKilled)throw Error('Rust selected compiler did not settle successfully');
  const output=path.join(root,'output');await fs.mkdir(output);for(const file of ['definitions.jsonl','cargo.jsonl','compiler.txt','compiler-after.txt','proc-macros.txt'])await backend.run(['cp',name+':/out/'+file,path.join(output,file)],{signal:workSignal,timeout:30000});
  const version=(await boundedRead(path.join(output,'compiler.txt'),16384,workSignal)).toString(),after=(await boundedRead(path.join(output,'compiler-after.txt'),16384,workSignal)).toString();if(version!==after||!version.includes('release: '+profile.version+'\n')||!version.includes('commit-hash: '+profile.commit+'\n')||!version.includes('host: '+profile.host+'\n'))throw Error('Executed compiler identity differs');
  const rows=jsonRows(await boundedRead(path.join(output,'definitions.jsonl'),8388608,workSignal),65536),events=jsonRows(await boundedRead(path.join(output,'cargo.jsonl'),33554432,workSignal),32768);
  const procMacros=(await boundedRead(path.join(output,'proc-macros.txt'),1048576,workSignal)).toString().trim().split('\n').filter(Boolean).map(line=>{const m=/^([a-f0-9]{64})  (\/worlds-target\/[^\r\n]+)$/u.exec(line);if(!m)throw Error('Proc macro artifact hash differs');return {name:m[2],digest:'sha256:'+m[1]};});
  const context=rustDefinitionContext(rows,events,procMacros,input);
  const evidence=await normalizeRustDefinitionSurvival({rows,compiler:{version:profile.version,commit:profile.commit,host:profile.host,image:profile.image,developmentDigest:profile.developmentDigest,collectorDigest},source:{revision:source.revision,tree,archiveDigest:archived.digest},target:{manifestPath:input.manifestPath,packageName:input.packageName,crateName:input.crateName,profile:input.profile},context,signal:workSignal,readSource:async(relative,maxBytes,s)=>{const file=path.join(directory,relative);if(await fs.realpath(file)!==file)throw Error('Compiler source aliases pinned source');return boundedRead(file,maxBytes,s);}});
  if(assuranceDigest(await Promise.all(implementationFiles.map(async f=>sha(await fs.readFile(f)))))!==assuranceDigest(implementationHashes)||sha(await fs.readFile(driverPath))!==sha(driver))throw Error('Rust collector implementation changed during acquisition');
  await lease.close();lease=undefined;return evidence;
 }finally{
  // Keep image/storage holds and recovery files if owned container cleanup is unconfirmed.
  await lease?.close();
  try{await imageLease?.release();}finally{try{await storage?.close();}finally{await fs.rm(root,{recursive:true,force:true});}}
 }
}
