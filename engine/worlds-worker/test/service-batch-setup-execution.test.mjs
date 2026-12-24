import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {admitServiceBatch, serviceBatchCaseDigest} from '@thewrkr/worlds-contracts/service-batch';
import {runServiceBatch} from '@thewrkr/worlds-worker/service/service-batch-execution';

/** A stateful service whose state is reset to empty before each case. A GET case alone sees an empty store; a case
 * whose setup POSTs an item first sees it. This proves setup runs in the case's own world, after the reset and before
 * the case request, and that the state it lands is what the case request reads. */
async function countingService() {
  let items = [];
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      if (request.method === 'POST' && request.url === '/items') { items.push(JSON.parse(body || '{}')); response.writeHead(201, {'content-type': 'application/json'}); response.end('{}'); return; }
      if (request.method === 'GET' && request.url === '/items/count') { response.writeHead(200, {'content-type': 'application/json'}); response.end(JSON.stringify({count: items.length})); return; }
      response.writeHead(404, {'content-type': 'application/json'}); response.end('{}');
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {baseUrl: `http://127.0.0.1:${server.address().port}/`, seed: () => { items = []; }, close: () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); })};
}

test('a case runs its setup after the per-case reset and before its request, in the one world', async () => {
  const live = await countingService();
  try {
    let posts = 0;
    // reset() puts the store back to empty before each case, like the engine's storage reset.
    const session = { baseUrl: live.baseUrl, world: { writes: async () => Array.from({length: posts}, (_, i) => ({path: `/data/${i}.json`, change: 'added', digest: `sha256:${'0'.repeat(64)}`})), moveClock: async () => {} },
      storageSegments: { reset: async () => { live.seed(); return true; }, diff: async () => [] } };
    const count = {method: 'GET', path: '/items/count', headers: {}};
    const createItem = {method: 'POST', path: '/items', headers: {}, body: {name: 'x'}};
    const batch = admitServiceBatch({kind: 'WorldsServiceBatch', version: 1, generator: {id: 'thewrkr.generation', version: 1}, cases: [
      {digest: serviceBatchCaseDigest(count), request: count},                               // no setup: empty store
      {digest: serviceBatchCaseDigest(count, [createItem]), request: count, setup: [createItem]}, // setup creates one item
    ]});
    const request = async (url, init) => { if (init.method === 'POST') posts += 1; return fetch(url, init); };
    const run = await runServiceBatch({session, batch, request});
    const [bare, prepared] = run.outcomes;
    assert.equal(bare.body.count, 0, 'the case with no setup sees the empty, reset store');
    assert.equal(prepared.body.count, 1, 'the case whose setup created an item sees it, in the same reset world');
    // The case outcome is the request alone: its writes baseline is taken after setup, so the setup POST is not counted.
    assert.equal(prepared.writes.length, 0, 'the setup POST write is not attributed to the case request');
    assert.equal(bare.writes.length, 0);
  } finally { await live.close(); }
});
