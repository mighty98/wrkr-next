import fs from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import path from 'node:path';
import {lstatIdentity,sameFileIdentity,validFileIdPart} from './file-identity.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { atomicWrite, digest, readJson } from '@thewrkr/worlds-store/core/persistence';
import { assertReusableArtifactMetadata } from '@thewrkr/worlds-core/core/secrets';

const identityPattern = /^sha256:[a-f0-9]{64}$/;
const canonical = value => JSON.stringify(value, (_, entry) => entry && typeof entry === 'object' && !Array.isArray(entry) ? Object.fromEntries(Object.keys(entry).sort().map(key => [key, entry[key]])) : entry);
const canonicalIdentityDigest = value => `sha256:${createHash('sha256').update(canonical(value)).digest('hex')}`;
const regularDirectory = directory => {
  if (typeof directory !== 'string' || !path.isAbsolute(directory)) throw new Error('Materialization cache directory must be absolute');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Materialization cache root must be a regular directory');
  return fs.realpathSync(directory);
};
const entryPath = (directory, key) => path.join(directory, 'entries', key.slice('sha256:'.length) + '.json');
const leasePath = (directory, key) => path.join(directory, 'leases', key.slice('sha256:'.length) + '.json');
const treeUsage = directory => {
  let files = 0, bytes = 0;
  for (const name of fs.readdirSync(directory)) {
    const file = path.join(directory, name), stat = fs.lstatSync(file);
    if (stat.isSymbolicLink()) throw new Error('Materialization cache contains symbolic link');
    if (stat.isDirectory()) { const child = treeUsage(file); files += child.files; bytes += child.bytes; continue; }
    if (!stat.isFile()) throw new Error('Materialization cache contains unsupported entry');
    files += 1; bytes += stat.size;
  }
  return { files, bytes };
};
function verifyIdentity(identity) {
  const keys=['kind','version','sourceCommit','sourceTree','discoveryDigest','runtime','generatedDockerfileDigest','targetPlatform','buildNetworkPolicy','materializerVersion','buildkitImage','digest'];
  if (identity?.kind !== 'MaterializationCacheIdentity' || identity.version !== 2 || !identityPattern.test(identity.digest) || Object.keys(identity).length!==keys.length || keys.some(key=>!Object.hasOwn(identity,key)) || !/^[a-f0-9]{40,64}$/.test(identity.sourceCommit) || !/^[a-f0-9]{40,64}$/.test(identity.sourceTree) || !identityPattern.test(identity.discoveryDigest) || typeof identity.runtime!=='string' || !/^[a-z][a-z0-9-]{0,31}$/.test(identity.runtime) || !identityPattern.test(identity.generatedDockerfileDigest) || typeof identity.targetPlatform!=='string' || !/^[a-z0-9]+\/[a-z0-9]+(?:\/[a-z0-9]+)?$/.test(identity.targetPlatform) || !['none','explicit','artifact-identity-only'].includes(identity.buildNetworkPolicy) || !Number.isSafeInteger(identity.materializerVersion) || identity.materializerVersion<1 || (identity.buildkitImage!==null && (typeof identity.buildkitImage!=='string'||!/^[a-z0-9./_-]+@sha256:[a-f0-9]{64}$/.test(identity.buildkitImage)))) throw new Error('Invalid materialization cache identity');
  const { digest: declared, ...body } = identity;
  if (canonicalIdentityDigest(body) !== declared) throw new Error('Materialization cache identity digest mismatch');
  return identity;
}
function verifyEntry(entry, identity) {
  if (entry?.kind !== 'MaterializationCacheEntry' || entry.version !== 1 || entry.identity?.digest !== identity.digest || !entry.sourceBuildReceipt || !entry.executionCapsule) throw new Error('Invalid materialization cache entry');
  const { digest: declared, ...body } = entry;
  if (!identityPattern.test(declared) || digest(body) !== declared) throw new Error('Materialization cache entry digest mismatch');
  if(entry.equivalence){const {digest:declared,...proof}=entry.equivalence;if(proof.kind!=='SourceMaterializationEquivalence'||proof.version!==1||proof.basis!=='identical-immutable-source-and-complete-executable-recipe'||proof.toIdentity!==identity.digest||declared!==digest(proof))throw new Error('Invalid cached materialization equivalence proof');}
  if (entry.sourceBuildReceipt.revision !== identity.sourceCommit) throw new Error('Cached source build receipt revision does not match cache identity');
  const artifact = entry.executionCapsule.materializations?.find(item => item?.kind === 'oci-archive-v1');
  if (!artifact || !identityPattern.test(artifact.digest) || !identityPattern.test(artifact.image)) throw new Error('Cached materialization has no valid OCI artifact');
  assertReusableArtifactMetadata(entry,{label:'materialization cache entry'});
  return entry;
}

