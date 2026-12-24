import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WorldRuntime } from '../src/core/runtime.mjs';
import { compileWorkloadPack, stateCompatibilityDigest } from '../src/core/workload.mjs';
import { digest, atomicWrite } from '@thewrkr/worlds-store/core/persistence';
import { createHash } from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import {SnapshotStorage} from '@thewrkr/worlds-store/core/snapshot-storage';
import {importOwnedCheckpoint} from '../src/state/checkpoint-import.mjs';
const WIN_SKIP = process.platform === 'win32' ? 'needs POSIX symlinks, file modes or process groups (Linux or macOS); skipped on Windows' : false;

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-checkpoint-import-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const sourceDirectory = path.join(directory, 'source'), destination = path.join(directory, 'destination');
  const image = 'sha256:' + 'a'.repeat(64);
  const plan = compileWorkloadPack({ apiVersion: 'worlds.dev/v1alpha1', kind: 'WorkloadPack', metadata: { name: 'portable-state' }, revisions: { baseline: 'a', candidate: 'b' },
    components: [{ id: 'db', image, provides: ['db'], volumes: [{ name: 'data', mountPath: '/data' }] }], claims: [{ id: 'state', requiresCapabilities: ['db'] }] });
  const id = 's-source', file = path.join(sourceDirectory, 'snapshots', id, 'data.tar'), bytes = Buffer.from('synthetic archive bytes\n');
  fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, bytes);
  const checkpoint = seal({ id, worldId: 'w-source', planDigest: plan.digest, stateCompatibilityDigest: stateCompatibilityDigest(plan), kind: 'cold-volume-checkpoint', archiveFormat: 'gnu-tar-pax-xattrs-acls-v1', archiveHelperImage: image,
    included: ['data'], excluded: ['process-memory', 'browser-state'], volumes: [{ name: 'data', file, digest: digest(bytes), bytes: bytes.length }] });
  const manifestFile = path.join(path.dirname(file), 'manifest.json'); atomicWrite(manifestFile, checkpoint);
  const runtime = new WorldRuntime({ directory: destination, backend: {} });
  return { directory, sourceDirectory, destination, runtime, plan, checkpoint, file, bytes, manifestFile, options: { sourceDirectory, expectedDigest: checkpoint.digest } };
}
function seal(value) { delete value.digest; value.digest = digest(JSON.stringify(value)); return value; }
function persistChanged(f, checkpoint) { seal(checkpoint); atomicWrite(f.manifestFile, checkpoint); return { sourceDirectory: f.sourceDirectory, expectedDigest: checkpoint.digest }; }

test('explicit import owns independent verified bytes; normal cross-root restore remains refused', { skip: WIN_SKIP }, async t => {
  const f = fixture(t), original = JSON.stringify(f.checkpoint);
  await assert.rejects(f.runtime.validateCheckpoint(f.checkpoint, f.plan), /outside owned storage/);
  const imported = await f.runtime.importCheckpoint(f.checkpoint, f.plan, f.options);
  assert.equal(imported.reused, false); assert.notEqual(imported.checkpoint.digest, f.checkpoint.digest);
  assert.equal(imported.receipt.sourceDigest, f.checkpoint.digest);
  assert.equal(imported.checkpoint.importedFrom.checkpointDigest, f.checkpoint.digest);
  assert.equal(imported.receipt.verified, true); assert.equal(JSON.stringify(f.checkpoint), original);
  await f.runtime.validateCheckpoint(imported.checkpoint, f.plan);
  const copied = imported.checkpoint.volumes[0].file;
  assert.deepEqual(fs.readFileSync(copied), f.bytes);
  assert.notEqual(fs.statSync(copied).ino, fs.statSync(f.file).ino);
  assert.equal(fs.statSync(copied).mode & 0o777, 0o600);
  fs.writeFileSync(f.file, 'changed-source');
  await f.runtime.validateCheckpoint(imported.checkpoint, f.plan);
  fs.rmSync(f.sourceDirectory, { recursive: true });
  const reopened = new WorldRuntime({ directory: f.destination, backend: {} });
  const reused = await reopened.importCheckpoint(f.checkpoint, f.plan, f.options);
  assert.equal(reused.reused, true); assert.deepEqual(reused.checkpoint, imported.checkpoint);
  assert.deepEqual(fs.readFileSync(copied), f.bytes);
});

