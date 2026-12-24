import {createHash} from 'node:crypto';
import {assuranceDigest} from '@thewrkr/worlds-contracts/assurance-json';
import {inspectGoBindingIndex,createGoBindingShardVerifier,goBindingRequestBytes} from '@thewrkr/worlds-worker/go/go-call-binding-shards';

const hash=raw=>'sha256:'+createHash('sha256').update(raw).digest('hex');
const compare=(a,b)=>Buffer.compare(Buffer.from(a),Buffer.from(b));
const fail=()=>{throw Error('Go writer delivery demand lacks exact native membership');};
const limits=Object.freeze({maxOwners:32,maxShards:64,maxBytes:goBindingRequestBytes,maxSites:8192});

/** A request-local scheduling view, not writer or absence authority. Retained
 * members must pass the original byte/index verifier before affecting progress.
 * No bare digest, cursor, omitted audit or native failure suppresses work. */
export function createGoWriterDeliveryPlanner({compilerRaw,compilerFactsDigest,baseline,priorityOwners=[]}){
  if(typeof compilerRaw!=='string'||Buffer.byteLength(compilerRaw)>16*1024*1024||hash(compilerRaw)!==compilerFactsDigest||baseline?.inventoryDigest!==compilerFactsDigest)fail();
  const facts=JSON.parse(compilerRaw),inventory=inspectGoBindingIndex(facts),verify=createGoBindingShardVerifier(facts);
  if(facts.compiler!==baseline.compiler||facts.sourceCoordinates?.scope!=='physical-file-utf8-v1'||
    assuranceDigest(inventory.index)!==assuranceDigest(baseline.callBindingShards?.index)||
    !Array.isArray(priorityOwners)||priorityOwners.length>4096||new Set(priorityOwners).size!==priorityOwners.length)fail();
  const symbols=new Map(facts.symbols.map(symbol=>[symbol.id,symbol]));
  if(priorityOwners.some(owner=>!symbols.has(owner)))fail();
  const priority=new Set(priorityOwners),admitted=new Set();
  const orderedOwners=[...inventory.owners.values()].sort((a,b)=>Number(priority.has(b.owner))-Number(priority.has(a.owner))||compare(a.owner,b.owner));
  const scope=Object.freeze({compilerFactsDigest,indexDigest:assuranceDigest(inventory.index),compiler:facts.compiler,target:facts.target});
  const observe=member=>{
    const value=verify(member);
    // Verification precedes deduplication, so a tampered repeated object does
    // not inherit the authority of a previously admitted digest.
    admitted.add(value.digest);
    return {digest:value.digest,owner:value.shard.owner};
  };
  for(const member of baseline.callBindingShards.loaded??[])observe(member);
  function next(){
    const owners=[],shards=[];let bytes=0,sites=0,remainingShards=0,remainingBytes=0;
    for(const owner of orderedOwners){
      const missing=owner.shards.filter(shard=>!admitted.has(shard.digest));
      remainingShards+=missing.length;remainingBytes+=missing.reduce((n,s)=>n+s.bytes,0);
      if(!missing.length||owners.length===limits.maxOwners)continue;
      const selected=[];
      for(const shard of missing){
        if(shards.length===limits.maxShards||bytes+shard.bytes>limits.maxBytes||sites+shard.sites>limits.maxSites)continue;
        selected.push(shard.digest);shards.push({...shard,owner:owner.owner});bytes+=shard.bytes;sites+=shard.sites;
      }
      if(selected.length)owners.push({owner:owner.owner,path:owner.path,fileDigest:owner.sourceDigest,entryId:symbols.get(owner.owner)?.entryId??null,shards:selected});
    }
    const request={kind:'GoWriterDeliveryDemand',version:1,scope,owners};
    return {request:{...request,digest:assuranceDigest(request)},limits,shards,bytes,sites,
      progress:{verifiedStoredShards:admitted.size,remainingStoredShards:remainingShards,remainingStoredBytes:remainingBytes,
        selectedShards:shards.length,nativeOmittedOwners:inventory.index.omittedOwners,nativeOmittedSites:inventory.index.omittedSites,
        storedShardDeliveryComplete:remainingShards===0,writerSearchComplete:false}};
  }
  return Object.freeze({observe,next,scope});
}

/** Source/body work nominations only. Exact raw bytes are supplied to the
 * evidence-only native stage and hashed again there; no claim is reused. */
