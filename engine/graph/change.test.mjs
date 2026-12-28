// What a change breaks between two sides, asked of a repository: the project looked at once, then only what a change touches.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { deserialize } from 'node:v8';
import { Change, brokenBetween, caughtUp } from './change.mjs';
import { WORKTREE } from './project.mjs';
import { side } from './version.mjs';
import { looksOf } from './whole.mjs';

const tops = [];
after(() => { for (const t of tops) rmSync(t, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });

/** A repository, and `commit(files)`: a next version of it. A file given as null is taken away. */
function repository(files) {
  const root = mkdtempSync(join(tmpdir(), 'sides-'));
  tops.push(root);
  const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', ...a], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const write = (l) => { for (const [p, t] of Object.entries(l)) if (t === null) rmSync(join(root, p)); else { mkdirSync(dirname(join(root, p)), { recursive: true }); writeFileSync(join(root, p), t); } };
  const commit = (l) => { write(l); git('add', '-A'); git('commit', '-qm', 'next'); return git('rev-parse', 'HEAD'); };
  git('init', '-q');
  return { root, write, commit, first: commit({ '.gitignore': '.wrkr\n', ...files }) };
}
const say = ({ broken }) => broken.map((m) => `${m.kind} ${m.field || m.was} ${m.path}:${m.line}`).sort();

const SHOP = {
  'package.json': '{ "name": "shop" }',
  'server/app.js': "import express from 'express';\nimport { orders } from './orders.js';\nconst app = express();\napp.use('/api/orders', orders);\n",
  'server/orders.js': "import { Router } from 'express';\nimport { toOrder } from './order.js';\nexport const orders = Router();\norders.get('/:id', (req, res) => { res.json(toOrder(find(req.params.id))); });\norders.post('/', (req, res) => { const { item } = req.body; res.json({ id: save(item) }); });\n",
  'server/order.js': 'export function toOrder(row) {\n  return { id: row.id, total: row.sum };\n}\n',
  'web/http.js': "import { BASE } from './settings.js';\nexport const get = async (path) => (await fetch(BASE + path)).json();\nexport const post = async (path, body) => (await fetch(BASE + path, { method: 'POST', body: JSON.stringify(body) })).json();\n",
  'web/settings.js': "export const BASE = '/api';\n",
  'web/order.js': "import { get, post } from './http.js';\nexport async function show(id) {\n  const order = await get(`/orders/${id}`);\n  return order.total;\n}\nexport const add = (item) => post('/orders', { item });\n",
  // nothing of this has to do with it
  ...Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`other/part${i}.js`, `export function part${i}() { return ${i}; }\n`])),
};

test('only the files of the touched connection are opened, and a file two steps away counts', async () => {
  const { root, first, commit } = repository(SHOP);
  const one = await brokenBetween(root, first, commit({ 'server/order.js': SHOP['server/order.js'].replace('total:', 'sum:') }));
  assert.deepEqual([say(one), one.first], [['not given total web/order.js:4'], true]);
  const two = await brokenBetween(root, first, commit({ 'server/order.js': SHOP['server/order.js'], 'web/settings.js': "export const BASE = '/v2';\n" }));
  assert.deepEqual([say(two), two.first], [['no route GET /api/orders/{id} web/order.js:3', 'no route POST /api/orders web/order.js:6'], false]);
  assert.ok(two.files < 10, `${two.files} files were opened`);
  assert.deepEqual(await brokenBetween(root, first, commit({ 'web/settings.js': SHOP['web/settings.js'], 'other/part1.js': 'export {};\n' })), { broken: [], first: false, files: 0 });
});

test('where a file had to be left out nothing is said of the two sides, and why', async () => {
  const at = (n, more = '') => `import express from 'express';\nconst app = express();\napp.get('/api/${n}', (req, res) => { res.json({ total: 1${more} }); });\napp.listen(3000);\n`;
  const page = "export async function show() {\n  const { total } = await (await fetch('/api/a')).json();\n  return total;\n}\n";
  // one server is longer than the other files: they fit where it does not
  const long = Array.from({ length: 60 }, (_, i) => `export const rate${i} = (n) => n * ${i};\n`).join('');
  const { root, first, commit } = repository({ 'a.js': at('a') + long, 'b.js': at('b'), 'page.js': page, 'page2.js': page.replace('/a', '/b') });
  // a field more, which breaks nothing
  const head = commit({ 'a.js': at('a', ', tax: 2') + long, 'b.js': at('b', ', tax: 2') });
  const asked = async (left) => {
    const c = new Change(root, first, head, { room: () => ({ left, full: false }) });
    try { return { broken: await c.broken(), took: left - c.room.left }; } catch (e) { return { why: e.message, unseen: c.unseen }; }
  };
  const { broken, took } = await asked(1e9), wrong = [];
  assert.deepEqual(broken, []);
  // the older version is opened first: from here on it fits, and the newer one not whole
  for (const part of [5, 7, 9]) {
    const got = await asked(took * part / 10);
    if (got.why) { assert.match(got.why, /more files than there is memory for/); assert.equal(got.unseen, got.why); } else wrong.push(`${part} of 10: ${say(got)}`);
  }
  assert.deepEqual(wrong, []);
});