test('caller expected identity, source manifest, domains and byte budget reject before publication', async t => {
  const f = fixture(t);
  await assert.rejects(f.runtime.importCheckpoint(f.checkpoint, f.plan, { sourceDirectory: f.sourceDirectory }), /digest mismatch/);
  await assert.rejects(f.runtime.importCheckpoint(f.checkpoint, f.plan, { ...f.options, maxBytes: 1 }), /byte budget/);
  const changed = structuredClone(f.checkpoint); changed.excluded = [];
  await assert.rejects(f.runtime.importCheckpoint(changed, f.plan, f.options), /digest mismatch/);
  seal(changed);
  await assert.rejects(f.runtime.importCheckpoint(changed, f.plan, { ...f.options, expectedDigest: changed.digest }), /Source checkpoint manifest identity/);
  changed.included.push('undeclared'); const options = persistChanged(f, changed);
  await assert.rejects(f.runtime.importCheckpoint(changed, f.plan, options), /domain mismatch/);
  assert.equal(fs.existsSync(path.join(f.destination, 'snapshots')), false);
  assert.deepEqual(f.runtime.list(), []);
});

test('different state contract refuses import even when archive bytes are valid', async t => {
  const f = fixture(t), spec = structuredClone(f.plan);
  // A different declared mount path changes the state compatibility contract.
  const input = { apiVersion: 'worlds.dev/v1alpha1', kind: 'WorkloadPack', metadata: { name: 'portable-state' }, revisions: { baseline: 'a', candidate: 'b' },
    components: [{ id: 'db', image: spec.components[0].image, provides: ['db'], volumes: [{ name: 'data', mountPath: '/other' }] }], claims: [{ id: 'state', requiresCapabilities: ['db'] }] };
  await assert.rejects(f.runtime.importCheckpoint(f.checkpoint, compileWorkloadPack(input), f.options), /state contract mismatch/);
});

test('tampered source bytes, imported bytes and admission metadata cannot pass reuse', async t => {
  const f = fixture(t); fs.writeFileSync(f.file, Buffer.alloc(f.bytes.length, 65));
  await assert.rejects(f.runtime.importCheckpoint(f.checkpoint, f.plan, f.options), /copied archive digest mismatch/);
  assert.equal(fs.readdirSync(path.join(f.destination, 'snapshots')).filter(name => !name.startsWith('.')).length, 0);
  fs.writeFileSync(f.file, f.bytes);
  const imported = await f.runtime.importCheckpoint(f.checkpoint, f.plan, f.options), file = imported.checkpoint.volumes[0].file;
  fs.writeFileSync(file, Buffer.alloc(f.bytes.length, 66));
  await assert.rejects(f.runtime.importCheckpoint(f.checkpoint, f.plan, f.options), /archive digest mismatch/);
  fs.writeFileSync(file, f.bytes);
  const receipt = path.join(path.dirname(file), 'import-receipt.json');
  const changed = JSON.parse(fs.readFileSync(receipt)); changed.verified = false; atomicWrite(receipt, changed);
  await assert.rejects(f.runtime.importCheckpoint(f.checkpoint, f.plan, f.options), /manifest digest mismatch/);
  changed.verified = true; changed.volumes[0].bytes += 1; seal(changed); atomicWrite(receipt, changed);
  await assert.rejects(f.runtime.importCheckpoint(f.checkpoint, f.plan, f.options), /receipt mismatch/);
});

