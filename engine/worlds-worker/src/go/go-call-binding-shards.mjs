import {markCompilerFailure} from '@thewrkr/worlds-core/core/compiler-failure-diagnostic';
import {goBindingActualInputs, validateGoVariadicPack} from "../../../worlds-contracts/src/go-variadic-pack.mjs";
import {createGoCarrierWriterSearchFrontier} from '@thewrkr/worlds-contracts/go-carrier-writer-frontier';
import {createHash} from 'node:crypto';
import {deriveGoResultCallWrites,hasGoResultLinks,resultWriterCandidates} from '@thewrkr/worlds-worker/go/go-result-aliases';

const compare=(a,b)=>Buffer.compare(Buffer.from(a),Buffer.from(b));
const sorted=values=>[...new Set(values)].sort(compare);
export const goBindingRequestBytes=3*1024*1024;
const digest=raw=>'sha256:'+createHash('sha256').update(raw).digest('hex');
const requireValue=(value,message)=>{if(!value)throw new Error(message);};

/** The manifest is immutable compiler output. Reads never accept a path from
 * it: only a checked content digest can address an image-owned shard. */
export function inspectGoBindingIndex(facts){
  const index=facts.callBindingShards;
  const keys=(value,expected)=>value&&typeof value==='object'&&!Array.isArray(value)&&JSON.stringify(Object.keys(value).sort())===JSON.stringify([...expected].sort());
  const nonnegative=value=>Number.isSafeInteger(value)&&value>=0;
  const ordered=values=>values.every((value,i)=>i===0||compare(values[i-1],value)<0);
  const limits={maxShardBytes:262144,maxSitesPerShard:64,maxStoredBytes:16777216,maxStoredSites:16384,maxOwners:4096,maxShards:4096,maxIndexBytes:2097152};
  requireValue([3,4].includes(facts.version)&&Array.isArray(facts.symbols)&&Array.isArray(facts.calls)&&facts.sourceDigests,'Missing native Go binding source authority');
  requireValue(keys(index,['kind','version','scope','complete','truncated','omittedSites','omittedOwners','writerIndexTruncated','limits','owners','packageRootWriters'])&&index.kind==='GoCallBindingShardIndex'&&index.version===(facts.version===4?2:1)&&index.scope==='typed-formal-actual-may-alias-v1'&&index.complete===false&&Array.isArray(index.owners)&&Array.isArray(index.packageRootWriters),'Missing native Go binding shard index');
  requireValue(keys(index.limits,Object.keys(limits))&&Object.entries(limits).every(([key,value])=>index.limits[key]===value),'Go binding index uses unsupported native limits');
  // Go json.Marshal escapes these characters even inside otherwise valid
  // UTF-8 source paths. Measure the native representation, not a shorter JS one.
  const nativeJSON=JSON.stringify(index).replace(/[<>&\u2028\u2029]/gu,value=>'\\u'+value.charCodeAt(0).toString(16).padStart(4,'0'));
  requireValue(Buffer.byteLength(nativeJSON)<=limits.maxIndexBytes&&index.owners.length<=limits.maxOwners,'Go binding index exceeds its bound');
  const symbols=new Map(facts.symbols.map(item=>[item.id,item])),owners=new Map(),descriptors=new Map(),directCounts=new Map();
  requireValue(symbols.size===facts.symbols.length,'Native Go binding callable identities repeat');
  let totalDirect=0;
  for(const call of facts.calls)if(call.kind==='direct'){
    const symbol=symbols.get(call.owner);
    requireValue(symbol&&call.path===symbol.path,'Native direct call lacks its source owner');
    directCounts.set(call.owner,(directCounts.get(call.owner)??0)+1);totalDirect++;
  }
  requireValue(ordered(index.owners.map(owner=>owner.owner)),'Go binding owners are not ordered uniquely');
  let storedBytes=0,storedSites=0;
  for(const owner of index.owners){
    const symbol=symbols.get(owner.owner);
    requireValue(keys(owner,['owner','path','sourceDigest','startLine','endLine','directSites','retainedSites','omittedSites','unresolvedSites','shards',...(facts.version===4?['hasResultLinks']:[])])&&symbol&&symbol.path===owner.path&&symbol.startLine===owner.startLine&&symbol.endLine===owner.endLine&&/^sha256:[a-f0-9]{64}$/.test(owner.sourceDigest)&&facts.sourceDigests[owner.path]===owner.sourceDigest&&!owners.has(owner.owner),'Go binding owner differs from native source');
    requireValue([owner.directSites,owner.retainedSites,owner.omittedSites,owner.unresolvedSites].every(nonnegative)&&owner.directSites===directCounts.get(owner.owner)&&owner.unresolvedSites<=owner.retainedSites,'Go binding owner counters differ from native direct calls');
    requireValue(Array.isArray(owner.shards)&&owner.shards.length<=limits.maxShards&&ordered(owner.shards.map(shard=>shard.digest)),'Go binding owner has invalid shard descriptors');
    if(facts.version===4)requireValue(typeof owner.hasResultLinks==='boolean','Missing result-link owner coverage');
    owners.set(owner.owner,owner);
    let sites=0;
    for(const shard of owner.shards){
      requireValue(keys(shard,['digest','bytes','sites'])&&/^sha256:[a-f0-9]{64}$/.test(shard.digest)&&Number.isSafeInteger(shard.bytes)&&shard.bytes>0&&shard.bytes<=limits.maxShardBytes&&Number.isSafeInteger(shard.sites)&&shard.sites>0&&shard.sites<=limits.maxSitesPerShard&&!descriptors.has(shard.digest),'Invalid or duplicate Go binding shard descriptor');
      descriptors.set(shard.digest,{...shard,owner:owner.owner});storedBytes+=shard.bytes;storedSites+=shard.sites;sites+=shard.sites;
    }
    requireValue(sites===owner.retainedSites&&owner.directSites===owner.retainedSites+owner.omittedSites,'Go binding owner coverage differs from its descriptors');
  }
  requireValue(descriptors.size<=limits.maxShards&&storedBytes<=limits.maxStoredBytes&&storedSites<=limits.maxStoredSites,'Native Go binding storage bounds exceeded');
  requireValue(nonnegative(index.omittedSites)&&index.omittedSites===totalDirect-storedSites&&nonnegative(index.omittedOwners)&&index.omittedOwners===directCounts.size-owners.size,'Go binding global omissions differ from native direct calls');
  const truncated=index.omittedSites>0||index.omittedOwners>0;
  requireValue(index.truncated===truncated&&index.writerIndexTruncated===truncated,'Go binding omission flags differ from exact coverage');
  const variables=new Set((facts.directState?.variables??[]).map(item=>item.id)),buckets=new Map(),seen=new Set();let prior;
  for(const bucket of index.packageRootWriters){
    const key=JSON.stringify([bucket.variable,bucket.owner]),owner=owners.get(bucket.owner);
    requireValue(keys(bucket,['variable','owner','shards'])&&variables.has(bucket.variable)&&owner&&!seen.has(key)&&Array.isArray(bucket.shards)&&bucket.shards.length>0&&ordered(bucket.shards),'Invalid Go binding writer index bucket');
    requireValue(!prior||compare(prior.variable,bucket.variable)<0||prior.variable===bucket.variable&&compare(prior.owner,bucket.owner)<0,'Go binding writer buckets are not ordered uniquely');prior=bucket;
    seen.add(key);
    if(facts.version===4&&owner.hasResultLinks)requireValue(JSON.stringify(bucket.shards)===JSON.stringify(owner.shards.map(shard=>shard.digest)),'Result-link writer bucket omits an owner shard');
    for(const hash of bucket.shards)requireValue(descriptors.get(hash)?.owner===bucket.owner,'Go binding writer index references another owner');
    const list=buckets.get(bucket.variable)??[];list.push(bucket);buckets.set(bucket.variable,list);
  }
  return {index,owners,descriptors,buckets};
}

