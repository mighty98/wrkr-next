import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {admitServiceBatch, serviceBatchCaseDigest, serviceBatchCaseEvidence} from '@thewrkr/worlds-contracts/service-batch';
import {delta, outside, runServiceBatch, writeDelta} from '@thewrkr/worlds-worker/service/service-batch-execution';
const WIN_SKIP = process.platform === 'win32' ? 'needs POSIX symlinks, file modes or process groups (Linux or macOS); skipped on Windows' : false;

const batchOf = (...requests) => admitServiceBatch({kind: 'WorldsServiceBatch', version: 1, generator: {id: 'thewrkr.generation', version: 1}, cases: requests.map(request => ({digest: serviceBatchCaseDigest(request), request}))});

async function service(handler) {
  const server = createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {baseUrl: `http://127.0.0.1:${server.address().port}/`, close: () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); })};
}

test('each generated case records its own response, rows and calls, after a reset to the seed', { skip: WIN_SKIP }, async () => {
  const seen = [];
  const live = await service((request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      seen.push({method: request.method, url: request.url, authorization: request.headers.authorization ?? null, body});
      if (request.url === '/fail') { response.writeHead(500, {'content-type': 'text/plain'}); response.end('boom\n    at handler (server.js:1)'); return; }
      response.writeHead(201, {'content-type': 'application/json', 'set-cookie': 'session=secret; Path=/', 'x-other': 'dropped'});
      response.end(JSON.stringify({echo: body ? JSON.parse(body) : null}));
    });
  });
  try {
    let rows = 0, resets = 0, clock = [];
    const calls = [];
    const session = {
      baseUrl: live.baseUrl,
      world: {writes: async () => rows ? [{path: '/app/data.json', change: 'added', digest: `sha256:${String(rows).repeat(64).slice(0, 64)}`}] : [], moveClock: async instant => { clock.push(instant); }},
      networkEvents: async () => [...calls],
      storageSegments: {reset: async () => { resets += 1; return true; }, diff: async () => [{name: 'postgres:accounts', added: 1, removed: 0}]},
    };
    const batch = batchOf(
      {method: 'POST', path: '/accounts', headers: {}, body: {name: 'a'}, auth: {scheme: 'basic', username: 'a:b', password: 'c'}},
      {method: 'GET', path: '/fail', headers: {}},
    );
    const fetchAndRecord = async (url, init) => { const response = await fetch(url, init); rows += 1; calls.push({event: 'exchange', authority: 'api.example.com:443', method: 'POST', operation: '/v1/charges', matched: true}); return response; };
    const run = await runServiceBatch({session, batch, clockAt: '2024-03-01T09:00:00.000Z', request: fetchAndRecord});
    assert.equal(resets, 2);
    assert.deepEqual(clock, ['2024-03-01T09:00:00.000Z', '2024-03-01T09:00:00.000Z']);
    assert.equal(run.storageReset, 'engine');
    const [created, failed] = run.outcomes;
    assert.equal(created.kind, 'response');
    assert.equal(created.status, 201);
    assert.deepEqual(created.headers, {'content-type': 'application/json', 'set-cookie': 'session'});
    assert.deepEqual(created.body, {echo: {name: 'a'}});
    assert.deepEqual(created.calls, ['api.example.com:443 POST /v1/charges answered']);
    assert.deepEqual(created.storage, [{name: 'postgres:accounts', added: 1, removed: 0}]);
    assert.equal(created.writes.length, 1);
    assert.equal(failed.status, 500);
    assert.match(failed.body, /at handler/u);
    assert.equal(failed.calls.length, 1, 'each case counts only the calls it made');
    assert.equal(seen[0].authorization, `Basic ${Buffer.from('a:b:c').toString('base64')}`);
    // Two equal runs agree; their evidence is valid against the contract.
    assert.equal(serviceBatchCaseEvidence(batch.cases[0].digest, [created, created]).agreed, true);
  } finally { await live.close(); }
});

test('a case the service does not answer is a crash or a timeout, and the rest are not run', async () => {
  const live = await service((request, response) => {
    if (request.url === '/crash') { request.socket.destroy(); return; }
    if (request.url === '/hang') return;
    response.end('ok');
  });
  try {
    const session = {baseUrl: live.baseUrl};
    const crash = await runServiceBatch({session, batch: batchOf({method: 'GET', path: '/crash', headers: {}}, {method: 'GET', path: '/ok', headers: {}})});
    assert.deepEqual(crash.outcomes.map(item => item.kind), ['crash', 'not-run']);
    assert.equal(crash.storageReset, 'none');
    const hang = await runServiceBatch({session, batch: batchOf({method: 'GET', path: '/ok', headers: {}}, {method: 'GET', path: '/hang', headers: {}}, {method: 'GET', path: '/ok2', headers: {}}), timeoutMs: 300});
    assert.deepEqual(hang.outcomes.map(item => item.kind), ['response', 'timeout', 'not-run']);
  } finally { await live.close(); }
});

test('outside calls, escapes and writes are attributed to the case that made them', () => {
  assert.deepEqual(delta(['a', 'b'], ['a', 'b', 'b', 'c']), ['b', 'c']);
  assert.deepEqual(outside([{event: 'exchange', authority: 'x:443', method: 'GET', operation: '/v', matched: false, reason: 'operation-not-admitted'}, {event: 'escape', protocol: 'tls', authority: 'evil.example:443'}, {event: 'ready'}]),
    {calls: ['x:443 GET /v refused:operation-not-admitted'], escapes: ['tls evil.example:443']});
  assert.deepEqual(writeDelta([{path: '/a', change: 'added', digest: 'd1'}, {path: '/b', change: 'added', digest: 'd2'}], [{path: '/a', change: 'added', digest: 'd3'}]),
    [{path: '/a', change: 'added', digest: 'd3'}, {path: '/b', change: 'modified', digest: null}]);
});
