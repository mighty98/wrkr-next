import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { assuranceDigest } from '@thewrkr/worlds';
import { buildNerveGraph, nerveCausalAssurance, nerveCertificationFailure } from '../dist/runtime/nerve-graph.js';
import { AssuranceSpine, analysisCertification, topologyResponse } from '../dist/service/assurance-spine.js';

// Graded assurance: a deterministic causal grade over the same facts the
// binary certification gate reads. Every blocking gap is listed and counted.

const roots = [];
const pkg = '{"name":"fixture","version":"1.0.0","type":"module"}';
async function repo(files) {
  const root = await mkdtemp(join(tmpdir(), 'resolve-causal-assurance-'));
  roots.push(root);
  for (const [path, body] of Object.entries({ 'package.json': pkg, ...files })) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), body);
  }
  return root;
}
test.after(async () => { await Promise.all(roots.map(root => rm(root, { recursive: true, force: true }))); });
const graphOf = async (files, root = 'src/a.ts', anchors = []) => buildNerveGraph(await repo(files), [root], ['package.json'], undefined, undefined, undefined, anchors);
const names = (graph, ids) => { const nodes = new Map(graph.nodes.map(node => [node.id, node])); return ids.map(id => nodes.get(id)?.name ?? id).sort(); };
const gap = (overrides) => ({ id: 'gap:injected', kind: 'analysis-incomplete', blocking: true, nodeId: null, evidencePath: 'elsewhere/x.ts', reason: 'injected', closure: 'source-inspection', ...overrides });
const NATIVE = 'Native compiler history is only partially admitted; retained progress remains available.';

/** The load-bearing invariant: the grade is the certification gate, refined. */
function assertGateAgrees(graph, scope = 'global', conditions = {}) {
  const assurance = nerveCausalAssurance(graph, scope, conditions);
  const failure = nerveCertificationFailure(graph, scope) ?? (conditions.nativeCompilerHistoryPartial ? NATIVE : null);
  assert.equal(assurance.grade === 'certified', failure === null, `grade ${assurance.grade} vs failure ${failure}`);
  assert.equal(assurance.gaps.length === 0, failure === null);
  assert.equal(assurance.units.proven === assurance.units.total, failure === null);
  assert.ok(assurance.units.total > 0 && assurance.units.proven >= 0 && assurance.units.proven <= assurance.units.total);
  assert.equal(assurance.gapsDigest, assuranceDigest(assurance.gaps));
  assert.deepEqual(assurance.gaps.map(({ id }) => id), assurance.gaps.map(({ id }) => id).sort());
  for (const item of assurance.gaps) assert.ok(item.affectedUnits >= 1 && item.affectedUnits <= assurance.units.total);
  return assurance;
}

test('a closed static graph is certified: every unit proven, no gaps, empty-gap digest', async () => {
  const graph = await graphOf({ 'src/a.ts': 'import { b } from "./b";\nexport function a(x: number) { return b(x) + 1; }\n', 'src/b.ts': 'export function b(x: number) { return x * 2; }\n' }, 'src/a.ts', [{ path: 'src/a.ts', symbol: 'a' }]);
  const assurance = assertGateAgrees(graph);
  // Files refined by symbol units and non-causal kinds are not counted; the
  // non-blocking symbol-fallback gap is not a certification gap.
  assert.deepEqual(assurance, { version: 1, grade: 'certified', units: { total: 2, proven: 2 }, gaps: [], gapsDigest: assuranceDigest([]) });
  assert.equal(nerveCausalAssurance(graph, 'bounded-cone').grade, 'certified');
});

