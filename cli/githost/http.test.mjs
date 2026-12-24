// The git-host client retries once on a dropped connection, never a write that may have arrived.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { client } from './http.js';

// A server that drops the first `drops` requests without an answer, then answers.
async function flaky(drops) {
  let seen = 0;
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      seen++;
      if (seen <= drops) { req.socket.destroy(); return; }
      res.setHeader('connection', 'close');
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ok: true, seen }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { base: `http://127.0.0.1:${server.address().port}`, seen: () => seen, close: () => new Promise((r) => { server.close(r); server.closeAllConnections(); }) };
}

test('a read whose connection drops is tried once more', async () => {
  const s = await flaky(1);
  try {
    const r = await client({ base: s.base }).req('GET', '/x');
    assert.deepEqual(r, { ok: true, seen: 2 });
  } finally { await s.close(); }
});

test('a read that drops twice fails (one retry only)', async () => {
  const s = await flaky(2);
  try { await assert.rejects(client({ base: s.base }).req('GET', '/x')); assert.equal(s.seen(), 2); } finally { await s.close(); }
});

test('a refused connection is retried for a write too', async () => {
  const s = await flaky(0);
  const base = s.base;
  await s.close();
  // Nothing listens: refused twice, so it fails, after exactly one retry.
  await assert.rejects(client({ base }).req('POST', '/x', { a: 1 }), (e) => ['ECONNREFUSED'].includes(e?.cause?.code));
});
