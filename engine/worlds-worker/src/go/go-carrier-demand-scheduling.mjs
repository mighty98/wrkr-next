import {goCarrierPolicyDigest} from '@thewrkr/worlds-worker/go/go-source-trace';
import {createHash} from 'node:crypto';
import {assuranceDigest} from '@thewrkr/worlds-contracts/assurance-json';
import {normalizeGoCarrierDemand} from '@thewrkr/worlds-worker/go/go-writer-demand';
import {validateGoCarrierWriterFrontier} from '@thewrkr/worlds-contracts/go-carrier-writer-frontier';
import {visitInitializationRetainedEvidence} from '@thewrkr/worlds-worker/go/go-initialization-selection-store';
const hash=value=>'sha256:'+createHash('sha256').update(value).digest('hex');
const compare=(a,b)=>Buffer.compare(Buffer.from(a),Buffer.from(b));
const exact=(v,keys)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const fail=()=>{throw Error('Carrier scheduling lacks authenticated source-bound nominations');};

export function validateGoCarrierDemandInput(value){
 if(!exact(value,['baselineNodeDigest','units'])||!/^sha256:[a-f0-9]{64}$/u.test(value.baselineNodeDigest)||!Array.isArray(value.units)||!value.units.length||value.units.length>32)fail();
 // Reuse the native request validator for exact nomination fields and bounds.
 normalizeGoCarrierDemand({revision:'0'.repeat(40),compiler:'validation',target:'.',buildDigest:'sha256:'+'0'.repeat(64),sourceInventoryDigest:'sha256:'+'0'.repeat(64),units:value.units});
 return value;
}
function basis(evidence,source,input){
 const c=evidence?.compilerCalls,d=c?.dependencyInventory;
 if(evidence?.source!==source.revision||evidence.sourcePath!==input.sourcePath||(evidence.entrypoint?.path??evidence.sourcePath)!==(input.entrypointPath??input.sourcePath)||c?.revision!==source.revision||![8,9,10].includes(c.version)||c.sourceCoordinates?.scope!=='physical-file-utf8-v1'||d?.buildIdentityScope!=='complete-original-source-build-v2'||!c.carrierFlow||!c.sourceDigests) return;
 return {revision:source.revision,compiler:c.compiler,target:d.target,buildDigest:d.buildDigest,sourceInventoryDigest:hash(JSON.stringify(Object.entries(c.sourceDigests).sort(([a],[b])=>compare(a,b))))};
}
function inventory(evidence){
 const c=evidence.compilerCalls,records=new Map(),descriptors=new Map();
 const add=(source,owner,path,fileDigest,entryId,record)=>{
  if(!path||!fileDigest)return;const key=JSON.stringify([source,owner]);
  descriptors.set(key,{source,owner,path,fileDigest,entryId});if(record)records.set(key,record);
 };
 for(const symbol of c.symbols??[])if(symbol.entryId){add('compiler',symbol.id,symbol.path,c.sourceDigests[symbol.path],symbol.entryId);add('repository-effects',symbol.id,symbol.path,c.sourceDigests[symbol.path],null);}
 for(const record of c.repositoryEffects?.functions??[])add('repository-effects',record.id,record.path,record.fileDigest,null,record);
 for(const record of c.repositoryEffects?.dependencyExtensions??[])add('repository-effects',record.id,record.path,record.fileDigest,null,record);
 for(const record of c.dependencyInventory.effects?.functions??[])add('dependency-effects',record.id,record.path,record.fileDigest,null,record);
 return {descriptors,records};
}
/** Advisory work only. Reads are scoped by the executor; the fresh C/D/R run
 * must bind original source/build and every requested outcome again. */
