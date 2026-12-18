import {syncDirectory} from '@thewrkr/worlds-core/core/host-platform';
import {createHash} from 'node:crypto';
import {closeSync, existsSync, fsyncSync, fstatSync, openSync, readSync, unlinkSync, constants} from 'node:fs';
import {join} from 'node:path';
import {compileCallbackContract} from '@thewrkr/worlds-boundary/core/callbacks';
import {DurableWorldStore} from '@thewrkr/worlds-boundary/core/boundary-store';
import {canonicalJson} from '@thewrkr/worlds-core/core/kernel';

export const MAX_CALLBACK_CHECKPOINT_BYTES = 64 * 1024 * 1024;
const digest = value => 'sha256:' + createHash('sha256').update(value).digest('hex');
const digestPattern = /^sha256:[a-f0-9]{64}$/;
const fail = message => { throw new Error(`Invalid callback checkpoint: ${message}`); };
function identifier(value) { if(typeof value !== 'string' || !value.length || value.length > 256 || /[\r\n\0]/.test(value)) fail('identifier'); }
function integer(value, max = Number.MAX_SAFE_INTEGER) { if(!Number.isSafeInteger(value) || value < 0 || value > max) fail('numeric bound'); }
function keys(value, required, optional = []) {
 if(!value || typeof value !== 'object' || Array.isArray(value) || required.some(k => !Object.hasOwn(value,k)) || Object.keys(value).some(k => !required.includes(k) && !optional.includes(k))) fail('state fields');
}
function verifyPlan(contract) {
 if(contract?.kind !== 'CallbackPlan') fail('expected CallbackPlan');
 const {digest: supplied, ...plain} = contract;
 if(digest(canonicalJson(plain)) !== supplied) fail('plan digest');
 const rebuilt = compileCallbackContract({apiVersion:contract.apiVersion,kind:'CallbackContract',metadata:{name:contract.name},destination:contract.destination,method:contract.method,signing:contract.signing,...(contract.auth ? {auth:contract.auth} : {}),headers:contract.headers,retry:contract.retry,timeoutMs:contract.timeoutMs,maxBodyBytes:contract.maxBodyBytes,maxResponseBytes:contract.maxResponseBytes,maxEvents:contract.maxEvents,...(contract.maxStateBytes===undefined?{}:{maxStateBytes:contract.maxStateBytes})},{allowedOrigins:[new URL(contract.destination).origin]});
 if(rebuilt.digest !== supplied) fail('noncanonical plan');
 return rebuilt;
}
function readBounded(file) {
 const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
 try {
  const stat = fstatSync(fd);
  if(!stat.isFile() || stat.size > MAX_CALLBACK_CHECKPOINT_BYTES) fail('file size/type bound');
  const buffer = Buffer.alloc(stat.size + 1); let length = 0;
  while(length < buffer.length) { const count = readSync(fd,buffer,length,buffer.length-length,null); if(!count) break; length += count; }
  if(length !== stat.size) fail('file changed during bounded read');
  const bytes = buffer.subarray(0,length);
  return {bytes,state:JSON.parse(bytes)};
 } finally { closeSync(fd); }
}
function validateLineage(lineage) {
 keys(lineage,['worldId','snapshotDigest','receiptsDigest','receiptCount'],['priorLineageDigest']);
 identifier(lineage.worldId); integer(lineage.receiptCount, 2000000);
 for(const field of ['snapshotDigest','receiptsDigest',...(Object.hasOwn(lineage,'priorLineageDigest') ? ['priorLineageDigest'] : [])]) if(!digestPattern.test(lineage[field])) fail('lineage digest');
}
function validateState(state, worldId, plan) {
 keys(state,['version','worldId','contractDigest','events','receipts'],['restoredFrom']);
 if(state.version !== 1 || state.worldId !== worldId || state.contractDigest !== plan.digest) fail('scope or contract mismatch');
 if(state.restoredFrom !== undefined) validateLineage(state.restoredFrom);
 if(!Array.isArray(state.events) || state.events.length > plan.maxEvents || !Array.isArray(state.receipts) || state.receipts.length > plan.maxEvents * plan.retry.maxAttempts) fail('event/receipt capacity');
 const events = new Map();
 for(const event of state.events) {
  keys(event,['id','body','bodyDigest','caseId','claimIds','status','attempts','nextAttemptAt']);
  identifier(event.id); identifier(event.caseId);
  if(events.has(event.id)) fail('duplicate event');
  if(typeof event.body !== 'string' || Buffer.byteLength(event.body) > plan.maxBodyBytes || Buffer.from(event.body).toString() !== event.body || digest(event.body) !== event.bodyDigest) fail('payload hash/bound');
  if(!Array.isArray(event.claimIds) || !event.claimIds.length || event.claimIds.length > 100) fail('claim bindings');
  event.claimIds.forEach(identifier);
  if(canonicalJson(event.claimIds) !== canonicalJson([...new Set(event.claimIds)].sort())) fail('noncanonical claim bindings');
  integer(event.attempts, plan.retry.maxAttempts); integer(event.nextAttemptAt);
  if(!['pending','sending','uncertain','retryable','delivered','exhausted'].includes(event.status)) fail('event status');
  if((event.status === 'pending') !== (event.attempts === 0)) fail('attempt/status mismatch');
  if(event.status === 'retryable' && event.attempts >= plan.retry.maxAttempts || event.status === 'exhausted' && event.attempts !== plan.retry.maxAttempts || event.status === 'delivered' && event.nextAttemptAt !== 0) fail('attempt/status bound');
  events.set(event.id,event);
 }
 const attempts = new Set(), latest = new Map();
 for(const receipt of state.receipts) {
  keys(receipt,['worldId','contractDigest','eventId','bodyDigest','caseId','claimIds','attempt','timestamp','status','responseDigest','responseBytes','accepted','duplicate','invalidSignature','transportError','nextAttemptAt'],plan.auth ? ['invalidAuth'] : []);
  const event = events.get(receipt.eventId);
  if(!event || receipt.worldId !== worldId || receipt.contractDigest !== plan.digest || receipt.bodyDigest !== event.bodyDigest || receipt.caseId !== event.caseId || canonicalJson(receipt.claimIds) !== canonicalJson(event.claimIds)) fail('receipt binding');
  integer(receipt.attempt,event.attempts); if(!receipt.attempt) fail('receipt attempt');
  const key = canonicalJson([event.id,receipt.attempt]); if(attempts.has(key)) fail('duplicate receipt attempt'); attempts.add(key);
  if(!latest.has(event.id) || latest.get(event.id).attempt < receipt.attempt) latest.set(event.id,receipt);
  integer(receipt.timestamp); integer(receipt.nextAttemptAt); integer(receipt.responseBytes);
  if(receipt.status !== null && (!Number.isInteger(receipt.status) || receipt.status < 100 || receipt.status > 599)) fail('HTTP status');
  if(receipt.responseDigest !== null && !digestPattern.test(receipt.responseDigest)) fail('response digest');
  for(const field of ['accepted','duplicate','invalidSignature',...(plan.auth ? ['invalidAuth'] : [])]) if(typeof receipt[field] !== 'boolean') fail('receipt flag');
  if(receipt.transportError !== null && receipt.transportError !== 'Callback transport failed or exceeded declared bounds') fail('transport error');
  if(receipt.accepted !== (receipt.transportError === null && receipt.status >= 200 && receipt.status < 300)) fail('receipt outcome');
  if(receipt.accepted && (receipt.responseBytes > plan.maxResponseBytes || receipt.responseDigest === null || receipt.nextAttemptAt !== 0)) fail('accepted response bound');
 }
 for(const event of state.events) {
  const receipt = latest.get(event.id);
  if(receipt?.attempt === event.attempts) {
   const expected = receipt.accepted ? 'delivered' : event.attempts === plan.retry.maxAttempts ? 'exhausted' : 'retryable';
   if(event.status !== expected || event.nextAttemptAt !== receipt.nextAttemptAt) fail('event/final receipt mismatch');
  } else if(!state.restoredFrom && !['pending','sending','uncertain'].includes(event.status)) fail('missing final receipt');
 }
 return state;
}