test('a gap on a unit is node-scoped and affects exactly that unit', async () => {
  const graph = await graphOf({ 'src/a.ts': 'export async function a() { const r = await fetch("https://api.example.com/v1/items"); return r.json(); }\n' });
  const assurance = assertGateAgrees(graph);
  // Three endpoint ports plus two symbols; package and refined file excluded.
  assert.equal(assurance.units.total, 5);
  assert.equal(assurance.grade, 'partial');
  assert.equal(assurance.gaps.length, 1);
  const [only] = assurance.gaps;
  const blocking = graph.uncertainties.find(item => item.blocking);
  assert.deepEqual(only, {
    id: blocking.id, kind: 'external-visibility', reason: blocking.reason, closure: 'topology-registry', scope: 'node',
    nodeId: blocking.nodeId, location: { path: 'src/a.ts', symbol: null, startLine: null }, affectedUnits: 1,
  });
  assert.deepEqual(assurance.units, { total: 5, proven: 4 });
  assert.deepEqual(names(graph, [only.nodeId]), ['https://api.example.com|GET:/v1/items#request']);
});

test('a gap on a refined non-unit is path-scoped over units sharing its evidence paths', async () => {
  const files = { 'src/a.ts': 'export function a(x: number) { return x + 1; }\n', 'src/c.ts': 'export async function c(n: string) { return import(n); }\n' };
  const graph = await graphOf(files);
  const assurance = assertGateAgrees(graph, 'bounded-cone');
  // The analysis-incomplete gap sits on file src/a.ts, which symbol a refines.
  assert.equal(assurance.units.total, 1);
  assert.equal(assurance.gaps.length, 1);
  assert.equal(assurance.gaps[0].scope, 'path');
  assert.equal(assurance.gaps[0].affectedUnits, 1);
  assert.equal(assurance.gaps[0].location.path, 'src/c.ts');
  assert.deepEqual(assurance.units, { total: 1, proven: 0 });
  // Global scope additionally lists the open universe as an analysis gap.
  const global = assertGateAgrees(graph, 'global');
  assert.deepEqual(global.gaps.map(({ scope, kind }) => `${scope}:${kind}`).sort(), ['analysis:universe-open', 'path:analysis-incomplete']);
});

test('a gap with no unit or path overlap is cone-scoped and affects every unit', async () => {
  const graph = await graphOf({ 'src/a.ts': 'import { b } from "./b";\nexport function a(x: number) { return b(x) + 1; }\n', 'src/b.ts': 'export function b(x: number) { return x * 2; }\n' }, 'src/a.ts', [{ path: 'src/a.ts', symbol: 'a' }]);
  const injected = { ...graph, certifiable: false, uncertainties: [...graph.uncertainties, gap({})] };
  const assurance = assertGateAgrees(injected);
  assert.deepEqual(assurance.gaps.map(({ id, scope, affectedUnits, nodeId, location }) => ({ id, scope, affectedUnits, nodeId, location })), [
    { id: 'gap:injected', scope: 'cone', affectedUnits: 2, nodeId: null, location: { path: 'elsewhere/x.ts', symbol: null, startLine: null } },
  ]);
  assert.deepEqual(assurance.units, { total: 2, proven: 0 });
  // A null-node gap whose evidence path hits one unit's file is path-scoped.
  const scoped = assertGateAgrees({ ...graph, certifiable: false, uncertainties: [gap({ evidencePath: 'src/b.ts' })] });
  assert.equal(scoped.gaps[0].scope, 'path');
  assert.deepEqual(scoped.units, { total: 2, proven: 1 });
  // A symbol unit reports its exact source coordinate.
  const symbol = graph.nodes.find(node => node.name === 'src/b.ts#b');
  const onSymbol = assertGateAgrees({ ...graph, certifiable: false, uncertainties: [gap({ nodeId: symbol.id, evidencePath: 'src/b.ts' })] });
  assert.deepEqual(onSymbol.gaps[0].location, { path: 'src/b.ts', symbol: symbol.location.symbol, startLine: symbol.location.startLine });
  assert.equal(onSymbol.gaps[0].scope, 'node');
});

