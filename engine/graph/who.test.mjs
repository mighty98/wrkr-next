// Who uses a definition after a change, answered from what was kept and the few files that are asked again: the same as
// with the whole project open.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { deserialize } from 'node:v8';
import { Change } from './change.mjs';
import { load } from './load.mjs';
import { openProject } from './project.mjs';
import { side } from './version.mjs';
import { looksOf } from './whole.mjs';
import { Who } from './who.mjs';

const tops = [];
after(() => { for (const t of tops) rmSync(t, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });
function repository(files) {
  const root = mkdtempSync(join(tmpdir(), 'who-'));
  tops.push(root);
  const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', ...a], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const commit = (l) => { for (const [p, t] of Object.entries(l)) if (t === null) rmSync(join(root, p)); else { mkdirSync(dirname(join(root, p)), { recursive: true }); writeFileSync(join(root, p), t); } git('add', '-A'); git('commit', '-qm', 'next'); return git('rev-parse', 'HEAD'); };
  git('init', '-q');
  return { root, commit, first: commit({ '.gitignore': '.wrkr\n', ...files }) };
}

const SHOP = {
  'store.ts': 'export interface Store { save(id: string): void }\nexport abstract class Base { open() { return 1; }\n  shut() { return this.open(); } }\n',
  'disk.ts': "import { Base, Store } from './store';\nexport class Disk extends Base implements Store {\n  save(id: string) { return id; }\n}\n",
  'cloud.ts': "import { Base } from './store';\nexport class Cloud extends Base {\n  save(id: string) { return id + '!'; }\n}\n",
  'use.ts': "import { Store, Base } from './store';\nimport { Disk } from './disk';\nexport function keep(s: Store) { s.save('1'); }\nexport function open(b: Base) { return b.open(); }\nexport const go = () => keep(new Disk());\n",
  'kinds.ts': "export type Adapter = { read(): number } | undefined;\nexport type Many = { inner: { go(): void } };\nexport interface Has { part: { stop(): void } }\n",
  'one.ts': "import { Adapter } from './kinds';\nexport const one = (): Adapter => { return { read() { return 1; } }; };\n",
  'two.ts': "import { Has } from './kinds';\nexport const two: Has = { part: { stop() {} } };\n",
  'const.ts': "export const LIMIT = 10;\nexport type Size = number;\n",
  'uses.ts': "import { LIMIT, Size as Big } from './const';\nexport const top: Big = LIMIT;\n",
  'reads.ts': "import { Adapter, Has } from './kinds';\nexport function all(a: Adapter, h: Has) { h.part.stop(); return a?.read(); }\n",
  'all.ts': "export * from './use';\nexport { Disk as Drive } from './disk';\n",
  'page.ts': "import { keep, Drive } from './all';\nexport function click() { const d = new Drive(); keep(d); return d.open(); }\n",
  // what a parameter is, only its callers say
  'loose.js': "export function finish(order) { return order.close(); }\nexport class Order { close() { return 1; } }\n",
  'caller.js': "import { finish, Order } from './loose.js';\nexport const done = () => finish(new Order());\n",
  'shop/__init__.py': '', 'shop/pay.py': 'class Pay:\n    def charge(self, amount):\n        return amount\n\ndef pay(amount):\n    return Pay().charge(amount)\n',
  'shop/web.py': 'from shop.pay import Pay, pay\n\ndef view():\n    return pay(1)\n\nclass Late(Pay):\n    def charge(self, amount):\n        return super().charge(amount)\n',
  // languages whose files are found by the names in them
  'java/Store.java': 'package shop;\npublic interface Store { void save(String id); }\n', 'java/Disk.java': 'package shop;\npublic class Disk extends Base implements Store {\n  public void save(String id) { note(id); }\n}\n',
  'java/Base.java': 'package shop;\npublic class Base { protected void note(String id) {} }\n', 'java/Use.java': 'package shop;\npublic class Use {\n  void keep(Store s) { s.save("1"); }\n  void go() { keep(new Disk()); }\n}\n',
  // named from the root of the page: the server says which folder that is
  'serve.js': "import express from 'express';\nexpress().use(express.static('public'));\n", 'public/loan.js': 'export function rate() { return 4; }\n', 'public/page.js': "import { rate } from '/loan.js';\nexport function show() { return rate(); }\n",
  'site/index.html': '<script type="module" src="/start.js"></script>\n', 'site/start.js': "import { say } from '/say.js';\nsay();\n", 'site/say.js': 'export function say() { return 1; }\n',
  'go.mod': 'module example.com/shop\n', 'keep/keep.go': 'package keep\n\ntype Saver interface{ Save(id string) }\n\nfunc All(s Saver) { s.Save("1") }\n', 'main.go': 'package main\n\nimport "example.com/shop/keep"\n\ntype disk struct{}\n\nfunc main() { keep.All(disk{}) }\n',
  'save.go': 'package main\n\nfunc (d disk) Save(id string) {}\n',
  'app/order.rb': 'class Order\n  def total\n    1\n  end\nend\n', 'app/bill.rb': 'class Bill\n  def sum\n    Order.new.total\n  end\nend\n',
  ...Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`other/part${i}.ts`, `export function part${i}() { return ${i}; }\n`])),
};
const CHANGES = {
  'a body': { 'use.ts': SHOP['use.ts'].replace("s.save('1')", "s.save('2')") },
  'lines moved and a new caller': { 'disk.ts': `// first\n\n${SHOP['disk.ts']}`, 'page.ts': `${SHOP['page.ts']}export const again = () => new Drive().save('3');\n` },
  'a new version of a method that others call through the base': { 'cloud.ts': SHOP['cloud.ts'].replace("+ '!'; }", "+ '!'; }\n  open() { return 2; }") },
  'a class with another base': { 'cloud.ts': "import { Base } from './store';\nexport class Cloud {\n  save(id: string) { return id; }\n}\n" },
  'what a function gives': { 'loose.js': SHOP['loose.js'].replace('export class Order', 'export class Order2 {}\nexport class Order') },
  'a call of what an object type stands for': { 'reads.ts': SHOP['reads.ts'].replace('return a', 'return 1 + a') },
  'a file that uses a constant': { 'uses.ts': SHOP['uses.ts'] + '// more\n' },
  'another method in Java': { 'java/Use.java': SHOP['java/Use.java'].replace('s.save("1");', 's.save("1"); new Disk().note("2");') },
  'another signature in Java': { 'java/Store.java': SHOP['java/Store.java'].replace('String id', 'String id, int n') },
  'a Go method': { 'save.go': 'package main\n\nimport "example.com/shop/keep"\n\nfunc (d disk) Save(id string) { keep.All(d) }\n' },
  'a Go interface': { 'keep/keep.go': SHOP['keep/keep.go'].replace('s.Save("1")', 's.Save("2")') },
  'a Ruby call': { 'app/bill.rb': SHOP['app/bill.rb'].replace('.total', '.total + 1') },
  'what a page takes from the root of its address': { 'public/loan.js': 'export function rate(n) { return 4 * n; }\n', 'site/say.js': 'export function say(x) { return x; }\n' },
  'another folder is given out': { 'serve.js': SHOP['serve.js'].replace("'public'", "'other'") },
  'a removed function': { 'shop/pay.py': SHOP['shop/pay.py'].replace(/\ndef pay[^]*$/, '') },
  'a renamed file': { 'shop/pay.py': null, 'shop/money.py': SHOP['shop/pay.py'], 'shop/web.py': SHOP['shop/web.py'].replace('shop.pay', 'shop.money') },
  'another signature': { 'shop/pay.py': SHOP['shop/pay.py'].replace('def charge(self, amount)', 'def charge(self, amount, currency)') },
};
const told = (d, { refs, uses }) => [`${d.path} ${d.name}`, [...refs, ...uses].map((x) => `${x.from.path}:${x.line} ${x.from.name} ${x.call ?? ''} ${x.via || ''}`).sort()];