export function validCacheableSourceReceipt(receipt, identity) {
  if (!receipt || receipt.sourceArchive?.sourcePolicy!=='exact-git-blobs-v2' || receipt.kind!=='SourceBuildReceipt' || receipt.revision!==identity?.sourceCommit || !/^sha256:[a-f0-9]{64}$/.test(receipt.sourceDigest??'') || !/^sha256:[a-f0-9]{64}$/.test(receipt.patchDigest??'') || !/^sha256:[a-f0-9]{64}$/.test(receipt.dockerfileDigest??'') || !/^sha256:[a-f0-9]{64}$/.test(receipt.effectiveSourceDigest??'') || receipt.baseImagesPinned!==true || !Array.isArray(receipt.baseImages) || !receipt.baseImages.length || receipt.baseImages.some(reference=>typeof reference!=='string'||(reference!=='scratch'&&!/@sha256:[a-f0-9]{64}$/i.test(reference)))) return false;
  const expected=digest(JSON.stringify({sourceDigest:receipt.sourceDigest,patchDigest:receipt.patchDigest,dockerfileDigest:receipt.dockerfileDigest,...(receipt.artifactContexts?{artifactContexts:receipt.artifactContexts}:{})}));
  return expected===receipt.effectiveSourceDigest;
}

/** Private engine-local index of immutable source materializations. */
export class MaterializationCache {
  #locks=new Map();
  #lock(key){
    const file=path.join(this.directory,'leases',key.slice(7)+'.sqlite');
    if(fs.existsSync(file)){const stat=fs.lstatSync(file);if(!stat.isFile()||stat.isSymbolicLink())throw new Error('Materialization kernel lease must be a regular file');}
    const db=new DatabaseSync(path.toNamespacedPath(path.resolve(file)));
    try{db.exec('PRAGMA busy_timeout=0; CREATE TABLE IF NOT EXISTS owner (id INTEGER PRIMARY KEY); BEGIN EXCLUSIVE');return db;}
    catch(error){db.close();if(error.code==='ERR_SQLITE_ERROR'&&/locked|busy/i.test(error.message))return null;throw error;}
  }
  #unlock(db){try{db.exec('ROLLBACK');}finally{db.close();}}
  #recoverLease(key){
    const file=leasePath(this.directory,key),prior=readJson(file,null);
    if(!prior)return true;
    if(prior.kernelLock!=='sqlite-exclusive-v1')return false;
    if(fs.existsSync(path.join(this.directory,'operations',prior.token+'.json'))&&this.#operation(prior.token).record.status==='active')return false;
    const lock=this.#lock(key);if(!lock)return false;
    try{const current=readJson(file,null);if(current&&current.token!==prior.token)return false;if(current)fs.unlinkSync(file);return true;}finally{this.#unlock(lock);}
  }

  constructor({ directory } = {}) { this.directory = regularDirectory(directory); fs.mkdirSync(path.join(this.directory, 'entries'), { recursive: true, mode: 0o700 }); fs.mkdirSync(path.join(this.directory, 'artifacts'), { recursive: true, mode: 0o700 }); fs.mkdirSync(path.join(this.directory, 'leases'), { recursive: true, mode: 0o700 }); }
  /** Retain immutable archive bytes through validation/restore, not just metadata lookup. */
  retain(identity){
    verifyIdentity(identity);
    const lock=this.#lock(identity.digest);if(!lock)return {status:'contended'};
    try{
      const prior=readJson(leasePath(this.directory,identity.digest),null);
      if(prior&&prior.kernelLock!=='sqlite-exclusive-v1'){this.#unlock(lock);return {status:'contended'};}
      if(prior&&fs.existsSync(path.join(this.directory,'operations',prior.token+'.json'))&&this.#operation(prior.token).record.status==='active')throw new Error('Tracked materialization requires recovery before reuse');
      if(prior)fs.unlinkSync(leasePath(this.directory,identity.digest));
      const entry=this.lookup(identity);
      if(!entry){this.#unlock(lock);return {status:'missing'};}
      let released=false;return {status:'hit',entry,release:()=>{if(!released){released=true;this.#unlock(lock);}}};
    }catch(error){this.#unlock(lock);throw error;}
  }
  artifactDirectory(identity) { verifyIdentity(identity); return path.join(this.directory, 'artifacts', identity.digest.slice('sha256:'.length)); }
  lookup(identity) {
    verifyIdentity(identity);
    const file = entryPath(this.directory, identity.digest), entry = readJson(file, null);
    if (entry === null) return null;
    const verified = verifyEntry(entry, identity), artifactDirectory = this.artifactDirectory(identity);
    // Pruning intentionally removes an artifact before its index. A worker can
    // die in that narrow interval. Never return the still-indexed entry as a
    // cache hit: quarantine its immutable index and make a fresh owner rebuild
    // from the pinned source. This also handles a substituted non-directory
    // artifact without following or reusing it.
    try {
      const artifact = fs.lstatSync(artifactDirectory);
      if (!artifact.isDirectory() || artifact.isSymbolicLink()) throw new Error('retained-artifact-is-not-a-regular-directory');
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.message !== 'retained-artifact-is-not-a-regular-directory') throw error;
      this.invalidate(identity, { reason: error?.code === 'ENOENT' ? 'retained-artifact-missing-after-interrupted-prune' : 'retained-artifact-invalid-after-interrupted-prune' });
      return null;
    }
    this.#recoverLease(identity.digest);
    return verified;
  }
  /** Atomically claim one artifact directory. A collision is deliberately
   * returned as contention, never converted into a second build. Kernel locks
   * fence live owners; only kernel-fenced abandoned leases are reclaimable.
   * Legacy leases without that proof remain explicit contention. */
  acquire(identity, { owner, retainHit = false } = {}) {
    verifyIdentity(identity); if(typeof owner!=='string'||!owner||owner.length>128)throw new Error('Materialization cache lease owner required');
    if(retainHit){const retained=this.retain(identity);if(retained.status!=='missing')return retained;}else{const cached=this.lookup(identity);if(cached)return {status:'hit',entry:cached};}
    const lock=this.#lock(identity.digest);if(!lock)return {status:'contended',lease:{owner:'unavailable',createdAt:null}};
    try {
    const completed=this.lookup(identity);
    if(completed){if(retainHit){let released=false;return {status:'hit',entry:completed,release:()=>{if(!released){released=true;this.#unlock(lock);}}};}this.#unlock(lock);return {status:'hit',entry:completed};}
    const file=leasePath(this.directory,identity.digest),prior=readJson(file,null);
    if(prior&&prior.kernelLock!=='sqlite-exclusive-v1'){this.#unlock(lock);return {status:'contended',lease:{owner:'unavailable',createdAt:null}};}
    const token=randomUUID(),lease={kind:'MaterializationCacheLease',version:1,identityDigest:identity.digest,owner,token,kernelLock:'sqlite-exclusive-v1',createdAt:new Date().toISOString()};
    if(prior&&fs.existsSync(path.join(this.directory,'operations',prior.token+'.json'))&&this.#operation(prior.token).record.status==='active')throw new Error('Tracked materialization requires recovery before allocation');
    if(prior)fs.unlinkSync(file);atomicWrite(file,lease,{maxBytes:4096});this.#locks.set(token,lock);return {status:'owner',lease};}
    catch(error){this.#unlock(lock);throw error;}

  }
  async recoverPending(identity,options={}) {
    verifyIdentity(identity);const prior=readJson(leasePath(this.directory,identity.digest),null);if(!prior)return {verified:true,outcome:'none'};
    if(typeof prior.token!=='string'||!/^[a-f0-9-]{36}$/.test(prior.token))throw new Error('Invalid pending materialization token');
    const file=path.join(this.directory,'operations',prior.token+'.json');if(!fs.existsSync(file))return {verified:true,outcome:'legacy-untracked'};
    return this.recoverOperation({recordFile:file,id:prior.token,identityDigest:identity.digest},options);
  }
  /** Register before allocation; a missing inode is explicitly unrecoverable
   * if a directory appeared in the mkdir-to-journal crash window. */
  trackRecovery(identity,lease,{receiptFile=null,admittedCapsule=null}={}) {
    verifyIdentity(identity);this.#lease(lease);if(identity.digest!==lease.identityDigest)throw new Error('Materialization recovery identity mismatch');
    if(receiptFile!==null&&(!path.isAbsolute(receiptFile)||fs.existsSync(receiptFile)))throw new Error('Materialization receipt must have a fresh absolute path');
    if(fs.existsSync(this.artifactDirectory(identity)))throw new Error('Unpublished materialization artifact already exists');
    const directory=path.join(this.directory,'operations');fs.mkdirSync(directory,{recursive:true,mode:0o700});
    const stat=fs.lstatSync(directory);if(!stat.isDirectory()||stat.isSymbolicLink())throw new Error('Invalid materialization operation directory');
    if(admittedCapsule){const {digest:declared,...body}=admittedCapsule;if(canonicalIdentityDigest(body)!==declared||admittedCapsule.executionStatus!=='admitted'||admittedCapsule.source?.commit!==identity.sourceCommit||admittedCapsule.source?.tree!==identity.sourceTree||admittedCapsule.discoveryDigest!==identity.discoveryDigest)throw new Error('Invalid prepared materialization admission');}
    const root=lstatIdentity(this.directory),file=path.join(directory,lease.token+'.json');
    if(fs.existsSync(file))throw new Error('Materialization recovery operation already exists');
    const record={kind:'MaterializationCacheOperation',version:1,id:lease.token,cacheDirectory:this.directory,cacheDevice:root.device,cacheInode:root.inode,identity,lease,receiptFile,admittedCapsule,artifact:null,status:'active'};
    atomicWrite(file,record,{maxBytes:2*1024*1024});
    return {kind:'materialization',recordFile:file,id:lease.token,identityDigest:identity.digest};
  }
  recordArtifact(lease,{directory,device,inode}) {
    this.#lease(lease);const {file,record}=this.#operation(lease.token);if(record.status!=='active'||record.lease.token!==lease.token||record.identity.digest!==lease.identityDigest)throw new Error('Materialization allocation operation changed');
    const expected=this.artifactDirectory(record.identity);if(directory!==expected)throw new Error('Materialization artifact directory differs');
    const exact=lstatIdentity(directory),stat=exact.stat;if(!stat.isDirectory()||stat.isSymbolicLink()||!sameFileIdentity(exact,{device,inode}))throw new Error('Materialization artifact allocation identity differs');
    if(record.artifact)throw new Error('Materialization artifact already allocated');
    record.artifact={directory,device,inode};atomicWrite(file,record,{maxBytes:2*1024*1024});
  }
  #operation(token) {
    if(typeof token!=='string'||!/^[a-f0-9-]{36}$/.test(token))throw new Error('Invalid materialization recovery token');
    const directory=path.join(this.directory,'operations'),dirStat=fs.lstatSync(directory);if(!dirStat.isDirectory()||dirStat.isSymbolicLink())throw new Error('Invalid materialization operation directory');
    const file=path.join(directory,token+'.json'),stat=fs.lstatSync(file);if(!stat.isFile()||stat.isSymbolicLink()||stat.size>2*1024*1024)throw new Error('Invalid materialization operation file');
    const record=JSON.parse(fs.readFileSync(file,'utf8')),root=lstatIdentity(this.directory);
    if(record.kind!=='MaterializationCacheOperation'||record.version!==1||record.id!==token||record.cacheDirectory!==this.directory||!sameFileIdentity(root,{device:record.cacheDevice,inode:record.cacheInode})||!['active','released','recovered'].includes(record.status))throw new Error('Materialization operation authority changed');
    if(record.receiptFile!==null&&!path.isAbsolute(record.receiptFile??''))throw new Error('Invalid materialization receipt authority');
    verifyIdentity(record.identity);if(record.lease?.token!==token||record.lease.identityDigest!==record.identity.digest||record.lease.kernelLock!=='sqlite-exclusive-v1')throw new Error('Materialization operation lease mismatch');
    if(record.artifact&&(record.artifact.directory!==this.artifactDirectory(record.identity)||!validFileIdPart(record.artifact.device)||!validFileIdPart(record.artifact.inode)||String(record.artifact.inode)==='0'))throw new Error('Invalid materialization artifact authority');
    return {file,record};
  }
  #removeRecordedArtifact(record) {
    const directory=this.artifactDirectory(record.identity);let exact;try{exact=lstatIdentity(directory);}catch(error){if(error.code==='ENOENT')return;throw error;}const stat=exact.stat;
    const owned=record.artifact;if(!owned)throw new Error('Materialization allocation identity unavailable; refusing path-only cleanup');
    if(!stat.isDirectory()||stat.isSymbolicLink()||!sameFileIdentity(exact,owned))throw new Error('Materialization artifact generation changed; refusing cleanup');
    fs.rmSync(directory,{recursive:true,force:false});
  }
  /** Recover only after acquiring the same kernel fence. No PID takeover. */
  async recoverOperation({recordFile,id,identityDigest},{validatePublished}={}) {
    const {file,record}=this.#operation(id);if(file!==recordFile||record.identity.digest!==identityDigest)throw new Error('Materialization request resource mismatch');
    if(record.status!=='active'&&['unpublished-removed','published-retained'].includes(record.outcome))return {verified:true,id,identityDigest,outcome:record.outcome,terminal:true};
    const lock=this.#lock(identityDigest);if(!lock)throw Object.assign(new Error('Materialization owner remains live'),{code:'MATERIALIZATION_CACHE_CONTENDED'});
    try{
      const current=this.#operation(id).record;if(JSON.stringify(current)!==JSON.stringify(record))throw new Error('Materialization operation changed before recovery fence');
      const active=readJson(leasePath(this.directory,identityDigest),null);
      if(active&&(active.token!==id||active.owner!==record.lease.owner||active.identityDigest!==identityDigest))throw new Error('Materialization lease generation changed');
      const published=readJson(entryPath(this.directory,identityDigest),null);
      let outcome;
      if(published){
        verifyEntry(published,record.identity);const ref=published.executionCapsule.materializations.find(item=>item.kind==='oci-archive-v1');
        if(path.resolve(ref.directory)!==this.artifactDirectory(record.identity)||typeof validatePublished!=='function')throw new Error('Published materialization validation unavailable');
        const exact=lstatIdentity(ref.directory),artifact=exact.stat;if(!artifact.isDirectory()||artifact.isSymbolicLink())throw new Error('Published materialization directory changed');
        if(record.status==='active'&&record.artifact&&!sameFileIdentity(exact,record.artifact))throw new Error('Published materialization generation changed');
        await validatePublished(ref,published);outcome='published-retained';
      }else if(record.receiptFile&&fs.existsSync(record.receiptFile)){
        const stat=fs.lstatSync(record.receiptFile);if(!stat.isFile()||stat.isSymbolicLink()||stat.size>2*1024*1024)throw new Error('Invalid committed materialization receipt');
        const receipt=JSON.parse(fs.readFileSync(record.receiptFile,'utf8')),ref=receipt.executionCapsule?.materializations?.find(item=>item.kind==='oci-archive-v1');
        if(receipt.revision!==record.identity.sourceCommit||!ref||ref.directory!==this.artifactDirectory(record.identity)||ref.image!==receipt.image||typeof validatePublished!=='function')throw new Error('Committed materialization receipt authority differs');
        const admitted=record.admittedCapsule;if(!admitted)throw new Error('Committed receipt lacks prepared admission; archive preserved');
        const {digest:admittedDigest,...admittedBody}=admitted;if(canonicalIdentityDigest(admittedBody)!==admittedDigest||admitted.executionStatus!=='admitted'||admitted.source?.commit!==record.identity.sourceCommit||admitted.source?.tree!==record.identity.sourceTree||admitted.discoveryDigest!==record.identity.discoveryDigest||!validCacheableSourceReceipt(receipt,record.identity))throw new Error('Committed receipt/prepared admission identity differs');
        const exact=lstatIdentity(ref.directory),artifact=exact.stat;if(!record.artifact||!artifact.isDirectory()||artifact.isSymbolicLink()||!sameFileIdentity(exact,record.artifact))throw new Error('Committed artifact generation differs');
        const worker=receipt.executionCapsule,{digest:workerDigest,...workerBody}=worker;if(digest(workerBody)!==workerDigest)throw new Error('Committed worker capsule digest differs');
        const validated=await validatePublished(ref);if(validated?.manifest?.sourceReceiptDigest!==undefined&&validated.manifest.sourceReceiptDigest!==worker.sourceReceiptDigest)throw new Error('Committed artifact source receipt differs');
        const fields={...admittedBody,sourceReceiptDigest:worker.sourceReceiptDigest,outputs:worker.outputs,materializations:worker.materializations};
        const body={kind:'MaterializationCacheEntry',version:1,identity:record.identity,sourceBuildReceipt:receipt,executionCapsule:{...fields,digest:digest(fields)},createdAt:new Date().toISOString()};
        const entry={...body,digest:digest(body)};verifyEntry(entry,record.identity);assertReusableArtifactMetadata(entry,{label:'recovered materialization cache entry'});atomicWrite(entryPath(this.directory,identityDigest),entry,{maxBytes:2*1024*1024});outcome='published-retained';
      }else if(record.status!=='active'&&record.outcome==='unpublished-removed'){
        // A later owner may reuse this path; the old cleanup receipt grants no
        // authority over the later generation.
        outcome='unpublished-removed';
      }else{
        if(!active&&record.status==='active')throw new Error('Active materialization lease is missing');
        this.#removeRecordedArtifact(record);outcome='unpublished-removed';
      }
      atomicWrite(file,{...record,admittedCapsule:null,status:'recovered',outcome,finishedAt:new Date().toISOString()},{maxBytes:2*1024*1024});
      if(active)fs.unlinkSync(leasePath(this.directory,identityDigest));
      return {verified:true,id,identityDigest,outcome};
    }finally{this.#unlock(lock);}
  }
  release(lease,{cleanup=false}={}) {
    const active=this.#lease(lease),lock=this.#locks.get(lease.token);
    let operation;const operationFile=path.join(this.directory,'operations',lease.token+'.json');if(fs.existsSync(operationFile))operation=this.#operation(lease.token);
    try{
      const published=readJson(entryPath(this.directory,lease.identityDigest),null);
      if(published){verifyEntry(published,published.identity);if(published.identity.digest!==lease.identityDigest)throw new Error('Published materialization lease identity mismatch');cleanup=false;}
      if(operation&&!published&&operation.record.receiptFile&&fs.existsSync(operation.record.receiptFile))return {released:true,owner:active.owner,recoveryPending:true};
      if(cleanup){if(operation)this.#removeRecordedArtifact(operation.record);else fs.rmSync(path.join(this.directory,'artifacts',lease.identityDigest.slice(7)),{recursive:true,force:true});}
      if(operation)atomicWrite(operation.file,{...operation.record,admittedCapsule:null,status:'released',outcome:published?'published-retained':cleanup?'unpublished-removed':'unpublished-retained',finishedAt:new Date().toISOString()},{maxBytes:2*1024*1024});
      fs.unlinkSync(leasePath(this.directory,lease.identityDigest));return {released:true,owner:active.owner,cleanup};
    }finally{if(lock){this.#locks.delete(lease.token);this.#unlock(lock);}}
  }

  #lease(lease){if(!lease||lease.kind!=='MaterializationCacheLease'||lease.version!==1||!identityPattern.test(lease.identityDigest)||typeof lease.token!=='string')throw new Error('Matching materialization cache lease required');if(lease.kernelLock==='sqlite-exclusive-v1'&&!this.#locks.has(lease.token))throw new Error('Materialization kernel lease is not owned by this cache instance');const active=readJson(leasePath(this.directory,lease.identityDigest),null);if(!active||active.token!==lease.token||active.owner!==lease.owner||active.identityDigest!==lease.identityDigest)throw new Error('Materialization cache lease ownership mismatch');return active;}
  invalidate(identity, { reason = 'artifact-validation-failed' } = {}) {
    verifyIdentity(identity); if (typeof reason !== 'string' || reason.length < 1 || reason.length > 256) throw new Error('Invalid cache invalidation reason');
    const file = entryPath(this.directory, identity.digest), entry = readJson(file, null); if (entry === null) return { invalidated: false };
    verifyEntry(entry, identity); const quarantine = path.join(this.directory, 'quarantine'); fs.mkdirSync(quarantine, { recursive: true, mode: 0o700 });
    const record = { kind: 'MaterializationCacheQuarantine', version: 1, identityDigest: identity.digest, entryDigest: entry.digest, reason, invalidatedAt: new Date().toISOString() }; atomicWrite(path.join(quarantine, `${identity.digest.slice('sha256:'.length)}-${Date.now()}.json`), record, { maxBytes: 4096 });
    fs.rmSync(file, { force: false }); fs.rmSync(this.artifactDirectory(identity), { recursive: true, force: true });
    return { invalidated: true, quarantine: record };
  }
  publish({ identity, sourceBuildReceipt, executionCapsule, lease, equivalence, retainLease = false }) {
    verifyIdentity(identity);
    const active=this.#lease(lease);if(active.identityDigest!==identity.digest)throw new Error('Materialization cache lease identity mismatch');
    if (sourceBuildReceipt?.revision !== identity.sourceCommit) throw new Error('Cached source build receipt revision does not match cache identity');
    const artifact = executionCapsule?.materializations?.find(item => item?.kind === 'oci-archive-v1');
    if (!artifact || path.resolve(artifact.directory) !== this.artifactDirectory(identity)) throw new Error('Cached artifact must be owned by the materialization cache');
    if(equivalence){const {digest:declared,...proof}=equivalence;if(proof.kind!=='SourceMaterializationEquivalence'||proof.version!==1||proof.toIdentity!==identity.digest||declared!==digest(proof))throw new Error('Invalid materialization equivalence proof');}
    const body = { kind: 'MaterializationCacheEntry', version: 1, identity, sourceBuildReceipt, executionCapsule, ...(equivalence?{equivalence}:{}), createdAt: new Date().toISOString() };
    assertReusableArtifactMetadata(body,{label:'materialization cache entry'});
    const entry = { ...body, digest: digest(body) }, file = entryPath(this.directory, identity.digest);
    const existing = readJson(file, null);
    if (existing !== null) { if(!retainLease)this.release(lease); return verifyEntry(existing, identity); }
    atomicWrite(file, entry, { maxBytes: 2 * 1024 * 1024 });
    if(!retainLease)this.release(lease);
    return entry;
  }
  /**
   * Return exact engine-local retained usage.  Only immutable source-build
   * artifacts live here; callers must keep world/checkpoint state elsewhere.
   */
  snapshot() {
    const entries = [];
    for (const name of fs.readdirSync(path.join(this.directory, 'entries'))) {
      if (!/^[a-f0-9]{64}\.json$/.test(name)) throw new Error('Invalid materialization cache entry filename');
      const file = path.join(this.directory, 'entries', name), stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Materialization cache entry must be a regular file');
      const entry = readJson(file, null);
      if (entry === null) throw new Error('Materialization cache entry disappeared');
      verifyEntry(entry, entry.identity);
      const artifactDirectory = this.artifactDirectory(entry.identity);
      const artifact = fs.lstatSync(artifactDirectory);
      if (!artifact.isDirectory() || artifact.isSymbolicLink()) throw new Error('Materialization cache artifact must be a regular directory');
      const artifactUsage = treeUsage(artifactDirectory);
      entries.push({ identityDigest: entry.identity.digest, entryDigest: entry.digest, createdAt: entry.createdAt, entryBytes: stat.size, artifactUsage, bytes: stat.size + artifactUsage.bytes });
    }
    entries.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.identityDigest.localeCompare(b.identityDigest));
    return { kind: 'MaterializationCacheSnapshot', version: 1, entries, usage: { files: entries.reduce((sum, entry) => sum + entry.artifactUsage.files + 1, 0), bytes: entries.reduce((sum, entry) => sum + entry.bytes, 0) } };
  }
  /**
   * Evict only unreferenced immutable materializations, oldest first. A
   * protected identity is never touched. Removing an artifact before its index
   * record is intentional: a crash leaves a detectable stale record which the
   * normal validation/healing path quarantines, never a reusable partial image.
   */
  prune({ maxBytes, protectedIdentityDigests = [] } = {}) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new Error('Materialization cache prune maxBytes required');
    if (!Array.isArray(protectedIdentityDigests) || protectedIdentityDigests.some(value => !identityPattern.test(value))) throw new Error('Invalid protected materialization identities');
    const protectedSet = new Set(protectedIdentityDigests), before = this.snapshot(), evicted = [];
    let bytes = before.usage.bytes;
    for (const candidate of before.entries) {
      if (bytes <= maxBytes) break;
      if (protectedSet.has(candidate.identityDigest)) continue;
      if(!this.#recoverLease(candidate.identityDigest))continue;
      const pruneLock=this.#lock(candidate.identityDigest);if(!pruneLock)continue;
      try {
      const identity = this.lookup({ ...readJson(entryPath(this.directory, candidate.identityDigest), null).identity });
      // Revalidate both the current entry and the exact artifact immediately
      // before deletion so a concurrent/host mutation cannot redirect cleanup.
      if (identity.digest !== candidate.entryDigest) throw new Error('Materialization cache entry changed during prune');
      const artifactDirectory = this.artifactDirectory(identity.identity);
      const artifactStat = fs.lstatSync(artifactDirectory);
      if (!artifactStat.isDirectory() || artifactStat.isSymbolicLink()) throw new Error('Materialization cache artifact changed during prune');
      fs.rmSync(artifactDirectory, { recursive: true, force: false });
      fs.unlinkSync(entryPath(this.directory, candidate.identityDigest));
      bytes -= candidate.bytes;
      evicted.push({ identityDigest: candidate.identityDigest, entryDigest: candidate.entryDigest, bytes: candidate.bytes });
      } finally {this.#unlock(pruneLock);}
    }
    const after = this.snapshot();
    return { kind: 'MaterializationCachePrune', version: 1, maxBytes, protectedIdentityDigests: [...protectedSet].sort(), before, evicted, after, capacitySatisfied: after.usage.bytes <= maxBytes || after.entries.every(entry => protectedSet.has(entry.identityDigest)) };
  }
}
