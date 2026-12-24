// The look at a whole project: broken off and gone on with, waited for, and two at once.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Change } from './change.mjs';
import { treeIdOf } from './project.mjs';
import { Store } from './store.mjs';
import { looking, minutes, told, wholeLook } from './whole.mjs';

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
