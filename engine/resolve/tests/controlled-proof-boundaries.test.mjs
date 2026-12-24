import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { AssuranceSpine, topologyResponse } from '../dist/service/assurance-spine.js';
import { deriveNerveGraphId, nerveCausalAssurance, verifyNerveGraphIntegrity, verifyNerveGraphReceipt } from '../dist/runtime/nerve-graph.js';

// applyControlledProofBoundaries is private to the spine; exercise it through
// AssuranceSpine.analyze on a tiny repository. The fixture root `a` invokes two
// RPC operations directly and a third only through an owned helper.

const files = {
  'package.json': '{"name":"fixture","version":"1.0.0","type":"module"}',
  'src/a.ts': 'import { helper } from "./helper.js";\nexport async function a(client: any, id: string) {\n  const user = await client.users.get.query(id);\n  await client.audit.log.mutate(user);\n  await helper(client);\n  return user;\n}\n',
  'src/helper.ts': 'export async function helper(client: any) { return await client.billing.charge.mutate(1); }\n',
};
const key = new Uint8Array(32).fill(7);
let root;
test.before(async () => {
  root = await mkdtemp(join(tmpdir(), 'resolve-controlled-proof-'));
  for (const [path, body] of Object.entries(files)) { await mkdir(dirname(join(root, path)), { recursive: true }); await writeFile(join(root, path), body); }
});
test.after(async () => { await rm(root, { recursive: true, force: true }); });

const spine = () => new AssuranceSpine({ broker: { resolve: async () => ({ root, revision: 'rev-1', packageManifestPaths: ['package.json'] }) }, receiptKey: key });
const request = (overrides = {}) => ({ schemaVersion: 1, requestId: 'req-1', tenantId: 'tenant', repositoryId: 'repo', revision: 'rev-1', sourceAccessRef: 'source', scope: 'global', purpose: 'proof', rootPaths: ['src/a.ts'], rootAnchors: [{ path: 'src/a.ts', symbol: 'a' }], ...overrides });
const gapView = result => {
  const nodes = new Map(result.graph.nodes.map(node => [node.id, node]));
  return result.graph.uncertainties.map(gap => `${gap.kind}:${gap.blocking}:${gap.nodeId === null ? null : nodes.get(gap.nodeId)?.name ?? gap.nodeId}`).sort();
};
const blocking = ops => [
  `external-visibility:${!ops.includes('audit.log')}:unknown:rpc:audit.log#request@src/a.ts`,
  'external-visibility:true:unknown:rpc:billing.charge#request@src/helper.ts',
  `external-visibility:${!ops.includes('users.get')}:unknown:rpc:users.get#request@src/a.ts`,
  `resource-authority:${!ops.includes('audit.log')}:unknown:rpc:audit.log#request@src/a.ts`,
  'resource-authority:true:unknown:rpc:billing.charge#request@src/helper.ts',
  `resource-authority:${!ops.includes('users.get')}:unknown:rpc:users.get#request@src/a.ts`,
  'symbol-fallback:false:src/a.ts#a',
].sort();

test('without controls every direct and indirect RPC request port blocks the proof', async () => {
  const result = await spine().analyze(request());
  assert.deepEqual(gapView(result), blocking([]));
  assert.equal(result.graph.certifiable, false);
  assert.equal(result.certificationFailure, 'observed causal cone has 6 blocking visibility gap(s)');
  // The indirect effect reaches the root only as a may-invoke-effect summary, not a direct call.
  const nodes = new Map(result.graph.nodes.map(node => [node.id, node]));
  const fromRoot = result.graph.edges.filter(edge => result.graph.priorityRootNodeIds.includes(edge.from)).map(edge => `${edge.kind}->${nodes.get(edge.to).name}`).sort();
  assert.deepEqual(fromRoot.filter(item => item.includes('rpc:')), [
    'calls->unknown:rpc:audit.log#request@src/a.ts',
    'calls->unknown:rpc:users.get#request@src/a.ts',
    'may-invoke-effect->unknown:rpc:billing.charge#request@src/helper.ts',
  ]);
});

