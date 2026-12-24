import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { assuranceDigest } from '@thewrkr/worlds';
import { sealBoundaryInventory } from '@thewrkr/worlds/boundary-inventory';
import { admitProcessWorldPlan, processWorldPlanJsonSchema } from '@thewrkr/worlds/process-world';
import { sealWorldExecutionReceipt } from '@thewrkr/worlds/world-receipt';
import { anchorProcessWorld, trustedProcessWorldAdapter, verifyProcessWorldDiscovery, verifyProcessWorldExecution } from '../dist/service/process-world-verification.js';
import { createAssuranceSpineHttpHandler } from '../dist/service/assurance-spine.js';

const revision = 'a'.repeat(40);
const source = 'import os, sys, time\nname = os.environ.get("PW_NAME")\nprint(name, time.time())\n';
const digest = `sha256:${createHash('sha256').update(source).digest('hex')}`;
const trusted = { id: 'process-world', version: '1.0.0', implementationDigest: `sha256:${'1'.repeat(64)}`, conformanceDigest: `sha256:${'2'.repeat(64)}` };
const anchor = line => ({ path: 'cli.py', startLine: line, endLine: line, sourceDigest: digest });
const candidate = (coordinate, line, operations, capabilities, extra = {}) => ({ tier: 'process', coordinate, anchors: [anchor(line)], operations, capabilities, completeness: 'exact', openFindings: [], ...extra });
const inventory = (adapter = trusted) => sealBoundaryInventory({ source: { repository: 'repo-a', revision }, entry: { path: 'cli.py', symbol: null }, adapter,
  gaps: [{ code: 'external-code-unscanned', detail: 'Standard-library code is not scanned.', anchors: [] }],
  candidates: [
    candidate({ kind: 'process', channel: 'env', name: 'PW_NAME' }, 2, ['read'], ['supply']),
    candidate({ kind: 'process', channel: 'stdout', name: null }, 3, ['write'], ['observe']),
    candidate({ kind: 'clock', source: 'wall' }, 3, ['time.time'], ['time']),
    candidate({ kind: 'random', source: 'pseudo' }, 3, ['random.random'], ['seed'], { completeness: 'open', openFindings: [{ code: 'dynamic-seed', detail: 'Seeded from a computed value.' }] }),
  ] });
const mechanisms = { process: 'process-input', clock: 'preload-clock' };
function evidence({ adapter = trusted, installed = true, runs = 2, clock = true, stdout = 'Ada 1704067200.0\n' } = {}) {
  const sealed = inventory(adapter);
  const id = test => sealed.candidates.find(item => test(item.coordinate)).id;
  const plan = { kind: 'WorldsWorldPlan', version: 1, inventoryDigest: sealed.digest, inputs: { arguments: [], argv: [], env: { PW_NAME: 'Ada' }, stdin: null, files: [] },
    cuts: [{ candidateId: id(c => c.name === 'PW_NAME'), operations: ['read'], capabilities: ['supply'], controlId: null }, { candidateId: id(c => c.channel === 'stdout'), operations: ['write'], capabilities: ['observe'], controlId: null },
      ...(clock ? [{ candidateId: id(c => c.kind === 'clock'), operations: ['time.time'], capabilities: ['time'], controlId: null }] : [])],
    controls: null, networkModels: [], clock: clock ? { start: '2024-01-01T00:00:00.000Z', stepMs: 0 } : null, randomSeed: null };
  const admission = admitProcessWorldPlan(plan, sealed, mechanisms);
  const observation = { exitCode: 0, stdout, stderr: '', writes: [{ path: '/app/out.log', change: 'added', digest: `sha256:${'f'.repeat(64)}`, bytes: 2, content: 'ok' }] };
  const receipt = sealWorldExecutionReceipt({ planDigest: admission.planDigest, inventoryDigest: sealed.digest, adapter,
    cuts: admission.plan.cuts.map(cut => ({ candidateId: cut.candidateId, mechanism: admission.mechanisms[cut.candidateId], basis: cut.candidateId === id(c => c.channel === 'stdout') ? 'live' : 'synthetic', calibration: null, installed, calls: installed ? 1 : 0, unused: [], unexpected: [], evidenceDigest: null })),
    escapes: [{ coordinate: { kind: 'filesystem', path: 'out.log', access: 'write' }, disposition: 'uncontrolled', attempts: 1, evidenceDigest: null }, ...(clock ? [] : [{ coordinate: { kind: 'clock', source: 'wall' }, disposition: 'uncontrolled', attempts: 1, evidenceDigest: null }])] }, admission);
  const output = { exitCode: 0, stdout, stderr: '', writes: [{ path: 'out.log', change: 'added', content: 'ok' }] };
  return { output, evidence: { kind: 'WorldsRepositoryExecutionEvidence', version: 1, source: { repositoryId: 'repo-a', revision }, outputDigest: assuranceDigest(output), determinismRuns: runs,
    processWorld: { kind: 'WorldsProcessWorldEvidence', version: 1, inventory: sealed, plan: admission.plan, mechanisms, receipt, observation, observationDigest: assuranceDigest(observation), control: { loads: 1, wallReads: 1, monotonicReads: 0, randomCalls: 0, randomBytes: 0, randomDeviceOpens: 0 } } } };
}
const verify = (value, overrides = {}) => verifyProcessWorldExecution({ evidence: value.evidence, output: value.output, revision, entryPath: 'cli.py', plan: value.evidence.processWorld?.plan, now: Date.parse('2026-01-01T00:00:00Z'), trusted, ...overrides });