/** Only call on an exclusively owned, offline COPY of a volume; never on its live source.
 * Does not attest ownership or rewrite destinations, signatures, payloads, or clocks.
 */
export function restoreCallbackOwnedVolume({directory,fromWorldId,worldId,contract}) {
 identifier(fromWorldId); identifier(worldId);
 if(fromWorldId === worldId) fail('distinct world identities required');
 const plan = verifyPlan(contract);
 const file = id => join(directory,`callbacks-${createHash('sha256').update(id).digest('hex')}.json`);
 const sourcePath = file(fromWorldId), destinationPath = file(worldId);
 const source = existsSync(sourcePath) ? readBounded(sourcePath) : null;
 if(source) validateState(source.state,fromWorldId,plan);
 let initial;
 if(existsSync(destinationPath)) {
  const existing = validateState(readBounded(destinationPath).state,worldId,plan);
  if(existing.restoredFrom?.worldId !== fromWorldId || source && existing.restoredFrom.snapshotDigest !== digest(source.bytes)) fail('destination lineage/source changed');
  initial = existing;
 } else {
  if(!source) fail('missing copied source');
  const restoredFrom = {worldId:fromWorldId,snapshotDigest:digest(source.bytes),receiptsDigest:digest(canonicalJson(source.state.receipts)),receiptCount:source.state.receipts.length,...(source.state.restoredFrom ? {priorLineageDigest:digest(canonicalJson(source.state.restoredFrom))} : {})};
  initial = {contractDigest:plan.digest,events:source.state.events.map(event => ({...event,status:event.status === 'sending' ? 'uncertain' : event.status})),receipts:[],restoredFrom};
 }
 // Acquire the destination's normal lock even on retry, and fsync it before source removal.
 const destination = new DurableWorldStore({directory,worldId,kind:'callbacks',initial});
 try {
  validateState(destination.state,worldId,plan);
  if(destination.state.restoredFrom?.worldId !== fromWorldId || source && destination.state.restoredFrom.snapshotDigest !== digest(source.bytes)) fail('destination lineage changed');
  destination.save();
  for(const name of [sourcePath,sourcePath+'.lock']) if(existsSync(name)) unlinkSync(name);
  syncDirectory(directory);
  return {worldId,fromWorldId,restoredFrom:structuredClone(destination.state.restoredFrom),eventCount:destination.state.events.length};
 } finally { destination.close(); }
}
