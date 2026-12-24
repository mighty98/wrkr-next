import {createHash} from 'node:crypto';
import {assuranceDigest} from '@thewrkr/worlds-contracts/assurance-json';
import {validateBrowserSession} from '@thewrkr/worlds-contracts/browser-session';
const sha=value=>createHash('sha256').update(value).digest('hex');
const refuse=()=>{throw Error('Browser actor handoff does not match its approved, live source-bound request');};
const scope=source=>[source.tenantId,source.repositoryId,source.revision,source.sourceAccessRef,source.grantGeneration];
const key=(source,input)=>JSON.stringify([...scope(source),input.requestId,input.nodeId]);
/** Secrets live only in the current proof host process. Terminal/expired entries
 * retain no payload, so consumed authority cannot be replaced or replayed. */
export function createBrowserActorHandoff(){
 const entries=new Map();let bytes=0;
 const forget=entry=>{if(entry.stateJson!==null){bytes-=Buffer.byteLength(entry.stateJson);entry.stateJson=null;}};
 const sweep=()=>{for(const [id,entry] of entries)if(entry.expiresAt<=Date.now()){forget(entry);clearTimeout(entry.timer);entries.delete(id);}};
 return {
 stage(source,input){
  sweep();const expiresAt=Date.parse(input.executionDeadline);
  if(input.grantGeneration!==source.grantGeneration||input.fundingMode!=='dedicated-host'||!Number.isFinite(expiresAt)||expiresAt<=Date.now()||expiresAt>Date.now()+30*60*1000||!(/^[a-f0-9-]{36}$/u.test(input.hostBoot??''))||typeof input.stateJson!=='string'||Buffer.byteLength(input.stateJson)>1024*1024||!input.actorProfile||!input.environment||input.environment.revision!==source.revision||typeof input.requestId!=='string'||!input.requestId||typeof input.nodeId!=='string'||!input.nodeId||!/^sha256:[a-f0-9]{64}$/u.test(input.intentDigest??''))refuse();
  if(Object.keys(input.actorProfile).sort().join(',')!=='actorId,stateDigest'||Object.keys(input.environment).sort().join(',')!=='baseUrl,environmentId,environmentVersion,revision'||!Number.isSafeInteger(input.environment.environmentVersion)||input.environment.environmentVersion<1||typeof input.environment.baseUrl!=='string'||input.environment.baseUrl.length>2048)refuse();
  const origin=input.environment.baseUrl;try{if(typeof origin!=='string'||new URL(origin).origin!==origin||!/^https?:/u.test(origin))refuse();}catch{refuse();}if(sha(input.stateJson)!==input.actorProfile.stateDigest)refuse();
  for(const id of [input.actorProfile.actorId,input.requestId,input.nodeId,input.environment.environmentId])if(typeof id!=='string'||!(/^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,255}$/u.test(id)))refuse();
  try{validateBrowserSession(JSON.parse(input.stateJson),origin);}catch{refuse();}
  const binding={requestId:input.requestId,nodeId:input.nodeId,intentDigest:input.intentDigest,actorId:input.actorProfile.actorId,stateDigest:input.actorProfile.stateDigest,origin,environment:input.environment,hostBoot:input.hostBoot,expiresAt,sourceAccessRef:source.sourceAccessRef,grantGeneration:source.grantGeneration};
  const id=key(source,input),digest=assuranceDigest(binding),prior=entries.get(id);
  if(prior){if(prior.digest!==digest||prior.status!=='staged')refuse();return {revision:source.revision,status:'staged',...binding};}
  // At most sixteen existing 1 MiB session contracts can be pending per host.
  if(entries.size>=16||bytes+Buffer.byteLength(input.stateJson)>16*1024*1024)throw Error('Browser actor handoff capacity is occupied');
  const entry={digest,binding,expiresAt,status:'staged',stateJson:input.stateJson,timer:null};bytes+=Buffer.byteLength(input.stateJson);entry.timer=setTimeout(()=>{forget(entry);entry.status='expired';},Math.max(1,expiresAt-Date.now()));entry.timer.unref?.();entries.set(id,entry);
  return {revision:source.revision,status:'staged',...binding};
 },
 consume(source,input,execution,nodeId){
  sweep();const entry=entries.get(key(source,{requestId:execution.requestId,nodeId}));
  if(!entry||entry.status!=='staged'||entry.stateJson===null||entry.binding.intentDigest!==execution.intentDigest||entry.binding.stateDigest!==input.actorProfile?.stateDigest||entry.binding.actorId!==input.actorProfile?.actorId||assuranceDigest(entry.binding.environment)!==assuranceDigest(input.environment)||entry.expiresAt!==Date.parse(execution.executionDeadline)||execution.fundingMode!=='dedicated-host'||execution.hostBoot!==entry.binding.hostBoot)refuse();
  let state;try{state=validateBrowserSession(JSON.parse(entry.stateJson),entry.binding.origin);}catch{refuse();}
  entry.status='consumed';forget(entry);return {state,binding:{...entry.binding,consumedAt:Date.now()}};
 },
 revoke(source,input){sweep();const entry=entries.get(key(source,input));if(entry){forget(entry);entry.status='revoked';}return {revision:source.revision,requestId:input.requestId,nodeId:input.nodeId,status:'revoked'};}
 };
}
