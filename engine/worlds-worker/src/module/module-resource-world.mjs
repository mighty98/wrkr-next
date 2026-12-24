import {verifyInstalledResourceOperations} from '@thewrkr/worlds-worker/module/module-resource-sdk-probe';
import path from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {parse} from '@babel/parser';
import {compileWorkloadPack} from '@thewrkr/worlds-core/core/workload';
import {ensureHelperImage} from '@thewrkr/worlds-worker/container/helper-image';
import {createAssuranceContainerLease} from '@thewrkr/worlds-worker/assurance/assurance-container-lease';
import {assuranceDigest} from '@thewrkr/worlds-core/assurance/assurance-intent';

/** The proof intent reviews names and source evidence, never host endpoints,
 * arbitrary environment values, credentials, images or launch commands. */
export function admitModuleResources({source,resources}) {
  if(resources===undefined)return [];
  if(!Array.isArray(resources)||resources.length>4)throw Error('Module resource bindings exceed the bounded admission contract');
  const ids=new Set(),environments=new Set();
  return resources.map(resource=>{
    if(!resource||Object.keys(resource).some(key=>!['id','capability','environment','source'].includes(key))||!/^[a-z][a-z0-9-]{0,39}$/.test(resource.id??'')||ids.has(resource.id)||typeof resource.capability!=='string'||resource.capability.length>100||!/^[A-Z][A-Z0-9_]{0,99}$/.test(resource.environment??'')||environments.has(resource.environment)||/^(?:PATH|HOME|NODE_|LD_|DYLD_|PYTHON|WORLDS_|STORAGE_EMULATOR_HOST)/.test(resource.environment))throw Error('Invalid or duplicate reviewed module resource binding');
    const evidence=resource.source;if(!evidence||Object.keys(evidence).some(key=>!['path','digest'].includes(key))||typeof evidence.path!=='string'||path.posix.isAbsolute(evidence.path)||evidence.path.split(/[\\/]/).includes('..')||evidence.path.includes('\0')||!/^sha256:[a-f0-9]{64}$/.test(evidence.digest??''))throw Error('Module resource requires pinned configuration source evidence');
    const bytes=execFileSync('git',['-C',source.repository,'show',`${source.revision}:${evidence.path}`],{maxBuffer:4*1024*1024,stdio:['ignore','pipe','pipe']});if('sha256:'+createHash('sha256').update(bytes).digest('hex')!==evidence.digest)throw Error('Reviewed resource configuration differs from pinned source');
    const ast=parse(bytes.toString('utf8'),{sourceType:'unambiguous',plugins:['typescript','decorators-legacy']}),imports=new Map();
    for(const node of ast.program.body)if(node.type==='ImportDeclaration')for(const specifier of node.specifiers)if(specifier.type==='ImportSpecifier')imports.set(specifier.local.name,{moduleSpecifier:node.source.value,exportName:specifier.imported.name??specifier.imported.value});
    let configurationRead;const walk=node=>{if(!node||typeof node!=='object')return;
      if(['MemberExpression','OptionalMemberExpression'].includes(node.type)&&node.object?.type==='MemberExpression'&&node.object.object?.name==='process'&&node.object.property?.name==='env'&&(node.computed?node.property?.type==='StringLiteral'&&node.property.value===resource.environment:node.property?.name===resource.environment))configurationRead={kind:'direct-environment-read'};
      if(!configurationRead&&node.type==='CallExpression'&&node.callee?.type==='Identifier'&&imports.has(node.callee.name)&&node.arguments?.[0]?.type==='StringLiteral'&&node.arguments[0].value===resource.environment&&node.arguments.length===1)configurationRead={kind:'imported-environment-reader',...imports.get(node.callee.name)};
      for(const [key,value]of Object.entries(node)){if(['loc','start','end','comments','leadingComments','trailingComments','innerComments'].includes(key))continue;if(Array.isArray(value))value.forEach(walk);else if(value&&typeof value==='object')walk(value);}};walk(ast);if(!configurationRead)throw Error('Reviewed resource key is not consumed by a direct environment read or named imported reader');
    ids.add(resource.id);environments.add(resource.environment);return {...structuredClone(resource),configurationRead};
  });
}

/** Resource allocation deliberately uses the daemon's existing WorldRuntime:
 * its scheduler, ownership journal, deny-egress network and verified recovery
 * remain the sole lifecycle authority. */