export function normalizeGoCarrierDemand(value){
  const exact=(v,keys)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
  const digest=v=>typeof v==='string'&&/^sha256:[a-f0-9]{64}$/.test(v);
  const text=v=>typeof v==='string'&&v.length>0&&Buffer.byteLength(v)<=2048&&!/[\0\r\n]/u.test(v);
  if(!exact(value,['revision','compiler','target','buildDigest','sourceInventoryDigest','units'])||!(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u).test(value.revision)||!text(value.compiler)||!text(value.target)||!digest(value.buildDigest)||!digest(value.sourceInventoryDigest)||!Array.isArray(value.units)||value.units.length<1||value.units.length>32)fail();
  const seen=new Set(),units=value.units.map(unit=>{
    if(!exact(unit,['source','owner','path','fileDigest','entryId'])||!['compiler','dependency-effects','repository-effects'].includes(unit.source)||!text(unit.owner)||!unit.owner.includes('#')||!text(unit.path)||unit.path.startsWith('/')||/[\\]/u.test(unit.path)||unit.path.split('/').some(p=>!p||p==='.'||p==='..')||!digest(unit.fileDigest)||(unit.source==='compiler'?!(/^[a-f0-9]{64}$/u).test(unit.entryId):unit.entryId!==null))fail();
    const name=JSON.stringify([unit.source,unit.owner]);if(seen.has(name))fail();seen.add(name);return {...unit};
  }).sort((a,b)=>compare(JSON.stringify([a.source,a.owner]),JSON.stringify([b.source,b.owner])));
  const request={kind:'GoCarrierDemand',version:1,revision:value.revision,compiler:value.compiler,target:value.target,buildDigest:value.buildDigest,sourceInventoryDigest:value.sourceInventoryDigest,units};
  const raw=JSON.stringify(request);if(Buffer.byteLength(raw)>262144)fail();
  return Object.freeze({request,raw,digest:hash(raw)});
}

/** Checks host intent against the actual C/D/R acquisition. The receipt is
 * scheduling metadata only; the ordinary carrier/source verifiers still admit
 * every returned unit. No historical policy or result is reused as authority. */
export function assertGoCarrierDemandBinding(normalized,{facts,dependency,repository,imageLabel}){
  const receipts=[facts?.carrierDemand,dependency?.effects?.carrierDemand,repository?.carrierDemand];
  if(normalized===undefined){if(imageLabel!==undefined||receipts.some(v=>v!==undefined))fail();return;}
  const request=normalized?.request;
  if(!request||request.kind!=='GoCarrierDemand'||request.version!==1)fail();
  const {kind,version,...input}=request,current=normalizeGoCarrierDemand(input);
  if(current.raw!==normalized.raw||current.digest!==normalized.digest||imageLabel!==current.digest||
    facts?.compiler!==request.compiler||facts?.target!==request.target||dependency?.compiler!==request.compiler||dependency?.target!==request.target||dependency?.buildIdentityScope!=='complete-original-source-build-v2'||dependency?.buildDigest!==request.buildDigest||
    hash(JSON.stringify(Object.entries(facts.sourceDigests??{}).sort(([a],[b])=>compare(a,b))))!==request.sourceInventoryDigest)fail();
  const exact=(v,keys)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
  const scope={revision:request.revision,compiler:request.compiler,target:request.target,buildDigest:request.buildDigest,sourceInventoryDigest:request.sourceInventoryDigest};
  const families=['compiler','dependency-effects','repository-effects'],capabilities=[facts.carrierFlow,dependency.effects.carrierFlow,repository.carrierFlow];
  for(let i=0;i<families.length;i++){
    const receipt=receipts[i],source=families[i],expected=request.units.filter(u=>u.source===source),cap=capabilities[i];
    if(!exact(receipt,['kind','version','digest','source','scope','requested','unrequestedCount','outcomes','omittedOutcomeCount'])||receipt.kind!=='GoCarrierDemandReceipt'||receipt.version!==1||receipt.digest!==current.digest||receipt.source!==source||assuranceDigest(receipt.scope)!==assuranceDigest(scope)||receipt.requested!==expected.length||!Number.isSafeInteger(receipt.unrequestedCount)||receipt.unrequestedCount<0||receipt.omittedOutcomeCount!==0||!Array.isArray(receipt.outcomes)||receipt.outcomes.length!==expected.length)fail();
    const units=new Map((cap?.units??[]).map(u=>[u.owner,u]));
    for(let j=0;j<expected.length;j++){
      const outcome=receipt.outcomes[j],unit=expected[j],actual=units.get(unit.owner);
      if(!exact(outcome,['unit','status','reason'])||assuranceDigest(outcome.unit)!==assuranceDigest(unit)||!['admitted','prerequisite-unavailable','analyzed-unsupported','budget-unattempted','budget-incomplete','native-delivery-omitted'].includes(outcome.status)||
        (outcome.status==='admitted'?(outcome.reason!==null||!actual||actual.path!==unit.path||actual.fileDigest!==unit.fileDigest||actual.entryId!==unit.entryId):(typeof outcome.reason!=='string'||!/^carrier-[a-z0-9-]{1,100}$/u.test(outcome.reason)||actual!==undefined)))fail();
    }
  }
  return current;
}
