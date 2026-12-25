// The look at a whole project: broken off and gone on with, waited for, and two at once.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Change } from './change.mjs';
import { prepare } from './load.mjs';
import { LONG, treeIdOf } from './project.mjs';
import { Store } from './store.mjs';
import { side } from './version.mjs';
import { Whole, beginLook, fell, keep, looking, looksOf, minutes, partsOf, startsIn, told, wholeLook } from './whole.mjs';

const tops = [], here = (f) => fileURLToPath(new URL(f, import.meta.url));
after(() => { for (const t of tops) rmSync(t, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });
function repository(files) {
  const root = mkdtempSync(join(tmpdir(), 'whole-'));
  tops.push(root);
  const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', ...a], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  for (const [p, t] of Object.entries({ '.gitignore': '.wrkr\n', ...files })) writeFileSync(join(root, p), t);
  git('init', '-q'); git('add', '-A'); git('commit', '-qm', 'first');
  return root;
}
const SHOP = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`part${i}.js`, `import { part${(i + 1) % 30} } from './part${(i + 1) % 30}.js';\nexport function part${i}() { return part${(i + 1) % 30}; }\n`]));
const state = (root) => join(root, '.wrkr', 'graph', 'looking.json');
/** What the look says of a version, in a form that does not hang on the order: `said(room, full)` as Whole takes them. */
const saidOf = (root, v) => async (room, full) => {
  const p = new Whole(v, room, full), who = await p.who(), { units, joins, routes } = await p.joins(who, startsIn(root, 'HEAD', [...v.files.keys()])), N = (i) => who.names[i];
  const uses = [...who.files].map(([path, { from, refs, unseen, takes }]) => [path, from, [...refs].map((n, i) => (i % 4 === 1 ? N(n) : n)), [...unseen].map((n, i) => (i % 3 === 1 ? N(n) : n)), [...takes].sort()]).sort();
  return { parts: p.parts.length, thrown: p.thrown, uses, below: [...who.below].map(([n, l]) => [N(n), [...l].sort()]).sort(), places: [...who.places].map(([n, l]) => [n, [...l].sort()]).sort(), joins: joins.map((j) => [j.key, j.by.map((n) => units[n]).sort(), j.laid, j.inner, j.route]).sort(), routes };
};

test('what was asked before it was broken off is not asked again', async () => {
  const root = repository(SHOP), tree = treeIdOf(root, 'HEAD'), all = await wholeLook(root, 'HEAD', `${tree} who`), graph = join(root, '.wrkr', 'graph');
  assert.equal(all.files.size, 30);
  // as it is when it stops half way: some files are asked, one of them in a way that tells it apart
  const look = readdirSync(graph).find((d) => d.startsWith('look-')), { serialize } = await import('node:v8');
  rmSync(join(graph, look), { recursive: true });
  const half = { ...all, files: new Map([...all.files].slice(0, 10)), ids: undefined };
  half.files.set('part0.js', { ...half.files.get('part0.js'), takes: ['kept.js'] });
  new Store(join(graph, look.replace('look', 'half'))).put(new Map([[tree, serialize(half)]]));
  const again = await wholeLook(root, 'HEAD', `${tree} who`);
  assert.equal(again.files.size, 30);
  assert.deepEqual(again.files.get('part0.js').takes, ['kept.js']);
  assert.deepEqual(again.files.get('part20.js').takes, ['part21.js']);
  assert.ok(!readdirSync(graph).some((d) => d.startsWith('half-')), 'the half is not kept beside the whole');
  assert.ok(!existsSync(state(root)));
});

test('a look that runs already is waited for, and one whose process is gone is not', async () => {
  const root = repository(SHOP), tree = treeIdOf(root, 'HEAD');
  mkdirSync(join(root, '.wrkr', 'graph'), { recursive: true });
  const other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' }), now = { pid: other.pid, at: Date.now(), key: tree, files: 1234, stage: 'read', done: 600, left: 130 };
  writeFileSync(state(root), JSON.stringify(now));
  assert.equal(told(looking(root)), '600 of 1,234 files read, about 2 minutes left');
  const heard = [], waiting = wholeLook(root, 'HEAD', tree, { heard: (s) => heard.push(s) });
  await new Promise((r) => setTimeout(r, 900));
  assert.ok(looking(root), 'still waiting for it');
  other.kill();
  await new Promise((r) => other.once('close', r));
  assert.ok((await waiting).joins, 'it stopped without a word: looked at here');
  assert.match(heard[0], /is on its way: 600 of 1,234/);
  assert.equal(looking(root), null);
  assert.deepEqual([minutes(20), minutes(60), minutes(200)], ['less than a minute', 'about 1 minute', 'about 3 minutes']);
});

