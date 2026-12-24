import {assuranceDigest,canonicalAssuranceJson} from '@thewrkr/worlds-contracts/assurance-json';
import {verifyStartupPremise} from '@thewrkr/worlds-contracts/startup-premise';
import {assertGoObservationArtifactsUnchanged} from '@thewrkr/worlds-worker/go/go-source-trace';

// The actual Go coverage/trace recipe publishes this fixed runtime set. Native
// compiler/effect/initialization artifacts and shards deliberately do not enter
// the application basis: a static evidence rebuild may change those only.
export const goNativeImageBasisPaths=Object.freeze([
 '/worlds-app','/pw-covdata','/pw-coverage-client','/pw-go-version',
 '/pw-trace','/pw-trace-catalog.json','/pw-trace-decoder-sha256',
 '/pw-trace-decoder-version','/pw-trace-events',
]);
const fail=message=>{throw Error(`Go native image basis: ${message}`);};
const hash=value=>typeof value==='string'&&/^sha256:[a-f0-9]{64}$/u.test(value);
const same=(a,b)=>canonicalAssuranceJson(a)===canonicalAssuranceJson(b);
function executionConfig(value){
 if(!value||typeof value!=='object'||Array.isArray(value))fail('image configuration unavailable');
 const string=value=>typeof value==='string'&&!value.includes('\0');
 const array=value=>value===null||Array.isArray(value)&&value.every(string);
 const keys=['Entrypoint','Cmd','WorkingDir','User','Env'];
 if(keys.some(key=>Object.hasOwn(value,key)&&!(['Entrypoint','Cmd','Env'].includes(key)?array(value[key]):string(value[key]))))fail('unsupported image execution configuration');
 // Env order is preserved: duplicate keys and their effective order are not
 // silently normalized. No values are returned or printed by this module.
 // Preserve omitted OCI fields as omitted, distinct from explicit empty values.
 return Object.fromEntries(keys.filter(key=>Object.hasOwn(value,key)).map(key=>[key,value[key]]));
}
function stats(raw){
 if(typeof raw!=='string'||Buffer.byteLength(raw)>8192)fail('invalid file metadata response');
 const rows=raw.trimEnd().split('\n');if(rows.length!==goNativeImageBasisPaths.length)fail('incomplete fixed artifact metadata');
 return rows.map((line,index)=>{
  const fields=line.split('\t');
  if(fields.length!==6||!['regular file','regular empty file'].includes(fields[0])||fields.slice(1).some(v=>!/^\d+$/u.test(v)))fail('artifact is not a regular image file');
  const bytes=Number(fields[1]);if(!Number.isSafeInteger(bytes)||bytes<1)fail('empty or unsupported artifact size');
  return {path:goNativeImageBasisPaths[index],bytes,device:fields[2],inode:fields[3],mtime:fields[4],ctime:fields[5]};
 });
}
function digests(raw){
 if(typeof raw!=='string'||Buffer.byteLength(raw)>8192)fail('invalid artifact digest response');
 const rows=raw.trimEnd().split('\n');if(rows.length!==goNativeImageBasisPaths.length)fail('incomplete fixed artifact digest set');
 return rows.map((line,index)=>{
  const match=/^([a-f0-9]{64})  (\/[^\0\r\n]+)$/u.exec(line);
  if(!match||match[2]!==goNativeImageBasisPaths[index])fail('artifact digest path mismatch');
  return 'sha256:'+match[1];
 });
}

/** Host-issued fixed-tool observation of a leased, read-only static image
 * reader. Does not launch a process/container, pull an image, infer source
 * equivalence, or create a runtime observation. The caller owns session cleanup.
 * Hash tools are protected image files under the existing image-layer guard;
 * their output is not an arbitrary application-supplied digest. */
