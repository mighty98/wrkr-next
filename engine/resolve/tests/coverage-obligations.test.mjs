import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildNerveGraph } from '../dist/runtime/nerve-graph.js';
import { deriveNerveProofObligations } from '../dist/runtime/coverage-obligations.js';

const roots = [];
const pkg = '{"name":"fixture","version":"1.0.0","type":"module"}';
async function graphOf(files, root, anchors = []) {
  const directory = await mkdtemp(join(tmpdir(), 'resolve-obligations-'));
  roots.push(directory);
  for (const [path, body] of Object.entries({ 'package.json': pkg, ...files })) {
    await mkdir(dirname(join(directory, path)), { recursive: true });
    await writeFile(join(directory, path), body);
  }
  return buildNerveGraph(directory, [root], ['package.json'], undefined, undefined, undefined, anchors);
}
test.after(async () => { await Promise.all(roots.map(root => rm(root, { recursive: true, force: true }))); });

const consumer = { 'src/a.ts': 'import { b } from "./b";\nexport function a(x: number) { return b(x) + 1; }\n', 'src/b.ts': 'export function b(x: number) { return x * 2; }\n' };
const view = (graph, obligations = deriveNerveProofObligations(graph)) => {
  const edges = new Map(graph.edges.map(edge => [edge.id, edge])), nodes = new Map(graph.nodes.map(node => [node.id, node]));
  return obligations.map(item => ({ kind: item.targetKind, name: item.targetName, direction: item.direction, edges: item.edgeIds.map(id => `${edges.get(id).kind}:${nodes.get(edges.get(id).from).name}->${nodes.get(edges.get(id).to).name}`), terminal: item.resourcePathTerminalEdgeId ?? null }))
    .sort((left, right) => `${left.kind}${left.name}${left.edges}`.localeCompare(`${right.kind}${right.name}${right.edges}`));
};

test('obligations come from downstream cuts: consumers of a changed root, never the root or upstream premises', async () => {
  const graph = await graphOf(consumer, 'src/b.ts');
  assert.deepEqual(graph.cuts.map(cut => cut.direction).sort(), ['downstream', 'downstream', 'root', 'root']);
  const obligations = deriveNerveProofObligations(graph);
  assert.deepEqual(view(graph, obligations), [
    { kind: 'file', name: 'src/a.ts', direction: 'downstream', edges: ['imports:src/b.ts->src/a.ts'], terminal: null },
    { kind: 'symbol', name: 'src/a.ts#a', direction: 'downstream', edges: ['references:src/b.ts#b->src/a.ts#a'], terminal: null },
  ]);
  for (const item of obligations) {
    assert.match(item.id, /^NPO-[0-9A-F]{20}$/);
    assert.equal(item.graphId, graph.graphId);
    assert.equal(item.sourceRevision, graph.sourceCoordinate.revision);
    assert.equal(item.scope, undefined);
    assert.ok(graph.downstreamNodeIds.includes(item.targetNodeId));
  }
  // Stable identity for the same graph.
  assert.deepEqual(deriveNerveProofObligations(structuredClone(graph)), obligations);
});

test('a symbol-anchored root dedupes a file cut already represented by its callables', async () => {
  const graph = await graphOf(consumer, 'src/b.ts', [{ path: 'src/b.ts', symbol: 'b' }]);
  assert.deepEqual(view(graph), [{ kind: 'symbol', name: 'src/a.ts#a', direction: 'downstream', edges: ['references:src/b.ts#b->src/a.ts#a'], terminal: null }]);
});

test('a graph with no downstream cut falls back to one behavioural obligation per file/symbol root', async () => {
  const graph = await graphOf(consumer, 'src/a.ts');
  assert.deepEqual(graph.cuts.map(cut => cut.direction).sort(), ['root', 'root', 'upstream', 'upstream']);
  assert.deepEqual(view(graph), [
    { kind: 'file', name: 'src/a.ts', direction: 'downstream', edges: [], terminal: null },
    { kind: 'symbol', name: 'src/a.ts#a', direction: 'downstream', edges: [], terminal: null },
  ]);
});

