import assert from 'node:assert/strict';
import test from 'node:test';
import { deriveNerveReachPlan } from '../dist/runtime/nerve-graph.js';

/** A changed handler the Nerve graph reaches through one route, writing and reading one resource: the reach plan names
 * the entry route to send a request to and the resource whose state the path needs, the structural preconditions a
 * downstream input generator drives multi-step setup from. */
const graph = {
  schemaVersion: 1,
  graphId: 'g1',
  sourceCoordinate: { revision: 'r1', inventorySha256: 'x', analysisContextSha256: 'y' },
  rootNodeIds: ['sym:create_booking'],
  priorityRootNodeIds: ['sym:create_booking'],
  upstreamNodeIds: ['ep:POST /bookings'],
  downstreamNodeIds: [],
  impactedNodeIds: ['sym:create_booking', 'ep:POST /bookings', 'db:bookings'],
  nodes: [
    { id: 'sym:create_booking', kind: 'symbol', name: 'create_booking', owner: 'app', authority: null, evidencePaths: ['app/main.py'],
      location: { path: 'app/main.py', symbol: 'create_booking', exportedName: 'create_booking', startLine: 130, endLine: 155 } },
    { id: 'ep:POST /bookings', kind: 'endpoint', name: 'POST /bookings', owner: 'app', authority: null, evidencePaths: ['app/main.py'] },
    { id: 'db:bookings', kind: 'database', name: 'bookings', owner: 'app', authority: null, evidencePaths: ['app/store.py'] },
    { id: 'db:rooms', kind: 'database', name: 'rooms', owner: 'app', authority: null, evidencePaths: ['app/store.py'] },
  ],
  edges: [
    { id: 'e1', kind: 'serves', from: 'ep:POST /bookings', to: 'sym:create_booking', evidencePath: 'app/main.py', evidence: 'static' },
    { id: 'e2', kind: 'reads', from: 'sym:create_booking', to: 'db:bookings', evidencePath: 'app/main.py', evidence: 'static' },
    { id: 'e3', kind: 'writes', from: 'sym:create_booking', to: 'db:bookings', evidencePath: 'app/main.py', evidence: 'static' },
    { id: 'e4', kind: 'reads', from: 'sym:create_booking', to: 'db:rooms', evidencePath: 'app/main.py', evidence: 'static' },
  ],
  uncertainties: [], fileReceipts: [], fallbackOwners: [], precision: 'file-envelope+symbol-overlay',
  cuts: [{ targetNodeId: 'sym:create_booking', direction: 'upstream', nodeIds: ['ep:POST /bookings', 'sym:create_booking'], edgeIds: ['e1'], evidencePaths: ['app/main.py'] }],
  certifiable: true,
};

test('the Nerve graph emits a reach plan: entry route and the resources the path reads and writes', () => {
  const plan = deriveNerveReachPlan(graph);
  assert.equal(plan.length, 1);
  const site = plan[0];
  assert.equal(site.targetNodeId, 'sym:create_booking');
  assert.equal(site.location.startLine, 130);
  // The entry route to send a request to, to reach the changed site.
  assert.deepEqual(site.entryRoutes.map((r) => r.name), ['POST /bookings']);
  // Both resources the reaching path touches are named, with how it accesses each: the state that must exist to reach it.
  const bookings = site.dataDependencies.find((d) => d.name === 'bookings');
  const rooms = site.dataDependencies.find((d) => d.name === 'rooms');
  assert.ok(bookings && rooms, `expected bookings and rooms deps, got ${JSON.stringify(site.dataDependencies)}`);
  assert.equal(bookings.access, 'reads-writes');
  assert.equal(rooms.access, 'reads');
  // The reaching-path witness carries the route-to-site cut.
  assert.equal(site.reachingPaths.length, 1);
  assert.deepEqual(site.reachingPaths[0].edgeIds, ['e1']);
});

test('a site with no upstream cut still names the endpoints upstream of it, and no resource off its path', () => {
  const bare = { ...structuredClone(graph), cuts: [] };
  const plan = deriveNerveReachPlan(bare);
  assert.equal(plan[0].entryRoutes.length, 1, 'the upstream endpoint is still offered as an entry route');
  // With no cut path, only resources the site itself touches are deps (both, here, as the site reads/writes them).
  assert.equal(plan[0].dataDependencies.length, 2);
});
