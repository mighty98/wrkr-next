import {privateMode} from '@thewrkr/worlds-core/core/host-platform';
import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {assuranceDigest as digest} from '@thewrkr/worlds-contracts/assurance-json';

// Metadata only. Proof objects remain in the executor's immutable evidence
// store, and are never removed to satisfy these scheduling-cache limits.
export const initializationSelectionLimits=Object.freeze({maxUnits:4096,maxExaminedRecords:8,maxLineageBytes:2097152,maxIndexBytes:33554432,maxDatabaseBytes:33554432,maxJournalBytes:33685504});
const hash=value=>typeof value==='string'&&/^sha256:[a-f0-9]{64}$/.test(value);
const plain=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const compare=(a,b)=>Buffer.compare(Buffer.from(a),Buffer.from(b));
const unitKey=value=>JSON.stringify([value.package,value.initializer]);
const exact=(value,keys)=>plain(value)&&Object.keys(value).length===keys.length&&keys.every(key=>Object.hasOwn(value,key));
const fail=(reason)=>Object.assign(Error('Initialization scheduling is unavailable'),{code:'INITIALIZATION_SELECTION_UNAVAILABLE',reason});
const boundedUnits=units=>{if(!Array.isArray(units)||units.length>4096)throw fail('unit-bound');const seen=new Set();for(const unit of units){if(!exact(unit,['package','initializer','bodyDigest'])||typeof unit.package!=='string'||!unit.package||unit.package.length>4096||typeof unit.initializer!=='string'||!unit.initializer||unit.initializer.length>4096||!hash(unit.bodyDigest)||seen.has(unitKey(unit)))throw fail('invalid-units');seen.add(unitKey(unit));}return units;};
export function initializationLineageScope(source,input){
  const entrypointPath=input?.entrypointPath??input?.sourcePath;
  if(![source?.tenantId,source?.repositoryId,source?.sourceAccessRef,input?.sourcePath,entrypointPath].every(value=>typeof value==='string'&&value.length>0&&value.length<=4096))throw fail('scope-unavailable');
  // Revision and image belong to immutable records, not this lineage key.
  if(source.grantGeneration!==undefined&&(!Number.isSafeInteger(source.grantGeneration)||source.grantGeneration<1))throw fail('scope-unavailable');
  return {tenantId:source.tenantId,repositoryId:source.repositoryId,sourceAccessRef:source.sourceAccessRef,...(source.grantGeneration===undefined?{}:{grantGeneration:source.grantGeneration}),sourcePath:input.sourcePath,entrypointPath};
}
export function initializationSelectionMetadata(evidence,scope){
  const compiler=evidence?.compilerCalls,inventory=compiler?.initializationInventory?.inventory,cap=inventory?.calleeEffects;
  if(![8,9,10].includes(compiler?.version)||compiler.sourceCoordinates?.scope!=='physical-file-utf8-v1'||inventory?.version!==4||![1,2,3].includes(cap?.version)||compiler.sourcePath!==scope.sourcePath||evidence.sourcePath!==scope.sourcePath||evidence.source!==compiler.revision||!hash(compiler.inventoryDigest)||!hash(compiler.dependencyInventory?.buildDigest)||!hash(compiler.initializationInventory?.inventoryDigest))throw fail('incompatible-authority');
  const units=boundedUnits(cap.refinements.map(({package:pkg,initializer,bodyDigest})=>({package:pkg,initializer,bodyDigest}))).sort((a,b)=>compare(unitKey(a),unitKey(b)));
  const identity={revision:compiler.revision,image:compiler.image,compilerFactsDigest:compiler.inventoryDigest,buildDigest:compiler.dependencyInventory.buildDigest,initializationInventoryDigest:compiler.initializationInventory.inventoryDigest,sourceInventoryDigest:evidence.sourceTrace?.sourceInventoryDigest,sourceCoordinates:compiler.sourceCoordinates,policyDigest:inventory.policyDigest,adapterDigest:inventory.adapterDigest};
  if(!hash(identity.sourceInventoryDigest)||!hash(identity.image)||!hash(identity.policyDigest)||!hash(identity.adapterDigest))throw fail('identity-unavailable');
  return {kind:'GoInitializationSelection',version:1,scope,identity,units};
}
function validIndex(value,key,lineageKind='GoInitializationSelectionLineage'){
  if(!exact(value,['kind','version','scopeDigest','records'])||value.kind!==lineageKind||value.version!==1||value.scopeDigest!==key||!Array.isArray(value.records))throw fail('index-invalid');
  const receipts=new Set();let descriptorCount=0;for(const row of value.records){const keys=row.state==='pending'?['recordDigest','identityDigest','unitDigests','state','preparedReceipt']:row.state==='retained'?['recordDigest','identityDigest','unitDigests','state']:['recordDigest','identityDigest','unitDigests'];if(!exact(row,keys)||!hash(row.recordDigest)||!hash(row.identityDigest)||receipts.has(row.recordDigest)||!Array.isArray(row.unitDigests)||new Set(row.unitDigests).size!==row.unitDigests.length||row.unitDigests.some(id=>!hash(id)))throw fail('index-invalid');if(row.state==='pending'&&digest(row.preparedReceipt)!==row.recordDigest)throw fail('pending-digest-mismatch');receipts.add(row.recordDigest);descriptorCount+=row.unitDigests.length;}
  if(descriptorCount>4096)throw fail('unit-bound');return value;
}
export class GoEvidenceSelectionStore{
  constructor(directory,{file='go-initialization-selection.sqlite',lineageKind='GoInitializationSelectionLineage',validateUnits=boundedUnits}={}){
    if(typeof directory!=='string'||!path.isAbsolute(directory))throw fail('store-unavailable');
    const root=fs.lstatSync(directory);if(!root.isDirectory()||root.isSymbolicLink())throw fail('store-invalid');this.directory=directory;this.root={dev:root.dev,ino:root.ino};if(!/^[a-z][a-z0-9-]{0,80}\.sqlite$/u.test(file)||typeof lineageKind!=='string'||!/^Go[A-Za-z]{1,80}$/u.test(lineageKind)||typeof validateUnits!=='function')throw fail('store-configuration-invalid');this.file=path.join(directory,file);this.lineageKind=lineageKind;this.validateUnits=validateUnits;
  }
  open(){
    const root=fs.lstatSync(this.directory);if(!root.isDirectory()||root.isSymbolicLink()||root.dev!==this.root.dev||root.ino!==this.root.ino)throw fail('store-replaced');
    try{const fd=fs.openSync(this.file,'wx',0o600);fs.closeSync(fd);}catch(error){if(error.code!=='EEXIST')throw error;}
    const stat=fs.lstatSync(this.file);if(!stat.isFile()||stat.isSymbolicLink()||!privateMode(stat)||stat.size>33554432)throw fail('store-invalid');
    for(const suffix of ['-journal','-wal','-shm']){try{const item=fs.lstatSync(this.file+suffix);if(!item.isFile()||item.isSymbolicLink()||suffix!=='-journal'||item.size>33685504)throw fail('store-journal-invalid');}catch(error){if(error.code!=='ENOENT')throw error;}}
    const db=new DatabaseSync(path.toNamespacedPath(path.resolve(this.file)));try{db.exec('PRAGMA busy_timeout=0; PRAGMA page_size=4096; PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA cache_size=-65536; PRAGMA cache_spill=OFF; PRAGMA journal_size_limit=0; PRAGMA max_page_count=8192');if(db.prepare('PRAGMA page_size').get().page_size!==4096||db.prepare('PRAGMA max_page_count').get().max_page_count!==8192||db.prepare('PRAGMA journal_mode').get().journal_mode!=='delete'||db.prepare('PRAGMA page_count').get().page_count>8192)throw fail('store-policy-invalid');db.exec('CREATE TABLE IF NOT EXISTS lineages (scope TEXT PRIMARY KEY, body TEXT NOT NULL, bytes INTEGER NOT NULL)');return db;}catch(error){db.close();throw error;}
  }
  read(scope){const key=digest(scope),db=this.open();try{const size=db.prepare('SELECT length(CAST(body AS BLOB)) AS size,bytes FROM lineages WHERE scope=?').get(key);if(!size)return{kind:this.lineageKind,version:1,scopeDigest:key,records:[]};if(size.size>2097152||size.size!==size.bytes)throw fail('index-bound');const row=db.prepare('SELECT body FROM lineages WHERE scope=? AND length(CAST(body AS BLOB))<=2097152').get(key);if(!row)throw fail('index-bound');return validIndex(JSON.parse(row.body),key,this.lineageKind);}finally{db.close();}}
  reserve(scope,selection,preparedReceipt,signal){
    signal?.throwIfAborted();const units=this.validateUnits(selection.units),row={recordDigest:digest(preparedReceipt),identityDigest:digest({identity:selection.identity,units}),unitDigests:units.map(digest).sort(compare),state:'pending',preparedReceipt},key=digest(scope),db=this.open();let active=false;
    try{db.exec('BEGIN IMMEDIATE');active=true;const size=db.prepare('SELECT length(CAST(body AS BLOB)) AS size,bytes FROM lineages WHERE scope=?').get(key);if(size&&(size.size>2097152||size.size!==size.bytes))throw fail('index-bound');const existing=size?db.prepare('SELECT body,bytes FROM lineages WHERE scope=? AND length(CAST(body AS BLOB))<=2097152').get(key):null;const index=existing?validIndex(JSON.parse(existing.body),key,this.lineageKind):{kind:this.lineageKind,version:1,scopeDigest:key,records:[]};
      const prior=index.records.find(item=>item.identityDigest===row.identityDigest);if(prior){db.exec('ROLLBACK');active=false;return{status:prior.state==='pending'?'pending':'already-retained',recordCount:index.records.length,row:prior};}
      const next=validIndex({...index,records:[row,...index.records]},key,this.lineageKind),body=JSON.stringify(next),bytes=Buffer.byteLength(body),total=Number(db.prepare('SELECT COALESCE(SUM(length(CAST(body AS BLOB))),0) AS total FROM lineages').get().total);
      if(bytes>2097152||total-(existing?.bytes??0)+bytes>33554432)throw fail('metadata-capacity');
      db.prepare('INSERT INTO lineages(scope,body,bytes) VALUES(?,?,?) ON CONFLICT(scope) DO UPDATE SET body=excluded.body,bytes=excluded.bytes').run(key,body,bytes);db.exec('COMMIT');active=false;return{status:'pending',recordCount:next.records.length,row};
    }finally{if(active)db.exec('ROLLBACK');db.close();}
  }
  promote(scope,recordDigest){
    const key=digest(scope),db=this.open();let active=false;
    try{db.exec('BEGIN IMMEDIATE');active=true;const size=db.prepare('SELECT length(CAST(body AS BLOB)) AS size,bytes FROM lineages WHERE scope=?').get(key);if(!size||size.size>2097152||size.size!==size.bytes)throw fail('index-bound');const index=validIndex(JSON.parse(db.prepare('SELECT body FROM lineages WHERE scope=? AND length(CAST(body AS BLOB))<=2097152').get(key).body),key,this.lineageKind),row=index.records.find(item=>item.recordDigest===recordDigest);if(!row)throw fail('pending-missing');row.state='retained';delete row.preparedReceipt;const body=JSON.stringify(index);db.prepare('UPDATE lineages SET body=?,bytes=? WHERE scope=?').run(body,Buffer.byteLength(body),key);db.exec('COMMIT');active=false;return{status:'retained',recordCount:index.records.length};}finally{if(active)db.exec('ROLLBACK');db.close();}
  }

}
export {GoEvidenceSelectionStore as GoInitializationSelectionStore};
const GoInitializationSelectionStore=GoEvidenceSelectionStore;
// Select at most eight records, prioritizing uncovered positive descriptor hints,
// then stream those records newest-admitted first, one envelope at a time.
// Consumers retain only bounded
// advisory descriptors; this never hydrates a lineage of proof payloads.
export async function visitInitializationRetainedEvidence({source,input,retainedEvidence,signal,visit}){
  const unavailable=reason=>({status:'unavailable',reason,examinedRecords:0,unexaminedRecords:0,failedRecords:0});
  if(!retainedEvidence?.available)return unavailable('evidence-reader-unavailable');
  if(typeof visit!=='function')throw TypeError('Initialization evidence visitor is required');
  const callerSignal=signal;signal=AbortSignal.any([AbortSignal.timeout(120000),...(signal?[signal]:[])]);
  try{
    const scope=initializationLineageScope(source,input),store=new GoInitializationSelectionStore(source.cacheDirectory),index=store.read(scope);let examined=0,failed=0;
    // Index digests only prioritize reads. Coverage is credited exclusively after
    // authenticated receipt/payload rederivation, never from mutable hints.
    const indexed=new Set(index.records.flatMap(row=>row.unitDigests)),hinted=new Set(),covered=new Set(),remaining=index.records.map((row,position)=>({row,position})),selected=[];
    while(remaining.length&&selected.length<initializationSelectionLimits.maxExaminedRecords){
      const candidate=selected.length?remaining.findIndex(({row})=>row.unitDigests.some(id=>!hinted.has(id))):0;
      const [item]=remaining.splice(candidate<0?0:candidate,1);selected.push(item);for(const id of item.row.unitDigests)hinted.add(id);
    }
    selected.sort((a,b)=>a.position-b.position);
    for(const {row} of selected){
      signal.throwIfAborted();examined++;
      try{const retained=row.state==='pending'?await retainedEvidence.readPrepared(row.preparedReceipt,signal):await retainedEvidence.load(row.recordDigest,signal),metadata=retained.selection;
        if(metadata.kind!=='GoInitializationSelection'||metadata.version!==1||digest(metadata.scope)!==digest(scope))throw fail('scope-mismatch');const derived=initializationSelectionMetadata(retained.evidence,scope);
        if(digest(derived)!==digest(metadata)||digest({identity:metadata.identity,units:metadata.units})!==row.identityDigest||JSON.stringify(metadata.units.map(digest).sort(compare))!==JSON.stringify(row.unitDigests))throw fail('receipt-mismatch');
        if(row.state==='pending'){const sealed=await retainedEvidence.publishPrepared(row.preparedReceipt,signal);if(sealed!==row.recordDigest)throw fail('pending-digest-mismatch');store.promote(scope,sealed);}
        signal.throwIfAborted();await visit({evidence:retained.evidence,selection:metadata,recordDigest:row.recordDigest,nodeReceiptDigest:retained.nodeReceiptDigest},signal);signal.throwIfAborted();for(const unit of metadata.units)covered.add(digest(unit));
      }catch(error){if(signal.aborted)throw error;failed++;}
    }
    const unexaminedPriorUnitCount=[...indexed].filter(id=>!covered.has(id)).length;
    return {status:failed||index.records.length>examined?'partial':index.records.length?'loaded':'missing',examinedRecords:examined,unexaminedRecords:index.records.length-examined,failedRecords:failed,priorCoverageComplete:unexaminedPriorUnitCount===0,unexaminedPriorUnitCount};
  }catch(error){if(callerSignal?.aborted)throw error;return unavailable(signal.aborted?'deadline':error.reason??'storage-unavailable');}
}
/** Stream only host-committed scheduling metadata from sealed nodes. These
 * reads do not hydrate adapter payloads and do not install proof authority. */