test('resource targets become one obligation per parallel witness path, terminating at the resource edge', async () => {
  const graph = await graphOf({ 'src/a.ts': 'export async function a() { await fetch("https://api.example.com/v1/items"); }\nexport async function b() { await fetch("https://api.example.com/v1/items"); }\n' }, 'src/a.ts');
  // One downstream cut; response/error ports are upstream and yield nothing.
  assert.equal(graph.cuts.filter(cut => cut.direction === 'downstream').length, 1);
  const obligations = deriveNerveProofObligations(graph);
  assert.deepEqual(view(graph, obligations).map(({ terminal, ...rest }) => rest), [
    { kind: 'endpoint', name: 'https://api.example.com|GET:/v1/items#request', direction: 'downstream', edges: ['calls:src/a.ts#a->https://api.example.com|GET:/v1/items#request'] },
    { kind: 'endpoint', name: 'https://api.example.com|GET:/v1/items#request', direction: 'downstream', edges: ['calls:src/a.ts#b->https://api.example.com|GET:/v1/items#request'] },
  ]);
  assert.ok(obligations.every(item => item.edgeIds.length === 1 && item.resourcePathTerminalEdgeId === item.edgeIds[0]));
  assert.equal(new Set(obligations.map(item => item.id)).size, 2);
  // A resource obligation suppresses the root fallback.
  assert.ok(!obligations.some(item => ['file', 'symbol'].includes(item.targetKind)));
});

test('legacy graphs without a source revision yield no obligations; a dangling cut is an error', async () => {
  const graph = await graphOf(consumer, 'src/b.ts');
  assert.deepEqual(deriveNerveProofObligations({ ...graph, sourceCoordinate: { ...graph.sourceCoordinate, revision: '' } }), []);
  assert.throws(() => deriveNerveProofObligations({ ...graph, cuts: [...graph.cuts, { targetNodeId: 'symbol:missing', direction: 'downstream', nodeIds: [], edgeIds: [], evidencePaths: [] }] }), /Nerve downstream cut 'symbol:missing' has no target node/);
});

test('non-executable downstream kinds are skipped; mandatory downstream boundaries without a cut still get one', async () => {
  const graph = await graphOf(consumer, 'src/b.ts');
  const pkgNode = graph.nodes.find(node => node.kind === 'package');
  const withPackageCut = { ...graph, cuts: [...graph.cuts, { targetNodeId: pkgNode.id, direction: 'downstream', nodeIds: [pkgNode.id], edgeIds: [], evidencePaths: ['package.json'] }] };
  assert.deepEqual(view(withPackageCut), view(graph));
  const clock = { id: 'clock:synthetic', kind: 'clock', name: 'Date.now', owner: null, authority: null, evidencePaths: ['src/a.ts'] };
  const withClock = { ...graph, nodes: [...graph.nodes, clock], downstreamNodeIds: [...graph.downstreamNodeIds, clock.id] };
  const added = deriveNerveProofObligations(withClock).filter(item => item.targetNodeId === clock.id);
  assert.deepEqual(added.map(({ targetKind, direction, nodeIds, edgeIds, evidencePaths }) => ({ targetKind, direction, nodeIds, edgeIds, evidencePaths })), [{ targetKind: 'clock', direction: 'downstream', nodeIds: [clock.id], edgeIds: [], evidencePaths: ['src/a.ts'] }]);
});

test('state-domain queries also bind upstream source writers, scoped as state-invariant, and invariant views are included', async () => {
  const graph = await graphOf(consumer, 'src/a.ts');
  const upstreamSymbol = graph.cuts.find(cut => cut.direction === 'upstream' && graph.nodes.find(node => node.id === cut.targetNodeId).kind === 'symbol');
  const stateDomain = { ...graph, query: { kind: 'state-domain', resourceRootIds: [] } };
  const obligations = deriveNerveProofObligations(stateDomain);
  assert.deepEqual(obligations.map(item => [item.targetKind, item.targetName, item.direction, item.edgeIds.length]).sort(), [
    ['file', 'src/b.ts', 'upstream', 1],
    ['symbol', 'src/b.ts#b', 'upstream', 1],
  ]);
  assert.ok(obligations.every(item => item.scope === 'state-invariant'));
  assert.ok(obligations.some(item => item.targetNodeId === upstreamSymbol.targetNodeId));
  // The same upstream cut is not an obligation in an ordinary impact query.
  assert.ok(!deriveNerveProofObligations(graph).some(item => item.direction === 'upstream'));
  const combined = deriveNerveProofObligations({ ...graph, invariantDomain: stateDomain });
  for (const item of obligations) assert.ok(combined.some(other => other.id === item.id));
});