test('two processes that keep something at the same time lose nothing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'whole-'));
  tops.push(dir);
  const code = `import { Store } from ${JSON.stringify(pathToFileURL(here('./store.mjs')).href)}; const n = process.argv[1], s = new Store(${JSON.stringify(join(dir, 'kept'))}); for (let i = 0; i < 25; i++) s.put(new Map([[n + i, Buffer.from(n + i)]]));`;
  await Promise.all(['a', 'b', 'c'].map((n) => new Promise((done, fail) => { const p = spawn(process.execPath, ['--input-type=module', '-e', code, n], { stdio: 'inherit' }); p.on('close', (c) => (c ? fail(new Error(String(c))) : done())); })));
  const s = new Store(join(dir, 'kept')), names = ['a', 'b', 'c'].flatMap((n) => Array.from({ length: 25 }, (_, i) => n + i)), got = s.get(names);
  assert.deepEqual(names.filter((n) => got.get(n)?.toString() !== n), []);
});

test('a small project is not talked about', () => {
  const root = repository(SHOP);
  assert.equal(new Change(root, 'HEAD', 'HEAD').begin(), null);
});

test('a project asked in parts says what it says when all of it is open', async () => {
  const root = repository({
    'api.py': 'from flask import Flask, jsonify\nfrom store import Orders\napp = Flask(__name__)\n@app.route("/api/orders")\ndef orders():\n    return jsonify({"total": Orders().count()})\n',
    'store.py': 'class Base:\n    def count(self):\n        return 1\nclass Orders(Base):\n    pass\n',
    'late.py': 'from store import Base\nclass Late(Base):\n    def count(self):\n        return 2\n',
    'client.js': "export const get = (path) => fetch('/api/' + path).then((r) => r.json());\n",
    'page.js': "import { get } from './client.js';\nimport { Money } from './money.js';\nexport async function show() { const { total } = await get('orders'); return new Money(total).text(); }\n",
    'money.js': 'export class Money { constructor(n) { this.n = n; } text() { return this.part(); } part() { return String(this.n); } }\n',
    'euro.js': "import { Money } from './money.js';\nexport class Euro extends Money { part() { return 'e'; } }\nunknown.text();\n",
    'page.test.js': "import { show } from './page.js';\nshow();\n",
    'a.go': 'package shop\nfunc Open() int { return add(1) }\n', 'b.go': 'package shop\nfunc add(n int) int { return n }\n',
    'pay.rb': "class Pay\n  def go\n    note\n  end\nend\n", 'log.rb': "class Pay\n  def note\n  end\nend\n",
  }), v = side(root, 'HEAD');
  await prepare([...v.files.values()], { store: v.store, read: v.readAnew, limit: LONG });
  const said = saidOf(root, v);
  const { parts, thrown: none, ...whole } = await said(Infinity), { parts: many, thrown: no, ...few } = await said(1);
  assert.deepEqual([parts, many > 5, whole.joins.length, none, no], [1, true, 1, 0, 0]);
  assert.deepEqual(few, whole);
  // memory runs short on the way, once or again and again: it goes on in smaller parts, until they cannot be smaller
  for (const often of [1, 2, 4, Infinity]) {
    let n = 0, asked = 0;
    const { parts: then, thrown, ...rest } = await said(Infinity, () => (asked++ % 3 === 2 && n < often ? !!++n : false));
    assert.ok(then > 1, `${often}`);
    assert.deepEqual(rest, whole);
  }
  // only files an import names can be apart
  const l = partsOf(['a.go', 'a.js', 'b.go', 'c/a.go', 'x.rb', 'y.java', 'z.py'], () => 1, 3);
  assert.deepEqual(l, [['a.go', 'b.go', 'c/a.go', 'x.rb', 'y.java'], ['a.js'], ['z.py']]);
});

test('memory that runs short at any moment changes nothing in what is found', async () => {
  // each file leads to others that are taken in while it is asked
  const files = {};
  for (let i = 0; i < 10; i++) files[`f${i}.js`] = `import { f${(i + 3) % 10} as next } from './f${(i + 3) % 10}.js';\nimport { Thing${(i + 4) % 10} as Other } from './f${(i + 4) % 10}.js';\nexport class Thing${i} { run() { return new Other().run(); } }\nexport function f${i}() { return next() || new Other().run(); }\n`;
  const root = repository(files), v = side(root, 'HEAD');
  await prepare([...v.files.values()], { store: v.store, read: v.readAnew, limit: LONG });
  const said = saidOf(root, v), room = [...v.files.values()].reduce((n, f) => n + new Whole(v, 1).size(f.path), 0) * 0.8;
  let checks = 0, again = 0;
  const { parts, thrown: none, ...whole } = await said(room, () => (checks++, false)), all = checks, wrong = [];
  assert.ok(parts > 1 && all > 20, `${parts} parts, ${all} checks`);
  for (let n = 0; n < all; n++) {
    checks = 0;
    const { parts: then, thrown, ...got } = await said(room, () => checks++ === n);
    try { assert.deepEqual(got, whole); assert.ok(then > parts, 'it went on in smaller parts'); } catch (e) { wrong.push(`${n}: ${e.message.split('\n')[0]}`); }
    again += thrown;
  }
  assert.deepEqual(wrong, [], `of ${all}`);
  assert.ok(again > 0, 'some of it was while files were asked');
});

