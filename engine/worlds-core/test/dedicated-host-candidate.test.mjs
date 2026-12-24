import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { AssuranceSourceCapabilityBroker } from '../src/assurance/assurance-source-capability.mjs';

const execute = promisify(execFile);
const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid' };
const git = async (root, ...args) => (await execute('git', ['-C', root, ...args], { env })).stdout.trim();
const scope = { tenantId: 'tenant-dedicated', repositoryId: 'repo-a', sourceAccessRef: 'source-ref-1' };

/** One granted base on a dedicated host's checkout and a pull-request head
 * that exists only on the worker: its bytes arrive as a merge patch. */
async function world() {
  const root = await mkdtemp(join(tmpdir(), 'pw-dedicated-candidate-'));
  const source = join(root, 'source'), worker = join(root, 'worker'), cacheDirectory = join(root, 'cache'), grantStateDirectory = join(root, 'grants');
  await mkdir(cacheDirectory, { mode: 0o700 }); await mkdir(grantStateDirectory, { mode: 0o700 });
  await execute('git', ['init', '-q', '-b', 'main', source], { env });
  await writeFile(join(source, 'app.py'), 'def check(user, password):\n    return user == "a"\n');
  await git(source, 'add', 'app.py'); await git(source, 'commit', '-qm', 'base');
  const base = await git(source, 'rev-parse', 'HEAD');
  await execute('git', ['clone', '-q', source, worker], { env });
  await writeFile(join(worker, 'app.py'), 'def check(user, password):\n    return user == "a" and password == "b"\n');
  await git(worker, 'commit', '-qam', 'head');
  const head = await git(worker, 'rev-parse', 'HEAD'), headTree = await git(worker, 'rev-parse', 'HEAD^{tree}');
  const patch = (await execute('git', ['-C', worker, 'diff', '--no-ext-diff', '--no-textconv', '--full-index', '--binary', base, headTree, '--'], { env })).stdout;
  const patchDigest = `sha256:${createHash('sha256').update(patch).digest('hex')}`;
  const broker = new AssuranceSourceCapabilityBroker({ sources: [], cacheDirectory, grantStateDirectory });
  broker.issue({ ...scope, generation: broker.generation, revision: base, root: source, revisionPolicy: 'exact', grantGeneration: 1 });
  return { root, source, broker, base, head, headTree, patch, patchDigest, cacheDirectory };
}
const check = (broker, revision, sourceAccessRef = scope.sourceAccessRef) => broker.check({ ...scope, sourceAccessRef, revision });

test('a dedicated host materializes a pull-request merge only from its exact granted base and grants only that derived revision', async () => {
  const { root, source, broker, base, head, headTree, patch, patchDigest } = await world();
  try {
    const request = { ...scope, baseRevision: base, patch, patchDigest, expectedTree: headTree };
    // The paid lane's legacy route stays closed under provisioned grants.
    const { expectedTree: _tree, ...legacy } = request;
    await assert.rejects(broker.admitCandidate(legacy), error => error.code === 'CANDIDATE_LEASE_REQUIRED');

    const candidate = await broker.admitDedicatedHostCandidate(request);
    assert.deepEqual([candidate.baseRevision, candidate.patchDigest, candidate.tree], [base, patchDigest, headTree]);
    assert.deepEqual(candidate.sourceAuthority, { sourceAccessRef: scope.sourceAccessRef, grantGeneration: 1 });
    assert.equal('repository' in candidate, false, 'no host path leaves the broker');
    assert.notEqual(candidate.revision, base);
    assert.equal(await git(source, 'rev-parse', 'HEAD'), base, 'the granted checkout is never touched');
    assert.deepEqual(await check(broker, candidate.revision), { status: 'active', ...scope, revision: candidate.revision, generation: broker.generation, grantGeneration: 1 });
    const resolved = await broker.resolve({ ...scope, revision: candidate.revision });
    assert.match(await readFile(join(resolved.repository, 'app.py'), 'utf8'), /password == "b"/, 'the candidate workspace holds the head bytes');
    assert.notEqual(resolved.repository, source, 'each candidate is its own workspace beside the granted checkout');
    const { cleanupReceipt, ...identity } = candidate;
    assert.equal(cleanupReceipt.temporaryRemoved, true, 'the materialization workspace is removed');
    const { cleanupReceipt: _again, ...replayed } = await broker.admitDedicatedHostCandidate(request);
    assert.deepEqual(replayed, identity, 'the same exact pair is admitted once');

    // Nothing else is granted: not the worker's head commit, not an arbitrary revision.
    assert.equal((await check(broker, head)).status, 'awaiting-provisioning');
    await assert.rejects(broker.resolve({ ...scope, revision: head }), /does not contain the requested immutable revision|does not grant/);
    assert.equal((await check(broker, 'f'.repeat(40))).status, 'awaiting-provisioning');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a dedicated-host merge is refused for another base, another tree, another grant or a derived base', async () => {
  const { root, source, broker, base, headTree, patch, patchDigest } = await world();
  try {
    const request = { ...scope, baseRevision: base, patch, patchDigest, expectedTree: headTree };
    await assert.rejects(broker.admitDedicatedHostCandidate({ ...request, sourceAccessRef: 'source-ref-other' }), /source grant is not active/);
    await assert.rejects(broker.admitDedicatedHostCandidate({ ...request, extra: true }), /Invalid dedicated-host candidate/);
    const tampered = await broker.admitDedicatedHostCandidate({ ...request, expectedTree: 'e'.repeat(40) }).then(() => null, error => error);
    assert.equal(tampered?.code, 'CANDIDATE_TREE_MISMATCH');
    const candidate = await broker.admitDedicatedHostCandidate(request);
    // A tree mismatch retired its materialization; the honest request recreated it.
    await assert.rejects(broker.admitDedicatedHostCandidate({ ...request, baseRevision: candidate.revision }), /granted base revision/);

    // A new grant epoch (a refresh) never inherits candidates of the previous one.
    broker.revoke({ ...scope, generation: broker.generation });
    broker.issue({ ...scope, sourceAccessRef: 'source-ref-2', generation: broker.generation, revision: base, root: source, revisionPolicy: 'exact', grantGeneration: 2 });
    assert.equal((await check(broker, candidate.revision, 'source-ref-2')).status, 'awaiting-provisioning');
    assert.equal((await check(broker, base, 'source-ref-2')).status, 'active');
  } finally { await rm(root, { recursive: true, force: true }); }
});
