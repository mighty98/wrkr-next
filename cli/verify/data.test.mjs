// What an app keeps: both versions begin with the same, neither writes into the user's, and one place both share is read only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseEnv } from 'node:util';
import { killTree } from './apps.js';
import { asked, carry, settled, shared } from './data.js';
import { checkoutNow } from './git.js';
import { verifyLocal } from './index.js';
import { stopNow, stopTree, treeOf } from '../../engine/processes.js';

const project = (files, then) => async () => {
  const top = mkdtempSync(join(tmpdir(), 'wrkr-data-')), dir = join(top, 'app'), git = (...a) => assert.equal(spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.autocrlf=false', ...a], { cwd: dir }).status, 0, a.join(' '));
  const put = (list) => { for (const [f, text] of Object.entries(list)) { mkdirSync(join(dir, f, '..'), { recursive: true }); writeFileSync(join(dir, f), text); } };
  mkdirSync(dir);
  try { put(files); git('init', '-qb', 'base0'); git('add', '-A'); git('commit', '-qm', 'one'); git('checkout', '-qb', 'work'); await then({ top, dir, git, put }); } finally { rmSync(top, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); }
};

test('data: what git ignores goes into the copies, packages and caches do not, and a copy is put back as it was', project({ '.gitignore': '.env\ndata/\ndist/\ncache/\nnode_modules/\n', 'a.js': '1' }, async ({ top, dir, put }) => {
  put({ '.env': 'KEY=1', 'data/app.db': 'rows', 'dist/app.js': '1', 'cache/CACHEDIR.TAG': 'x', 'cache/big': 'x', 'node_modules/x/index.js': '1', 'a.js': '2', 'new.js': 'new' });
  const copy = checkoutNow(dir, join(top, 'copy'));
  try {
    assert.equal(readFileSync(join(copy.dir, 'a.js'), 'utf8'), '2', 'what is not committed is there');
    assert.equal(readFileSync(join(copy.dir, 'new.js'), 'utf8'), 'new');
    const data = carry(dir, [copy.dir]);
    assert.deepEqual([data.carried, data.left, data.made, data.outside], [['data/app.db', '.env'], [], ['dist'], []]);
    assert.ok(!existsSync(join(copy.dir, 'cache')) && !existsSync(join(copy.dir, 'dist')));
    data.give();
    assert.ok(existsSync(join(copy.dir, 'dist/app.js')));
    const back = await settled(copy.dir, data);
    writeFileSync(join(copy.dir, 'data/app.db'), 'more rows'); writeFileSync(join(copy.dir, 'data/app.db-wal'), 'x'); rmSync(join(copy.dir, '.env'));
    await back();
    assert.deepEqual([readFileSync(join(copy.dir, 'data/app.db'), 'utf8'), readFileSync(join(copy.dir, '.env'), 'utf8'), existsSync(join(copy.dir, 'data/app.db-wal'))], ['rows', 'KEY=1', false]);
    assert.equal(readFileSync(join(dir, 'data/app.db'), 'utf8'), 'rows');
  } finally { copy.remove(); }
  assert.ok(existsSync(join(dir, 'node_modules/x/index.js')), 'taking the copy away leaves the packages');
}));

test('data: settings lead into the copy, and a file they name outside the project is copied too', project({ '.gitignore': '.env\n', 'a.js': '1' }, async ({ top, dir, put }) => {
  mkdirSync(join(top, 'far')); writeFileSync(join(top, 'far/app.db'), 'rows'); mkdirSync(join(top, 'uploads'));
  put({ '.env': `HERE="${join(dir, 'mine.db')}"\nTHERE=file:${join(top, 'far/app.db').replace(/\\/g, '/')}?mode=rw\nBESIDE=../far/app.db\nFILES=../uploads\nPAGE=https://a.example/x\nBASE_URL=/\n` });
  const copy = checkoutNow(dir, join(top, 'x/copy'));
  try {
    const data = carry(dir, [copy.dir]), env = parseEnv(readFileSync(join(copy.dir, '.env'), 'utf8')), kept = join(copy.dir, '.wrkr/kept/app.db').replace(/\\/g, '/');
    assert.deepEqual(env, { HERE: join(copy.dir, 'mine.db'), THERE: `file:${kept}?mode=rw`, BESIDE: kept, FILES: '../uploads', PAGE: 'https://a.example/x', BASE_URL: '/' });
    assert.deepEqual(data.outside, ['FILES']);
    const back = await settled(copy.dir, data);
    writeFileSync(kept, 'other'); await back();
    assert.equal(readFileSync(kept, 'utf8'), 'rows');
  } finally { copy.remove(); }
}));

test('processes: a child is no older than its parent; one that is carries an old number, and is somebody else\'s', async () => {
  assert.deepEqual([...treeOf([{ pid: 1, up: 0, since: 5 }, { pid: 2, up: 1, since: 6 }, { pid: 3, up: 2, since: 1 }, { pid: 4, up: 3, since: 7 }], 1)], [1, 2]);
  assert.deepEqual([...treeOf([{ pid: 1, up: 0 }, { pid: 2, up: 1 }, { pid: 3, up: 2 }], 1)], [1, 2, 3], 'where the system does not say when');
  if (process.platform !== 'win32') return;
  const lives = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const two = async () => { const p = spawn(process.execPath, ['-e', "console.log(require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']).pid); setInterval(() => {}, 1000)"], { stdio: ['ignore', 'pipe', 'ignore'] }); return [p.pid, Number(await new Promise((ok) => p.stdout.once('data', ok)))]; };
  const [a, b] = await two(), [c, d] = await two();
  assert.ok([a, b, c, d].every(lives));
  await stopTree(a); assert.deepEqual([a, b, c, d].map(lives), [false, false, true, true]);
  stopNow(c); assert.deepEqual([c, d].map(lives), [false, false]);
});

test('data: a program of the system that never answers is ended, and that is an error and no empty answer', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wrkr-asked-')), at = join(dir, 'pid');
  try {
    await assert.rejects(asked(process.execPath, ['-e', `require('fs').writeFileSync(${JSON.stringify(at)}, String(process.pid)); setInterval(() => {}, 1000)`], { seconds: 2 }), /did not answer in 2 s/);
    await new Promise((ok) => setTimeout(ok, 300));
    assert.throws(() => process.kill(Number(readFileSync(at, 'utf8')), 0), 'it is ended');
    await assert.rejects(asked('no-such-program-here', []), /ENOENT/);
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
});

test('data: a server two apps have a connection to, and neither runs', async () => {
  const port = 20_000 + (process.pid % 20_000), start = (code) => spawn(process.execPath, ['-e', code], { stdio: 'ignore' });
  const db = start(`require('net').createServer((s) => s.on('error', () => {})).listen(${port})`);
  await new Promise((ok) => setTimeout(ok, 700));
  const app = `require('net').connect(${port}, '127.0.0.1'); require('http').createServer(() => {}).listen(0)`, all = [db, start(app), start(app), start("require('http').createServer(() => {}).listen(0)")];
  await new Promise((ok) => setTimeout(ok, 1500));
  try {
    assert.deepEqual([...await shared(all[1].pid, all[2].pid)], [`localhost:${port}`]);
    assert.deepEqual([...await shared(all[1].pid, all[3].pid)], []);
  } finally { all.forEach(killTree); }
});

// An app that keeps its notes in a file git ignores, or with a server elsewhere on this machine.
const SERVER = `const fs = require('fs'), http = require('http');
const far = process.env.NOTES_AT, agent = new http.Agent({ keepAlive: true });
const read = () => JSON.parse(fs.readFileSync('notes.json', 'utf8'));
const ask = (method, body) => new Promise((ok) => { const q = http.request(far, { method, agent }, (r) => { let t = ''; r.on('data', (b) => { t += b; }); r.on('end', () => ok(JSON.parse(t))); }); q.end(body); });
http.createServer(async (q, s) => {
  let body = ''; for await (const b of q) body += b;
  if (q.url === '/notes') {
    if (q.method === 'GET') return s.end(JSON.stringify(far ? await ask('GET') : read()));
    if (far) return s.end(JSON.stringify(await ask('POST', body)));
    const notes = q.method === 'DELETE' ? read().filter((n) => n !== body) : [...read(), body];
    fs.writeFileSync('notes.json', JSON.stringify(notes));
    return s.end(JSON.stringify(notes));
  }
  s.writeHead(200, { 'content-type': q.url.endsWith('.js') ? 'text/javascript' : 'text/html' }).end(fs.readFileSync(q.url === '/' ? 'index.html' : '.' + q.url));
}).listen(process.env.PORT, () => console.log('http://localhost:' + process.env.PORT));
`;
const PAGE = `<!doctype html><title>Notes</title><h1>Notes</h1><form><label>Note <input name="n" required></label><button>Add</button></form><p></p><ul></ul><script type="module">
import { say } from '/say.js';
const $ = (s) => document.querySelector(s), send = async (method, body) => draw(await (await fetch('/notes', { method, body })).json());
const draw = (notes) => { $('p').textContent = say(notes); $('ul').replaceChildren(...notes.map((n) => { const li = document.createElement('li'), b = document.createElement('button'); li.textContent = n + ' '; b.textContent = 'Delete'; b.onclick = () => send('DELETE', n); li.append(b); return li; })); };
$('form').onsubmit = (e) => { e.preventDefault(); send('POST', $('input').value); $('form').reset(); };
send('GET');
</script>`;
const APP = { '.gitignore': 'notes.json\n', 'server.js': SERVER, 'index.html': PAGE, 'say.js': "export const say = (notes) => notes.length + ' notes';\n" };
const verify = (dir) => verifyLocal({ root: dir, base: 'base0', start: 'node server.js', calls: false, world: false, log: () => {} }), skip = process.env.WRKR_SKIP_BROWSER ? 'WRKR_SKIP_BROWSER is set' : false;

test('verify: a file git ignores is there for both, nothing in the project is written, and a break behind it is seen', { skip, timeout: 300_000 }, project(APP, async ({ dir, git, put }) => {
  put({ 'notes.json': '["milk","bread"]', 'say.js': "export const say = (notes) => `${notes.length} notes`;\n" }); git('commit', '-qam', 'same');
  const same = await verify(dir);
  assert.deepEqual(same.findings.map((f) => f.title), []);
  assert.deepEqual([same.exercised.state, same.compared], ['ran', true]);
  put({ 'say.js': "export const say = (notes) => (notes.length > 2 ? 'many' : notes.length) + ' notes';\n" }); git('commit', '-qam', 'broken');
  const broken = await verify(dir);
  assert.equal(broken.findings.length, 1, broken.findings.map((f) => f.title).join(' | '));
  assert.match(broken.findings[0].message, /3 notes.*many notes/);
  assert.equal(readFileSync(join(dir, 'notes.json'), 'utf8'), '["milk","bread"]', 'the notes of the user are as they were');
}));

test('verify: a server both versions use is only read, and that is said', { skip, timeout: 300_000 }, project(APP, async ({ dir, git, put }) => {
  const notes = ['milk'], asked = [];
  const far = createServer((q, s) => { let b = ''; q.on('data', (x) => { b += x; }); q.on('end', () => { asked.push(q.method); if (q.method === 'POST') notes.push(b); s.end(JSON.stringify(notes)); }); }).listen(0, '127.0.0.1');
  far.keepAliveTimeout = 600_000;
  await new Promise((ok) => far.once('listening', ok));
  process.env.NOTES_AT = `http://127.0.0.1:${far.address().port}/`;
  try {
    put({ 'index.html': PAGE.replace("send('POST', $('input').value)", "send('POST', $('input').value.toUpperCase())") }); git('commit', '-qam', 'louder');
    const r = await verify(dir);
    assert.deepEqual([...new Set(asked)], ['GET']);
    assert.match(r.notes.join(' '), /Both versions of the app use localhost:\d+, which is one place for both/);
    assert.equal(r.findings.length, 1, r.findings.map((f) => f.title).join(' | '));
    assert.match(r.findings[0].message, /tries to send POST app\/notes SAMPLE ITEM 1 \(before: POST app\/notes Sample item 1\)/);
  } finally { delete process.env.NOTES_AT; far.closeAllConnections(); far.close(); }
}));

// Who is signed in is kept in the memory of the server, and so are the notes: a fresh start forgets both.
const MEMBERS = `const http = require('http'), fs = require('fs'), seen = new Map(); let notes = ['milk', 'bread'];
http.createServer(async (q, s) => {
  let body = ''; for await (const b of q) body += b;
  const id = /id=(\\w+)/.exec(q.headers.cookie || '')?.[1];
  if (q.url === '/in' && q.method === 'POST') { const n = Math.random().toString(36).slice(2); seen.set(n, 1); s.writeHead(303, { 'set-cookie': 'id=' + n, location: '/' }); return s.end(); }
  if (q.url === '/say.js') { s.writeHead(200, { 'content-type': 'text/javascript' }); return s.end(fs.readFileSync('say.js')); }
  if (!seen.has(id)) { s.writeHead(200, { 'content-type': 'text/html' }); return s.end('<h1>Sign in</h1><form method="post" action="/in"><label>Mail <input type="email" name="m"></label><label>Password <input type="password" name="p"></label><button>Sign in</button></form>'); }
  if (q.url === '/notes') { if (q.method === 'POST') notes.push(body); if (q.method === 'DELETE') notes = notes.filter((n) => n !== body); return s.end(JSON.stringify(notes)); }
  s.writeHead(200, { 'content-type': 'text/html' }); s.end(fs.readFileSync('index.html'));
}).listen(process.env.PORT, () => console.log('http://localhost:' + process.env.PORT));
`;
test('verify: an app that forgets who is signed in when it starts anew is signed in again', { skip, timeout: 300_000 }, project({ 'server.js': MEMBERS, 'index.html': PAGE, 'say.js': APP['say.js'] }, async ({ dir, git, put }) => {
  put({ 'say.js': "export const say = (notes) => (notes.length > 3 ? 'many' : notes.length) + ' notes';\n" }); git('commit', '-qam', 'broken');
  const r = await verifyLocal({ root: dir, base: 'base0', start: 'node server.js', login: { path: '/', user: 'a@b.example', password: 'made up' }, calls: false, world: false, log: () => {} });
  assert.equal(r.findings.length, 1, r.findings.map((f) => f.title).join(' | '));
  assert.match(r.findings[0].message, /4 notes.*many notes/);
}));

test('verify: an app that shows nothing in either version is said not to have come up', { skip, timeout: 120_000 }, project({ ...APP, 'index.html': '<!doctype html><title>Notes</title><script type="module" src="/say.js"></script>', 'say.js': "throw new Error('no key');\n" }, async ({ dir, git, put }) => {
  put({ 'say.js': "throw new Error('no key at all');\n" }); git('commit', '-qam', 'x');
  const r = await verify(dir);
  assert.equal(r.compared, false);
  assert.match(r.notes[0], /did not come up here, in either version: its start page shows nothing \(no key/);
  assert.deepEqual(r.findings.map((f) => f.title), []);
}));
