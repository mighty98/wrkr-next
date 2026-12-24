import fs from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {assuranceDigest} from '@thewrkr/worlds-core/assurance/assurance-intent';
import {createAssuranceContainerLease} from '@thewrkr/worlds-worker/assurance/assurance-container-lease';
const operations=['createBucket','nonresumableWrite','readExactBytes','delete','verifyAbsent','deleteBucket'];
//256 direct-mapped receipt slots bound retained cache size; collisions are safe misses.
/** Admission records an observed protocol subset, never vendor-wide equivalence. */
export async function verifyInstalledResourceOperations({backend,source,resources,profiles,compatibility,applicationImage,applicationRoot,network,environment,signal}){
 const inspection=JSON.parse(await backend.run(['image','inspect',applicationImage],{signal}))[0];
 const probes=[];
 for(let index=0;index<resources.length;index++){
  const resource=resources[index],profile=profiles[index],check=compatibility.checks.find(item=>item.resourceId===resource.id);
  if(!check?.sdk||typeof profile.sdkProbeProgram!=='function')throw Error('Resource SDK observation is unavailable');
  const identity={kind:'WorldsInstalledResourceCompatibility',version:1,image:inspection.Id,platform:{os:inspection.Os,architecture:inspection.Architecture,variant:inspection.Variant??null},sdk:check.sdk,profileDigest:profile.digest,providerImage:profile.image,probeDigest:assuranceDigest(profile.sdkProbeProgram.toString()),operations};
  const key=assuranceDigest(identity),directory=path.join(source.cacheDirectory,'resource-sdk-compatibility'),file=path.join(directory,'slot-'+key.slice(7,9)+'.json');
  let retained;try{const candidate=JSON.parse(await fs.readFile(file,'utf8'));if(candidate.key===key&&candidate.digest===assuranceDigest(candidate.receipt)&&candidate.receipt.identity&&assuranceDigest(candidate.receipt.identity)===key&&candidate.receipt.status==='passed'&&JSON.stringify(candidate.receipt.operations)===JSON.stringify(operations))retained=candidate.receipt;}catch(error){if(error.code!=='ENOENT'&&!(error instanceof SyntaxError))throw error;}
  if(retained){probes.push({resourceId:resource.id,key,reused:true,receipt:retained});continue;}
  const nonce=randomUUID(),namespace='pw-probe-'+randomUUID().replaceAll('-',''),code=profile.sdkProbeProgram({configurationPath:resource.source.path,packageName:check.sdk.packageName,namespace,nonce});
  const name='pw-assurance-sdk-probe-'+randomUUID(),lease=await createAssuranceContainerLease({backend,source,name,ttlMs:60000});
  let receipt;
  try{
   await backend.run(['create',...lease.createArguments,'--name',name,'--network',network,'--read-only','--cap-drop','ALL','--security-opt','no-new-privileges','--memory','256m','--memory-swap','256m','--cpus','0.5','--pids-limit','64','--workdir',applicationRoot,...Object.entries(environment).flatMap(([key,value])=>['--env',key+'='+value]),'--entrypoint','node',applicationImage,'-e',code],{signal});
   await backend.run(['start',name],{signal});await backend.run(['wait',name],{signal,timeout:30000});const state=JSON.parse(await backend.run(['inspect','--format','{{json .State}}',name],{signal}));const logs=await backend.run(['logs',name],{signal,includeStderr:true,maxBuffer:1024*1024});
   if(state.Running||state.OOMKilled||state.ExitCode!==0)throw Error('Installed SDK did not satisfy owned resource protocol: '+logs.slice(-1000));
   const frames=logs.split('\n').filter(line=>line.startsWith('WORLDS_SDK_PROBE='));if(frames.length!==1)throw Error('SDK probe evidence is ambiguous');const observed=JSON.parse(frames[0].slice('WORLDS_SDK_PROBE='.length));if(observed.nonce!==nonce||JSON.stringify(observed.operations)!==JSON.stringify(operations))throw Error('SDK probe identity or operations differ');
   receipt={identity,status:'passed',operations,namespace,namespaceCleanup:'verified-delete',fidelity:'emulator-basic-crud',observedAt:new Date().toISOString()};
  }finally{await lease.close();}
  await fs.mkdir(directory,{recursive:true,mode:0o700});const temporary=file+'.'+randomUUID()+'.tmp';try{const serialized=JSON.stringify({key,receipt,digest:assuranceDigest(receipt)});if(Buffer.byteLength(serialized)<=65536){await fs.writeFile(temporary,serialized,{flag:'wx',mode:0o600});await fs.rename(temporary,file);}}finally{await fs.unlink(temporary).catch(error=>{if(error.code!=='ENOENT')throw error;});}
  probes.push({resourceId:resource.id,key,reused:false,receipt});
 }
 return {...compatibility,probes,digest:assuranceDigest({checks:compatibility.checks,probes})};
}