export async function readGoNativeImageBasis(options){return readBasis({...options,mode:'static'});}
export async function readGoApplicationImageBasis(options){return readBasis({...options,mode:'application'});}
async function readBasis({backend,session,signal,mode}){
 if(typeof backend?.run!=='function'||!hash(session?.receipt?.image))fail('owned image reader session required');
 const application=mode==='application';let expectedContainer;
 if(application){
  if(session.receipt.kind!=='WorldsRepositoryServiceSession'||session.receipt.name!==`pw-service-${session.id}`)fail('owned application session required');
  const premise=verifyStartupPremise(session.receipt.startupPremise,{sessionId:session.id,image:session.receipt.image,revision:session.receipt.revision,capsuleDigest:session.receipt.capsuleDigest});
  if(!premise.checks.sameConfigurationAfterReady)fail('completed startup observation required');expectedContainer=premise.containerId;
 }else{if(session?.receipt?.kind!=='GoCompilerEvidenceSession'||!hash('sha256:'+session.receipt.containerId))fail('owned static reader session required');expectedContainer=session.receipt.containerId;}
 // Bounds a stuck engine; integrity diffs may re-read a transport failure.
 const timeout=AbortSignal.timeout(120000),readSignal=signal?AbortSignal.any([signal,timeout]):timeout;
 const run=async(args,maxBuffer=8192)=>{readSignal.throwIfAborted();return backend.run(args,{signal:readSignal,maxBuffer,timeout:10000});};
 const before=await assertGoObservationArtifactsUnchanged({backend,session,signal:readSignal});
 if(before.Id!==expectedContainer||!before.State?.Running||!application&&(before.HostConfig?.ReadonlyRootfs!==true||before.HostConfig?.NetworkMode!=='none'))fail('image session isolation differs');
 const inspectImage=async()=>{
  const raw=await run(['image','inspect',session.receipt.image],262144);const values=JSON.parse(raw);
  if(!Array.isArray(values)||values.length!==1||values[0].Id!==session.receipt.image)fail('image identity differs');
  return executionConfig(values[0].Config);
 };
 const imageConfig=await inspectImage();
 // No shell interpolation, application-controlled PATH lookup or user-selected
 // file/tool is permitted. Regular-file metadata is checked on both sides of
 // hashing; protected-path mounts/diffs are checked on both sides of all reads.
 // Engine-owned inspection uses a fixed root file-owner identity so recipe
 // metadata with mode0600 can be measured. This is not an application launch
 // or a fallback: the container remains read-only, networkless and cap-less.
 const args=['exec','--user','0:0',session.receipt.name,'/usr/bin/env','-i','LC_ALL=C','PATH=/usr/bin:/bin'];
 const statArgs=[...args,'stat','-c','%F\t%s\t%d\t%i\t%Y\t%Z','--',...goNativeImageBasisPaths];
 const first=stats(await run(statArgs));if(application&&first[0].bytes>2147483648)fail('application executable exceeds measurement bound');
 const hashes=digests(await run([...args,'sha256sum','--',...goNativeImageBasisPaths]));
 const last=stats(await run(statArgs));if(!same(first,last))fail('artifact changed while hashing');
 const finalConfig=await inspectImage();if(!same(imageConfig,finalConfig))fail('image execution configuration changed');
 const after=await assertGoObservationArtifactsUnchanged({backend,session,signal:readSignal});
 if(after.Id!==before.Id||after.Image!==before.Image||!after.State?.Running||!application&&(after.HostConfig?.ReadonlyRootfs!==true||after.HostConfig?.NetworkMode!=='none'))fail('image session incarnation changed');
 if(application&&!same({config:before.Config,hostConfig:before.HostConfig,mounts:[...(before.Mounts??[])].sort((a,b)=>Buffer.compare(Buffer.from(canonicalAssuranceJson(a)),Buffer.from(canonicalAssuranceJson(b))))},{config:after.Config,hostConfig:after.HostConfig,mounts:[...(after.Mounts??[])].sort((a,b)=>Buffer.compare(Buffer.from(canonicalAssuranceJson(a)),Buffer.from(canonicalAssuranceJson(b))))}))fail('application configuration changed while measuring');
 readSignal.throwIfAborted();
 const artifacts=first.map((file,index)=>({path:file.path,bytes:file.bytes,digest:hashes[index]}));
 const app=artifacts[0];
 if(application){const trace=before.Config?.Labels?.['dev.worlds.go-trace'],coverage=before.Config?.Labels?.['dev.worlds.go-coverage'];if(!hash(trace)||!hash(coverage))fail('application instrumentation identity unavailable');return Object.freeze({path:app.path,bytes:app.bytes,digest:app.digest,observationArtifactsDigest:assuranceDigest(artifacts.slice(1)),binding:'exact-protected-image-artifact-v1',image:session.receipt.image,sessionId:session.id,containerId:before.Id,instrumentation:{trace,coverage}});}
 return Object.freeze({path:app.path,bytes:app.bytes,digest:app.digest,
  executionConfigDigest:assuranceDigest(imageConfig),observationArtifactsDigest:assuranceDigest(artifacts.slice(1)),
  binding:'exact-protected-image-artifact-v1',image:session.receipt.image});
}
