// An app on a copy: what it opens itself works, what only reads works, and nothing else gets out, in whatever language.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as http } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startVersions } from './apps.js';
import { Gate, kept } from './gate.js';

const listening = (s) => new Promise((ok) => s.listen(0, '127.0.0.1', () => ok(s.address().port)));
/** A database and a web service of somebody else's on this machine: what reached them. */
async function theirs() {
  const got = [], db = createServer((s) => { got.push('db'); s.on('error', () => {}); s.end('hello'); }), api = http((q, r) => { got.push(`${q.method} api`); r.end('from the api'); });
  return { got, db: await listening(db), api: await listening(api), stop() { db.close(); api.closeAllConnections(); api.close(); } };
}
const run = (cmd, args, env) => new Promise((ok) => { let out = ''; const p = spawn(cmd, args, { env, windowsHide: true }); for (const s of [p.stdout, p.stderr]) s.on('data', (b) => { out += b; }); p.on('close', () => ok(out.trim())); });

test('Node: its own servers and reading are open; a database, a POST and a child with settings of its own are not', async () => {
  const them = await theirs(), gate = await Gate.open(), dir = mkdtempSync(join(tmpdir(), 'wrkr-gate-'));
  try {
    writeFileSync(join(dir, 'app.mjs'), `import net, { connect } from 'node:net'; import http, { request } from 'node:http'; import { spawnSync } from 'node:child_process';
const [db, api] = process.argv.slice(2).map(Number), say = (k, v) => console.log(k + ': ' + v);
const tcp = (port) => new Promise((ok) => { const s = connect(port, 'localhost'); let t = ''; s.on('data', (b) => { t += b; }); s.on('error', (e) => ok(e.code)); s.on('close', () => ok(t)); s.write('a'); });
const ask = (method, port) => new Promise((ok) => { const q = request({ host: 'localhost', port, method, path: '/' }, (r) => { let t = ''; r.on('data', (b) => { t += b; }); r.on('end', () => ok(t)); }); q.on('error', (e) => ok(e.code)); q.end(); });
const own = http.createServer((q, r) => r.end(q.method + ' own')); await new Promise((ok) => own.listen(0, ok));
say('own', await ask('POST', own.address().port)); say('get', await ask('GET', api)); say('post', await ask('POST', api)); say('db', await tcp(db));
say('fetch', await fetch('http://localhost:' + api).then((r) => r.text())); say('fetch post', await fetch('http://localhost:' + api, { method: 'POST' }).then((r) => r.text(), (e) => e.cause.code));
say('child', spawnSync(process.execPath, ['-e', "require('net').connect(" + db + ").on('error', (e) => console.log(e.code)).on('data', () => console.log('got in'))"], { env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot }, encoding: 'utf8' }).stdout.trim());
own.close(); own.closeAllConnections();`);
    const out = await run(process.execPath, [join(dir, 'app.mjs'), them.db, them.api].map(String), gate.env('head', process.env));
    assert.deepEqual(out.split('\n').map((l) => l.trim()), ['own: POST own', 'get: from the api', 'post: ECONNREFUSED', 'db: ECONNREFUSED', 'fetch: from the api', 'fetch post: ECONNREFUSED', 'child: ECONNREFUSED']);
    assert.deepEqual(them.got, ['GET api', 'GET api'], 'nothing else has arrived');
    assert.deepEqual(gate.tried.map((x) => `${x.to} ${x.by}`), [`localhost:${them.api} POST`, `localhost:${them.db} connection`]);
  } finally { them.stop(); gate.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('what the settings of the project allow is open', async () => {
  const them = await theirs(), gate = await Gate.open({ allow: new Set([them.db]) });
  try {
    const url = `postgres://me:secret@localhost:${them.db}/shop`, env = gate.env('base', { ...process.env, DATABASE_URL: url });
    assert.equal(env.DATABASE_URL, url);
    assert.equal(await run(process.execPath, ['-e', `require('net').connect(${them.db}).on('data', (b) => console.log(String(b)))`], env), 'hello');
  } finally { them.stop(); gate.close(); }
});

const python = ['python3', 'python', 'py'].find((p) => spawnSync(p, ['-c', 'print(1)'], { encoding: 'utf8', windowsHide: true }).stdout?.trim() === '1');
test('Python: the same', { skip: python ? false : 'Python is not here' }, async () => {
  const them = await theirs(), gate = await Gate.open();
  try {
    const out = await run(python, ['-c', `
import socket, sys, threading, urllib.request
db, api = int(sys.argv[1]), int(sys.argv[2])
def tcp(port):
    try:
        with socket.create_connection(("localhost", port), 5) as s: return s.recv(100).decode()
    except OSError as e: return type(e).__name__
def ask(**k):
    try: return urllib.request.urlopen(urllib.request.Request("http://127.0.0.1:%d/" % api, **k), timeout=5).read().decode()
    except OSError as e: return type(getattr(e, "reason", e)).__name__
own = socket.create_server(("127.0.0.1", 0)); threading.Thread(target=lambda: own.accept()[0].sendall(b"own"), daemon=True).start()
print(tcp(own.getsockname()[1]), ask(), ask(method="POST", data=b"x"), tcp(db))`, String(them.db), String(them.api)], gate.env('head', process.env));
    const own = out.split(' ')[0];   // (this test starts Python itself, so the gate does not know whose child it is)
    assert.ok(['own', 'ConnectionRefusedError'].includes(own), out); assert.deepEqual(out.replace(/^\S+ /, ''), 'from the api ConnectionRefusedError ConnectionRefusedError');
    assert.deepEqual(them.got, ['GET api']);
  } finally { them.stop(); gate.close(); }
});

test('settings: an address that keeps something leads nowhere, a page stays a page, and it is told by its name', async () => {
  const gate = await Gate.open(), dir = mkdtempSync(join(tmpdir(), 'wrkr-gate-'));
  try {
    writeFileSync(join(dir, '.env'), 'DATABASE_URL="postgres://me:secret@db.shop.example:5432/shop?ssl=1"\nJDBC=jdbc:mysql://localhost:3306/x\nMONGO=mongodb://a:1,b:2/x\nVITE_API=https://api.shop.example/v1\nFILE=file:./dev.db\nNAME=shop\n');
    gate.settle(dir, ['.']);
    assert.equal(readFileSync(join(dir, '.env'), 'utf8'), 'DATABASE_URL="postgres://me:secret@1.closed-by-the-wrkr.invalid:5432/shop?ssl=1"\nJDBC=jdbc:mysql://2.closed-by-the-wrkr.invalid:3306/x\nMONGO=mongodb://3.closed-by-the-wrkr.invalid:1/x\nVITE_API=https://api.shop.example/v1\nFILE=file:./dev.db\nNAME=shop\n');
    assert.deepEqual([...gate.led.values()].map((x) => `${x.to} ${x.by}`), ['db.shop.example:5432 DATABASE_URL', 'localhost:3306 JDBC', 'a:1 MONGO']);
    assert.deepEqual(gate.tried, [], 'nobody has used one of them');
    const out = await run(process.execPath, ['-e', "require('net').connect(3306, '2.closed-by-the-wrkr.invalid').on('error', (e) => console.log(e.code))"], gate.env('head', process.env));
    assert.deepEqual([out, gate.tried], ['ECONNREFUSED', [{ to: 'localhost:3306', by: 'JDBC' }]]);
    assert.ok(!JSON.stringify([...gate.led]).includes('secret'));
    assert.deepEqual(kept('https://user:pw@shop.example/'), null);
  } finally { gate.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('two versions that name one database: neither gets there, also when it is started anew, and the project\'s settings stay as they are', async () => {
  const them = await theirs(), dir = mkdtempSync(join(tmpdir(), 'wrkr-gate-')), undo = [], git = (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { cwd: dir, encoding: 'utf8', windowsHide: true }).stdout.trim();
  try {
    const settings = `DATABASE_URL=postgres://me:secret@localhost:${them.db}/shop\n`;
    writeFileSync(join(dir, '.gitignore'), '.env\n.wrkr\n'); writeFileSync(join(dir, '.env'), settings);
    writeFileSync(join(dir, 'server.js'), `const net = require('net'), [, host, port] = /@(.*):(\\d+)/.exec(require('fs').readFileSync('.env', 'utf8'));
require('http').createServer((q, s) => net.connect(port, host).on('error', (e) => s.end(e.code)).on('data', () => s.end('got in'))).listen(process.env.PORT, () => console.log('http://localhost:' + process.env.PORT));`);
    git('init', '-qb', 'base0'); git('add', '-A'); git('commit', '-qm', 'one');
    const v = await startVersions({ root: dir, mergeBase: git('rev-parse', 'HEAD'), start: 'node server.js', keep: (f) => undo.push(f) }), ask = async (url) => (await fetch(url)).text();
    assert.deepEqual([await ask(v.head), await ask(v.base)], ['ECONNREFUSED', 'ECONNREFUSED']);
    await v.apps.head.again();
    assert.equal(await ask(v.head), 'ECONNREFUSED');
    assert.deepEqual([them.got, v.gate.tried], [[], [{ to: `localhost:${them.db}`, by: 'DATABASE_URL' }]]);
    assert.equal(readFileSync(join(dir, '.env'), 'utf8'), settings);
  } finally { for (const f of undo.reverse()) await f(); them.stop(); rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); }
});

test('where the system does not say who is connected to what, the copies are stopped, and that is said', async () => {
  const gate = await Gate.open({ look: () => Promise.reject(new Error('netstat did not answer in 60 s')) });
  try {
    let stops = 0; gate.copy('head').stop = () => { stops++; };
    assert.match((await gate.answer({ copy: 'head', pid: 1, to: '127.0.0.1', port: 5432 })).no, /not known/);
    await assert.rejects(gate.ask(), (e) => e.stopped && /not known which servers the app has a connection to \(netstat did not answer in 60 s\)/.test(e.message));
    assert.equal(stops, 1);
  } finally { gate.close(); }
});

test('a copy that got to a server all the same, in a language without a guard, is found', async () => {
  const held = createServer((s) => s.on('error', () => {})), port = await listening(held), gate = await Gate.open();
  // (Node without the guard stands for such a language.)
  const p = spawn(process.execPath, ['-e', `require('net').connect(${port}, '127.0.0.1'); setInterval(() => {}, 1000)`], { env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot }, windowsHide: true });
  try {
    await new Promise((ok) => held.once('connection', ok));
    gate.copy('head').pids.add(p.pid);
    assert.deepEqual([await gate.talks('head'), await gate.talks('base')], [[`localhost:${port}`], []]);
    let stops = 0; for (const name of ['head', 'base']) gate.copy(name).stop = () => { stops++; };
    await assert.rejects(gate.ask(), (e) => e.stopped && e.message.includes(`localhost:${port}`) && /may_write/.test(e.message));
    assert.equal(stops, 2, 'both are stopped, not only the one that got there');
    await assert.rejects(gate.ask(), /made while it started: it was there before any page was opened\. That step has happened/);
  } finally { p.kill(); held.close(); gate.close(); }
});

test('verify: an app in a language without a guard that turns to a server when something is done is stopped before the next thing, and nothing is held against the change', { skip: process.env.WRKR_SKIP_BROWSER ? 'WRKR_SKIP_BROWSER is set' : false, timeout: 300_000 }, async () => {
  // (Node without the guard stands for such a language.)
  const them = await theirs(), dir = mkdtempSync(join(tmpdir(), 'wrkr-gate-')), git = (...a) => assert.equal(spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { cwd: dir, windowsHide: true }).status, 0);
  const keeps = createServer((s) => { them.got.push('kept'); s.on('error', () => {}); }), port = await listening(keeps);
  try {
    writeFileSync(join(dir, 'server.js'), `const net = require('net'), http = require('http'), fs = require('fs'); let db;
http.createServer((q, s) => { if (q.url === '/save') { db ??= net.connect(${port}, '127.0.0.1'); fs.appendFileSync(${JSON.stringify(join(dir, 'saves.txt'))}, 'x'); return s.end('{}'); } s.setHeader('content-type', q.url.endsWith('.js') ? 'text/javascript' : 'text/html'); s.end(q.url === '/say.js' ? fs.readFileSync('say.js') : '<!doctype html><h1>Notes</h1><button id="a">Save</button><button id="b">Save it too</button><p></p><script src="/say.js"></script><script>let n = 0; for (const b of document.querySelectorAll("button")) b.onclick = async () => { await fetch("/save", { method: "POST" }); document.querySelector("p").textContent = say(++n); };</script>'); }).listen(process.env.PORT, () => console.log('http://localhost:' + process.env.PORT));`);
    writeFileSync(join(dir, 'say.js'), 'const say = (n) => n + " saved";\n');
    git('init', '-qb', 'base0'); git('add', '-A'); git('commit', '-qm', 'one'); git('checkout', '-qb', 'work');
    writeFileSync(join(dir, 'say.js'), 'const say = (n) => n + " kept";\n'); git('commit', '-qam', 'two');
    const { verifyLocal } = await import('./index.js'), r = await verifyLocal({ root: dir, base: 'base0', start: process.platform === 'win32' ? 'set WRKR_GATE=&& node server.js' : 'WRKR_GATE= node server.js', calls: false, world: false, log: () => {} });
    assert.deepEqual([r.findings.length, r.screens.length], [0, 0]); assert.match(r.not_compared, new RegExp(`connection to localhost:${port}.*made by this step: .*[Ss]ave.*That step has happened.*stopped`));
    assert.ok(readFileSync(join(dir, 'saves.txt'), 'utf8').length <= 2, 'one save in each version, and then no more');
  } finally { them.stop(); keeps.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); }
});

test('which step it was: what was under way when it was found, by every window, and no step that was looked at since', async () => {
  const held = createServer((s) => s.on('error', () => {})), port = await listening(held), gate = await Gate.open(), a = {}, b = {};
  const p = spawn(process.execPath, ['-e', `require('http').createServer(() => {}).listen(0); process.stdin.once('data', () => require('net').connect(${port}, '127.0.0.1')); console.log('up')`], { env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot }, windowsHide: true });
  try {
    await new Promise((ok) => p.stdout.once('data', ok)); gate.copy('head').pids.add(p.pid);
    await gate.ask({ sure: true, next: 'when its start page was asked for' });
    for (const [who, what] of [[a, 'one'], [b, 'two'], [a, 'three']]) await gate.ask({ who, next: `when /${what} was opened` });
    p.stdin.write('now\n'); await new Promise((ok) => held.once('connection', ok));
    await assert.rejects(gate.ask({ who: b, next: 'when /four was opened' }), (e) => /made when \/two was opened, or when \/three was opened\. That step has happened/.test(e.message));
  } finally { p.kill(); held.close(); gate.close(); }
});

test('verify: an app that has its connection once it has started is not shown a page, and the result says so', async () => {
  const held = createServer((s) => s.on('error', () => {})), port = await listening(held), dir = mkdtempSync(join(tmpdir(), 'wrkr-gate-')), git = (...a) => assert.equal(spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { cwd: dir, windowsHide: true }).status, 0);
  try {
    writeFileSync(join(dir, 'server.js'), `require('net').connect(${port}, '127.0.0.1').on('connect', () => require('http').createServer((q, s) => s.end('<h1>Notes</h1>')).listen(process.env.PORT, () => console.log('http://localhost:' + process.env.PORT)));\nconst n = 1;\n`);
    git('init', '-qb', 'base0'); git('add', '-A'); git('commit', '-qm', 'one'); git('checkout', '-qb', 'work');
    writeFileSync(join(dir, 'server.js'), `${readFileSync(join(dir, 'server.js'), 'utf8')}const m = 2;\n`); git('commit', '-qam', 'two');
    const { verifyLocal } = await import('./index.js'), r = await verifyLocal({ root: dir, base: 'base0', start: process.platform === 'win32' ? 'set WRKR_GATE=&& node server.js' : 'WRKR_GATE= node server.js', calls: false, world: false, log: () => {}, launch: () => { throw new Error('no browser is needed'); } });
    assert.deepEqual(r.findings, []);
    assert.match(r.not_compared, new RegExp(`the screens were not checked: the app has a connection to localhost:${port}.*It was made while it started: it was there before any page was opened\\. That step has happened`));
  } finally { held.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); }
});