export async function visitInitializationStartupAttempts({source,input,retainedEvidence,signal,visit}){
  if(typeof retainedEvidence?.loadStartupAttempts!=='function')return {status:'unavailable',reason:'startup-metadata-reader-unavailable',examinedRecords:0};
  if(typeof visit!=='function')throw TypeError('Startup metadata visitor is required');
  const callerSignal=signal;signal=AbortSignal.any([AbortSignal.timeout(120000),...(signal?[signal]:[])]);
  let examinedRecords=0,descriptors=0,metadataBytes=0;
  try{
    const scope=initializationLineageScope(source,input),index=new GoInitializationSelectionStore(source.cacheDirectory).read(scope);
    if(index.records.length>4096)throw fail('startup-record-bound');
    for(const row of index.records){
      signal.throwIfAborted();if(row.state==='pending')throw fail('startup-pending-unresolved');
      const retained=await retainedEvidence.loadStartupAttempts(row.recordDigest,signal);examinedRecords++;
      if(digest(retained.selection?.scope)!==digest(scope))throw fail('startup-scope-mismatch');
      if(retained.startupAttempts!==null){
        descriptors+=retained.startupAttempts.attempts.length+retained.startupAttempts.unboundRequestedPackages.length;
        metadataBytes+=Buffer.byteLength(JSON.stringify(retained.startupAttempts));
        if(descriptors>4096||metadataBytes>2097152)throw fail('startup-metadata-bound');
        await visit(retained,signal);
      }
    }
    return {status:index.records.length?'loaded':'missing',examinedRecords,descriptors,metadataBytes};
  }catch(error){if(callerSignal?.aborted)throw error;return {status:'unavailable',reason:signal.aborted?'deadline':error.reason??'startup-metadata-unavailable',examinedRecords,descriptors,metadataBytes};}
}
export async function loadInitializationPriorSelection({source,input,retainedEvidence,currentUnits=[],capabilityVersion=2,signal}){
  if(![2,3].includes(capabilityVersion))return {units:[],outcome:{status:'unavailable',reason:'legacy-capability',examinedRecords:0,unexaminedRecords:0,selectedUnits:0}};
  const current=new Map(boundedUnits(currentUnits).map(unit=>[unitKey(unit),unit])),units=new Map();let conflicts=0,omitted=0;
  const outcome=await visitInitializationRetainedEvidence({source,input,retainedEvidence,signal,visit:({selection:metadata})=>{
    for(const unit of metadata.units){const key=unitKey(unit),old=units.get(key);if(old){if(old.bodyDigest!==unit.bodyDigest){conflicts++;if(current.get(key)?.bodyDigest===unit.bodyDigest)units.set(key,unit);}continue;}if(units.size===4096){omitted++;continue;}units.set(key,unit);}
  }});
  // A failed aggregate read must not expose a partially authenticated result as
  // a successful load; ordinary execution still proceeds without these hints.
  if(outcome.status==='unavailable')units.clear();
  return {units:[...units.values()].sort((a,b)=>compare(unitKey(a),unitKey(b))),outcome:{...outcome,...(omitted&&outcome.status!=='unavailable'?{status:'partial'}:{}),conflictingUnits:conflicts,omittedUnits:omitted,selectedUnits:units.size}};
}
export async function retainEvidenceSelection({prepareSelection,evidenceRetained,signal}){
  if(!evidenceRetained?.available)return {status:'unavailable',reason:'evidence-reader-unavailable'};
  signal=AbortSignal.any([AbortSignal.timeout(120000),...(signal?[signal]:[])]);let recordDigest;
  try{signal.throwIfAborted();const evidence=await evidenceRetained.read(signal),{scope,selection,store,derive}=prepareSelection(evidence);
    // Pending bytes are durable and quota-charged BEFORE immutable publication.
    // A retry recovers the original prepared digest, never another node receipt.
    const reserved=store.reserve(scope,selection,evidenceRetained.prepare(selection),signal);
    if(reserved.status==='already-retained')return{status:'already-retained',recordCount:reserved.recordCount};
    const row=reserved.row;recordDigest=row.recordDigest;
    const recovered=await evidenceRetained.readPrepared(row.preparedReceipt,signal),derived=derive(recovered.evidence);
    if(digest(derived)!==digest(recovered.selection)||digest({identity:derived.identity,units:derived.units})!==row.identityDigest||JSON.stringify(derived.units.map(digest).sort(compare))!==JSON.stringify(row.unitDigests))throw fail('pending-selection-mismatch');
    if(await evidenceRetained.publishPrepared(row.preparedReceipt,signal)!==recordDigest)throw fail('pending-digest-mismatch');return store.promote(scope,recordDigest);
  }catch(error){return{status:'unavailable',reason:signal.aborted?'cancelled':error.reason??'storage-unavailable',...(recordDigest?{recordDigest}:{})};}
}

export async function retainInitializationSelection({source,input,evidenceRetained,signal}){
  if(!input?.goCoverage)return {status:'not-applicable'};
  return retainEvidenceSelection({evidenceRetained,signal,prepareSelection:evidence=>{
    const scope=initializationLineageScope(source,input),derive=value=>initializationSelectionMetadata(value,scope);
    return {scope,selection:derive(evidence),store:new GoInitializationSelectionStore(source.cacheDirectory),derive};
  }});
}