export async function prepareModuleResourceWorld({backend,worldRuntime,source,resources,ttlMs,signal,applicationImage,applicationRoot,sourceBuild}) {
  if(!resources.length)return null;
  const runtime=typeof worldRuntime==='function'?worldRuntime():worldRuntime;
  if(!runtime?.create||!runtime?.destroy||runtime.backend!==backend)throw Error('Module resources require the owned world runtime on the same backend');
  const {getModuleResourceProfile}=await import('@thewrkr/worlds-worker/module/module-resource-profiles');
  const profiles=resources.map(resource=>getModuleResourceProfile(resource.capability));
  let compatibility=await verifyModuleResourceContracts({backend,source,resources,profiles,applicationImage,applicationRoot,sourceBuild,signal});
  backend.helperImage??=await ensureHelperImage(backend);
  const components=[],bindings=[],environment={},namespaces=[],providers=new Map();
  for(const resource of resources){
    const profile=getModuleResourceProfile(resource.capability);if(!profile)throw Error('Requested module resource capability has no admitted runtime profile');
    const namespace=`pw-${randomUUID().replaceAll('-','')}`;let provider=providers.get(resource.capability);
    if(!provider){
      const id=`dependency-${providers.size}`,upstream=`http://${id}:${profile.port}`,endpointId=profile.gatewayProgram?`${id}-api`:id,endpoint=`http://${endpointId}:${profile.gatewayProgram?8080:profile.port}${profile.endpointPath??''}`,project=`pw-${randomUUID().replaceAll('-','')}`;
      const image=await backend.resolve(profile.image);signal?.throwIfAborted();
      components.push({id,provides:[`resource:${id}`],image,command:profile.command,resources:{memoryMb:profile.memoryMb??128,cpus:0.25,pids:64,tmpfsMb:32}});
      if(profile.gatewayProgram)components.push({id:endpointId,provides:[`resource:${id}:api`],requiresCapabilities:[`resource:${id}`],image:backend.helperImage,entrypoint:['node'],command:['-e',profile.gatewayProgram],env:{UPSTREAM:upstream},resources:{memoryMb:128,cpus:0.25,pids:32,tmpfsMb:32}});
      const derived={[profile.endpointEnvironment]:endpoint,...profile.environmentForNamespace?.(project)};for(const [key,value]of Object.entries(derived)){if(resources.some(item=>item.environment===key)||Object.hasOwn(environment,key)&&environment[key]!==value)throw Error('Owned SDK configuration conflicts with reviewed resource bindings');environment[key]=value;}
      provider={endpoint,image,project};providers.set(resource.capability,provider);
    }
    const {endpoint,image,project}=provider;environment[resource.environment]=`${profile.uriScheme}://${namespace}`;
    namespaces.push({profile,endpoint,namespace,project});bindings.push({id:resource.id,capability:resource.capability,source:resource.source,environment:resource.environment,namespace,endpointEnvironment:profile.endpointEnvironment,endpoint,image,profileDigest:profile.digest,fidelity:profile.fidelity,productOperationsObserved:[]});
  }
  components.push({id:'resource-control',provides:['resource-control'],requiresCapabilities:components.flatMap(component=>component.provides),image:backend.helperImage,entrypoint:['node'],command:['-e','setInterval(()=>{},1000)'],resources:{memoryMb:128,cpus:0.25,pids:32,tmpfsMb:32}});
  const plan=compileWorkloadPack({apiVersion:'worlds.dev/v1alpha1',kind:'WorkloadPack',metadata:{name:'module-resources'},isolationClass:'trusted-product',publicEgress:false,egress:{mode:'deny'},components,claims:[{id:'module-resource-bindings',requiresCapabilities:components.flatMap(component=>component.provides)}]},{revisions:{baseline:source.revision,candidate:source.revision}});
  let world,closing;const close=()=>closing??=(async()=>{if(!world)return null;const result=await runtime.destroy(world.id);if(result.status!=='destroyed'||result.cleanup?.verified!==true)throw Object.assign(Error('Module resource cleanup remains unverified'),{code:'CLEANUP_UNCONFIRMED'});return {worldId:world.id,status:'closed',cleanup:result.cleanup,digest:assuranceDigest({worldId:world.id,cleanup:result.cleanup})};})();
  try{
    signal?.throwIfAborted();world=await runtime.create(plan,{ttlMs,wait:true,signal,timeoutMs:60000});signal?.throwIfAborted();
    for(const {profile,endpoint,namespace,project}of namespaces){const observation=await runtime.exec(world.id,'resource-control',['node','-e',profile.initializeProgram({endpoint,namespace,project})],{timeoutMs:30000});if(observation.exitCode!==0)throw Error('Owned resource namespace could not be initialized');}
    compatibility=await verifyInstalledResourceOperations({backend,source,resources,profiles,compatibility,applicationImage,applicationRoot,network:`pw-${world.id}`,environment,namespaces,signal});
    signal?.throwIfAborted();return {worldId:world.id,network:`pw-${world.id}`,environment,receipt:{kind:'WorldsModuleResourceBindings',version:1,revision:source.revision,worldId:world.id,planDigest:plan.digest,bindings,compatibility,environmentDigest:assuranceDigest(environment),networkPolicy:'deny-egress'},close};
  }catch(error){try{await close();}catch(cleanup){throw Object.assign(new AggregateError([error,cleanup],'Module resource preparation and cleanup failed'),{code:'CLEANUP_UNCONFIRMED'});}throw error;}
}