test('the same users as with the whole project open', async (t) => {
  const { root, first, commit } = repository(SHOP);
  for (const [what, files] of Object.entries(CHANGES)) {
    const head = commit(files), change = new Change(root, first, head), part = { base: await change.graph('base'), head: await change.graph('head') };
    for (const which of ['base', 'head']) {
      const whole = await openProject(root, which === 'base' ? first : head), links = await change.links(which), { users } = links;
      for (const p of Object.keys(files)) {
        const mine = part[which].defsIn(p).map((d) => told(d, users(d))), all = whole.defsIn(p).map((d) => told(d, whole.users(d)));
        assert.deepEqual(mine, all, `${what}, ${which}, ${p}`);
        const goes = (g) => { const l = g.inFile(p); return [...l.refs, ...l.uses].map((x) => `${x.line} ${x.to.path} ${x.to.name} ${x.via || ''}`).sort(); };
        assert.deepEqual(goes(part[which]), goes(whole), `${what}, ${which}, what ${p} refers to`);
      }
      // every file, also those that nothing was asked about
      const said = (l) => [...l.refs, ...l.uses].map((x) => `${x.line} ${x.from.name} ${x.to.path} ${x.to.name} ${x.to.start} ${x.call ?? ''} ${x.via || ''}`).sort();
      for (const p of whole.resolver.mods.keys()) assert.deepEqual(said(links.inFile(p)), said(whole.inFile(p)), `${what}, ${which}, all in ${p}`);
    }
    // back to the first version
    commit(Object.fromEntries(Object.keys(files).map((p) => [p, SHOP[p] ?? null])));
  }
});

