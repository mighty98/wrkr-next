import { syncDirectory } from '@thewrkr/worlds-core/core/host-platform';
import fs from 'node:fs';
import { mkdir, open, rename } from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { atomicWrite, digest, identifier, readJson } from '@thewrkr/worlds-store/core/persistence';
import { SnapshotStorage } from '@thewrkr/worlds-store/core/snapshot-storage';
import { verifyPlan, stateCompatibilityDigest } from '@thewrkr/worlds-core/core/workload';

const sha = /^sha256:[a-f0-9]{64}$/;
const DEFAULT_MAX_BYTES = 64 * 1024 ** 3;
const freeze = value => { if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); } return value; };
function jsonCopy(value) {
  let nodes = 0, bytes = 0;
  function check(v, depth) {
    if (++nodes > 100000 || depth > 32) throw new Error('Checkpoint manifest structure bound exceeded');
    if (typeof v === 'string') { bytes += Buffer.byteLength(v); if (bytes > 4194304) throw new Error('Checkpoint manifest size bound exceeded'); return; }
    if (v === null || typeof v === 'boolean' || typeof v === 'number' && Number.isFinite(v)) return;
    if (!v || typeof v !== 'object' || Object.getOwnPropertySymbols(v).length) throw new Error('Checkpoint manifest must be plain JSON');
    const array = Array.isArray(v), descriptors = Object.getOwnPropertyDescriptors(v);
    if (Object.getPrototypeOf(v) !== (array ? Array.prototype : Object.prototype)) throw new Error('Checkpoint manifest must be plain JSON');
    if (array && Object.keys(descriptors).length !== v.length + 1) throw new Error('Sparse checkpoint array');
    for (const [key, d] of Object.entries(descriptors)) {
      if (array && key === 'length') continue;
      if (!d.enumerable || !Object.hasOwn(d, 'value') || ['__proto__', 'prototype', 'constructor'].includes(key)) throw new Error('Unsafe checkpoint property');
      check(d.value, depth + 1);
    }
  }
  check(value, 0);
  const text = JSON.stringify(value);
  if (Buffer.byteLength(text) > 4194304) throw new Error('Checkpoint manifest size bound exceeded');
  return JSON.parse(text);
}
function checkDigest(value, expected) {
  const unsigned = { ...value }; delete unsigned.digest;
  if (!sha.test(expected) || value.digest !== expected || digest(JSON.stringify(unsigned)) !== expected) throw new Error('Checkpoint manifest digest mismatch');
}
function fields(value, allowed) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !allowed.includes(key))) throw new Error('Unsupported checkpoint import field');
}
function sourceManifest(input, plan, expectedDigest, maxBytes) {
  const checkpoint = jsonCopy(input); verifyPlan(plan); checkDigest(checkpoint, expectedDigest);
  fields(checkpoint, ['id', 'worldId', 'planDigest', 'stateCompatibilityDigest', 'kind', 'archiveFormat', 'archiveHelperImage', 'included', 'excluded', 'volumes', 'digest', 'importedFrom']);
  if (checkpoint.kind !== 'cold-volume-checkpoint' || checkpoint.archiveFormat !== 'gnu-tar-pax-xattrs-acls-v1') throw new Error('Unsupported checkpoint import format');
  for (const key of ['id', 'worldId']) if (typeof checkpoint[key] !== 'string' || !/^[a-zA-Z0-9-]{1,100}$/.test(checkpoint[key])) throw new Error('Invalid checkpoint identity');
  for (const key of ['planDigest', 'archiveHelperImage']) if (!sha.test(checkpoint[key])) throw new Error('Invalid checkpoint provenance');
  if (checkpoint.stateCompatibilityDigest !== stateCompatibilityDigest(plan)) throw new Error('Checkpoint state contract mismatch');
  if (!Array.isArray(checkpoint.volumes) || checkpoint.volumes.length > 1000 || !Array.isArray(checkpoint.included) || !Array.isArray(checkpoint.excluded) || checkpoint.excluded.some(v => typeof v !== 'string')) throw new Error('Invalid checkpoint domains');
  const expected = [...new Set(plan.components.flatMap(c => (c.volumes ?? []).map(v => v.name)))].sort();
  const names = [], size = checkpoint.volumes.reduce((sum, v) => {
    fields(v, ['name', 'file', 'digest', 'bytes']); identifier(v.name, 'checkpoint volume'); names.push(v.name);
    if (typeof v.file !== 'string' || !path.isAbsolute(v.file) || !sha.test(v.digest) || !Number.isSafeInteger(v.bytes) || v.bytes < 0) throw new Error('Invalid checkpoint archive declaration');
    return sum + v.bytes;
  }, 0);
  if (JSON.stringify(names.toSorted()) !== JSON.stringify(expected) || JSON.stringify(checkpoint.included.toSorted()) !== JSON.stringify(expected)) throw new Error('Checkpoint volume domain mismatch');
  if (!Number.isSafeInteger(size) || size > maxBytes) throw new Error('Checkpoint import byte budget exceeded');
  if (Object.hasOwn(checkpoint, 'importedFrom')) {
    fields(checkpoint.importedFrom, ['checkpointDigest', 'worldId', 'planDigest']);
    if (!sha.test(checkpoint.importedFrom.checkpointDigest) || !sha.test(checkpoint.importedFrom.planDigest) || typeof checkpoint.importedFrom.worldId !== 'string') throw new Error('Invalid imported checkpoint provenance');
  }
  return checkpoint;
}
function ownedPath(directory, file) {
  const root = path.resolve(directory), full = path.resolve(file), relative = path.relative(root, full);
  if (!relative.startsWith('snapshots' + path.sep) || relative.split(path.sep).includes('..')) throw new Error('Checkpoint outside owned storage');
  if (relative.split(path.sep).some(segment => segment.startsWith('.import-'))) throw new Error('Checkpoint staging is not admitted');
  const canonical = path.join(fs.realpathSync(root), relative);
  if (fs.realpathSync(canonical) !== canonical) throw new Error('Checkpoint symlink path refused');
  return canonical;
}
async function openArchive(directory, volume) {
  const file = ownedPath(directory, volume.file);
  if (!fs.lstatSync(file).isFile()) throw new Error('Checkpoint archive must be a regular file');
  const handle = await open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || !Number.isSafeInteger(stat.size)) throw new Error('Checkpoint archive must be a regular file');
    if (volume.bytes !== undefined && stat.size !== volume.bytes) throw new Error('Checkpoint archive size mismatch');
    return { handle, stat };
  } catch (error) { await handle.close(); throw error; }
}
function unchanged(before, after) {
  if (['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'].some(key => before[key] !== after[key])) throw new Error('Checkpoint archive changed during read');
}
async function readOwnedJSON(directory, file) {
  const full = ownedPath(directory, file);
  if (!fs.lstatSync(full).isFile()) throw new Error('Checkpoint metadata must be a regular file');
  const handle = await open(full, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.size > 4194304) throw new Error('Invalid checkpoint metadata file');
    const bytes = await handle.readFile(); unchanged(before, await handle.stat());
    if (bytes.length !== before.size) throw new Error('Checkpoint metadata changed during read');
    return jsonCopy(JSON.parse(bytes.toString('utf8')));
  } finally { await handle.close(); }
}