test('source symlink files/directories and non-owned archive names are refused', { skip: WIN_SKIP }, async t => {
  const f = fixture(t), external = path.join(f.directory, 'outside.tar'); fs.writeFileSync(external, f.bytes);
  fs.unlinkSync(f.file); fs.symlinkSync(external, f.file);
  await assert.rejects(f.runtime.importCheckpoint(f.checkpoint, f.plan, f.options), /symlink/);
  fs.unlinkSync(f.file); fs.writeFileSync(f.file, f.bytes);
  const original = path.dirname(f.file), moved = original + '-moved'; fs.renameSync(original, moved); fs.symlinkSync(moved, original);
  await assert.rejects(f.runtime.importCheckpoint(f.checkpoint, f.plan, f.options), /symlink/);
  fs.unlinkSync(original); fs.renameSync(moved, original);
  const changed = structuredClone(f.checkpoint); changed.volumes[0].file = external; const options = persistChanged(f, changed);
  await assert.rejects(f.runtime.importCheckpoint(changed, f.plan, options), /archive path mismatch/);
});

test('normal restore also rejects an archive symlink under the owned snapshot root', { skip: WIN_SKIP }, async t => {
  const f = fixture(t), imported = await f.runtime.importCheckpoint(f.checkpoint, f.plan, f.options), copied = imported.checkpoint.volumes[0].file;
  fs.unlinkSync(copied); fs.symlinkSync(f.file, copied);
  await assert.rejects(f.runtime.validateCheckpoint(imported.checkpoint, f.plan), /symlink/);
});

test('non-regular archive and metadata inputs refuse without blocking on a FIFO', { skip: WIN_SKIP,  timeout: 3000 }, async t => {
  const f = fixture(t); fs.unlinkSync(f.file); execFileSync('mkfifo', [f.file]);
  await assert.rejects(f.runtime.importCheckpoint(f.checkpoint, f.plan, f.options), /regular file/);
  fs.unlinkSync(f.file); fs.writeFileSync(f.file, f.bytes);
  fs.unlinkSync(f.manifestFile); execFileSync('mkfifo', [f.manifestFile]);
  await assert.rejects(f.runtime.importCheckpoint(f.checkpoint, f.plan, f.options), /regular file/);
});

test('concurrent admissions converge on one verified imported identity', { skip: WIN_SKIP }, async t => {
  const f = fixture(t), other = new WorldRuntime({ directory: f.destination, backend: {} });
  const [a, b] = await Promise.all([f.runtime.importCheckpoint(f.checkpoint, f.plan, f.options), other.importCheckpoint(f.checkpoint, f.plan, f.options)]);
  assert.deepEqual(a.checkpoint, b.checkpoint); assert.equal([a, b].filter(v => !v.reused).length, 1);
  assert.equal(a.receipt.digest, b.receipt.digest);
  await f.runtime.validateCheckpoint(a.checkpoint, f.plan);
});

test('cancelled attempt publishes nothing; retry does not trust retained partial intent', async t => {
  const f = fixture(t), controller = new AbortController(); controller.abort();
  await assert.rejects(f.runtime.importCheckpoint(f.checkpoint, f.plan, { ...f.options, signal: controller.signal }), /abort/i);
  const attempts = fs.readdirSync(path.join(f.destination, 'checkpoint-imports')).map(name => JSON.parse(fs.readFileSync(path.join(f.destination, 'checkpoint-imports', name))));
  assert.equal(attempts.length, 1); assert.equal(attempts[0].status, 'failed');
  assert.equal(fs.readdirSync(path.join(f.destination, 'snapshots')).filter(name => !name.startsWith('.')).length, 0);
  assert.equal((await f.runtime.importCheckpoint(f.checkpoint, f.plan, f.options)).reused, false);
});