test('what is not committed yet, and a file that is new or gone', async () => {
  const { root, first, write } = repository(SHOP);
  write({ 'server/orders.js': SHOP['server/orders.js'].replace('{ item } = req.body', '{ mug } = req.body') });
  assert.deepEqual(say(await brokenBetween(root, first, WORKTREE)), ['not read item web/order.js:6']);
  // the routes go to a new file, at the same address: nothing is broken
  write({ 'server/orders.js': null, 'server/purchases.js': SHOP['server/orders.js'], 'server/app.js': SHOP['server/app.js'].replace('./orders.js', './purchases.js') });
  assert.deepEqual(say(await brokenBetween(root, first, WORKTREE)), []);
});

test('a look at an older commit is brought up to the one asked about', async () => {
  const { root, first, commit } = repository(SHOP);
  await brokenBetween(root, first, commit({ 'other/part1.js': 'export {};\n', 'server/order.js': SHOP['server/order.js'].replace('1', '1') + '\n' }));
  // a request and a route that came in since
  const next = commit({ 'server/orders.js': `${SHOP['server/orders.js']}orders.get('/:id/lines', (req, res) => { res.json({ lines: [], count: 0 }); });\n`, 'web/lines.js': "import { get } from './http.js';\nexport const lines = async (id) => (await get(`/orders/${id}/lines`)).count;\n" });
  const now = commit({ 'server/orders.js': `${SHOP['server/orders.js']}orders.get('/:id/lines', (req, res) => { res.json({ lines: [], size: 0 }); });\n`, 'server/order.js': SHOP['server/order.js'].replace('total:', 'sum:') });
  const got = await brokenBetween(root, next, now);
  assert.deepEqual([say(got), got.first], [['not given count web/lines.js:2', 'not given total web/order.js:4'], false]);
});

test('brought up with little memory: the same, or it is looked at as a whole', async () => {
  const { root, first, commit } = repository(SHOP), store = looksOf(root);
  const next = commit({ 'server/orders.js': `${SHOP['server/orders.js']}orders.get('/:id/lines', (req, res) => { res.json({ lines: [], count: 0 }); });\n`, 'web/lines.js': "import { get } from './http.js';\nexport const lines = async (id) => (await get(`/orders/${id}/lines`)).count;\n" });
  await brokenBetween(root, first, next);
  store.again();
  const key = store.keys().find((k) => !k.endsWith(' who')), old = store.get([key, `${key} who`]), now = side(root, next), none = { put() {} };
  const bring = (near) => caughtUp(deserialize(old.get(key)), now, none, 'x', deserialize(old.get(`${key} who`)), () => ({ left: Infinity, full: false, near }));
  const flat = (x) => x && x.joins.map((j) => JSON.stringify({ ...j, by: j.by.map((n) => x.units[n]).sort() })).sort().join('\n'), all = flat(await bring(() => false));
  let left = 0;
  for (let k = 1, more = true; more; k++) {
    let n = 0; more = false;
    const got = await bring(() => { const no = ++n === k; more ||= no; return no; });
    if (more) { left++; assert.equal(got, null, `file ${k}`); } else assert.equal(flat(got), all);
  }
  assert.ok(all.length && left > 1, String(left));
});

test('a route that an unchanged file declares now, taken in by the change, is not taken for gone', async () => {
  const { root, first, commit } = repository({ ...SHOP, 'server/second.js': SHOP['server/orders.js'] });
  assert.deepEqual(say(await brokenBetween(root, first, commit({ 'server/app.js': SHOP['server/app.js'].replace('./orders.js', './second.js') }))), []);
});

test('chosen by the piece of code that changed, and by the route, not by the file', async () => {
  const more = { ...SHOP, 'web/order.js': `${SHOP['web/order.js']}export function other() {\n  return 1;\n}\n`, 'server/orders.js': `${SHOP['server/orders.js']}orders.get('/:id/lines', lines);\nfunction lines(req, res) { res.json({ count: 0 }); }\n`, 'web/lines.js': "import { get } from './http.js';\nexport const lines = async (id) => (await get(`/orders/${id}/lines`)).count;\n" };
  const { root, first, commit } = repository(more);
  assert.equal((await brokenBetween(root, first, commit({ 'web/order.js': `// moved down\n\n${more['web/order.js'].replace('return 1', 'return x()')}` }))).files, 0);
  const got = await brokenBetween(root, first, commit({ 'web/order.js': more['web/order.js'], 'server/orders.js': more['server/orders.js'].replace("'/:id/lines'", "'/:id/rows'") }));
  assert.deepEqual(say(got), ['no route GET /api/orders/{id}/lines web/lines.js:2']);
});

test('every request to a route is touched by what its handler is made of', async () => {
  const { root, first, commit } = repository({ ...SHOP, 'web/again.js': "import { get } from './http.js';\nexport const again = async (id) => (await get(`/orders/${id}`)).total;\n" });
  assert.deepEqual(say(await brokenBetween(root, first, commit({ 'server/order.js': SHOP['server/order.js'].replace('total:', 'sum:') }))), ['not given total web/again.js:2', 'not given total web/order.js:4']);
});