/** Shared with normal restore: a lexical prefix alone does not admit symlinked files. */
export async function validateOwnedCheckpointArchives(checkpoint, directory) {
  for (const volume of checkpoint.volumes) {
    const { handle, stat } = await openArchive(directory, volume);
    try {
      const hash = createHash('sha256');
      for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk);
      unchanged(stat, await handle.stat());
      if ('sha256:' + hash.digest('hex') !== volume.digest) throw new Error('Checkpoint archive digest mismatch');
    } finally { await handle.close(); }
  }
}

/** Explicit filesystem transfer; never exposed as an unauthenticated host-file API. */
export async function importOwnedCheckpoint({ checkpoint: input, plan, directory, sourceDirectory, expectedDigest, maxBytes = DEFAULT_MAX_BYTES, signal, physicalFence }) {
  if (typeof sourceDirectory !== 'string' || !sourceDirectory || !Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 1024 ** 4) throw new Error('Checkpoint source directory and bounded byte budget required');
  if (physicalFence !== undefined && typeof physicalFence.withAdmissionAsync !== 'function') throw new Error('Invalid checkpoint import physical directory fence');
  const source = sourceManifest(input, plan, expectedDigest, maxBytes), destinationRoot = path.resolve(directory), sourceRoot = path.resolve(sourceDirectory);
  const quotaRequired=SnapshotStorage.configured(destinationRoot)||readJson(path.join(destinationRoot,'worlds.json'),{}).snapshotStorageConfigured===true;
  const storage=quotaRequired?new SnapshotStorage({directory:destinationRoot,requireExisting:true,physicalFence}):null;
  storage?.recoverDeadImports();
  for (const volume of source.volumes) if (path.resolve(volume.file) !== path.join(sourceRoot, 'snapshots', source.id, volume.name + '.tar')) throw new Error('Source checkpoint archive path mismatch');
  const id = 's-import-' + source.digest.slice(7), finalDirectory = path.join(destinationRoot, 'snapshots', id);
  const imported = { ...source, id, volumes: source.volumes.map(v => ({ ...v, file: path.join(finalDirectory, v.name + '.tar') })),
    importedFrom: { checkpointDigest: source.digest, worldId: source.worldId, planDigest: source.planDigest } };
  delete imported.digest; imported.digest = digest(JSON.stringify(imported));
  const receiptFor=completedAt=>{const value={kind:'CheckpointImportReceipt',version:1,sourceDigest:source.digest,checkpointDigest:imported.digest,sourceDirectory:sourceRoot,destinationDirectory:destinationRoot,stateCompatibilityDigest:imported.stateCompatibilityDigest,verified:true,bytes:source.volumes.reduce((sum,v)=>sum+v.bytes,0),completedAt,volumes:imported.volumes.map(v=>({name:v.name,digest:v.digest,bytes:v.bytes}))};value.digest=digest(JSON.stringify(value));return value;};
  async function admitted() {
    if (!fs.existsSync(finalDirectory)) return null;
    const manifest = await readOwnedJSON(destinationRoot, path.join(finalDirectory, 'manifest.json'));
    if (JSON.stringify(manifest) !== JSON.stringify(imported)) throw new Error('Imported checkpoint identity mismatch');
    const receipt = await readOwnedJSON(destinationRoot, path.join(finalDirectory, 'import-receipt.json'));
    checkDigest(receipt, receipt.digest);
    fields(receipt, ['kind', 'version', 'sourceDigest', 'checkpointDigest', 'sourceDirectory', 'destinationDirectory', 'stateCompatibilityDigest', 'verified', 'bytes', 'completedAt', 'volumes', 'digest']);
    if (receipt.kind !== 'CheckpointImportReceipt' || receipt.version !== 1 || receipt.sourceDigest !== source.digest || receipt.checkpointDigest !== imported.digest || receipt.sourceDirectory !== sourceRoot || receipt.destinationDirectory !== destinationRoot || receipt.verified !== true ||
      receipt.stateCompatibilityDigest !== imported.stateCompatibilityDigest || receipt.bytes !== source.volumes.reduce((sum, v) => sum + v.bytes, 0) ||
      JSON.stringify(receipt.volumes) !== JSON.stringify(imported.volumes.map(v => ({ name: v.name, digest: v.digest, bytes: v.bytes })))) throw new Error('Checkpoint import receipt mismatch');
    await validateOwnedCheckpointArchives(imported, destinationRoot);
    return { checkpoint: imported, receipt, reused: true };
  }
  const existing = await admitted(); if (existing) return freeze(existing);
  const diskManifest = await readOwnedJSON(sourceRoot, path.join(sourceRoot, 'snapshots', source.id, 'manifest.json'));
  if (JSON.stringify(diskManifest) !== JSON.stringify(source)) throw new Error('Source checkpoint manifest identity mismatch');
  // The source intent and every archive are explicit; no unknown host paths are discovered.
  for (const volume of source.volumes) { const file = await openArchive(sourceRoot, volume); await file.handle.close(); }
  const attemptId = randomUUID(), stagingName = '.import-' + attemptId, staging = path.join(destinationRoot, 'snapshots', stagingName);
  const intentFile = path.join(destinationRoot, 'checkpoint-imports', attemptId + '.json');
  const intent = { kind: 'CheckpointImportAttempt', attemptId, sourceDigest: source.digest, sourceDirectory: sourceRoot, destinationDirectory: destinationRoot, stagingName, finalId: id, status: 'pending', startedAt: new Date().toISOString() };
  const metadataBytes=Buffer.byteLength(JSON.stringify(imported,null,2))+Buffer.byteLength(JSON.stringify(receiptFor('2000-01-01T00:00:00.000Z'),null,2));
  const reservation=storage?.reserveImport(attemptId,{finalId:id,allowanceBytes:source.volumes.reduce((sum,v)=>sum+v.bytes,metadataBytes)});
  const intentBytes=Buffer.byteLength(JSON.stringify({...intent,status:'failed',published:false,publicationUncertain:true,stagedCopyRetained:true,error:'Checkpoint import incomplete; validate retained files before reuse'},null,2));
  const admit=async (writer,maximumWriteBytes,operation)=>physicalFence?physicalFence.withAdmissionAsync({writer,maximumWriteBytes},operation).then(value=>value.result):operation();
  const writeIntent=value=>admit('checkpoint-import-intent',intentBytes,()=>atomicWrite(intentFile,value));
  const writeMetadata=(file,value)=>admit('checkpoint-import-metadata',Buffer.byteLength(JSON.stringify(value,null,2)),()=>atomicWrite(file,value));
  let published = false;
  try {
    await writeIntent(intent);
    await admit('checkpoint-import-staging',4096,()=>mkdir(path.join(destinationRoot, 'snapshots'), { recursive: true, mode: 0o700 }));
    const snapshots = path.join(fs.realpathSync(destinationRoot), 'snapshots');
    if (fs.realpathSync(snapshots) !== snapshots) throw new Error('Checkpoint destination symlink refused');
    await admit('checkpoint-import-staging',4096,()=>mkdir(staging, { mode: 0o700 })); syncDirectory(snapshots);
    for (const volume of source.volumes) {
      signal?.throwIfAborted();
      await writeIntent({ ...intent, activeVolume: volume.name });
      const { handle: inputHandle, stat } = await openArchive(sourceRoot, volume);
      let outputHandle;
      try {
        await admit('checkpoint-import-archive',volume.bytes,async()=>{
          outputHandle = await open(path.join(staging, volume.name + '.tar'), 'wx', 0o600);
          let bytes = 0; const hash = createHash('sha256');
          for await (const chunk of inputHandle.createReadStream({ autoClose: false })) {
            signal?.throwIfAborted();
            bytes += chunk.length;
            if (bytes > volume.bytes) throw new Error('Checkpoint copy exceeds declared length');
            hash.update(chunk);
            let offset = 0;
            while (offset < chunk.length) {
              const { bytesWritten } = await outputHandle.write(chunk, offset, chunk.length - offset);
              if (!bytesWritten) throw new Error('Checkpoint copy write made no progress');
              offset += bytesWritten;
            }
          }
          unchanged(stat, await inputHandle.stat());
          if (bytes !== volume.bytes || 'sha256:' + hash.digest('hex') !== volume.digest) throw new Error('Checkpoint copied archive digest mismatch');
          await outputHandle.sync();
        });
      } finally {
        const closed=await Promise.allSettled([inputHandle.close(),...(outputHandle?[outputHandle.close()]:[])]);
        const failed=closed.find(result=>result.status==='rejected');if(failed)throw failed.reason;
      }
    }
    const receipt = receiptFor(new Date().toISOString());
    if(Buffer.byteLength(JSON.stringify(imported,null,2))+Buffer.byteLength(JSON.stringify(receipt,null,2))>metadataBytes)throw new Error('Checkpoint import metadata exceeds allowance');
    await writeMetadata(path.join(staging, 'manifest.json'), imported); await writeMetadata(path.join(staging, 'import-receipt.json'), receipt); syncDirectory(staging);
    signal?.throwIfAborted();
    if(storage)published=storage.publishImport(reservation.id,reservation.fence);
    else{try { await admit('checkpoint-import-publish',4096,async()=>{await rename(staging, finalDirectory); published = true; syncDirectory(path.dirname(finalDirectory));}); }
    catch (error) { if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error; }}
    const result = await admitted();
    if (!result) throw new Error('Checkpoint admission did not publish');
    await writeIntent({ ...intent, status: 'admitted', checkpointDigest: result.checkpoint.digest, receiptDigest: result.receipt.digest, stagedCopyRetained: !published });
    return freeze({ ...result, reused: !published });
  } catch (error) {
    await writeIntent({ ...intent, status: 'failed', published, publicationUncertain: !published, stagedCopyRetained: !published, error: 'Checkpoint import incomplete; validate retained files before reuse' });
    throw error;
  } finally {
    // Copy handles are closed before this boundary. Retained failed bytes stay
    // charged; only unused future allowance is released. No files are removed.
    if(reservation)storage.settle(reservation.id,reservation.fence);
  }
}
