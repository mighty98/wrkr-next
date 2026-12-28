// Nothing the wrkr presses may change data on somebody else's server; what was tried is compared instead.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { Outside, near, reads } from './outside.js';
import { verifyLocal } from './index.js';

test('outside: this machine is near, everything else is not', () => {
  for (const h of ['localhost', '127.0.0.1', '[::1]', '0.0.0.0', 'shop.localhost']) assert.ok(near(h), h);
  for (const h of ['api.example.com', '192.168.1.4', 'localhost.example.com', 'notlocalhost', '1270.0.0.1']) assert.ok(!near(h), h);
});

test('outside: a server both versions may change is known by its address, and nobody else is', () => {
  const o = new Outside({ mayWrite: ['http://localhost:3999'] });
  assert.deepEqual(['http://localhost:3999/articles', 'http://127.0.0.1:3999/', 'http://localhost:4001/articles', 'https://api.example.com:3999/', 'data:text/plain,a'].map((u) => o.shares(u)), [true, true, false, false, false]);
});

test('outside: a question that names the address of the version asking is one question, and each gets its own address back', async () => {
  const o = new Outside(), asked = [], one = 'http://localhost:4001', two = 'http://localhost:4002';
  const ask = (app) => { const url = `https://login.example.com/start?back=${encodeURIComponent(`${app}/in`)}`; return o.answer({ fetch: async () => { asked.push(url); return { status: () => 200, headers: () => ({ 'x-back': `${app}/in` }), body: async () => Buffer.from(`{"n":${asked.length},"back":"${app}/in"}`), url: () => url }; } }, { headers: () => ({ origin: app }), url: () => url }, 'GET', null, app); };
  const [a, b] = [await ask(one), await ask(two)];
  assert.equal(asked.length, 1); assert.equal(String(a.body), '{"n":1,"back":"http://localhost:4001/in"}'); assert.equal(String(b.body), '{"n":1,"back":"http://localhost:4002/in"}');
  assert.equal(b.headers['x-back'], 'http://localhost:4002/in'); assert.match(b.at, /4002/);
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

const PAGE = (api, n) => `<!doctype html><title>Likes</title><h1>Posts</h1><p id="count">...</p><button id="like">Like</button><p id="said"></p>
<script src="/app.js"></script><script>const API = ${JSON.stringify(api)};
fetch(API + '/count').then((r) => r.json()).then((d) => { document.getElementById('count').textContent = d.n + ' likes'; });
document.getElementById('like').onclick = () => { fetch(API + '/like', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(like(${n})) }).catch(() => {}); document.getElementById('said').textContent = 'Thank you'; };
// a statistics script: a new number in every report
document.addEventListener('click', () => { fetch(API.replace(/:\\d+$/, ':9') + '/collect?n=' + performance.now(), { method: 'POST' }).catch(() => {}); });
</script>`;

test('outside: a write to another server is held, compared between the versions and told; live data is no difference', { skip: !!process.env.WRKR_SKIP_BROWSER, timeout: 300_000 }, async (t) => {
  const ip = Object.values(networkInterfaces()).flat().find((a) => a.family === 'IPv4' && !a.internal)?.address;
  if (!ip) return t.skip('no network address to stand for another machine');
  const got = [];
  let n = 0;
  const api = createServer((rq, rs) => {
    got.push(`${rq.method} ${rq.url}`);
    rs.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' }).end(JSON.stringify({ n: ++n }));
  });
  await new Promise((ok) => api.listen(0, '0.0.0.0', ok));
  const at = `http://${ip}:${api.address().port}`;
  const run = async (head) => {
    const dir = mkdtempSync(join(tmpdir(), 'wrkr-outside-')), git = (...a) => assert.equal(spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir }).status, 0, a.join(' '));
    try {
      mkdirSync(join(dir, 'public'));
      writeFileSync(join(dir, 'server.js'), "const fs = require('fs'), path = require('path');\nrequire('http').createServer((q, s) => { const f = path.join('public', q.url === '/' ? 'index.html' : q.url); if (!fs.existsSync(f)) return s.writeHead(404).end(); s.writeHead(200, { 'content-type': f.endsWith('.js') ? 'text/javascript' : 'text/html' }).end(fs.readFileSync(f)); }).listen(process.env.PORT, () => console.log('http://localhost:' + process.env.PORT));\n");
      writeFileSync(join(dir, 'public/index.html'), PAGE(at, 7));
      writeFileSync(join(dir, 'public/app.js'), 'function like(id) {\n  return { post: id, liked: true };\n}\n');
      git('init', '-qb', 'base0'); git('add', '-A'); git('commit', '-qm', 'one'); git('checkout', '-qb', 'work');
      writeFileSync(join(dir, 'public/app.js'), head);
      git('commit', '-qam', 'two');
      return await verifyLocal({ root: dir, base: 'base0', start: 'node server.js', world: false, log: () => {} });
    } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); }
  };
  try {
    const same = await run('function like(id) {\n  const liked = true;\n  return { liked, post: id };\n}\n');
    assert.deepEqual(same.findings.map((f) => f.title), []);
    assert.equal(same.exercised.state, 'ran');
    assert.match(same.notes.join(' '), /tried to save or change something \d+ times \(POST [^)]*\/like[,)]/);
    const broken = await run('function like(id) {\n  return { post: id, liked: false };\n}\n');
    assert.equal(broken.findings.length, 1);
    assert.match(broken.findings[0].message, /tries to send POST .*\/like \{"liked":false,"post":7\} \(before: POST .*\/like \{"liked":true,"post":7\}\)/);
    const words = await run('function like(id) {\n  setTimeout(() => { document.getElementById("said").textContent = "Thanks a lot"; }, 0);\n  return { post: id, liked: true };\n}\n');
    assert.equal(words.findings.length, 1, 'reports that never repeat do not hide a changed screen');
    assert.doesNotMatch(words.findings[0].message, /collect/);
    assert.ok(got.length > 0 && got.every((x) => /^GET \/count$/.test(x)), `the other server saw ${[...new Set(got)].join(', ')}`);
  } finally { api.close(); }
});