test('controls downgrade only matching external-visibility/resource-authority gaps on directly invoked operations', async () => {
  const one = await spine().analyze(request({ controlledBoundaries: { sourcePaths: ['src/a.ts'], operations: ['users.get'] } }));
  assert.deepEqual(gapView(one), blocking(['users.get']));
  assert.equal(one.certificationFailure, 'observed causal cone has 4 blocking visibility gap(s)');
  verifyNerveGraphIntegrity(one.graph);
  verifyNerveGraphReceipt(one.receipt, one.graph, key);

  const both = await spine().analyze(request({ controlledBoundaries: { sourcePaths: ['src/a.ts'], operations: ['users.get', 'audit.log'] } }));
  assert.deepEqual(gapView(both), blocking(['users.get', 'audit.log']));
  // The helper-owned operation stays blocking: it is not a direct call from the root.
  assert.equal(both.certificationFailure, 'observed causal cone has 2 blocking visibility gap(s)');
  assert.equal(both.graph.certifiable, false);
  // Downgrading changes the graph identity; it is not an in-place relabel.
  assert.notEqual(one.graph.graphId, both.graph.graphId);
});

test('operation names are normalized: rpc prefixes and procedure suffixes select the same operation', async () => {
  for (const operation of ['rpc:users.get', 'users.get.query', 'users.get.mutation']) {
    const result = await spine().analyze(request({ controlledBoundaries: { sourcePaths: ['src/a.ts'], operations: [operation] } }));
    assert.deepEqual(gapView(result), blocking(['users.get']), operation);
  }
  // One matching operation admits the request; unmatched siblings are ignored.
  const mixed = await spine().analyze(request({ controlledBoundaries: { sourcePaths: ['src/a.ts'], operations: ['users.get', 'nothing.here'] } }));
  assert.deepEqual(gapView(mixed), blocking(['users.get']));
});

test('controls that do not name a direct operation in the execution cone are refused', async () => {
  await assert.rejects(spine().analyze(request({ controlledBoundaries: { sourcePaths: ['src/a.ts'], operations: ['billing.charge'] } })), /Controlled proof operations do not match the execution cone/);
  await assert.rejects(spine().analyze(request({ controlledBoundaries: { sourcePaths: ['src/a.ts'], operations: ['nothing.here'] } })), /Controlled proof operations do not match the execution cone/);
  await assert.rejects(spine().analyze(request({ controlledBoundaries: { sourcePaths: ['src/helper.ts'], operations: ['billing.charge'] } })), /no direct source operation in the execution cone/);
  await assert.rejects(spine().analyze(request({ rootAnchors: [], controlledBoundaries: { sourcePaths: ['src/a.ts'], operations: ['users.get'] } })), /no direct source operation in the execution cone/);
});

test('request validation refuses malformed or non-proof controls before any analysis', async () => {
  const invalid = /Controlled proof boundaries are invalid/;
  for (const controlledBoundaries of [
    { sourcePaths: [], operations: ['users.get'] },
    { sourcePaths: ['src/a.ts'], operations: [] },
    { sourcePaths: ['./src/a.ts'], operations: ['users.get'] },
    { sourcePaths: ['src/a.ts'], operations: ['https://api.example.com|GET:/v1/items'] },
    { sourcePaths: ['src/a.ts'], operations: ['a b'] },
  ]) await assert.rejects(spine().analyze(request({ controlledBoundaries })), invalid, JSON.stringify(controlledBoundaries));
  await assert.rejects(spine().analyze(request({ purpose: 'impact', controlledBoundaries: { sourcePaths: ['src/a.ts'], operations: ['users.get'] } })), invalid);
  await assert.rejects(spine().analyze(request({ controlledBoundaries: { sourcePaths: ['src/a.ts'], operations: ['users.get'], bindings: [] } })), /binding provenance is invalid/);
});

test('a bounded pre-execution proof keeps its repository-level incompleteness gap blocking despite controls', async () => {
  const result = await spine().analyze(request({ scope: 'bounded-cone', controlledBoundaries: { sourcePaths: ['src/a.ts'], operations: ['users.get', 'audit.log'] } }));
  const deferred = result.graph.uncertainties.filter(gap => gap.nodeId === null);
  assert.equal(deferred.length, 1);
  assert.equal(deferred[0].kind, 'analysis-incomplete');
  assert.equal(deferred[0].blocking, true);
  assert.match(deferred[0].reason, /Pre-execution proof snapshot defers static causal enrichment/);
  assert.equal(result.certificationFailure, 'observed causal cone has 3 blocking visibility gap(s)');
  verifyNerveGraphIntegrity(result.graph);
});