test('a file with no refining symbol is itself a unit', async () => {
  const graph = await graphOf({ 'src/a.ts': 'export function a(x: number) { return x + 1; }\n' });
  const units = nerveCausalAssurance(graph, 'bounded-cone').units.total;
  const file = graph.nodes.find(node => node.kind === 'file' && node.name === 'src/a.ts');
  const bare = { ...graph, nodes: graph.nodes.filter(node => node.kind !== 'symbol'), impactedNodeIds: graph.impactedNodeIds.filter(id => graph.nodes.find(node => node.id === id)?.kind !== 'symbol') };
  assert.equal(nerveCausalAssurance(bare, 'bounded-cone').units.total, units);
  const onFile = assertGateAgrees({ ...bare, certifiable: false, uncertainties: [gap({ nodeId: file.id, evidencePath: 'src/a.ts' })] }, 'bounded-cone');
  assert.equal(onFile.gaps[0].scope, 'node');
});

test('an analysis with no causal units is invalid', async () => {
  const graph = await graphOf({ 'src/a.ts': 'export function a(x: number) { return x + 1; }\n' });
  const empty = { ...graph, nodes: graph.nodes.filter(node => node.kind === 'package'), impactedNodeIds: graph.impactedNodeIds.filter(id => graph.nodes.find(node => node.id === id)?.kind === 'package'), rootNodeIds: [] };
  assert.throws(() => nerveCausalAssurance(empty, 'bounded-cone'), /no causal units/);
});

test('invariant-domain units and blocking gaps are counted with the causal view', async () => {
  const graph = await graphOf({ 'src/a.ts': 'import { b } from "./b";\nexport function a(x: number) { return b(x) + 1; }\n', 'src/b.ts': 'export function b(x: number) { return x * 2; }\n' }, 'src/a.ts', [{ path: 'src/a.ts', symbol: 'a' }]);
  const store = { id: 'database:orders', kind: 'database', name: 'orders', owner: null, authority: null, evidencePaths: ['src/store.ts'] };
  const domain = { ...structuredClone(graph), query: { kind: 'state-domain', resourceRootIds: [store.id] }, nodes: [...graph.nodes, store], impactedNodeIds: [...graph.impactedNodeIds, store.id], certifiable: false, uncertainties: [gap({ id: 'gap:domain', kind: 'resource-authority', nodeId: store.id, evidencePath: 'src/store.ts', closure: 'topology-registry' })] };
  const assurance = assertGateAgrees({ ...graph, invariantDomain: domain });
  // Shared nodes are unioned by id; the domain adds one unit and one gap.
  assert.deepEqual(assurance.units, { total: 3, proven: 2 });
  assert.deepEqual(assurance.gaps.map(({ id, scope, nodeId }) => `${id}:${scope}:${nodeId}`), ['gap:domain:node:database:orders']);
  // The invariant view's universe and type contracts gate the global claim too.
  const openDomain = assertGateAgrees({ ...graph, invariantDomain: { ...domain, certifiable: true, uncertainties: [], universe: { ...graph.universe, status: 'open', gapCount: 2 } } });
  assert.deepEqual(openDomain.gaps.map(({ kind, scope }) => `${kind}:${scope}`), ['universe-open:analysis']);
  assert.match(openDomain.gaps[0].reason, /^state-invariant scope: repository topology universe is open with 2 off-cone gap\(s\)$/);
  assert.equal(assertGateAgrees({ ...graph, invariantDomain: { ...domain, certifiable: true, uncertainties: [], universe: { ...graph.universe, status: 'open', gapCount: 2 } } }, 'bounded-cone').grade, 'certified');
});