test('kept for an older commit, and brought up to a later one', async () => {
  const { root, first, commit } = repository(SHOP);
  // (with settings the older one did not have)
  const second = commit({ ...CHANGES['lines moved and a new caller'], 'tsconfig.json': '{ "compilerOptions": { "baseUrl": "." } }' }), third = commit(CHANGES['another signature']);
  await new Change(root, first, second).links('base');
  const change = new Change(root, second, third), users = (await change.links('head')).users, graph = await change.graph('head'), whole = await openProject(root, third);
  for (const p of ['shop/pay.py', 'disk.ts']) assert.deepEqual(graph.defsIn(p).map((d) => told(d, users(d))), whole.defsIn(p).map((d) => told(d, whole.users(d))), p);
});

test('brought up to a later commit with little memory: the same, or nothing', async () => {
  const { root, first, commit } = repository(SHOP), store = looksOf(root), then = side(root, first), flat = (who) => [...who.files].map(([p, x]) => [p, x.from.map(String).join(), [...x.refs].map((n, i) => (i % 4 === 1 ? who.names[n] : n)).join(), [...x.unseen].map((n, i) => (i % 3 === 1 ? who.names[n] : n)).join(), [...x.takes].sort().join()].join(' | ')).sort();
  await new Change(root, first, commit({ 'other.txt': 'x' })).links('base');
  store.again();
  const old = store.get(store.keys()).get(store.keys().find((k) => k.endsWith(' who'))), wrong = [];
  let left = 0;
  for (const what of ['lines moved and a new caller', 'another signature', 'a Go method', 'another method in Java']) {
    const now = side(root, commit(CHANGES[what])), next = (near) => Change.onwards(then, now, new Who(deserialize(old)), () => ({ left: Infinity, full: false, near }));
    const all = flat(await next(() => false));
    // whichever file does not fit, and from whichever on none does
    for (const is of [(n, k) => n === k, (n, k) => n >= k]) for (let k = 1, more = true; more; k++) {
      let n = 0; more = false;
      const got = await next(() => { const no = is(++n, k); more ||= no; return no; });
      // (one that is left out at one opening can be there at the next: what is kept is asked with it)
      if (got === null) left++; else if (String(flat(got)) !== String(all)) wrong.push(`${what}, ${k}`);
    }
    commit(Object.fromEntries(Object.keys(CHANGES[what]).map((p) => [p, SHOP[p] ?? null])));
  }
  assert.deepEqual(wrong, []);
  assert.ok(left > 8, String(left));
});

test('without a look at the project, the changed files still answer for themselves', async () => {
  const { root, first, commit } = repository(SHOP);
  const change = new Change(root, first, commit(CHANGES['another signature']));
  await change.orAlone(() => { throw new Error('there was not enough memory'); });
  await assert.rejects(change.broken(), /not enough memory/);
  const graph = await change.graph('head'), users = (await change.links('head')).users, pay = graph.defsIn('shop/pay.py').find((d) => d.name === 'Pay.charge');
  assert.deepEqual(users(pay).refs.map((x) => x.from.path), ['shop/pay.py']);
  assert.match(change.unseen, /not enough memory/);
});

test('what does not fit is left out, and it is said', async () => {
  const files = ['a', 'b', 'c'].map((n) => ({ path: `${n}.ts`, text: `export function ${n}() { return 1; }\n` })), all = await load(files), room = { left: Infinity, full: false };
  assert.equal((await load(files, { room })).mods.length, all.mods.length);
  assert.equal(room.full, false);
  const small = { left: 1, full: false };
  assert.equal((await load(files, { room: small })).mods.length, 0);
  assert.equal(small.full, true);
});

test('what was read before is gone: it is read again, and the answers are the same', async () => {
  const { root, first, commit } = repository(SHOP), head = commit(CHANGES['lines moved and a new caller']);
  await new Change(root, first, head).links('head');
  const kept = join(root, '.wrkr/graph');
  for (const d of readdirSync(kept)) if (d.startsWith('facts-')) rmSync(join(kept, d), { recursive: true, force: true });
  const change = new Change(root, first, head), links = await change.links('head'), whole = await openProject(root, head);
  const said = (l) => [...l.refs, ...l.uses].map((x) => `${x.line} ${x.to.path} ${x.to.name}`).sort();
  const graph = await change.graph('head');
  for (const p of ['use.ts', 'shop/web.py', 'java/Use.java']) { assert.deepEqual(said(links.inFile(p)), said(whole.inFile(p)), p); assert.ok(graph.resolver.file(p), p); }
});