async function verifyModuleResourceContracts({backend,source,resources,profiles,applicationImage,applicationRoot,sourceBuild,signal}){
  if(sourceBuild?.image!==applicationImage||sourceBuild.revision!==source.revision)throw Error('Module resource compatibility requires the exact source-built application image');
  const nonce=randomUUID(),checks=resources.map((resource,index)=>({resource,client:profiles[index].sdkEvidence}));
  if(checks.some(check=>!check.client))throw Error('Resource profile has no verified installed SDK contract');
  const code=`(async()=>{const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),{createRequire}=require('node:module'),root=process.cwd(),checks=${JSON.stringify(checks)},nonce=${JSON.stringify(nonce)};const hash=bytes=>'sha256:'+crypto.createHash('sha256').update(bytes).digest('hex'),evidence=[];
for(const {resource,client}of checks){const file=path.resolve(root,resource.source.path);if(!file.startsWith(root+path.sep)||hash(fs.readFileSync(file))!==resource.source.digest)throw Error('Resource config bytes differ from pinned source');const resolver=createRequire(file);if(resource.configurationRead.kind==='imported-environment-reader'){const value='worlds-env-probe-'+nonce;process.env[resource.environment]=value;const imported=await import(require('node:url').pathToFileURL(resolver.resolve(resource.configurationRead.moduleSpecifier)).href);if(typeof imported[resource.configurationRead.exportName]!=='function'||await imported[resource.configurationRead.exportName](resource.environment)!==value)throw Error('Imported configuration reader did not consume the reviewed environment key');delete process.env[resource.environment];}
let directory=path.dirname(resolver.resolve(client.packageName)),manifest;while(directory!==path.dirname(directory)){const candidate=path.join(directory,'package.json');if(fs.existsSync(candidate)){const value=JSON.parse(fs.readFileSync(candidate,'utf8'));if(value.name===client.packageName){manifest=value;break;}}directory=path.dirname(directory);}if(typeof manifest?.version!=='string')throw Error('Installed SDK identity is unavailable');const sdkFile=resolver.resolve(client.packageName);if(!sdkFile.startsWith(directory+path.sep))throw Error('Installed SDK entry escapes package');evidence.push({resourceId:resource.id,configurationRead:resource.configurationRead,configurationDigest:resource.source.digest,sdk:{packageName:client.packageName,version:manifest.version,sourcePath:path.relative(directory,sdkFile),sourceDigest:hash(fs.readFileSync(sdkFile)),manifestDigest:hash(fs.readFileSync(path.join(directory,'package.json')))}});}
console.log('WORLDS_RESOURCE_CONTRACT='+JSON.stringify({nonce,evidence}));})().catch(error=>{console.error(error.message);process.exitCode=1});`;
  const name=`pw-assurance-resource-contract-${randomUUID()}`,lease=await createAssuranceContainerLease({backend,source,name,ttlMs:60000});
  try{await backend.run(['create',...lease.createArguments,'--name',name,'--network','none','--read-only','--cap-drop','ALL','--security-opt','no-new-privileges','--memory','256m','--memory-swap','256m','--cpus','0.5','--pids-limit','64','--workdir',applicationRoot,'--entrypoint','node',applicationImage,'-e',code],{signal});await backend.run(['start',name],{signal});await backend.run(['wait',name],{signal,timeout:30000});const state=JSON.parse(await backend.run(['inspect','--format','{{json .State}}',name],{signal}));const logs=await backend.run(['logs',name],{signal,includeStderr:true,maxBuffer:1024*1024});if(state.Running||state.OOMKilled||state.ExitCode!==0)throw Error('Pinned module resource contract verification failed: '+logs.slice(-1000));const frames=logs.split('\n').filter(line=>line.startsWith('WORLDS_RESOURCE_CONTRACT='));if(frames.length!==1)throw Error('Resource contract verifier returned ambiguous evidence');const result=JSON.parse(frames[0].slice('WORLDS_RESOURCE_CONTRACT='.length));if(result.nonce!==nonce||result.evidence.length!==resources.length)throw Error('Resource contract verification identity differs');return {sourceBuild,checks:result.evidence,digest:assuranceDigest(result.evidence)};}finally{await lease.close();}
}