test('a look that dies because there is no memory says so, also when nobody waits for it, and is tried again when there is more', async () => {
  const root = repository(SHOP), tree = treeIdOf(root, 'HEAD'), MB = 1048576;
  await assert.rejects(keep(root, 'HEAD', tree, () => 8 * MB, 4), /could not be looked at as a whole: .*not enough memory.*8 MB were free/);
  assert.equal(looking(root), null);
  assert.equal(fell(root, tree).again, true, 'more is free now');
  // as if no more were free now than then: it is not begun again, and whoever asks for it reads why
  const at = JSON.parse(readFileSync(state(root), 'utf8'));
  writeFileSync(state(root), JSON.stringify({ ...at, had: 1e300 }));
  assert.match(fell(root).why, /not enough memory/);
  assert.equal(beginLook(root), null);
  await assert.rejects(wholeLook(root, 'HEAD', tree), /not enough memory/);
  writeFileSync(state(root), JSON.stringify(at));
  assert.ok((await wholeLook(root, 'HEAD', tree)).joins);
});

test('a look that could not be written down, and one that could not be started, say so and are not taken for a lack of memory', async () => {
  const root = repository(SHOP), tree = treeIdOf(root, 'HEAD'), { dir } = looksOf(root);
  // something else stands where it is kept
  mkdirSync(join(dir, '..'), { recursive: true });
  writeFileSync(dir, '');
  await assert.rejects(keep(root, 'HEAD', tree), /what was found could not be written down: E/);
  assert.match(fell(root, tree).why, /could not be written down/);
  assert.equal(beginLook(root), null, 'it is not begun again behind the user');
  rmSync(dir);
  const { NODE_OPTIONS: had } = process.env;
  process.env.NODE_OPTIONS = '--require=./not-installed.cjs';
  try { await assert.rejects(keep(root, 'HEAD', tree), /it could not be started: Error: Cannot find module '\.\/not-installed\.cjs'/); } finally { if (had === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = had; }
  // ended from outside before it said anything, which on Windows gives the same 1: nothing is made up about why
  writeFileSync(join(root, 'ends.cjs'), 'if (process.argv[2] === "at work") process.kill(process.pid, "SIGKILL");\n');
  process.env.NODE_OPTIONS = `--require=${JSON.stringify(join(root, 'ends.cjs'))}`;
  try { await assert.rejects(keep(root, 'HEAD', tree), (e) => /it was ended before it was done/.test(e.message) && !/could not be started/.test(e.message)); } finally { if (had === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = had; }
  await keep(root, 'HEAD', tree);
  assert.ok(looksOf(root).has(tree));
});

test('why a look ended is noted also while somebody reads the last note, which Windows refuses to replace meanwhile', async () => {
  const root = repository(SHOP), tree = treeIdOf(root, 'HEAD');
  let n = 0;
  mkdirSync(join(root, '.wrkr', 'graph'), { recursive: true });
  await assert.rejects(keep(root, 'HEAD', tree, undefined, undefined, async () => {
    if (n++) {
      writeFileSync(state(root), JSON.stringify({ key: tree, files: 30, stage: 'ask', done: 3, left: 1, pid: process.pid, at: Date.now() }));
      const p = spawn(process.execPath, ['-e', 'const fs = require("fs"), h = fs.openSync(process.argv[1], "r"); console.log("open"); setTimeout(() => fs.closeSync(h), 500);', state(root)], { stdio: ['ignore', 'pipe', 'inherit'] });
      await new Promise((done) => p.stdout.once('data', done));
    }
    return { code: 0 };
  }), /it was ended before it was done/);
  assert.match(fell(root)?.why ?? 'nothing is noted', /it was ended before it was done/);
});

test('only a look that says it is done is done; every other end is noted for the next command', async () => {
  const root = repository(SHOP), tree = treeIdOf(root, 'HEAD'), ends = async (...l) => { let n = 0; const e = await keep(root, 'HEAD', tree, undefined, undefined, async () => l[Math.min(n++, l.length - 1)]).then(() => null, (x) => x.message); return [n, e, fell(root)?.why ?? null]; };
  assert.deepEqual(await ends({ done: true, code: 0 }), [1, null, null]);
  // it ended with no error at all, and it was ended from outside
  for (const code of [0, 'SIGKILL', 3221225477]) {
    const [n, said, noted] = await ends({ code });
    assert.deepEqual([n, noted], [2, said]);
    assert.match(said, new RegExp(`ended before it was done.*${code}`));
  }
  // it says what went wrong: with more memory it may come through, but not when it is the same again
  assert.deepEqual(await ends({ told: 'Array buffer allocation failed', code: 0 }, { done: true }), [2, null, null]);
  const [n, said, noted] = await ends({ told: 'no space left', code: 0 });
  assert.deepEqual([n, noted], [2, said]);
  assert.match(said, /as a whole: no space left/);
  // nobody begins that again behind the user's back; who waits for it reads why, and it is tried
  assert.equal(beginLook(root), null);
  const heard = [];
  assert.ok((await wholeLook(root, 'HEAD', tree, { heard: (s) => heard.push(s) })).joins);
  assert.match(heard[0], /no space left.*It is tried again/);
});