test('controls record exactly what they downgraded as signed discharged uncertainties', async () => {
  const plain = await spine().analyze(request());
  assert.equal(plain.graph.dischargedUncertainties, undefined);
  const one = await spine().analyze(request({ controlledBoundaries: { sourcePaths: ['src/a.ts'], operations: ['users.get'] } }));
  const nodes = new Map(one.graph.nodes.map(node => [node.id, node]));
  const byId = new Map(one.graph.uncertainties.map(gap => [gap.id, gap]));
  const discharged = one.graph.dischargedUncertainties;
  assert.deepEqual(discharged.map(({ id, by }) => `${by}:${byId.get(id).kind}:${nodes.get(byId.get(id).nodeId).name}`).sort(), [
    'controlled-boundary:external-visibility:unknown:rpc:users.get#request@src/a.ts',
    'controlled-boundary:resource-authority:unknown:rpc:users.get#request@src/a.ts',
  ]);
  assert.deepEqual(discharged.map(({ id }) => id), discharged.map(({ id }) => id).sort());
  // Each discharged gap was blocking before the control and is non-blocking now.
  const before = new Map(plain.graph.uncertainties.map(gap => [gap.id, gap]));
  for (const { id } of discharged) { assert.equal(before.get(id).blocking, true); assert.equal(byId.get(id).blocking, false); }
  verifyNerveGraphIntegrity(one.graph);
  verifyNerveGraphReceipt(one.receipt, one.graph, key);
});

test('discharged uncertainties are bound into graph identity; tampering is rejected', async () => {
  const one = await spine().analyze(request({ controlledBoundaries: { sourcePaths: ['src/a.ts'], operations: ['users.get'] } }));
  const tamper = (edit) => { const graph = structuredClone(one.graph); edit(graph); return graph; };
  const rederive = graph => { graph.graphId = deriveNerveGraphId(graph); return graph; };
  // Silent edits break the graph id; re-derived edits break the signed receipt.
  for (const edit of [graph => { graph.dischargedUncertainties.pop(); }, graph => { delete graph.dischargedUncertainties; }, graph => { graph.dischargedUncertainties[0].by = 'executed-root'; }]) {
    assert.throws(() => verifyNerveGraphIntegrity(tamper(edit)), /does not match its exact content|discharged/i);
    const forged = tamper(edit);
    rederive(forged);
    assert.throws(() => verifyNerveGraphReceipt(one.receipt, forged, key), /does not bind the exact graph|discharged/i);
  }
  // A discharge must name a present, non-blocking uncertainty of its own kind.
  const blockingGap = one.graph.uncertainties.find(gap => gap.blocking);
  const invalid = [
    graph => { graph.dischargedUncertainties = [...graph.dischargedUncertainties, { id: blockingGap.id, by: 'controlled-boundary' }].sort((a, b) => a.id.localeCompare(b.id)); },
    graph => { graph.dischargedUncertainties = [...graph.dischargedUncertainties, { id: 'gap:absent', by: 'controlled-boundary' }].sort((a, b) => a.id.localeCompare(b.id)); },
    graph => { graph.dischargedUncertainties = [graph.dischargedUncertainties[0], graph.dischargedUncertainties[0]]; },
    graph => { graph.dischargedUncertainties = [...graph.dischargedUncertainties].reverse(); },
    graph => { graph.dischargedUncertainties = []; },
    graph => { graph.dischargedUncertainties = graph.dischargedUncertainties.map(item => ({ ...item, by: 'executed-root' })); },
    graph => { graph.dischargedUncertainties = graph.dischargedUncertainties.map(item => ({ ...item, by: 'simulated' })); },
  ];
  for (const edit of invalid) assert.throws(() => verifyNerveGraphIntegrity(rederive(tamper(edit))), /discharged uncertainty/i, edit.toString());
});

const analysisDigest = ({ digest: _digest, ...body }) => `sha256:${createHash('sha256').update(JSON.stringify(body)).digest('hex')}`;
const postExecution = { scope: 'bounded-cone', acquisitionPhase: 'post-execution', proofJobId: 'a'.repeat(64), proofAnalysisDigest: `sha256:${'b'.repeat(64)}` };
const postSpine = () => new AssuranceSpine({ broker: { resolve: async () => ({ root, revision: 'rev-1', packageManifestPaths: ['package.json'] }) }, receiptKey: key, proofJobEvidence: async () => new Set() });