test('a verified process world carries receipt fidelity per cut and names every gap', () => {
  const world = verify(evidence());
  assert.deepEqual(world.cuts.map(cut => [cut.coordinate.kind, cut.coordinate.channel ?? cut.coordinate.source, cut.fidelity.label]).sort(), [['clock', 'wall', 'simulated'], ['process', 'env', 'simulated'], ['process', 'stdout', 'live']]);
  assert.deepEqual(world.gaps.map(gap => gap.code).sort(), ['dynamic-seed', 'external-code-unscanned', 'uncontrolled-filesystem']);
  assert.equal(world.determinismRuns, 2);
  assert.ok(verify(evidence({ clock: false })).gaps.some(gap => gap.code === 'uncontrolled-clock'), 'an uncut clock read is a gap');
});

test('a cut installed by a runtime guest keeps its mechanism, and the runtime guest counters verify', () => {
  const runtime = { process: 'process-input', clock: 'runtime-clock' };
  const sealed = inventory();
  const id = test => sealed.candidates.find(item => test(item.coordinate)).id;
  const value = evidence();
  const plan = value.evidence.processWorld.plan;
  const admission = admitProcessWorldPlan(plan, sealed, runtime);
  const receipt = sealWorldExecutionReceipt({ planDigest: admission.planDigest, inventoryDigest: sealed.digest, adapter: trusted,
    cuts: admission.plan.cuts.map(cut => ({ candidateId: cut.candidateId, mechanism: admission.mechanisms[cut.candidateId], basis: cut.candidateId === id(c => c.channel === 'stdout') ? 'live' : 'synthetic', calibration: null, installed: true, calls: 1, unused: [], unexpected: [], evidenceDigest: null })),
    escapes: [{ coordinate: { kind: 'filesystem', path: 'out.log', access: 'write' }, disposition: 'uncontrolled', attempts: 1, evidenceDigest: null }] }, admission);
  const control = { loads: 0, wallReads: 1, monotonicReads: 0, randomCalls: 0, randomBytes: 0, randomDeviceOpens: 0, runtimeLoads: 1, wallAnswers: 1, monotonicAnswers: 0 };
  const world = verify({ ...value, evidence: { ...value.evidence, runtimeGuest: { kind: 'go-build-overlay', digest: `sha256:${'b'.repeat(64)}` }, processWorld: { ...value.evidence.processWorld, mechanisms: runtime, receipt, control } } });
  assert.deepEqual(world.cuts.filter(cut => cut.coordinate.kind === 'clock').map(cut => [cut.mechanism, cut.fidelity.label]), [['runtime-clock', 'simulated']], 'fidelity still comes from the receipt');
});

test('Resolve refuses an untrusted adapter, an uninstalled cut, an unreplayed world and an output the world did not observe', () => {
  assert.throws(() => verify(evidence({ adapter: { ...trusted, implementationDigest: `sha256:${'9'.repeat(64)}` } })), /untrusted process-world adapter/);
  assert.throws(() => verify(evidence({ installed: false })), /was not installed/);
  assert.throws(() => verify(evidence({ runs: 1 })), /not replayed/);
  const tampered = evidence();
  assert.throws(() => verify({ ...tampered, output: { ...tampered.output, stdout: 'Bob\n' } }), /differs from its sealed observation/);
  assert.throws(() => verify(evidence(), { entryPath: 'other.py' }), /different entry/);
  assert.throws(() => verify({ ...tampered, evidence: { ...tampered.evidence, processWorld: undefined } }), /lacks its process world receipt/);
  const asked = evidence();
  assert.throws(() => verify(asked, { plan: { ...asked.evidence.processWorld.plan, inputs: { ...asked.evidence.processWorld.plan.inputs, env: { PW_NAME: 'Bob' } } } }), /different world than the proof asked for/);
});