test('destination snapshot symlink cannot redirect an import outside owned storage', { skip: WIN_SKIP }, async t => {
  const f = fixture(t), outside = path.join(f.directory, 'outside'); fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(f.destination, 'snapshots'));
  await assert.rejects(f.runtime.importCheckpoint(f.checkpoint, f.plan, f.options), /destination symlink/);
  assert.deepEqual(fs.readdirSync(outside), []);
});

test('a valid archive hash inside an import staging directory cannot be used for restoration', async t => {
  const f = fixture(t), staging = path.join(f.destination, 'snapshots', '.import-pending');
  fs.mkdirSync(staging, { recursive: true });
  const copy = structuredClone(f.checkpoint); copy.volumes[0].file = path.join(staging, 'data.tar'); fs.writeFileSync(copy.volumes[0].file, f.bytes); seal(copy);
  await assert.rejects(f.runtime.validateCheckpoint(copy, f.plan), /staging is not admitted/);
});

test('actual importer SIGKILL during archive copy leaves no admitted checkpoint; retry verifies fresh bytes', { timeout: 60000 }, async t => {
  const f = fixture(t), size = 64 * 1024 ** 2, block = Buffer.alloc(1024 ** 2), hash = createHash('sha256');
  const fd = fs.openSync(f.file, 'w'); fs.ftruncateSync(fd, size); fs.closeSync(fd);
  for (let i = 0; i < 64; i++) hash.update(block);
  f.checkpoint.volumes[0].bytes = size; f.checkpoint.volumes[0].digest = 'sha256:' + hash.digest('hex');
  const options = persistChanged(f, f.checkpoint);
  const quota=new SnapshotStorage({directory:f.destination,maxBytes:2*size+16384});
  const url = new URL('../src/core/runtime.mjs',import.meta.url).href;
  const code = `import{WorldRuntime}from${JSON.stringify(url)};process.once('message',async v=>{const r=new WorldRuntime({directory:v.directory,backend:{maxArchiveBytes:67108864}});try{await r.importCheckpoint(v.checkpoint,v.plan,v.options);process.send({complete:true});process.disconnect();}catch{process.send({failed:true});process.disconnect();}});`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  const exited = once(child, 'exit'); let observedPartial = null;
  try {
    child.send({ directory: f.destination, checkpoint: f.checkpoint, plan: f.plan, options });
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
      const snapshots = path.join(f.destination, 'snapshots');
      if (fs.existsSync(snapshots)) for (const name of fs.readdirSync(snapshots).filter(n => n.startsWith('.import-'))) {
        const file = path.join(snapshots, name, 'data.tar');
        if (fs.existsSync(file)) { const copied = fs.statSync(file).size; if (copied > 0 && copied < size) observedPartial = { name, copied }; }
      }
      if (observedPartial) break;
      await new Promise(resolve => setTimeout(resolve, 2));
    }
    assert.ok(observedPartial, 'Must observe actual partial copy before injecting death');
    child.kill('SIGKILL'); const [, signal] = await exited; assert.equal(signal, 'SIGKILL');
  } finally { if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await exited; } }
  const snapshots = path.join(f.destination, 'snapshots');
  const held=quota.status();assert.equal(held.pending.length,1);assert.equal(held.pending[0].kind,'import');assert.ok(held.chargedBytes>=size);
  const partialFile=path.join(snapshots,observedPartial.name,'data.tar'),retainedPartialBytes=fs.statSync(partialFile).size;
  assert.equal(fs.readdirSync(snapshots).filter(name => !name.startsWith('.')).length, 0);
  const attempts = fs.readdirSync(path.join(f.destination, 'checkpoint-imports'));
  assert.equal(attempts.length, 1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.destination, 'checkpoint-imports', attempts[0]))).status, 'pending');
  const result = await f.runtime.importCheckpoint(f.checkpoint, f.plan, options);
  assert.equal(result.reused, false); assert.equal(result.receipt.bytes, size);
  await f.runtime.validateCheckpoint(result.checkpoint, f.plan);
  assert.equal(quota.status().pending.length,0);assert.equal(fs.statSync(partialFile).size,retainedPartialBytes);assert.ok(quota.status().retainedBytes>=size+retainedPartialBytes);assert.equal(quota.status().overBudget,false);
  const records=JSON.parse(fs.readFileSync(path.join(f.destination,'snapshot-storage','budget.json'))).requests;assert.equal(Object.values(records).filter(r=>r.reconciledAfterWriterDeath).length,1);
});

