import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  buildNerveGraph,
  deriveNerveGraphId,
  issueNerveGraphReceipt,
  nerveCausalAssurance,
  nerveCertificationFailure,
  nerveCertifies,
  verifyNerveGraphIntegrity,
  verifyNerveGraphReceipt,
} from '../dist/runtime/nerve-graph.js';

// Characterisation of the current binary certification gate: which gaps the
// graph emits for which constructs, which of them block, and how scope reads
// the repository universe.

const roots = [];
const pkg = '{"name":"fixture","version":"1.0.0","type":"module"}';
async function repo(files) {
  const root = await mkdtemp(join(tmpdir(), 'resolve-nerve-cert-'));
  roots.push(root);
  for (const [path, body] of Object.entries({ 'package.json': pkg, ...files })) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), body);
  }
  return root;
}
test.after(async () => { await Promise.all(roots.map(root => rm(root, { recursive: true, force: true }))); });
const graphOf = async (files, root = 'src/a.ts', anchors = []) => buildNerveGraph(await repo(files), [root], ['package.json'], undefined, undefined, undefined, anchors);
const gaps = graph => {
  const nodes = new Map(graph.nodes.map(node => [node.id, node]));
  return graph.uncertainties.map(gap => ({ kind: gap.kind, blocking: gap.blocking, node: gap.nodeId === null ? null : nodes.get(gap.nodeId)?.name ?? gap.nodeId })).sort((a, b) => `${a.kind}${a.node}`.localeCompare(`${b.kind}${b.node}`));
};
const rederive = graph => { graph.certifiable = !graph.uncertainties.some(({ blocking }) => blocking); graph.graphId = deriveNerveGraphId(graph); return graph; };

test('a closed, fully static graph certifies at both scopes and verifies its derived fields', async () => {
  const graph = await graphOf({ 'src/a.ts': 'import { b } from "./b";\nexport function a(x: number) { return b(x) + 1; }\n', 'src/b.ts': 'export function b(x: number) { return x * 2; }\n' });
  assert.deepEqual(graph.uncertainties, []);
  assert.equal(graph.certifiable, true);
  assert.equal(graph.universe.status, 'closed');
  assert.equal(graph.universe.gapCount, 0);
  assert.equal(nerveCertificationFailure(graph), null);
  assert.equal(nerveCertificationFailure(graph, 'bounded-cone'), null);
  assert.equal(nerveCertifies(graph), true);
  verifyNerveGraphIntegrity(graph);
  const key = new Uint8Array(32).fill(3);
  verifyNerveGraphReceipt(issueNerveGraphReceipt(graph, key), graph, key);
});

test('an outbound endpoint request blocks; its response/error ports are non-blocking upstream premises', async () => {
  const graph = await graphOf({ 'src/a.ts': 'export async function a() { const r = await fetch("https://api.example.com/v1/items"); return r.json(); }\n' });
  assert.deepEqual(gaps(graph), [
    { kind: 'external-visibility', blocking: false, node: 'https://api.example.com|GET:/v1/items#error' },
    { kind: 'external-visibility', blocking: true, node: 'https://api.example.com|GET:/v1/items#request' },
    { kind: 'external-visibility', blocking: false, node: 'https://api.example.com|GET:/v1/items#response' },
  ]);
  assert.ok(graph.uncertainties.every(gap => gap.closure === 'topology-registry'));
  assert.match(graph.uncertainties.find(gap => gap.blocking).reason, /can carry this change to producers or consumers outside the scanned source closure/);
  assert.ok(graph.uncertainties.filter(gap => !gap.blocking).every(gap => /is an upstream premise/.test(gap.reason)));
  assert.equal(graph.certifiable, false);
  assert.equal(graph.universe.status, 'closed');
  for (const scope of ['global', 'bounded-cone']) assert.equal(nerveCertificationFailure(graph, scope), 'observed causal cone has 1 blocking visibility gap(s)');
  // Non-blocking gaps alone never fail certification.
  const downgraded = structuredClone(graph);
  downgraded.uncertainties = downgraded.uncertainties.map(gap => ({ ...gap, blocking: false }));
  rederive(downgraded);
  assert.equal(downgraded.certifiable, true);
  assert.equal(nerveCertificationFailure(downgraded), null);
});