test('the analysis binds a causal grade that lists every remaining gap and omits discharged ones', async () => {
  const both = await spine().analyze(request({ controlledBoundaries: { sourcePaths: ['src/a.ts'], operations: ['users.get', 'audit.log'] } }));
  const { causalAssurance } = both;
  assert.deepEqual(causalAssurance, nerveCausalAssurance(both.graph, 'global'));
  assert.equal(causalAssurance.grade, 'partial');
  // The binary gate still fails exactly as before; the grade refines it.
  assert.equal(both.certificationFailure, 'observed causal cone has 2 blocking visibility gap(s)');
  assert.deepEqual(causalAssurance.gaps.map(({ id }) => id), both.graph.uncertainties.filter(gap => gap.blocking).map(({ id }) => id).sort());
  const discharged = new Set(both.graph.dischargedUncertainties.map(({ id }) => id));
  assert.equal(discharged.size, 4);
  assert.ok(causalAssurance.gaps.every(({ id }) => !discharged.has(id)));
  assert.ok(causalAssurance.units.proven < causalAssurance.units.total);
  // The grade is inside the analysis digest.
  assert.equal(analysisDigest(both), both.digest);
  assert.notEqual(analysisDigest({ ...both, causalAssurance: { ...causalAssurance, units: { ...causalAssurance.units, proven: causalAssurance.units.total } } }), both.digest);
});

test('a pre-execution proof snapshot is deferred and lists its deferral gap', async () => {
  const result = await spine().analyze(request({ scope: 'bounded-cone', controlledBoundaries: { sourcePaths: ['src/a.ts'], operations: ['users.get', 'audit.log'] } }));
  assert.equal(result.causalAssurance.grade, 'deferred');
  const deferral = result.causalAssurance.gaps.filter(gap => gap.nodeId === null);
  assert.equal(deferral.length, 1);
  assert.equal(deferral[0].kind, 'analysis-incomplete');
  assert.match(deferral[0].reason, /Pre-execution proof snapshot defers static causal enrichment/);
  assert.equal(deferral[0].location.path, 'src/a.ts');
  assert.equal(result.causalAssurance.gaps.length, 3);
  assert.deepEqual(result.causalAssurance, nerveCausalAssurance(result.graph, 'bounded-cone', { preExecutionProof: true }));
});

test('a post-execution proof is partial with exactly the unclosed helper operation gaps', async () => {
  const result = await postSpine().analyze(request({ ...postExecution, controlledBoundaries: { sourcePaths: ['src/a.ts'], operations: ['users.get', 'audit.log'] } }));
  assert.equal(result.certificationFailure, 'observed causal cone has 2 blocking visibility gap(s)');
  assert.equal(result.causalAssurance.grade, 'partial');
  const nodes = new Map(result.graph.nodes.map(node => [node.id, node]));
  assert.deepEqual(result.causalAssurance.gaps.map(gap => `${gap.kind}:${gap.scope}:${nodes.get(gap.nodeId)?.name}:${gap.affectedUnits}`).sort(), [
    'external-visibility:node:unknown:rpc:billing.charge#request@src/helper.ts:1',
    'resource-authority:node:unknown:rpc:billing.charge#request@src/helper.ts:1',
  ]);
  assert.equal(result.causalAssurance.units.proven, result.causalAssurance.units.total - 1);
  verifyNerveGraphIntegrity(result.graph);
});

test('the topology view passes the causal grade and discharged uncertainties through', async () => {
  const one = await spine().analyze(request({ controlledBoundaries: { sourcePaths: ['src/a.ts'], operations: ['users.get'] } }));
  const view = topologyResponse(one);
  assert.deepEqual(view.causalAssurance, one.causalAssurance);
  assert.equal(view.certificationFailure, one.certificationFailure);
  const gaps = new Map(one.graph.uncertainties.map(gap => [gap.id, gap]));
  assert.deepEqual(view.dischargedUncertainties, one.graph.dischargedUncertainties.map(({ id, by }) => {
    const gap = gaps.get(id);
    return { id, by, kind: gap.kind, reason: gap.reason, nodeId: gap.nodeId, evidencePath: gap.evidencePath };
  }));
  assert.deepEqual(topologyResponse(await spine().analyze(request())).dischargedUncertainties, []);
});

test('the durable frontier certification is derived from the grade', async () => {
  const prepared = await spine().prepareAnalysis(request({ controlledBoundaries: { sourcePaths: ['src/a.ts'], operations: ['users.get'] } }), new AbortController().signal, async () => {});
  assert.equal(prepared.reference.certification, 'incomplete');
});
