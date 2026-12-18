import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {atomicWrite,exclusiveLock,readJson} from '@thewrkr/worlds-store/core/persistence';
import {scanEvidenceFiles} from '@thewrkr/worlds-store/evidence/evidence-files';
import {buildRecordFile,projectBuildRecordBudget,BUILD_RECORD_LIMITS} from '@thewrkr/worlds-store/build/build-record-budget';

const sha=value=>'sha256:'+createHash('sha256').update(value).digest('hex');
const positive=(value,label)=>{if(!Number.isSafeInteger(value)||value<1)throw new Error(`Positive ${label} required`);return value;};
const regular=file=>{const stat=fs.lstatSync(file);if(!stat.isFile()||stat.isSymbolicLink())throw new Error(`Store file must be regular: ${file}`);return stat;};
const json=file=>JSON.parse(fs.readFileSync(file));
const list=(root,files=[],prefix='')=>{for(const name of fs.readdirSync(root).sort()){const file=path.join(root,name),relative=path.join(prefix,name),stat=fs.lstatSync(file);if(stat.isSymbolicLink())throw new Error(`Store inventory contains symlink: ${relative}`);if(stat.isDirectory())list(file,files,relative);else if(stat.isFile())files.push({path:relative,bytes:stat.size,digest:sha(fs.readFileSync(file))});else throw new Error(`Store inventory contains unsupported entry: ${relative}`);}return files;};
const inventory=root=>{if(!fs.existsSync(root))return [];regularOrDirectory(root);return list(root);};
const regularOrDirectory=file=>{const stat=fs.lstatSync(file);if(stat.isSymbolicLink()||(!stat.isDirectory()&&!stat.isFile()))throw new Error(`Store path must be regular: ${file}`);return stat;};
const digestInventory=(root,items)=>sha(Buffer.from(JSON.stringify({root:path.basename(root),items}))); 

function snapshotPlan(root,maxBytes){
 const control=path.join(root,'snapshot-storage'),policy=path.join(control,'budget.json');
 if(fs.existsSync(control))throw new Error('Snapshot storage is already configured');
 const files=inventory(path.join(root,'snapshots')),retainedBytes=files.reduce((n,item)=>n+item.bytes,0);positive(maxBytes,'snapshot policy maximum');if(maxBytes<retainedBytes)throw new Error('Snapshot adoption policy is below retained bytes');
 return {kind:'snapshot',root:path.join(root,'snapshots'),sourceDigest:digestInventory(path.join(root,'snapshots'),files),retainedBytes,files,policyPath:policy,policy:{kind:'SnapshotStoragePolicy',version:1,maxBytes,requests:{}}};
}
function evidencePlan(root,maxBytes,sealMetadataMaxBytes){
 const control=path.join(root,'.evidence-storage'),policy=path.join(control,'policy.json');
 if(fs.existsSync(control))throw new Error('Evidence storage is already configured');
 const files=inventory(root).filter(item=>!item.path.startsWith('.evidence-storage'+path.sep));
 // The production scanner validates the journal/blob topology before adoption.
 const retainedBytes=scanEvidenceFiles(root).retainedBytes;positive(maxBytes,'evidence policy maximum');positive(sealMetadataMaxBytes,'evidence seal metadata maximum');if(sealMetadataMaxBytes>=maxBytes)throw new Error('Evidence seal metadata must fit policy');if(maxBytes<retainedBytes)throw new Error('Evidence adoption policy is below retained bytes');
 return {kind:'evidence',root,sourceDigest:digestInventory(root,files),retainedBytes,files,policyPath:policy,policy:{kind:'EvidenceStoragePolicy',version:1,maxBytes,sealMetadataMaxBytes}};
}
function buildPlan(root,maxBytes){
 const policyPath=path.join(root,'.build-record-budget.json');if(fs.existsSync(policyPath))throw new Error('Build record store is already configured');
 const records={};for(const entry of fs.readdirSync(root).sort())if(/^[a-f0-9]{64}(\.json|\.source\.json|\.source\.json\.lease\.json)$/.test(entry)){records[entry]={bytes:regular(path.join(root,entry)).size};}
 const ids=[...new Set(Object.keys(records).map(name=>name.slice(0,64)))];const reservations={};
 for(const id of ids){const jobFile=path.join(root,buildRecordFile(id,'job'));if(!fs.existsSync(jobFile))throw new Error(`Build adoption requires terminal job record: ${id}`);const job=json(jobFile);if(job?.id!==id||typeof job.inputDigest!=='string'||!/^sha256:[a-f0-9]{64}$/.test(job.inputDigest)||!['completed','incomplete'].includes(job.status)||job.cleanupVerified!==true||job.stagingCleanupVerified!==true)throw new Error(`Build adoption requires verified terminal job: ${id}`);reservations[id]={inputDigest:job.inputDigest,phase:'settled',padding:''};}
 const policy={kind:'BuildRecordPolicy',version:1,maxBytes,limits:{...BUILD_RECORD_LIMITS},reservations:{}};for(const [id,value] of Object.entries(reservations))policy.reservations[id]=value;const projected=projectBuildRecordBudget({policy,records});if(projected.overBudget)throw new Error('Build adoption policy is below retained bytes');const files=inventory(root).filter(item=>item.path!=='.build-record-budget.json');
 return {kind:'build',root,sourceDigest:digestInventory(root,files),retainedBytes:projected.retainedBytes,files,policyPath,policy};
}
export function reviewStoreAdoption({directory,snapshotMaxBytes,evidenceMaxBytes,evidenceSealMetadataMaxBytes=256,buildMaxBytes}){
 const root=path.resolve(directory);regularOrDirectory(root);const stores=[];
 if(snapshotMaxBytes!==undefined)stores.push(snapshotPlan(root,snapshotMaxBytes));
 if(evidenceMaxBytes!==undefined)stores.push(evidencePlan(path.join(root,'evidence'),evidenceMaxBytes,evidenceSealMetadataMaxBytes));
 if(buildMaxBytes!==undefined)stores.push(buildPlan(path.join(root,'builds'),buildMaxBytes));
 if(!stores.length)throw new Error('At least one store adoption policy is required');
 const review={kind:'WorldsStoreAdoptionReview',version:1,directory:root,stores};
 return {...review,sourceDigest:sha(Buffer.from(JSON.stringify(review)))};
}
export function applyStoreAdoption({directory,expectedDigest,...options}){
 const root=path.resolve(directory),lockRoot=path.join(root,'.store-adoption-lock');fs.mkdirSync(root,{recursive:true,mode:0o700});const release=exclusiveLock(lockRoot);
 try{const live=path.join(root,'daemon.json');if(fs.existsSync(live)){const state=readJson(live);try{process.kill(state.pid,0);throw new Error('Store adoption refuses while live daemon owns stores');}catch(error){if(error.message.includes('live daemon'))throw error;if(error.code!=='ESRCH')throw error;}}
  const review=reviewStoreAdoption({directory:root,...options});if(review.sourceDigest!==expectedDigest)throw new Error('Reviewed store contents changed');
  for(const store of review.stores){fs.mkdirSync(path.dirname(store.policyPath),{recursive:true,mode:0o700});atomicWrite(store.policyPath,store.policy);}
  return {kind:'WorldsStoreAdoptionResult',version:1,sourceDigest:review.sourceDigest,stores:review.stores.map(store=>({kind:store.kind,policyPath:store.policyPath,retainedBytes:store.retainedBytes,files:store.files.length}))};
 }finally{release();}
}