/** Admit one immutable index member for either inline or supplemental delivery.
 * Membership is checked against the original compiler index; this is not a
 * second binding analyzer and cannot admit a caller-supplied path or owner. */
function verifyBindingShardMember({facts,inventory,digest:memberDigest,json}){
  const descriptor=inventory.descriptors.get(memberDigest);
  requireValue(descriptor&&typeof json==='string'&&Buffer.byteLength(json)===descriptor.bytes&&digest(json)===memberDigest,'Go binding shard bytes differ from their image index');
  const shard=JSON.parse(json),owner=inventory.owners.get(descriptor.owner);
  requireValue(shard.kind==='GoCallBindingShard'&&shard.version===inventory.index.version&&shard.scope==='typed-formal-actual-may-alias-v1'&&shard.complete===false&&shard.compiler===facts.compiler&&shard.target===facts.target&&shard.owner===owner.owner&&shard.path===owner.path&&shard.sourceDigest===owner.sourceDigest&&Array.isArray(shard.sites)&&shard.sites.length===descriptor.sites,'Go binding shard identity or coverage differs');
  for(const site of shard.sites){validateGoVariadicPack(site);requireValue(site.owner===owner.owner&&site.path===owner.path,'Go binding shard contains a foreign owner');if(facts.version===4)requireValue(!hasGoResultLinks(site)||owner.hasResultLinks,'Result-link owner flag hides a loaded result use');}
  return {digest:memberDigest,json,shard};
}

