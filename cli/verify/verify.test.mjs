// wrkr verify on this computer: route mapping, repro tests, the MCP tool's local path, and the
// shop fixture end to end (base and head run side by side, signed in; the AI is a fake here:
// the acceptance run uses a real coding agent).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { routeOfFile, matches, touchedRoutes } from './routes.js';
import { createServer } from 'node:http';
import { answersWith, killTree, urlsIn } from './apps.js';
import { writeRepro, readRepro } from './repro.js';
import { makeShop } from './fixtures/shop-repo.mjs';
import { changes } from './git.js';
import { verifyLocal } from './index.js';
import { makeRun } from '../runs.js';

test('routes: file-based routing, patterns and importers', () => {
  assert.equal(routeOfFile('app/page.tsx'), '/');
  assert.equal(routeOfFile('src/app/(shop)/cart/page.tsx'), '/cart');
  assert.equal(routeOfFile('pages/items/[id].tsx'), '/items/[id]');
  assert.equal(routeOfFile('src/routes/about/+page.svelte'), '/about');
  assert.equal(routeOfFile('public/cart.html'), '/cart.html');
  assert.equal(routeOfFile('src/lib/price.ts'), null);
  assert.equal(routeOfFile('pages/_app.tsx'), null);
  assert.ok(matches('/items/[id]', '/items/42'));
  assert.ok(!matches('/items/[id]', '/items'));
  const dir = mkdtempSync(join(tmpdir(), 'wrkr-verify-'));
  try {
    makeShop(dir);
    const ch = changes(dir, 'main');
    assert.deepEqual(ch.files.map((f) => f.path), ['public/format.js']);
    assert.match(ch.diff, /toLocaleString/);
    assert.equal(ch.message.split('\n')[0], 'Show prices with thousands separators');
    const t = touchedRoutes(dir, ch.files);
    assert.deepEqual(t.routes.map((r) => r.route).sort(), ['/', '/cart.html']);
    assert.deepEqual(t.unmapped, []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('apps: the address a dev server prints', () => {
  assert.deepEqual(urlsIn('\x1b[32m  ➜  Local:   http://localhost:5173/\x1b[0m\n  ➜  Network: use --host'), ['http://localhost:5173/']);
  assert.deepEqual(urlsIn('ready - started server on 0.0.0.0:3000, url: http://0.0.0.0:3000.'), ['http://localhost:3000']);
});

test('repro: steps as JSON and as a Playwright test', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wrkr-repro-'));
  try {
    const r = writeRepro(dir, { name: 'add the mug to the cart', route: '/', steps: [{ do: 'goto', path: '/' }, { do: 'click', text: 'Add Mug to cart' }, { do: 'expect', text: 'Cart (1) · $12.50' }, { do: 'expect_no_errors' }], expected: 'worked' });
    assert.equal(r.file, '.wrkr/verify/add-the-mug-to-the-cart.json');
    assert.equal(readRepro(join(dir, r.file)).steps.length, 4);
    const spec = readFileSync(join(dir, r.spec), 'utf8');
    assert.match(spec, /import \{ test, expect \} from '@playwright\/test'/);
    assert.match(spec, /getByText\("Cart \(1\) · \$12\.50"\)/);
    assert.match(r.command, /^wrkr verify --repro \.wrkr\/verify\/add-the-mug-to-the-cart\.json --url/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('verify_change: runs here, with or without an app to start', async () => {
  const { makeTools } = await import('../mcp-tools.js');
  const dir = mkdtempSync(join(tmpdir(), 'wrkr-vtool-'));
  try {
    makeShop(dir);
    const calls = [];
    const deps = {
      root: dir, env: {}, log: () => {},
      resolveAi: async () => ({ source: 'none', label: 'no AI' }),
      verify: async (o) => { calls.push(o); return { target: { base: 'main' }, compared: true, screens: ['/'], flows: [{ name: 'x' }], findings: [{ id: 'abc123def456', severity: 'high', title: 'Broken: add to cart', message: 'm', file: 'public/format.js' }], notes: [] }; },
      browser: async () => ({ ok: true }),
      record: async () => {},
    };
    const t = makeTools(deps).find((x) => x.name === 'verify_change');
    // No app and no world: verify still checks the code itself (no start passed on).
    const none = await t.run({});
    assert.ok(!none.isError, none.content[0].text);
    assert.equal(calls[0].start, undefined);
    const r = await t.run({ start: 'node server.js', goal: 'prices with separators' });
    assert.ok(!r.isError, r.content[0].text);
    assert.equal(calls[1].start, 'node server.js');
    assert.equal(calls[1].goal, 'prices with separators');
    assert.match(r.content[0].text, /id: verify:abc123def456/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// Asked from outside: a program starts others, ends them, and is over then. Whether they live is asked of the system.
const MARK = "require('fs').writeFileSync(process.env.MARKS + '/' + process.pid, ''); setInterval(() => {}, 1000);";
const DEAF = `process.on('SIGTERM', () => {}); ${MARK}`, TWO = `require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(DEAF)}], { stdio: 'ignore' }); ${MARK}`;
const START = {
  'one that leads no group': { n: 1, code: `const c = spawn(node, ['-e', ${JSON.stringify(MARK)}], { stdio: 'ignore' }); await up(1); killTree(c);` },
  'one that leads no group and has started another, which does not care to be told': { n: 2, code: `const c = spawn(node, ['-e', ${JSON.stringify(TWO)}]); await up(2); killTree(c);` },
  'a command that is over, and what it started is not': { n: 1, posix: true, code: `const c = spawn('"' + node + '" -e "$CODE" &', { shell: true, detached: true, env: { ...process.env, CODE: ${JSON.stringify(DEAF)} } }), over = new Promise((ok) => c.once('exit', ok)); await over; await up(1); killTree(c);` },
  'a coding agent that was started by something else': { n: 2, code: `const { AcpAgent } = await import(process.env.AGENT), a = new AcpAgent({ label: 'x', cmd: [node, '-e', ${JSON.stringify(TWO)}] }); a.start().catch(() => {}); await up(2); a.close();` },
};
for (const [what, { n, posix, code }] of Object.entries(START)) test(`apps: whoever is started here is ended, and all that came of it: ${what}`, { skip: posix && process.platform === 'win32' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wrkr-ends-')), at = (f) => new URL(f, import.meta.url).href, pids = () => readdirSync(dir).map(Number);
  const lives = (pid) => { if (process.platform !== 'win32') { const s = spawnSync('ps', ['-p', String(pid), '-o', 'stat='], { encoding: 'utf8' }).stdout.trim(); return !!s && s[0] !== 'Z'; } try { process.kill(pid, 0); return true; } catch { return false; } };
  const source = `import { spawn } from 'node:child_process'; import { readdirSync } from 'node:fs'; import { killTree } from ${JSON.stringify(at('./apps.js'))};
    const node = process.execPath, up = async (n) => { while (readdirSync(process.env.MARKS).length < n) await new Promise((ok) => setTimeout(ok, 20)); };
    ${code}`;
  try {
    const p = spawn(process.execPath, ['--input-type=module', '-e', source], { stdio: ['ignore', 'ignore', 'inherit'], timeout: 40_000, env: { ...process.env, MARKS: dir, AGENT: at('../../engine/review/src/model/acp.js') } });
    const code = await new Promise((ok) => p.once('exit', (c, s) => ok(c ?? s))), left = pids().filter(lives);
    assert.deepEqual([pids().length, left, code], [n, [], 0], 'all were there, none is left, and the one that started them ended by itself');
  } finally { for (const pid of pids()) if (lives(pid)) process.kill(pid, 'SIGKILL'); rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); }
});

test('apps: whoever starts an app stops it, also one that is only coming up, and starts none after that', async () => {
  const { startApp } = await import('./apps.js'), dir = mkdtempSync(join(tmpdir(), 'wrkr-app-')), kids = [], begun = (child) => kids.push(child), pause = (ms) => new Promise((ok) => setTimeout(ok, ms));
  const left = async () => { await Promise.race([Promise.all(kids.map((c) => (c.exitCode !== null || c.signalCode !== null ? null : new Promise((ok) => c.once('exit', ok))))), pause(10_000)]); return kids.filter((c) => c.exitCode === null && c.signalCode === null).length; };
  writeFileSync(join(dir, 'slow.js'), "process.on('SIGTERM', () => {}); setTimeout(() => require('http').createServer((q, r) => r.end(String(process.pid))).listen(process.env.PORT), 300);");   // (it does not care to be told to go)
  const o = { cmd: 'node slow.js', cwd: dir, begun, env: process.env }, who = (app) => fetch(app.url, { headers: { connection: 'close' } }).then((r) => r.text(), () => null);
  try {
    const a = await startApp(o), first = await who(a), both = [a.again(), a.again()];   // two at once: both servers of it would be there, and one of them nobody's
    await Promise.all(both); assert.notEqual(await who(a), first);
    await a.stop(); assert.deepEqual([await who(a), await left(), kids.length], [null, 0, 3]);
    const b = await startApp(o), again = b.again().catch((e) => e.message);   // stopped in the middle of it
    await pause(50); await b.stop(); assert.match(await again, /it was stopped/); assert.deepEqual([await who(b), await left()], [null, 0]);
    let stop; const c = startApp({ ...o, keep: (f) => { stop = f; } }).catch((e) => e.message);   // and before it ever served
    for (const n = kids.length; kids.length === n;) await pause(5);
    await stop(); assert.match(await c, /it was stopped/); assert.equal(await left(), 0);
  } finally { for (const c of kids) killTree(c); rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); }
});

test('apps: only the app that was started is taken for it, and it is only new when the one before is gone', async () => {
  const { startApp } = await import('./apps.js'), dir = mkdtempSync(join(tmpdir(), 'wrkr-app-')), stops = [], keep = (f) => stops.push(f), said = [];
  const other = createServer((q, r) => r.end('somebody else')), at = (port) => new Promise((ok, no) => { other.once('error', no); other.listen(port, ok); });
  await at(0);
  // It prints the address of somebody who was there before it, and serves its own a while later.
  writeFileSync(join(dir, 'says.js'), "console.log('see http://localhost:' + process.argv[2] + '/'); setTimeout(() => require('http').createServer((q, r) => r.end('mine ' + process.pid)).listen(process.argv[3] || process.env.PORT), 700);");
  const what = (app) => fetch(app.url, { headers: { connection: 'close' } }).then((r) => r.text());
  try {
    const a = await startApp({ cmd: `node says.js ${other.address().port}`, cwd: dir, keep, log: (l) => said.push(l) });
    assert.match(await what(a), /^mine/); assert.match(said.join('\n'), /somebody else answers at/);
    // Two that print the same address: the second one's is where it listens itself
    const b = await startApp({ cmd: `node says.js ${a.port}`, cwd: dir, keep }); assert.notEqual(await what(b), await what(a));
    // And two at once that both name one port, where only one of them listens
    const free = createServer(), one = await new Promise((ok) => free.listen(0, () => { const { port } = free.address(); free.close(() => ok(port)); }));
    const [c, d] = await Promise.all([`${one} ${one}`, one].map((x) => startApp({ cmd: `node says.js ${x}`, cwd: dir, keep })));
    assert.deepEqual([new URL(c.url).port, new URL(d.url).port], [String(one), String(d.port)]); assert.notEqual(await what(c), await what(d));
    // The port is somebody else's by the time it is to begin anew: that is said, and their answer is not taken
    assert.equal(await a.halt(), true); await new Promise((ok) => { other.close(ok); other.closeAllConnections(); }); await at(a.port);
    await assert.rejects(a.again(), /cannot be started anew, for somebody else answers on port/);
  } finally { await Promise.all(stops.map((f) => f())); other.close(); other.closeAllConnections(); rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); }
});

test('apps: two that take the first port they find free have the same one each when they are started anew', async () => {
  const { misplaced, startApp } = await import('./apps.js'), dir = mkdtempSync(join(tmpdir(), 'wrkr-app-')), stops = [], keep = (f) => stops.push(f);
  // (It cares nothing for PORT, as many dev servers do. The one that was first is slow to come up the second time.)
  writeFileSync(join(dir, 'finds.js'), `const [, , me, port, late] = process.argv, fs = require('fs'), was = fs.existsSync(me); fs.writeFileSync(me, '');
const s = require('http').createServer((q, r) => r.end(me)); let at = +port;
s.on('error', () => s.listen(++at, '127.0.0.1')).on('listening', () => console.log('http://127.0.0.1:' + at + '/')); setTimeout(() => s.listen(at, '127.0.0.1'), was ? +late : 0);`);
  const free = createServer(), port = await new Promise((ok) => free.listen(0, '127.0.0.1', () => { const { port } = free.address(); free.close(() => ok(port - 20_000)); }));   // (below those the system gives out)
  const start = (me, late) => startApp({ cmd: `node finds.js ${me} ${port} ${late}`, cwd: dir, keep }), who = (url) => fetch(url, { headers: { connection: 'close' } }).then((r) => r.text());
  try {
    const old = await start('old', 1500), now = await start('now', 0), at = [old.url, now.url]; assert.notEqual(at[0], at[1]);
    await Promise.all([old.again(), now.again()]);
    assert.deepEqual([old.url, now.url, ...await Promise.all(at.map(who))], [...at, 'old', 'now'], 'each version answers where it did before');
    // However it may come about: who answers at an address is asked of the system.
    assert.deepEqual([await misplaced({ old, now }), await misplaced({ old: { ...old, url: now.url }, now: { ...now, url: old.url } }), await misplaced({ old })], [[], ['old', 'now'], []]);
    // Where it cannot have it again, nobody takes another place for it.
    await old.halt();
    writeFileSync(join(dir, 'finds.js'), `require('http').createServer((q, r) => r.end('moved')).listen(0, '127.0.0.1', function () { console.log('http://127.0.0.1:' + this.address().port + '/'); });`);
    await assert.rejects(old.again(), /it cannot be started anew, for it now answers on port \d+ and not on \d+/);
  } finally { await Promise.all(stops.map((f) => f())); rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); }
});

// End to end, in a browser: the planted regression is found, judged, and its repro test fails on
// head and passes on base. Set WRKR_SKIP_BROWSER=1 to skip.
test('verify: the shop branch that loses cents is caught, signed in, with a repro test', { skip: !!process.env.WRKR_SKIP_BROWSER, timeout: 600_000 }, async () => {
  const { verifyLocal, rerun } = await import('./index.js');
  const { startApp } = await import('./apps.js');
  const dir = mkdtempSync(join(tmpdir(), 'wrkr-shop-'));
  const asked = [];
  // A fake AI with the shapes a real one answers (plan: screens and flows; judge: verdicts).
  const provider = {
    name: 'fake', calls: 0,
    async call(req) {
      this.calls++;
      asked.push(req.user);
      if (req.schema.required.includes('flows')) return { data: { routes: [{ path: '/', why: 'prices are shown here' }], flows: [{ name: 'add the mug and see its price in the cart link', why: 'formatPrice shows every price', file: 'public/format.js', steps: [{ do: 'goto', path: '/' }, { do: 'click', text: 'Add Mug to cart' }, { do: 'expect', text: 'Cart (1) · $12.50' }, { do: 'expect_no_errors' }] }] } };
      const ids = [...req.user.matchAll(/- id (\w+):/g)].map((m) => m[1]);
      return { data: { verdicts: ids.map((id) => ({ id, verdict: 'broken', why: 'Prices lose their cents: $12.50 shows as $13.00.', file: 'public/format.js', line: 2 })) } };
    },
  };
  try {
    makeShop(dir);
    const r = await verifyLocal({ root: dir, start: 'node server.js', login: { path: '/login.html', user: 'demo', password: 'demo-pass' }, provider, plan: true, maxTasks: 6 });
    assert.ok(r.compared, 'base and head both ran');
    assert.ok(r.screens.includes('/') && r.screens.includes('/cart.html'), r.screens.join(' '));
    assert.ok(provider.calls >= 1);
    assert.match(asked[0], /Show prices with thousands separators/);
    const broken = r.findings.filter((f) => f.severity === 'high');
    assert.ok(broken.length >= 1, JSON.stringify(r.findings, null, 1));
    const ai = broken.find((f) => /cart link/.test(f.title));
    assert.ok(ai, 'the AI flow is reported broken');
    assert.equal(ai.file, 'public/format.js');
    assert.equal(ai.line, 2);
    assert.match(ai.message, /\$13\.00|failed/);
    assert.ok(existsSync(join(dir, ai.repro.file)) && existsSync(join(dir, ai.repro.spec)));
    // The repro test: fails on head, passes on base.
    const head = await startApp({ cmd: 'node server.js', cwd: dir, name: 'head' });
    try {
      const again = await rerun({ file: join(dir, ai.repro.file), url: head.url });
      assert.equal(again.ok, false);
    } finally { head.stop(); }
    const { spawnSync } = await import('node:child_process');
    spawnSync('git', ['checkout', '-q', 'main'], { cwd: dir });
    const base = await startApp({ cmd: 'node server.js', cwd: dir, name: 'base' });
    try {
      const ok = await rerun({ file: join(dir, ai.repro.file), url: base.url });
      assert.equal(ok.ok, true, ok.outcome);
    } finally { base.stop(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('verify: an app that does not come up is no pass; one without screens passes when no request of the change is left', async () => {
  const vendor = fileURLToPath(new URL('./fixtures/mug-shop/vendor/express', import.meta.url)), server = `import express from 'express';\nimport { total } from './sums.js';\nconst app = express();\napp.get('/orders', (q, r) => r.json({ total: total([1, 2]) }));\napp.listen(process.env.PORT);\n`;
  const sums = "export function total(l) {\n  return l.reduce((s, x) => s + x, 0);\n}\n", add = 'export const add = (a, b) => a + b;\n';
  const ran = async (files, path, now) => {
    const dir = mkdtempSync(join(tmpdir(), 'wrkr-api-')), git = (...a) => assert.equal(spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir, windowsHide: true }).status, 0, a.join(' '));
    try {
      writeFileSync(join(dir, 'package.json'), '{ "name": "sums", "type": "module", "scripts": { "dev": "node server.js" }, "dependencies": { "express": "*" } }'); writeFileSync(join(dir, '.gitignore'), 'node_modules\n');
      for (const [p, text] of Object.entries(files)) writeFileSync(join(dir, p), text);
      mkdirSync(join(dir, 'node_modules')); cpSync(vendor, join(dir, 'node_modules/express'), { recursive: true });
      git('init', '-qb', 'main'); git('add', '-A'); git('commit', '-qm', 'one'); git('checkout', '-qb', 'work'); writeFileSync(join(dir, path), now); git('commit', '-qam', 'two');
      const { summary, result } = makeRun({ check: 'verify', raw: await verifyLocal({ root: dir, base: 'main', world: false, log: () => {} }), root: dir });
      return `${result}: ${summary.headline}`;
    } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); }
  };
  assert.match(await ran({ 'server.js': 'process.exit(1);\n', 'add.js': add }, 'add.js', add.replace('a + b;', '{ return a + b; };')), /^neutral: nothing found, but the screens were not checked: .*was tried/);
  assert.equal(await ran({ 'server.js': server, 'sums.js': sums }, 'sums.js', sums.replace('=> s + x', '=> { return s + x; }')), 'neutral: no finding; open: a request that leads to the change, not asked of the two versions: GET /orders');
  assert.match(await ran({ 'server.js': server, 'sums.js': sums, 'add.js': add }, 'add.js', add.replace('a + b;', '{ return a + b; };')), /^pass: /);
});

test('verify: where nothing is at /, the addresses the code names are asked, and what was not asked is open', async () => {
  const { pagesServed } = await import('./requests.js'), dir = mkdtempSync(join(tmpdir(), 'wrkr-front-')), git = (...a) => assert.equal(spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir, windowsHide: true }).status, 0, a.join(' '));
  try {
    writeFileSync(join(dir, 'server.js'), "import express from 'express';\nconst app = express();\napp.get('/things/:id', (q, r) => r.json({}));\napp.use((q, r, next) => (q.path === '/desk' ? r.sendFile('/srv/desk.tpl') : next()));\napp.listen(1);\n"); writeFileSync(join(dir, 'about.html'), '<p>About</p><a href="/more">More</a>');
    git('init', '-qb', 'main'); git('add', '-A'); git('commit', '-qm', 'one');
    const go = async (has, more = {}) => { const asked = [], r = await pagesServed({ root: dir, base: 'main', files: [], ask: async (p) => { asked.push(p); return has(p); }, ...more }); return { ...r, asked, open: r.open.map((x) => `${x.what}: ${x.why}`) }; };
    const none = await go(() => ['none', 'none']);
    assert.ok(['/desk', '/about.html', '/more'].every((p) => none.asked.includes(p)), none.asked.join(' ')); assert.deepEqual([none.pages, none.open], [[], ['/things/[id]: an address with a value in it, so whether there is a page was not asked']]);
    // a server somebody else runs is asked only for what a file of a page stands for, and the rest is named
    const spared = await go(() => ['none', 'none'], { theirs: true });
    assert.deepEqual(spared.asked, ['/about.html']); assert.match(spared.open.join(), /\/more: not asked, because this server was running already.*\/desk: not asked/s);
    assert.equal(none.asked.indexOf('/about.html') < none.asked.indexOf('/desk'), true, 'what the code only writes comes last');
    // what both versions have comes first; one that says nothing, and one nobody had time for, are open
    assert.deepEqual((await go((p) => (p === '/desk' ? ['none', 'page'] : p === '/more' ? ['page', 'page'] : ['none', 'none']), { at: 99 })).pages, ['/more', '/desk']);
    // one that never answers keeps nobody waiting who has found a page
    let given = null; const never = await pagesServed({ root: dir, base: 'main', files: [], ask: (p, signal) => (p === '/about.html' ? new Promise((ok) => signal.addEventListener('abort', () => { given = p; ok([null]); })) : ['page', 'page']) });
    assert.deepEqual([given, never.pages.includes('/desk') || never.pages.includes('/more'), never.open.map((x) => [x.what, x.why, x.led])], ['/about.html', true, [['/about.html', 'it did not say whether there is a page', false]]]);   // named; and the change does not lead there, for no line of it is in that page
    assert.match((await go((p) => (p === '/desk' ? [null, 'none'] : ['none', 'none']))).open.join(), /\/desk: it did not say whether there is a page/);
    assert.match((await go(() => ['none'], { over: () => true })).open.join(), /\/desk: whether there is a page was not asked before the time was over/);
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); }
});

test('verify: an address is followed within the app only; another server is not asked', async () => {
  const had = [], serve = (say) => new Promise((ok) => { const s = createServer((q, r) => { had.push(`${q.method} ${q.url}`); say(q, r); }).listen(0, () => ok(s)); }), at = (s) => `http://localhost:${s.address().port}`;
  const other = await serve((q, r) => r.end('no')), app = await serve((q, r) => { const to = { '/in': '/page', '/out': `${at(other)}/delete`, '/round': '/round' }[q.url]; if (to) return r.writeHead(302, { location: to }).end(); if (q.url === '/news') return r.writeHead(200, { 'content-type': 'text/event-stream' }).write(':\n\n'); r.writeHead(q.url === '/page' ? 200 : 404, { 'content-type': 'text/html' }).end(); });
  try {
    assert.deepEqual(await Promise.all(['/in', '/out', '/round', '/none', '/news'].map((p) => answersWith(at(app) + p))), ['page', 'away', null, 'none', 'none']);
    assert.ok(had.every((x) => x.startsWith('GET ')) && !had.includes('GET /delete'), had.join(', '));
  } finally { for (const s of [app, other]) s.close(); }
});

test('verify: a program of the app that could not be ended is named in the result, by its number', { skip: process.platform === 'win32', timeout: 120_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wrkr-shop-')), { kill } = process; let pids = [];
  try {
    makeShop(dir);
    process.kill = (pid, how) => { if (how !== 0) throw Object.assign(new Error('not allowed'), { code: 'EPERM' }); return kill.call(process, pid, how); };
    // (No browser is needed for it: the check is stopped where it would be opened, with the app running.)
    const r = await verifyLocal({ root: dir, start: 'node server.js', calls: false, world: false, launch: async () => { throw Object.assign(new Error('stopped here'), { stopped: true }); } });
    const said = r.notes.filter((n) => /could not be ended/.test(n));
    pids = [...(said[0] ?? '').matchAll(/\d+/g)].map((m) => Number(m[0]));
    assert.equal(said.length, 1, r.notes.join('\n')); assert.match(said[0], /^What the app was started with could not be ended: process \d+(, \d+)* still runs here\. End it yourself, or it keeps its port\.$/);
    assert.ok(pids.length >= 2, 'those of both versions'); for (const pid of pids) assert.ok(kill.call(process, pid, 0), `${pid} does run`);
  } finally { process.kill = kill; for (const pid of pids) try { kill.call(process, pid, 'SIGKILL'); } catch { /* gone with the other */ } rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); }
});

test('verify counts what its AI calls cost on a key; a coding agent or an endpoint counts 0', async () => {
  const { ask, spentBy } = await import('./ai.js');
  const usage = { input: 1_000_000, cacheWrite: 0, cacheRead: 0, output: 0 };
  const key = { name: 'anthropic', call: async () => ({ data: {}, usage, model: 'claude-sonnet-5-5' }) };
  await ask(key, { model: 'claude-sonnet-5-5' });
  assert.ok(spentBy(key) > 0, 'a million input tokens on a key cost something');
  const agent = { name: 'agent:claude', call: async () => ({ data: {}, usage, model: 'claude-sonnet-5-5' }) };
  await ask(agent, { model: 'claude-sonnet-5-5' });
  assert.equal(spentBy(agent), 0);
  const endpoint = { name: 'endpoint', call: async () => ({ data: {}, usage, model: 'default' }) };
  await ask(endpoint, { model: 'x' });
  assert.equal(spentBy(endpoint), 0);
});

// One reading, then proof: what it suspects is run on both versions, code at once, a page when the walk is done.
test('verify proves what the reading suspects, and says nothing of what a run cleared', { skip: !!process.env.WRKR_SKIP_BROWSER, timeout: 600_000 }, async () => {
  const { verifyLocal } = await import('./index.js');
  const dir = mkdtempSync(join(tmpdir(), 'wrkr-shop-'));
  const at = { file: 'public/format.js', line: 2, kind: 'breaks', severity: 'high', why: 'A price of $12.50 is shown as $13.00.' };
  const code = (holds) => ({ kind: 'code', code: "const { formatPrice } = load('public/format.js'); return formatPrice(1250);", must: 'The cents stay.', holds });
  const page = { kind: 'page', path: '/', steps: [], must: 'The mug costs $12.50.', holds: "result.text.includes('$12.50')" };
  let verdicts;
  try {
    makeShop(dir);
    const read = async (prove) => {
      const list = await prove([{ ...at, title: 'Prices lose their cents', test: code("result === '$12.50'") }, { ...at, title: 'The page shows whole dollars', test: page }, { ...at, title: 'The dollar sign is gone', test: code("result.startsWith('$')") }, { ...at, title: 'Nobody could test this', test: null }]);
      verdicts = list.map((s) => s.proof?.verdict ?? null);
      return { findings: list };
    };
    const r = await verifyLocal({ root: dir, start: 'node server.js', read });
    assert.deepEqual(verdicts, ['broken', 'broken', 'cleared', null]);
    const proven = r.findings.filter((f) => f.rule === 'verify/proven');
    assert.deepEqual(proven.map((f) => f.title), ['Prices lose their cents', 'The page shows whole dollars']);
    assert.match(proven[0].message, /The cents stay\. It was so before the change and is not now/);
    // a reading that fails takes nothing else away
    const sad = await verifyLocal({ root: dir, start: 'node server.js', read: async () => { throw new Error('nobody answered'); } });
    assert.ok(sad.findings.length && sad.notes.some((n) => /not read by the AI \(nobody answered\)/.test(n)));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