test('persisted import quota refuses before staging through runtime and standalone entry points',async t=>{
 const f=fixture(t);new SnapshotStorage({directory:f.destination,maxBytes:1});
 await assert.rejects(f.runtime.importCheckpoint(f.checkpoint,f.plan,f.options),e=>e.code==='STORAGE_FULL');
 await assert.rejects(importOwnedCheckpoint({checkpoint:f.checkpoint,plan:f.plan,directory:f.destination,...f.options}),e=>e.code==='STORAGE_FULL');
 assert.equal(fs.existsSync(path.join(f.destination,'snapshots')),false);assert.equal(fs.existsSync(path.join(f.destination,'checkpoint-imports')),false);
 fs.rmSync(path.join(f.destination,'snapshot-storage','budget.json'));
 await assert.rejects(importOwnedCheckpoint({checkpoint:f.checkpoint,plan:f.plan,directory:f.destination,...f.options}),/policy is missing/);
 assert.throws(()=>new SnapshotStorage({directory:f.destination,maxBytes:10000}),/policy is missing/);
 assert.equal(fs.existsSync(path.join(f.destination,'snapshots')),false);
});
test('import failure settles only unused bytes; valid reuse does not need new quota or source files',async t=>{
 const f=fixture(t),quota=new SnapshotStorage({directory:f.destination,maxBytes:10000});fs.writeFileSync(f.file,Buffer.alloc(f.bytes.length,65));
 await assert.rejects(f.runtime.importCheckpoint(f.checkpoint,f.plan,f.options),/copied archive digest mismatch/);assert.equal(quota.status().pending.length,0);assert.equal(quota.status().retainedBytes,f.bytes.length);
 fs.writeFileSync(f.file,f.bytes);const result=await f.runtime.importCheckpoint(f.checkpoint,f.plan,f.options);const status=quota.status();assert.equal(status.pending.length,0);assert.equal(status.chargedBytes,status.retainedBytes);
 fs.writeFileSync(path.join(f.destination,'snapshots','existing-retained.bin'),Buffer.alloc(10000));assert.equal(quota.status().overBudget,true);fs.rmSync(f.sourceDirectory,{recursive:true});const before=quota.status();
 assert.equal((await importOwnedCheckpoint({checkpoint:f.checkpoint,plan:f.plan,directory:f.destination,...f.options})).reused,true);assert.deepEqual(quota.status(),before);assert.equal((await f.runtime.validateCheckpoint(result.checkpoint,f.plan)),undefined);
});
test('competing imports cannot consume one staging allowance twice',async t=>{
 const f=fixture(t),data=Buffer.alloc(4*1024*1024,3);fs.writeFileSync(f.file,data);f.checkpoint.volumes[0].bytes=data.length;f.checkpoint.volumes[0].digest=digest(data);const options=persistChanged(f,f.checkpoint);
 const quota=new SnapshotStorage({directory:f.destination,maxBytes:data.length+16384});const results=await Promise.allSettled([f.runtime.importCheckpoint(f.checkpoint,f.plan,options),importOwnedCheckpoint({checkpoint:f.checkpoint,plan:f.plan,directory:f.destination,...options})]);
 assert.equal(results.filter(r=>r.status==='fulfilled').length,1);const failed=results.find(r=>r.status==='rejected');assert.equal(failed.reason.code,'STORAGE_FULL');assert.equal(quota.status().pending.length,0);assert.equal(quota.status().overBudget,false);assert.equal(fs.readdirSync(path.join(f.destination,'snapshots')).length,1);
});