test('cut anchors must match the analysed bytes; an unanalysed file leaves a gap', () => {
  const world = verify(evidence());
  assert.equal(anchorProcessWorld(world, new Map([['cli.py', digest.slice(7)]])).gaps.length, world.gaps.length);
  assert.throws(() => anchorProcessWorld(world, new Map([['cli.py', 'b'.repeat(64)]])), /differs from the analysed source/);
  assert.ok(anchorProcessWorld(world, new Map()).gaps.some(gap => gap.code === 'cut-outside-analysis'));
});

test('a boundary discovery answer is checked and its schema rebuilt from the inventory', () => {
  const sealed = inventory();
  const answer = { kind: 'WorldsProcessWorldDiscovery', version: 1, language: 'python', inventory: sealed, mechanisms, planSchema: processWorldPlanJsonSchema(sealed, mechanisms) };
  assert.equal(verifyProcessWorldDiscovery(answer, { revision, entryPath: 'cli.py' }, trusted).inventory.digest, sealed.digest);
  assert.throws(() => verifyProcessWorldDiscovery({ ...answer, planSchema: { ...answer.planSchema, title: 'x' } }, { revision, entryPath: 'cli.py' }, trusted), /schema differs/);
  assert.throws(() => verifyProcessWorldDiscovery(answer, { revision, entryPath: 'other.py' }, trusted), /different entry/);
  assert.throws(() => verifyProcessWorldDiscovery(answer, { revision, entryPath: 'cli.py' }), /untrusted/);
  assert.equal(trustedProcessWorldAdapter().id, 'process-world');
  // The network part of the answer is verified too, never passed through.
  assert.throws(() => verifyProcessWorldDiscovery({ ...answer, network: { kind: 'WorldsNetworkWorldDiscovery', version: 1, inventory: sealed, mechanisms: { network: 'dns-gateway' }, standIns: [] } }, { revision, entryPath: 'cli.py' }, trusted), /untrusted network discovery/);
  assert.equal(verifyProcessWorldDiscovery(answer, { revision, entryPath: 'cli.py' }, trusted).network, undefined);
});

test('the boundary discovery route validates its request and forwards it', async () => {
  const seen = [];
  const handler = createAssuranceSpineHttpHandler({ spine: {}, authenticate: async value => value === 'Bearer t', processBoundaries: async body => { seen.push(body); return { kind: 'WorldsProcessWorldDiscovery' }; } });
  const post = body => handler(new Request('http://localhost/v1/assurance/boundaries/discover', { method: 'POST', headers: { authorization: 'Bearer t', 'content-type': 'application/json' }, body: JSON.stringify(body) }));
  const body = { tenantId: 't', repositoryId: 'r', sourceAccessRef: 's', revision, entryPath: 'cmd/cli/main.go' };
  const response = await post(body);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { kind: 'WorldsProcessWorldDiscovery' });
  assert.deepEqual(seen, [body]);
  for (const entryPath of ['/etc/passwd', '../x.py', 'a//b.py']) assert.notEqual((await post({ ...body, entryPath })).status, 200);
  assert.notEqual((await post({ ...body, extra: 1 })).status, 200);
  // Reviewed observations of a previous run are forwarded for Worlds to re-prove; a malformed list is refused.
  const observed = [{ protocol: 'https', authority: 'acme.tenants.example.com:443', receiptDigest: `sha256:${'e'.repeat(64)}`, attempts: 2, callers: [{ path: 'cmd/cli/main.go', line: 9 }] }];
  assert.equal((await post({ ...body, observed })).status, 200);
  assert.deepEqual(seen.at(-1), { ...body, observed });
  assert.notEqual((await post({ ...body, observed: [{ ...observed[0], callers: [] }] })).status, 200);
  assert.notEqual((await post({ ...body, observed: [{ ...observed[0], receiptDigest: 'x' }] })).status, 200);
});

export { evidence as processRun };
