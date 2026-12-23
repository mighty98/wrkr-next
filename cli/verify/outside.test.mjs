// Nothing the wrkr presses may change data on somebody else's server; what was tried is compared instead.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { near, reads } from './outside.js';
import { verifyLocal } from './index.js';

test('outside: this machine is near, everything else is not', () => {
  for (const h of ['localhost', '127.0.0.1', '[::1]', '0.0.0.0', 'shop.localhost']) assert.ok(near(h), h);
  for (const h of ['api.example.com', '192.168.1.4', 'localhost.example.com', 'notlocalhost', '1270.0.0.1']) assert.ok(!near(h), h);
});

test('outside: only what reads may go out; a GraphQL query reads though it is sent as POST', () => {
  const gql = (query) => reads('POST', JSON.stringify({ query }));
  assert.ok(reads('GET') && reads('head') && reads('OPTIONS'));
  for (const m of ['POST', 'PUT', 'PATCH', 'DELETE']) assert.ok(!reads(m, '{"a":1}'), m);
  assert.ok(!reads('POST', null) && !reads('POST', 'a=1') && !reads('POST', '[]'));
  assert.ok(gql('{ me { id } }') && gql('query A($x: Int = 1) { item(id: $x) { mutation } }') && gql('fragment F on U { id } query { me { ...F } }'));
  assert.ok(gql('# mutation\nquery { find(text: "mutation { x }") { id } }'));
  assert.ok(!gql('mutation { pay }') && !gql('query A { a } mutation B { b }') && !gql('subscription { s }') && !gql('{ broken'));
  assert.ok(!reads('POST', JSON.stringify([{ query: '{ a }' }, { query: 'mutation { b }' }])));
  assert.ok(!reads('POST', JSON.stringify({ extensions: { persistedQuery: {} } })), 'a stored query does not say what it is');
});

const PAGE = (api) => `<!doctype html><title>Likes</title><h1>Posts</h1><p id="count">...</p><button id="like">Like</button><button id="chat">Chat</button><p id="said"></p>
<script src="/app.js"></script><script>const API = ${JSON.stringify(api)}, out = (o) => fetch(API + '/like', { method: 'POST', body: JSON.stringify(o) }).catch(() => {});
fetch(API + '/count').then((r) => r.json()).then((d) => { document.getElementById('count').textContent = d.n + ' likes'; });
const ws = new WebSocket(API.replace('http', 'ws') + '/live');
document.getElementById('like').onclick = () => { out(like(7)); navigator.sendBeacon(API + '/beacon', 'x'); document.getElementById('said').textContent = words(); };
document.getElementById('chat').onclick = () => { ws.send('hello'); document.getElementById('said').textContent = 'Sent'; };
</script>`;

test('outside: nothing that changes data reaches another server; what was held is told; live data is no difference', { skip: !!process.env.WRKR_SKIP_BROWSER, timeout: 300_000 }, async (t) => {
  const ip = Object.values(networkInterfaces()).flat().find((a) => a.family === 'IPv4' && !a.internal)?.address;
  if (!ip) return t.skip('no network address to stand for another machine');
  const { WebSocketServer } = await import('ws').then((m) => ({ WebSocketServer: m.WebSocketServer ?? m.default?.Server }), () => ({}));
  const got = [];
  let n = 0;
  const api = createServer((rq, rs) => { got.push(`${rq.method} ${rq.url}`); rs.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' }).end(JSON.stringify({ n: ++n })); });
  if (WebSocketServer) new WebSocketServer({ server: api }).on('connection', (s) => { got.push('OPEN /live'); s.on('message', (m) => got.push(`SAID ${m}`)); });
  await new Promise((ok) => api.listen(0, '0.0.0.0', ok));
  const at = `http://${ip}:${api.address().port}`;
  const run = async (head) => {
    const dir = mkdtempSync(join(tmpdir(), 'wrkr-outside-')), git = (...a) => assert.equal(spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir }).status, 0, a.join(' '));
    try {
      mkdirSync(join(dir, 'public'));
      writeFileSync(join(dir, 'server.js'), "const fs = require('fs'), path = require('path');\nrequire('http').createServer((q, s) => { const f = path.join('public', q.url === '/' ? 'index.html' : q.url); if (!fs.existsSync(f)) return s.writeHead(404).end(); s.writeHead(200, { 'content-type': f.endsWith('.js') ? 'text/javascript' : 'text/html' }).end(fs.readFileSync(f)); }).listen(process.env.PORT, () => console.log('http://localhost:' + process.env.PORT));\n");
      writeFileSync(join(dir, 'public/index.html'), PAGE(at));
      writeFileSync(join(dir, 'public/app.js'), "function like(id) { return { id }; }\nfunction words() { return 'Thank you'; }\n");
      git('init', '-qb', 'base0'); git('add', '-A'); git('commit', '-qm', 'one'); git('checkout', '-qb', 'work');
      writeFileSync(join(dir, 'public/app.js'), head);
      git('commit', '-qam', 'two');
      return await verifyLocal({ root: dir, base: 'base0', start: 'node server.js', world: false, log: () => {} });
    } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); }
  };
  try {
    const same = await run("function words() { return 'Thank you'; }\nfunction like(id) { return { id: id }; }\n");
    assert.deepEqual(same.findings.map((f) => f.title), []);
    assert.match(same.notes.join(' '), /requests that do more than read were not sent \([^)]*POST [^)]*\/like/);
    const broken = await run("function like(id) { return { id }; }\nfunction words() { return ''; }\n");
    assert.ok(broken.findings.length > 0, 'a real break is still found');
    const seen = [...new Set(got)].sort();
    assert.deepEqual(seen, WebSocketServer ? ['GET /count', 'OPEN /live'] : ['GET /count'], 'the other server saw only reads');
  } finally { api.closeAllConnections?.(); api.close(); }
});