test('dynamic module selection and unresolved local imports are blocking completeness gaps', async () => {
  const dynamic = await graphOf({ 'src/a.ts': 'export async function a(name: string) { return import(name); }\n' });
  assert.deepEqual(gaps(dynamic), [{ kind: 'dynamic-resource', blocking: true, node: 'src/a.ts#a' }]);
  assert.equal(nerveCertificationFailure(dynamic, 'bounded-cone'), 'observed causal cone has 1 blocking visibility gap(s)');
  const unresolved = await graphOf({ 'src/a.ts': 'import { x } from "./missing";\nexport function a() { return x; }\n' });
  assert.deepEqual(gaps(unresolved).map(({ kind, blocking }) => `${kind}:${blocking}`), ['symbol-fallback:false', 'unresolved-import:true']);
  assert.equal(nerveCertificationFailure(unresolved), 'observed causal cone has 1 blocking visibility gap(s)');
});

test('global scope requires a closed repository universe; bounded-cone certifies the observed cone only', async () => {
  const files = { 'src/a.ts': 'export function a(x: number) { return x + 1; }\n', 'src/c.ts': 'export async function c(n: string) { return import(n); }\n' };
  // With a symbol anchor the off-cone gap stays in the open-universe digest.
  const anchored = await graphOf(files, 'src/a.ts', [{ path: 'src/a.ts', symbol: 'a' }]);
  assert.deepEqual(anchored.uncertainties, []);
  assert.equal(anchored.certifiable, true);
  assert.equal(anchored.universe.status, 'open');
  assert.equal(anchored.universe.gapCount, 1);
  assert.deepEqual(anchored.universe.gapKinds, [{ kind: 'dynamic-resource', count: 1 }]);
  assert.deepEqual(anchored.universe.exampleEvidencePaths, ['src/c.ts']);
  assert.equal(anchored.globalGapActionPlan.gapCount, 1);
  assert.equal(nerveCertificationFailure(anchored, 'global'), 'repository topology universe is open with 1 off-cone gap(s)');
  assert.equal(nerveCertificationFailure(anchored), 'repository topology universe is open with 1 off-cone gap(s)');
  assert.equal(nerveCertificationFailure(anchored, 'bounded-cone'), null);
  assert.equal(nerveCertifies(anchored, 'bounded-cone'), true);
  assert.equal(nerveCertifies(anchored), false);
  verifyNerveGraphIntegrity(anchored);
  // Without an anchor the file/component envelope is the completeness boundary:
  // an off-cone gap in the same owner becomes a blocking analysis-incomplete gap.
  const envelope = await graphOf(files);
  assert.deepEqual(gaps(envelope), [{ kind: 'analysis-incomplete', blocking: true, node: 'src/a.ts' }]);
  assert.match(envelope.uncertainties[0].reason, /off-cone analyzer gap\(s\)/);
  assert.equal(envelope.universe.status, 'open');
  assert.equal(nerveCertificationFailure(envelope, 'bounded-cone'), 'observed causal cone has 1 blocking visibility gap(s)');
});

test('certification gate precedence over derived flags, type contracts, universe and invariant views', async () => {
  const base = await graphOf({ 'src/a.ts': 'export function a(x: number) { return x + 1; }\n' });
  // The derived flag alone is authoritative even with no listed blocking gaps.
  assert.equal(nerveCertificationFailure({ ...base, certifiable: false }), 'observed causal cone has 0 blocking visibility gap(s)');
  // A listed blocking gap fails even if the flag was left stale.
  assert.equal(nerveCertificationFailure({ ...base, uncertainties: [{ id: 'gap:x', kind: 'analysis-incomplete', blocking: true, nodeId: null, evidencePath: 'src/a.ts', reason: 'x', closure: 'source-inspection' }] }), 'observed causal cone has 1 blocking visibility gap(s)');
  // Missing universe evidence is treated as open under global scope.
  const { universe: _universe, ...noUniverse } = base;
  assert.equal(nerveCertificationFailure(noUniverse), 'repository topology universe is open with unknown off-cone gap(s)');
  assert.equal(nerveCertificationFailure(noUniverse, 'bounded-cone'), null);
  // Unresolved or ambiguous type contracts block only the global claim.
  const typed = { ...base, typeDependencies: [
    { fromPath: 'src/a.ts', specifier: './t', candidates: [], diagnostics: [] },
    { fromPath: 'src/a.ts', specifier: './u', candidates: ['src/u.ts', 'src/v.ts'], diagnostics: [] },
    { fromPath: 'src/a.ts', specifier: './w', candidates: ['src/w.ts'], diagnostics: ['warn'] },
    { fromPath: 'src/a.ts', specifier: './ok', candidates: ['src/ok.ts'], diagnostics: [] },
  ] };
  assert.equal(nerveCertificationFailure(typed), 'type contract view has 3 unresolved or ambiguous compiler dependency/dependencies');
  assert.equal(nerveCertificationFailure(typed, 'bounded-cone'), null);
  // A cone failure is reported before type or universe failures.
  assert.equal(nerveCertificationFailure({ ...typed, certifiable: false, universe: undefined }), 'observed causal cone has 0 blocking visibility gap(s)');
  // The state-invariant view is gated recursively at the same scope.
  assert.equal(nerveCertificationFailure({ ...base, invariantDomain: { ...base, certifiable: false } }), 'state-invariant scope: observed causal cone has 0 blocking visibility gap(s)');
  assert.equal(nerveCertificationFailure({ ...base, invariantDomain: { ...base, universe: { ...base.universe, status: 'open', gapCount: 2 } } }, 'global'), 'state-invariant scope: repository topology universe is open with 2 off-cone gap(s)');
  assert.equal(nerveCertificationFailure({ ...base, invariantDomain: { ...base, universe: { ...base.universe, status: 'open', gapCount: 2 } } }, 'bounded-cone'), null);
});