test('outside: a socket of the app works on every visit, in order; into one that is not ours to change nothing is said', { skip: !!process.env.WRKR_SKIP_BROWSER, timeout: 60_000 }, async () => {
  const { createHash } = await import('node:crypto'), { chromium } = await import('playwright'), { launchOptions } = await import('../../engine/browser.js');
  const { side } = await import('./drive.js'), { Outside } = await import('./outside.js');
  let heard = 0;
  const server = createServer((q, r) => r.setHeader('content-type', 'text/html').end(`<!doctype html><script>const got = [], w = new WebSocket('ws://' + location.host + '/talk'); w.onmessage = (e) => got.push(e.data); w.onopen = () => { got.push('open'); w.send('hello'); };</script>`));
  server.on('upgrade', (q, socket) => {
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${createHash('sha1').update(`${q.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')}\r\n\r\n`);
    for (const x of 'abcd') socket.write(Buffer.from([0x81, 1, x.charCodeAt(0)]));
    socket.on('data', (d) => { if ((d[0] & 15) === 1) heard++; });
    socket.on('error', () => {});
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const browser = await chromium.launch(launchOptions({ headless: true }));
  try {
    for (const ours of [true, false]) {
      heard = 0;
      const outside = new Outside(), v = await side(browser, { name: 'app', url: `http://127.0.0.1:${server.address().port}/`, ours, outside }).window(), got = [];
      for (let i = 0; i < 5; i++) { await v.goto('/'); await v.page.waitForFunction(() => got.length === 5, null, { timeout: 5000 }).catch(() => {}); got.push(await v.ev(() => got.join(' '))); }
      assert.deepEqual(got, Array(5).fill('open a b c d'));
      assert.equal(heard, ours ? 5 : 0);
      assert.deepEqual(outside.tried(v.context), ours ? [] : ['SEND app/talk hello'], 'what each version says is held against the other');
      assert.doesNotMatch(outside.note() ?? '', /hello/);
    }
  } finally { await browser.close(); server.closeAllConnections(); server.close(); }
});

test('outside: a file, data and the lack of an answer are the same for both; what a script from elsewhere reports on its own is not compared; news that arrive by themselves are closed', { skip: !!process.env.WRKR_SKIP_BROWSER, timeout: 120_000 }, async (t) => {
  const ip = Object.values(networkInterfaces()).flat().find((a) => a.family === 'IPv4' && !a.internal)?.address;
  if (!ip) return t.skip('no network address to stand for another machine');
  const { chromium } = await import('playwright'), { launchOptions } = await import('../../engine/browser.js'), { side } = await import('./drive.js'), { Outside } = await import('./outside.js'), { each, enter, look } = await import('./walk.js');
  let n = 0; const got = [];
  const far = createServer((q, r) => {
    got.push(`${q.method} ${q.url}`); r.setHeader('access-control-allow-origin', '*');
    if (q.url === '/lib.js') return r.setHeader('content-type', 'text/javascript').end(`window.version = ${++n}; setTimeout(() => fetch('http://${ip}:8099/collect', { method: 'POST', body: String(${n}) }).catch(() => {}), 50); window.report = (x) => fetch('http://${ip}:8099/app', { method: 'POST', body: x }).catch(() => {});`);
    if (q.url === '/odd') { n++; return n % 2 ? r.destroy() : r.end('came'); }
    r.setHeader('content-type', 'text/event-stream'); r.write(`data: ${++n}\n\n`);
  });
  await new Promise((ok) => far.listen(0, '0.0.0.0', ok));
  const at = `http://${ip}:${far.address().port}`;
  const page = (word) => `<!doctype html><p id="v"></p><p id="o"></p><p id="e">no news</p><p id="w"></p><script src="${at}/lib.js"></script><script>const put = (id, x) => { document.getElementById(id).textContent = x; };
put('v', 'version ' + version); report('${word}'); const none = () => 'no answer';
fetch('${at}/odd').then((r) => r.text(), none).then((x) => put('o', x));
new EventSource('${at}/news').onmessage = (e) => put('e', 'news ' + e.data); const w = new WebSocket('ws://${ip}:${far.address().port}/talk'); w.onclose = () => put('w', 'closed ' + w.url);
</script>`;
  const servers = ['old', 'new'].map((word) => createServer((q, r) => r.setHeader('content-type', 'text/html').end(page(word))).listen(0, '127.0.0.1'));
  await each(servers, (s) => new Promise((ok) => (s.listening ? ok() : s.once('listening', ok))));
  const browser = await chromium.launch(launchOptions({ headless: true }));
  try {
    const outside = new Outside(), vs = await each(servers, (s, i) => side(browser, { name: String(i), url: `http://127.0.0.1:${s.address().port}/`, ours: true, outside }).window());
    await each(vs, (v) => enter(v, '/'));
    const [b, h] = (await look(vs)).map((x) => x.snap);
    assert.deepEqual(h.lines, b.lines); assert.match(b.lines.join(' '), /version 1 .*no news closed ws:/);
    assert.deepEqual([b.asked, h.asked], [[`POST ${ip}:8099/app old`], [`POST ${ip}:8099/app new`]], 'what the app itself sends through that script is');
    assert.deepEqual(got.filter((x) => !x.startsWith('GET /odd')), ['GET /lib.js']); assert.equal(got.filter((x) => x === 'GET /odd').length, 1);
    assert.match(outside.open().map((x) => x.why).join('; '), /on their own was not compared.*news by itself/);
  } finally { await browser.close(); far.closeAllConnections(); far.close(); for (const s of servers) { s.closeAllConnections(); s.close(); } }
});