export function createGoBindingShardVerifier(facts){
  const snapshot=structuredClone(facts),inventory=inspectGoBindingIndex(snapshot);
  return member=>verifyBindingShardMember({facts:snapshot,inventory,digest:member?.digest,json:member?.json});
}

/** A request-local cache is shared only between bounded selection retries.
 * It never expands into an implicit read-all fallback. */
export function createGoBindingShardReader({facts,read,signal}){
  const inventory=inspectGoBindingIndex(facts),cache=new Map(),failed=new Map(),deadline=AbortSignal.timeout(30000),readSignal=signal?AbortSignal.any([signal,deadline]):deadline;let readBytes=0;
  async function load(hashes,remaining,remainingSites){
    signal?.throwIfAborted();
    const result=new Map(),unread=new Map();let acceptedBytes=0,acceptedSites=0;
    const pending=[];let pendingBytes=0;
    for(const hash of sorted(hashes)){
      const descriptor=inventory.descriptors.get(hash);
      requireValue(descriptor,'Requested Go binding shard is not in the index');
      if(acceptedBytes+descriptor.bytes>remaining||acceptedSites+descriptor.sites>remainingSites){unread.set(hash,'budget');continue;}
      if(failed.has(hash)){unread.set(hash,failed.get(hash));continue;}
      if(!cache.has(hash)&&deadline.aborted){unread.set(hash,'budget');continue;}
      if(!cache.has(hash)&&readBytes+pendingBytes+descriptor.bytes>goBindingRequestBytes){unread.set(hash,'budget');continue;}
      acceptedBytes+=descriptor.bytes;acceptedSites+=descriptor.sites;
      if(cache.has(hash))result.set(hash,cache.get(hash));else{pending.push(descriptor);pendingBytes+=descriptor.bytes;}
    }
    for(let start=0;start<pending.length;start+=64){
      signal?.throwIfAborted();
      const batch=pending.slice(start,start+64),expected=batch.reduce((sum,item)=>sum+item.bytes,0);let raw;
      if(deadline.aborted){for(const item of batch){failed.set(item.digest,'budget');unread.set(item.digest,'budget');}continue;}
      // Charge attempted transport too: a failed batch must not renew the
      // request's byte allowance and turn missing data into unbounded reads.
      readBytes+=expected;
      try{raw=await read(batch,{signal:readSignal});}catch(error){signal?.throwIfAborted();if(!deadline.aborted&&(error?.name==='AbortError'||error?.code==='ABORT_ERR'))throw error;const reason=deadline.aborted?'budget':'read-failed';for(const item of batch){failed.set(item.digest,reason);unread.set(item.digest,reason);}continue;}
      const bytes=Buffer.from(raw,'utf8');
      requireValue(bytes.length===expected,'Go binding shard batch byte length differs');
      let offset=0;
      for(const descriptor of batch){
        const body=bytes.subarray(offset,offset+descriptor.bytes);offset+=descriptor.bytes;
        requireValue(digest(body)===descriptor.digest,'Go binding shard bytes differ from their image index');
        const value=verifyBindingShardMember({facts,inventory,digest:descriptor.digest,json:body.toString('utf8')});cache.set(descriptor.digest,value);result.set(descriptor.digest,value);
      }
    }
    return {loaded:result,unread};
  }
  return {...inventory,load,get readBytes(){return readBytes;}};
}

/** Monotone owner/variable closure. A known indexed writer survives an unread
 * shard; no call coordinate is invented to represent that uncertainty. */