test('integrity verification rejects a flipped certifiable flag or a silently downgraded gap', async () => {
  const graph = await graphOf({ 'src/a.ts': 'export async function a() { return fetch("https://api.example.com/v1/items"); }\n' });
  verifyNerveGraphIntegrity(graph);
  assert.throws(() => verifyNerveGraphIntegrity({ ...graph, certifiable: true }), /derived certifiability/);
  const downgraded = structuredClone(graph);
  downgraded.uncertainties = downgraded.uncertainties.map(gap => ({ ...gap, blocking: false }));
  downgraded.certifiable = true;
  assert.throws(() => verifyNerveGraphIntegrity(downgraded), /does not match its exact content/);
  const key = new Uint8Array(32).fill(3);
  const receipt = issueNerveGraphReceipt(graph, key);
  assert.throws(() => verifyNerveGraphReceipt(receipt, rederive(downgraded), key), /does not bind the exact graph/);
});

test('the causal grade is certified exactly when the binary gate passes, and lists every blocking gap', async () => {
  const cases = {
    closed: await graphOf({ 'src/a.ts': 'export function a(x: number) { return x + 1; }\n' }, 'src/a.ts', [{ path: 'src/a.ts', symbol: 'a' }]),
    endpoint: await graphOf({ 'src/a.ts': 'export async function a() { const r = await fetch("https://api.example.com/v1/items"); return r.json(); }\n' }),
    dynamic: await graphOf({ 'src/a.ts': 'export async function a(name: string) { return import(name); }\n' }),
    unresolved: await graphOf({ 'src/a.ts': 'import { x } from "./missing";\nexport function a() { return x; }\n' }),
    anchoredOpenUniverse: await graphOf({ 'src/a.ts': 'export function a(x: number) { return x + 1; }\n', 'src/c.ts': 'export async function c(n: string) { return import(n); }\n' }, 'src/a.ts', [{ path: 'src/a.ts', symbol: 'a' }]),
  };
  const observed = {};
  for (const [name, graph] of Object.entries(cases)) for (const scope of ['global', 'bounded-cone']) {
    const assurance = nerveCausalAssurance(graph, scope);
    const failure = nerveCertificationFailure(graph, scope);
    assert.equal(assurance.grade === 'certified', failure === null, `${name}/${scope}`);
    const blockingIds = graph.uncertainties.filter(gap => gap.blocking).map(({ id }) => id);
    assert.deepEqual(assurance.gaps.filter(gap => gap.scope !== 'analysis').map(({ id }) => id), [...blockingIds].sort(), `${name}/${scope}`);
    observed[`${name}/${scope}`] = `${assurance.grade}:${assurance.units.proven}/${assurance.units.total}:${assurance.gaps.map(gap => `${gap.kind}@${gap.scope}`).join(',')}`;
  }
  assert.deepEqual(observed, {
    'closed/global': 'certified:1/1:',
    'closed/bounded-cone': 'certified:1/1:',
    'endpoint/global': 'partial:4/5:external-visibility@node',
    'endpoint/bounded-cone': 'partial:4/5:external-visibility@node',
    'dynamic/global': 'partial:0/1:dynamic-resource@node',
    'dynamic/bounded-cone': 'partial:0/1:dynamic-resource@node',
    // The import gap sits on the file that symbol a refines: path-scoped.
    'unresolved/global': 'partial:0/1:unresolved-import@path',
    'unresolved/bounded-cone': 'partial:0/1:unresolved-import@path',
    'anchoredOpenUniverse/global': 'partial:0/1:universe-open@analysis',
    'anchoredOpenUniverse/bounded-cone': 'certified:1/1:',
  });
});