test('certification conditions that are not uncertainties become listed analysis gaps', async () => {
  const graph = await graphOf({ 'src/a.ts': 'export function a(x: number) { return x + 1; }\n', 'src/c.ts': 'export async function c(n: string) { return import(n); }\n' }, 'src/a.ts', [{ path: 'src/a.ts', symbol: 'a' }]);
  assert.equal(assertGateAgrees(graph, 'bounded-cone').grade, 'certified');
  // Native compiler history partial.
  const native = assertGateAgrees(graph, 'bounded-cone', { nativeCompilerHistoryPartial: true });
  assert.equal(native.grade, 'partial');
  assert.deepEqual(native.gaps.map(({ kind, scope, nodeId, reason, closure, location, affectedUnits }) => ({ kind, scope, nodeId, reason, closure, location, affectedUnits })), [
    { kind: 'native-compiler-history-partial', scope: 'analysis', nodeId: null, reason: NATIVE, closure: 'compiler-acquisition', location: { path: '.', symbol: null, startLine: null }, affectedUnits: native.units.total },
  ]);
  assert.equal(native.units.proven, 0);
  assert.match(native.gaps[0].id, /^gap:[a-f0-9]{24}$/);
  // Open universe under global scope.
  const universe = assertGateAgrees(graph, 'global');
  assert.deepEqual(universe.gaps.map(({ kind, scope, closure, reason }) => ({ kind, scope, closure, reason })), [
    { kind: 'universe-open', scope: 'analysis', closure: 'global-gap-action-plan', reason: 'repository topology universe is open with 1 off-cone gap(s)' },
  ]);
  // Unresolved or ambiguous type dependencies: one listed gap each, global only.
  const typed = { ...graph, universe: { ...graph.universe, status: 'closed', gapCount: 0 }, typeDependencies: [
    { fromPath: 'src/a.ts', specifier: './t', importedNames: [], candidates: [], evidencePaths: [], diagnostics: [], compilerOptionsSha256: 'x' },
    { fromPath: 'src/a.ts', specifier: './u', importedNames: [], candidates: ['src/u.ts', 'src/v.ts'], evidencePaths: [], diagnostics: [], compilerOptionsSha256: 'x' },
    { fromPath: 'src/a.ts', specifier: './ok', importedNames: [], candidates: ['src/ok.ts'], evidencePaths: [], diagnostics: [], compilerOptionsSha256: 'x' },
  ] };
  const types = assertGateAgrees(typed, 'global');
  assert.deepEqual(types.gaps.map(({ kind, scope, location }) => `${kind}:${scope}:${location.path}`), ['type-dependency-unresolved:analysis:src/a.ts', 'type-dependency-unresolved:analysis:src/a.ts']);
  assert.equal(new Set(types.gaps.map(({ id }) => id)).size, 2);
  assert.equal(assertGateAgrees(typed, 'bounded-cone').grade, 'certified');
  // A stale non-certifiable flag without any listed gap is still listed.
  const stale = assertGateAgrees({ ...graph, certifiable: false }, 'bounded-cone');
  assert.deepEqual(stale.gaps.map(({ kind, scope }) => `${kind}:${scope}`), ['certifiability-unset:analysis']);
  // Synthetic ids are content-derived and stable.
  assert.deepEqual(nerveCausalAssurance(graph, 'bounded-cone', { nativeCompilerHistoryPartial: true }), native);
});

test('pre-execution snapshots are deferred, never certified, with every gap still listed', async () => {
  const graph = await graphOf({ 'src/a.ts': 'export async function a() { const r = await fetch("https://api.example.com/v1/items"); return r.json(); }\n' });
  const deferred = assertGateAgrees(graph, 'bounded-cone', { preExecutionProof: true });
  assert.equal(deferred.grade, 'deferred');
  const partial = nerveCausalAssurance(graph, 'bounded-cone');
  assert.equal(partial.grade, 'partial');
  assert.deepEqual({ ...deferred, grade: 'partial' }, partial);
});

test('adding a gap never raises proven units', async () => {
  const graph = await graphOf({ 'src/a.ts': 'export async function a() { const r = await fetch("https://api.example.com/v1/items"); return r.json(); }\n' });
  const nodes = graph.nodes.filter(node => node.kind !== 'package');
  const candidates = [
    ...graph.uncertainties.map(item => ({ ...item, blocking: true })),
    ...nodes.map((node, index) => gap({ id: `gap:node-${index}`, nodeId: node.id, evidencePath: node.evidencePaths[0] })),
    gap({ id: 'gap:path', evidencePath: 'src/a.ts' }),
    gap({ id: 'gap:cone' }),
  ];
  let previous = nerveCausalAssurance({ ...graph, certifiable: true, uncertainties: [] }, 'bounded-cone');
  assert.equal(previous.units.proven, previous.units.total);
  const added = [];
  for (const item of candidates) {
    added.push(item);
    const next = assertGateAgrees({ ...graph, certifiable: false, uncertainties: [...added] }, 'bounded-cone');
    assert.ok(next.units.proven <= previous.units.proven, item.id);
    assert.equal(next.units.total, previous.units.total);
    previous = next;
  }
  assert.equal(previous.units.proven, 0);
});