export async function selectGoBindingShards(options){let condition='selection-entry';try{return await selectGoBindingShardsHeld({...options,diagnosticCondition:value=>{condition=value;}});}catch(error){try{markCompilerFailure(error,options.signal?.aborted?'selection-caller-aborted':condition);}catch{}throw error;}}
async function selectGoBindingShardsHeld({facts,initialOwners,observedCalls,effects,deriveWrites,carrierCandidates={accesses:[],unresolvedOwners:[]},reader,maxBytes=goBindingRequestBytes,signal,nativeCompilerDigest,diagnosticCondition}){
  diagnosticCondition('selection-byte-allowance');
  requireValue(Number.isSafeInteger(maxBytes)&&maxBytes>=0&&maxBytes<=goBindingRequestBytes,'Invalid Go binding request byte allowance');
  const symbols=new Set(facts.symbols.map(item=>item.id)),selected=new Set(),callsByOwner=new Map(),accesses=new Map(),writers=new Map(),aliases=new Map();
  const add=(map,key,value)=>{const list=map.get(key)??[];list.push(value);map.set(key,list);};
  for(const call of facts.calls)if(call.kind==='direct'&&symbols.has(call.target))add(callsByOwner,call.owner,call.target);
  for(const call of observedCalls)add(callsByOwner,call.owner,call.target);
  for(const access of facts.directState?.accesses??[]){add(accesses,access.owner,access);if(['write','read-write','reachable-write','address'].includes(access.mode))add(writers,access.variable,access.owner);}
  const variables=new Set((facts.directState?.variables??[]).map(variable=>variable.id));
  diagnosticCondition('selection-carrier-authority');
  for(const access of carrierCandidates.accesses){
    requireValue(symbols.has(access.owner)&&variables.has(access.variable)&&['read','reachable-write'].includes(access.mode),'Carrier writer candidate lacks selected native authority');
    add(accesses,access.owner,access);if(access.mode==='reachable-write')add(writers,access.variable,access.owner);
  }
  diagnosticCondition('selection-carrier-owner');
  for(const owner of carrierCandidates.unresolvedOwners)requireValue(symbols.has(owner),'Unresolved carrier writer lacks a native owner');
  for(const alias of facts.directState?.aliases??[]){add(aliases,alias.from,alias.to);add(aliases,alias.to,alias.from);add(writers,alias.from,alias.owner);add(writers,alias.to,alias.owner);}
  const activeVariables=new Set(),required=new Set(),loaded=new Map(),unread=new Map(),fallbacks=new Map(),loadedByOwner=new Map(),activatedShards=new Set();
  const ownerQueue=[],variableQueue=[],pendingHashes=new Set(),activeBuckets=new Map(),dirtyBuckets=new Set(),bucketsByShard=new Map();let ownerCursor=0,variableCursor=0,usedBytes=0,usedSites=0;
  const bucketKey=bucket=>JSON.stringify([bucket.owner,bucket.variable]);
  const select=owner=>{requireValue(symbols.has(owner),'Go binding candidate lacks a native callable');if(!selected.has(owner)){selected.add(owner);ownerQueue.push(owner);}};
  const activate=variable=>{if(!activeVariables.has(variable)){
    // Unknown address/call effects cannot disappear behind the old shard's
    // read-only decision. Retain possible owners without inventing write edges.
    if(activeVariables.size===0)for(const owner of carrierCandidates.unresolvedOwners)select(owner);
    activeVariables.add(variable);variableQueue.push(variable);
  }};
  const demand=hash=>{if(!required.has(hash)){required.add(hash);pendingHashes.add(hash);}};
  const activateShard=value=>{if(activatedShards.has(value.digest)||!selected.has(value.shard.owner))return;activatedShards.add(value.digest);for(const site of value.shard.sites)for(const input of goBindingActualInputs(site))for(const variable of input.packageRoots)activate(variable);};
  const dirty=hash=>{for(const key of bucketsByShard.get(hash)??[])dirtyBuckets.add(key);};
  diagnosticCondition('selection-initial-owner');
  for(const owner of initialOwners)select(owner);
  // Each owner, variable and loaded shard is expanded once. Pending buckets
  // are revisited only when one of their requested parts settles; a long
  // source call chain cannot force a whole-cone rescan on each hop.
  while(ownerCursor<ownerQueue.length||variableCursor<variableQueue.length||pendingHashes.size||dirtyBuckets.size){
  diagnosticCondition('selection-expand');
    signal?.throwIfAborted();
    while(ownerCursor<ownerQueue.length||variableCursor<variableQueue.length){
      while(ownerCursor<ownerQueue.length){
        const owner=ownerQueue[ownerCursor++];
        for(const callee of callsByOwner.get(owner)??[])select(callee);
        for(const access of accesses.get(owner)??[])if(access.mode!=='write')activate(access.variable);
        for(const shard of reader.owners.get(owner)?.shards??[])demand(shard.digest);
        for(const value of loadedByOwner.get(owner)??[])activateShard(value);
      }
      while(variableCursor<variableQueue.length){
        const variable=variableQueue[variableCursor++];
        for(const related of aliases.get(variable)??[])activate(related);
        for(const owner of writers.get(variable)??[])select(owner);
        for(const bucket of reader.buckets.get(variable)??[]){
          const key=bucketKey(bucket);activeBuckets.set(key,bucket);dirtyBuckets.add(key);
          for(const hash of bucket.shards){add(bucketsByShard,hash,key);demand(hash);}
        }
      }
      signal?.throwIfAborted();
    }
    if(pendingHashes.size){
      const hashes=[...pendingHashes].filter(hash=>!loaded.has(hash)&&!unread.has(hash));pendingHashes.clear();
      if(hashes.length){
  diagnosticCondition('selection-shard-read');
        const read=await reader.load(hashes,Math.max(0,maxBytes-usedBytes),8192-usedSites);
        const updatedOwners=new Set();
        for(const [hash,value] of read.loaded){loaded.set(hash,value);usedBytes+=Buffer.byteLength(value.json);usedSites+=value.shard.sites.length;add(loadedByOwner,value.shard.owner,value);updatedOwners.add(value.shard.owner);activateShard(value);dirty(hash);}
  diagnosticCondition('selection-result-link-parity');
        if(facts.version===4)for(const id of updatedOwners){const owner=reader.owners.get(id);if(owner.shards.every(shard=>loaded.has(shard.digest)))requireValue(owner.hasResultLinks===owner.shards.some(shard=>loaded.get(shard.digest).shard.sites.some(hasGoResultLinks)),'Native result-link flag differs from the complete loaded owner');}
        for(const [hash,reason] of read.unread){unread.set(hash,reason);dirty(hash);}
      }
    }
  diagnosticCondition('selection-writer-buckets');
    const pendingBuckets=[...dirtyBuckets];dirtyBuckets.clear();
    for(const key of pendingBuckets){
      const bucket=activeBuckets.get(key);
      if(bucket.shards.some(hash=>unread.has(hash))){select(bucket.owner);fallbacks.set(key,{owner:bucket.owner,variable:bucket.variable,shards:bucket.shards});continue;}
      if(!bucket.shards.every(hash=>loaded.has(hash)))continue;
      const sites=bucket.shards.flatMap(hash=>loaded.get(hash).shard.sites);
      if(deriveWrites({sites},effects).some(write=>write.variable===bucket.variable)||facts.version===4&&resultWriterCandidates({sites},effects).some(write=>write.owner===bucket.owner&&write.variable===bucket.variable))select(bucket.owner);
    }
  }
  const allLoaded=[...loaded].sort(([a],[b])=>compare(a,b)).map(([,value])=>value),sites=allLoaded.flatMap(value=>value.shard.sites).filter(site=>selected.has(site.owner));
  diagnosticCondition('selection-final-budget');
  requireValue(sites.length<=8192&&usedBytes<=goBindingRequestBytes,'Go binding request admission exceeded');
  const directCounts=new Map();for(const call of facts.calls)if(call.kind==='direct')directCounts.set(call.owner,(directCounts.get(call.owner)??0)+1);
  const selectedOmissions=[...selected].reduce((sum,owner)=>sum+(reader.owners.get(owner)?.omittedSites??directCounts.get(owner)??0),0)+[...unread.keys()].filter(hash=>selected.has(reader.descriptors.get(hash).owner)).reduce((sum,hash)=>sum+reader.descriptors.get(hash).sites,0);
  diagnosticCondition('selection-carrier-frontier');
  const carrierWriterFrontier=createGoCarrierWriterSearchFrontier({missingOwners:carrierCandidates.missingOwners??[],candidateOwners:carrierCandidates.unresolvedOwners,activeVariables,nativeCompilerDigest,policyDigest:carrierCandidates.policyDigest,capabilityVersion:carrierCandidates.capabilityVersion});
  const bindings={kind:'GoCallBindings',version:facts.version===4?2:1,scope:'typed-formal-actual-may-alias-v1',complete:false,truncated:selectedOmissions>0,omittedSites:selectedOmissions,sites};
  diagnosticCondition('selection-final-effects');
  return {selected,bindings,...(facts.version===4?{resultCallWrites:deriveGoResultCallWrites(bindings,effects)}:{}),allLoadedSites:allLoaded.flatMap(value=>value.shard.sites),inputCallWrites:deriveWrites(bindings,effects),bundle:{index:reader.index,...(carrierWriterFrontier?{carrierWriterFrontier}:{}),loaded:allLoaded.map(({digest,json})=>({digest,json})),required:sorted(required),unread:[...unread].sort(([a],[b])=>compare(a,b)).map(([digest,reason])=>({digest,reason})),unreadWriterCandidates:[...fallbacks].sort(([a],[b])=>compare(a,b)).map(([,value])=>value),complete:false}};
}