export async function scheduleGoCarrierDemand({source,input,retainedEvidence,signal}){
 signal?.throwIfAborted();
 if(input.carrierDemand!==undefined){
  const requested=validateGoCarrierDemandInput(input.carrierDemand);
  if(!retainedEvidence?.available||typeof retainedEvidence.readBaseline!=='function')fail();
  const prior=await retainedEvidence.readBaseline(requested.baselineNodeDigest,signal),identity=basis(prior.evidence,source,input);
  if(prior.nodeReceiptDigest!==requested.baselineNodeDigest||!identity||prior.adapterReference?.adapterEvidenceStored!==true||prior.adapterReference.adapterEvidenceDigest!==prior.sealedEvidenceDigest)fail();
  const {descriptors}=inventory(prior.evidence);
  for(const unit of requested.units)if(assuranceDigest(descriptors.get(JSON.stringify([unit.source,unit.owner]))??null)!==assuranceDigest(unit))fail();
  return {demand:normalizeGoCarrierDemand({...identity,units:requested.units}),outcome:{version:1,status:'requested',mode:'explicit',baselineNodeDigest:prior.nodeReceiptDigest,requested:requested.units.length,complete:false}};
 }
 let selected,selectedBasis,baselineNodeDigest;const candidates=new Map(),delivered=new Set();let traversed=0;
 const history=await visitInitializationRetainedEvidence({source,input,retainedEvidence,signal,visit:({evidence,nodeReceiptDigest})=>{
  const identity=basis(evidence,source,input);if(!identity||!/^sha256:[a-f0-9]{64}$/u.test(nodeReceiptDigest??''))return;
  const identityDigest=assuranceDigest(identity);
  if(selectedBasis&&selectedBasis!==identityDigest)return;
  const c=evidence.compilerCalls,{descriptors,records}=inventory(evidence);
  if(!selected){selected=evidence;selectedBasis=identityDigest;baselineNodeDigest=nodeReceiptDigest;}
  // Only actual admitted native units suppress re-analysis; they can be fetched
  // separately if inline delivery omitted them. A failed/unknown request never
  // becomes positive authority or a permanent scheduling exclusion.
  const currentPolicy=c.carrierFlow.policyDigest===goCarrierPolicyDigest;
  if(currentPolicy)for(const family of c.carrierFlow.sources??[])for(const unit of family.units??[])delivered.add(JSON.stringify([family.source,unit.owner]));
  const acquisition=evidence.carrierAcquisition;
  if(currentPolicy&&acquisition?.version===1&&assuranceDigest(Object.fromEntries(Object.entries(acquisition.request??{}).filter(([k])=>!['kind','version','units'].includes(k))))===identityDigest)
   for(const receipt of acquisition.receipts??[])for(const row of receipt.outcomes??[])if(row.status==='admitted')delivered.add(JSON.stringify([row.unit.source,row.unit.owner]));
  if(evidence!==selected)return;
  const families=new Map((c.carrierFlow.sources??[]).map(f=>[f.source,f]));
  const missingEligible=key=>{const [family,owner]=JSON.parse(key),f=families.get(family);return f&&(!currentPolicy||(f.native?.work?.exhausted===true||f.native?.omittedUnitCount>0||f.projectionOmittedUnits>0)&&!f.units.some(u=>u.owner===owner));};
  const direct=new Map();for(const call of c.calls??[])if(call.kind==='direct'){const list=direct.get(call.owner)??[];list.push(call.target);direct.set(call.owner,list);}
  // The native binding directory can identify possible package-state writers
  // outside the entrypoint call walk. They are work nominations, never proof
  // of a write or of an exhaustive search. Bind them to this compiler image
  // before giving their missing carrier units a turn in the bounded queue.
  let writerCandidates=[],missingOwnerCandidates=[];
  if(c.callBindingShards?.carrierWriterFrontier){
   const frontier=validateGoCarrierWriterFrontier(c.callBindingShards.carrierWriterFrontier);
   const owners=new Set(c.symbols.map(symbol=>symbol.id));
   if(frontier.nativeCompilerDigest!==c.inventoryDigest||frontier.policyDigest!==c.carrierFlow.policyDigest||frontier.capabilityVersion!==c.carrierFlow.version||frontier.candidateOwners.some(owner=>!owners.has(owner)))fail();
   const nativeCompiler=families.get('compiler'),present=new Set(nativeCompiler?.units.map(unit=>unit.owner)??[]),possible=new Set(frontier.candidateOwners);
   const missing=c.symbols.filter(symbol=>symbol.entryId&&!present.has(symbol.id)&&!possible.has(symbol.id)).map(symbol=>symbol.id).sort(compare);
   // A projection can omit an inline unit that was present in the native
   // artifact. Only the original directory digest can authorize this list.
   if(missing.length===frontier.missingOwnerCount&&hash(JSON.stringify(missing))===frontier.missingOwnersDigest)missingOwnerCandidates=missing;
   const pending=owner=>['repository-effects','dependency-effects','compiler'].some(source=>{
    const key=JSON.stringify([source,owner]);return descriptors.has(key)&&missingEligible(key)&&!delivered.has(key);
   });
   // Previously delivered owners move behind pending ones, so the bounded
   // walk can advance across a large frontier on subsequent observations.
   writerCandidates=[...frontier.candidateOwners].sort((a,b)=>Number(pending(b))-Number(pending(a))||compare(a,b));
  }
  const queue=[...writerCandidates,...(c.roots??[]),...(c.spawnedRoots??[]).map(r=>r.root),...missingOwnerCandidates],seen=new Set();
  for(let i=0;i<queue.length&&i<4096;i++){
   const owner=queue[i];if(seen.has(owner))continue;seen.add(owner);traversed++;
   // Prefer qualified repository refinement; C's conservative local unit does
   // not substitute for a missing callee-aware repository result.
   const keys=['repository-effects','dependency-effects','compiler'].map(f=>JSON.stringify([f,owner]));
   for(const key of keys)if(descriptors.has(key)&&missingEligible(key))candidates.set(key,descriptors.get(key));
   for(const target of direct.get(owner)??[])if(queue.length<4096)queue.push(target);
   for(const key of keys)for(const call of records.get(key)?.calls??[])if(queue.length<4096)queue.push(typeof call==='string'?call:call.function);
  }
 }});
 // Source-resident roots and their source callees are one progress lane. Do
 // not spend the same batch on unrelated imported budget sinks while that
 // lane is still missing. Imported qualified targets remain pending next.
 const pending=[...candidates].filter(([key])=>!delivered.has(key));
 const repositoryOwners=new Set((selected?.compilerCalls.symbols??[]).map(s=>s.id));
 const resident=pending.filter(([,u])=>repositoryOwners.has(u.owner));
 const observedRoots=new Set(selected?.compilerCalls.roots??[]);
 const callees=resident.filter(([,u])=>!observedRoots.has(u.owner));
 const units=(callees.length?callees:resident.length?resident:pending).slice(0,32).map(([,unit])=>unit);
 const incompatibleHistory=!selected&&history.status==='loaded';
 return {demand:units.length?normalizeGoCarrierDemand({...basis(selected,source,input),units}):undefined,outcome:{version:1,status:units.length?'requested':incompatibleHistory?'unavailable':'discovery',mode:'retained',...(incompatibleHistory?{reason:'no-compatible-source-build-baseline'}:{}),...(baselineNodeDigest?{baselineNodeDigest}:{}),requested:units.length,remainingCandidates:[...candidates.keys()].filter(k=>!delivered.has(k)).length-units.length,traversed,history,complete:false}};
}