test('output and digest are independent of uncertainty, node and view ordering', async () => {
  const graph = await graphOf({ 'src/a.ts': 'export async function a() { const r = await fetch("https://api.example.com/v1/items"); return r.json(); }\n' });
  const many = { ...graph, certifiable: false, uncertainties: [...graph.uncertainties.map(item => ({ ...item, blocking: true })), gap({ id: 'gap:path', evidencePath: 'src/a.ts' }), gap({ id: 'gap:cone' })] };
  const base = nerveCausalAssurance(many, 'global', { nativeCompilerHistoryPartial: true });
  assert.equal(base.gaps.length, 6);
  const rotations = [
    { ...many, uncertainties: [...many.uncertainties].reverse() },
    { ...many, uncertainties: [...many.uncertainties.slice(2), ...many.uncertainties.slice(0, 2)], nodes: [...many.nodes].reverse() },
    { ...many, impactedNodeIds: [...many.impactedNodeIds].reverse(), rootNodeIds: [...many.rootNodeIds].reverse() },
  ];
  for (const permuted of rotations) {
    const next = nerveCausalAssurance(permuted, 'global', { nativeCompilerHistoryPartial: true });
    assert.deepEqual(next, base);
    assert.equal(next.gapsDigest, base.gapsDigest);
  }
  // A gap listed in both views is one gap.
  const doubled = nerveCausalAssurance({ ...many, invariantDomain: { ...many, query: { kind: 'state-domain', resourceRootIds: [] } } }, 'global', { nativeCompilerHistoryPartial: true });
  assert.deepEqual(doubled, base);
});

test('a certified analysis carries a certified grade through the spine, topology view and frontier', async () => {
  const root = await repo({ 'src/a.ts': 'import { b } from "./b";\nexport function a(x: number) { return b(x) + 1; }\n', 'src/b.ts': 'export function b(x: number) { return x * 2; }\n' });
  const spine = new AssuranceSpine({ broker: { resolve: async () => ({ root, revision: 'rev-1', packageManifestPaths: ['package.json'] }) }, receiptKey: new Uint8Array(32).fill(5) });
  const request = { schemaVersion: 1, requestId: 'req-1', tenantId: 'tenant', repositoryId: 'repo', revision: 'rev-1', sourceAccessRef: 'source', scope: 'global', rootPaths: ['src/a.ts'], rootAnchors: [{ path: 'src/a.ts', symbol: 'a' }] };
  const result = await spine.analyze(request);
  assert.equal(result.certificationFailure, null);
  assert.deepEqual(result.causalAssurance, { version: 1, grade: 'certified', units: { total: 2, proven: 2 }, gaps: [], gapsDigest: assuranceDigest([]) });
  assert.deepEqual(topologyResponse(result).causalAssurance, result.causalAssurance);
  const prepared = await spine.prepareAnalysis(request, new AbortController().signal, async () => {});
  assert.equal(prepared.reference.certification, 'certified');
});

test('a retained analysis without a causal grade is refused instead of guessed', () => {
  assert.throws(() => analysisCertification({}), /predates causal grading/u);
  assert.equal(analysisCertification({ causalAssurance: { grade: 'certified' } }), 'certified');
  assert.equal(analysisCertification({ causalAssurance: { grade: 'partial' } }), 'incomplete');
  assert.equal(analysisCertification({ causalAssurance: { grade: 'deferred' } }), 'incomplete');
});
