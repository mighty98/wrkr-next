import {validateJvmCompiledCallsRequest,validateJvmCompiledCalls} from '@thewrkr/worlds-contracts/jvm-compiled-calls';
import {deriveJvmRuntimeClasspath} from '@thewrkr/worlds-worker/jvm/jvm-build-contract';
import fs from 'node:fs/promises';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {randomUUID,createHash} from 'node:crypto';
import {createAssuranceSourceLease} from '@thewrkr/worlds-worker/assurance/assurance-source-lease';
import {createAssuranceContainerLease} from '@thewrkr/worlds-worker/assurance/assurance-container-lease';
import {materializeRepositoryAssuranceRuntime} from '@thewrkr/worlds-worker/repository/repository-assurance-materialization';
import {PROCESS_CONTROL_AGENT_BUILDER} from '@thewrkr/worlds-worker/process/process-control-agent';
import {assuranceDigest} from '@thewrkr/worlds-core/assurance/assurance-intent';
import {validateJvmSourceFactsRequest,validateJvmSourceFacts} from '@thewrkr/worlds-contracts/jvm-source-facts';
const sha=bytes=>'sha256:'+createHash('sha256').update(bytes).digest('hex');
const env=['env','-u','JAVA_TOOL_OPTIONS','-u','JDK_JAVA_OPTIONS','-u','_JAVA_OPTIONS','-u','CLASSPATH'];
/** Compiler facts only: attribution never executes application methods. */
export function createJvmSourceAuthority(options){const compiled=options.compiledCalls===true;const validateRequest=compiled?validateJvmCompiledCallsRequest:validateJvmSourceFactsRequest;const cache=new Map();let active=false;const collect=async(source,input,{signal}={})=>{
 validateRequest(input);if(source.revision!==input.revision||source.repositoryId!==input.repositoryId||source.sourceAccessRef!==input.sourceAccessRef||source.tenantId!==input.tenantId)throw Error("Compiler source authority differs");signal=AbortSignal.any([AbortSignal.timeout(180000),...(signal?[signal]:[])]);
 const {backend}=options;let files,compiler,artifact,runtime;
 try{
  if(compiled){const tree=execFileSync('git',['-C',source.repository,'ls-tree','-rz','--name-only',source.revision],{maxBuffer:8*1024*1024,encoding:'utf8'}).split('\0').filter(p=>/\.(java|kt)$/.test(p));for(const file of input.sourcePaths){const matches=tree.filter(p=>path.posix.basename(p)===path.posix.basename(file));if(matches.length!==1||matches[0]!==file)throw Error('Compiled JVM source filename is ambiguous in the committed tree');}}
  const sources=input.sourcePaths.map(file=>{const bytes=execFileSync('git',['-C',source.repository,'show',source.revision+':'+file],{maxBuffer:1024*1024,stdio:['ignore','pipe','pipe']});const text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);if(text.includes('\0'))throw Error('Non-text Java source');return {path:file,bytes,text,digest:sha(bytes)};});
  if(sources.reduce((n,s)=>n+s.bytes.length,0)>4*1024*1024)throw Error('Java source capacity exceeded');
  files=await createAssuranceSourceLease({cacheDirectory:source.cacheDirectory,revision:source.revision});
  runtime=options.compilerRuntime??await materializeRepositoryAssuranceRuntime({...options,source,...(input.jvmTarget?{jvmTarget:input.jvmTarget}:{sourcePath:input.sourcePaths[0]}),signal});
  const library=runtime.kind==='JvmLibraryRuntime';
  const runtimeImage=library?runtime.materialization.receipt.image:runtime.image;
  const compilerReference=library?runtime.materialization.receipt.compilerImage:PROCESS_CONTROL_AGENT_BUILDER;
  const sourceReceiptDigest=library?runtime.materialization.receipt.sourceBuildReceiptDigest:assuranceDigest(runtime.materialized.materialization.sourceBuildReceipt);
  const name='pw-assurance-java-artifact-'+randomUUID();artifact=await createAssuranceContainerLease({backend,source,name,ttlMs:240000});
  await backend.run(['create',...artifact.createArguments,'--name',name,'--network','none','--entrypoint','/bin/true',runtimeImage],{signal});
  const payloads=[],entries=[],classpath=[];let total=0;
  const copy=async(from,to,expected)=>{const local=path.join(files.directory,'artifact-'+payloads.length);await backend.run(['cp',name+':'+from,local],{signal,timeout:30000});const stat=await fs.lstat(local);if(!stat.isFile()||stat.isSymbolicLink()||stat.size>256*1024*1024||(total+=stat.size)>256*1024*1024)throw Error('Compiler classpath byte bound exceeded');const bytes=await fs.readFile(local);if(expected&&(expected.digest!==sha(bytes)||expected.size!==bytes.length))throw Error('Native JVM classpath artifact differs');payloads.push({to,bytes});entries.push({path:from,digest:sha(bytes),bytes:bytes.length});};
  if(library){
    const model=runtime.compiled;const order=deriveJvmRuntimeClasspath(model);
    if(order.length>512)throw Error('Native JVM classpath root bound exceeded');
    for(let index=0;index<order.length;index++){
      const root=order[index],entry=model.classpath.find(row=>row.path===root),target='/work/classpath-'+index;classpath.push(target);
      if(!entry){payloads.push({directory:target});continue;}
      if(entry.files.length+entries.length>512)throw Error('Native JVM classpath file bound exceeded');
      if(entry.kind==='directory')payloads.push({directory:target});
      for(const file of entry.files)await copy(file.path,entry.kind==='file'?target:target+'/'+file.path.slice(root.length+1),file);
    }
  }else{
    const command=runtime.imageConfig.Cmd??[];
    if(command.length!==3||!['java','/opt/java/openjdk/bin/java'].includes(command[0])||command[1]!=='-jar'||!path.posix.isAbsolute(command[2]))throw Error('JVM authoring requires an admitted declared JAR artifact or measured Gradle selection');
    await copy(command[2],'/work/application.jar');
  }
  await artifact.close();artifact=null;
  const helper=await fs.readFile(new URL('../instrumentation/WorldsJavaSource.java',import.meta.url));
  const extra=compiled?await Promise.all(['ClassFile.java','CompiledCalls.java'].map(async name=>({name,bytes:await fs.readFile(new URL('../instrumentation/jvm-module/'+name,import.meta.url))}))):[];
  const collectorDigest=sha(Buffer.concat([helper,...extra.map(x=>x.bytes)]));
  const image=JSON.parse(await backend.run(['image','inspect',compilerReference],{signal,maxBuffer:1048576}))[0]?.Id;
  if(!/^sha256:[a-f0-9]{64}$/.test(image??''))throw Error('Pinned compiler image unavailable');
  const cell='pw-assurance-java-source-'+randomUUID();compiler=await createAssuranceContainerLease({backend,source,name:cell,ttlMs:240000});
  await backend.run(['create',...compiler.createArguments,'--name',cell,'--network','none','--read-only','--cap-drop','ALL','--security-opt','no-new-privileges','--memory','768m','--memory-swap','768m','--cpus','1','--pids-limit','64','--tmpfs','/work:rw,nosuid,nodev,size=512m','--workdir','/work','--entrypoint','/bin/sleep',image,'240'],{signal});await backend.run(['start',cell],{signal});
  const transfer=async(file,bytes)=>{await backend.run(['exec',cell,'/bin/sh','-c','umask 077; set -C; : > "$1"','sh',file],{signal});for(let offset=0;offset<bytes.length;offset+=8*1024*1024){signal.throwIfAborted();await backend.writeStdin(['exec','-i',cell,'/bin/sh','-c','cat >> "$1"','sh',file],bytes.subarray(offset,offset+8*1024*1024),{signal,timeout:30000});}const observed=(await backend.run(['exec',cell,'sha256sum','--',file],{signal,maxBuffer:1024})).trim();if(observed!==sha(bytes).slice(7)+'  '+file)throw Error('Compiler input transfer identity mismatch');};
  await transfer('/work/WorldsJavaSource.java',helper);for(const item of extra)await transfer('/work/'+item.name,item.bytes);for(const item of payloads){if(item.directory)await backend.run(['exec',cell,'mkdir','-p',item.directory],{signal});else{await backend.run(['exec',cell,'mkdir','-p',path.posix.dirname(item.to)],{signal});await transfer(item.to,item.bytes);}}if(library)await transfer('/work/classpath.txt',Buffer.from(classpath.join(':')));
  const mapping=new Map();for(let i=0;i<sources.length;i++){const s=sources[i],dir='/work/source-'+i;await backend.run(['exec',cell,'mkdir',dir],{signal});const file=dir+'/'+path.posix.basename(s.path);await transfer(file,s.bytes);mapping.set(file,s);}
  await backend.run(['exec',cell,...env,'javac','-J-Xmx128m','-proc:none','-d','/work','/work/WorldsJavaSource.java',...extra.map(x=>'/work/'+x.name)],{signal,timeout:30000,maxBuffer:65536});
  const result=JSON.parse(await backend.run(['exec',cell,...env,'java','-Xmx384m','-cp','/work',compiled?'worlds.module.CompiledCalls':'WorldsJavaSource',...(compiled?[...mapping].map(([file,s])=>file+'='+s.path):mapping.keys())],{signal,timeout:60000,maxBuffer:4*1024*1024}));
  if(compiled){
   const body={kind:'JvmCompiledCallFacts',version:1,repositoryId:source.repositoryId,revision:source.revision,sourcePaths:input.sourcePaths,sources:sources.map(({path,digest,text})=>({path,digest,lines:text.split('\n').length})),toolchain:{image,reference:compilerReference,javaVersion:result.javaVersion,collectorDigest,annotationProcessing:false,plugins:false},classpath:{scope:'materialized-runtime-artifact',image:runtimeImage,sourceReceiptDigest,artifactDigest:assuranceDigest(entries),artifacts:entries},calls:result.calls.map(({file,...row})=>{const s=mapping.get(file);if(!s)throw Error('Compiled source mapping differs');return {...row,path:s.path,sourceDigest:s.digest};}),unmappedCalls:result.unmappedCalls.map(({file,...row})=>{const s=mapping.get(file);if(!s)throw Error('Unmapped compiled file differs');return {...row,path:s.path,sourceDigest:s.digest};}),scope:'compiled-artifact-mapping',sourceMapAuthority:'classfile-debug-metadata',frontendSemantics:false,executionAuthority:'none',causalCompleteness:false};
   return validateJvmCompiledCalls({...body,digest:assuranceDigest(body)},input);
  }
  const bind=row=>{const s=mapping.get(row.file);if(!s||!Number.isSafeInteger(row.start)||!Number.isSafeInteger(row.end)||row.start<0||row.end<row.start||row.end>s.text.length)throw Error('Compiler source span differs');const {file,...rest}=row;return {...rest,path:s.path,sourceDigest:s.digest,byteStart:Buffer.byteLength(s.text.slice(0,row.start)),byteEnd:Buffer.byteLength(s.text.slice(0,row.end)),raw:s.text.slice(row.start,row.end)};};
  const body={kind:'JvmSourceAuthoringFacts',version:1,repositoryId:source.repositoryId,revision:source.revision,sourcePaths:input.sourcePaths,...(input.jvmTarget?{jvmTarget:input.jvmTarget}:{}),sources:sources.map(({path,digest,text})=>({path,digest,utf16Length:text.length})),toolchain:{image,reference:compilerReference,javaVersion:result.javaVersion,collectorDigest:sha(helper),annotationProcessing:false,plugins:false},classpath:{scope:'materialized-runtime-artifact',image:runtimeImage,sourceReceiptDigest,artifactDigest:assuranceDigest(entries),artifacts:entries,order:result.classpathOrder,entries:library?entries:result.classpath},spanEncoding:'utf16-code-units',facts:result.facts.map(bind),symbols:result.symbols.map(bind),diagnostics:result.diagnostics,scope:'authoring-only',executionAuthority:'none',causalCompleteness:false};
  return validateJvmSourceFacts({...body,digest:assuranceDigest(body)},input);
 }finally{const cleanup=await Promise.allSettled([compiler?.close(),artifact?.close(),options.compilerRuntime?undefined:runtime?.releaseImage(),files?.close()]);const failures=cleanup.filter(x=>x.status==='rejected');if(failures.length)throw new AggregateError(failures.map(x=>x.reason),'Java authoring cleanup unconfirmed');}
};return async(source,input,options={})=>{
 validateRequest(input);options.signal?.throwIfAborted();
 const key=assuranceDigest({repository:source.repository,revision:source.revision,sourceAccessRef:source.sourceAccessRef,grantGeneration:source.grantGeneration??null,input});
 const prior=cache.get(key);if(prior)return JSON.parse(prior);
 if(active)throw Object.assign(Error('Java compiler authoring capacity is busy'),{code:'CONFLICT'});active=true;
 try{const value=await collect(source,input,options),bytes=JSON.stringify(value);if(Buffer.byteLength(bytes)<=512*1024){while(cache.size>=4)cache.delete(cache.keys().next().value);cache.set(key,bytes);}return value;}finally{active=false;}
};}
