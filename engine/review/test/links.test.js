// The blast radius comes from the code graph: a caller is one because its call reaches the changed
// function, not because a name matches.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { makeRepo } from './helpers.js';
import { Repo } from '../src/source/repo.js';
import { diffText, grepMany, revParse } from '../src/source/git.js';
import { parseDiff } from '../src/source/diff.js';
import { analyzeChange } from '../src/graph/analyze.js';
import { Change } from '../../graph/change.mjs';
import { aboutChange, partsOf } from '../../reading/parts.js';
import { LOOKUPS, lookUp } from '../../reading/lookup.js';

function open(dir, head = 'HEAD') {
  const base = revParse(dir, 'main'), h = head === 'WORKTREE' ? head : revParse(dir, head);
  const repo = new Repo({ root: dir, base, head: h });
  return { repo, files: parseDiff(diffText(dir, base, h)) };
}
/** The project's own test tool: without one a folder called `test` is code like any other. */
const TOOL = { 'package.json': '{ "scripts": { "test": "node --test" } }\n' };
const BASE = {
  ...TOOL,
  'src/orders.ts': 'export class Orders {\n  save(id: string) {\n    return id;\n  }\n}\n',
  'src/users.ts': 'export class Users {\n  save(id: string) {\n    return id;\n  }\n}\n',
  'src/checkout.ts': "import { Orders } from './orders';\nexport function pay(orders: Orders) {\n  return orders.save('1');\n}\n",
  'src/signup.ts': "import { Users } from './users';\nexport function join(users: Users) {\n  return users.save('1');\n}\n",
  'src/page.ts': "import { pay } from './checkout';\nexport const click = () => pay(null as any);\n",
  'test/checkout.test.ts': "import { Orders } from '../src/orders';\nfunction check() { return new Orders().save('2'); }\n",
};
const CHANGED = { 'src/orders.ts': 'export class Orders {\n  save(id: string, force: boolean) {\n    return force ? id : null;\n  }\n}\n' };

test('callers of a method with a common name are the ones that reach it', async () => {
  const { repo, files } = open(makeRepo(BASE, CHANGED));
  const a = await analyzeChange(repo, files);
  assert.deepEqual(a.callers.map((c) => `${c.file}:${c.line} ${c.caller}`), ['src/checkout.ts:3 pay', 'test/checkout.test.ts:2 check']);
  assert.ok(a.callers.every((c) => c.resolution === 'exact'));
  assert.ok(a.tests.includes('test/checkout.test.ts'));
});

test('the routes a change reaches, and the tests that take something from a changed file', async () => {
  const base = { ...TOOL, 'server.js': "const express = require('express');\nconst { list } = require('./orders');\nconst app = express();\napp.get('/orders', (req, res) => {\n  res.json(list());\n});\napp.get('/health', (req, res) => res.send('ok'));\n", 'orders.js': 'function list() { return []; }\nfunction other() {}\nmodule.exports = { list, other };\n', 'test/orders.test.js': "const { other } = require('../orders');\nother();\n", 'test/else.test.js': "require('../server');\n" };
  const { repo, files } = open(makeRepo(base, { 'orders.js': base['orders.js'].replace('return []', 'return [1]') })), a = await analyzeChange(repo, files);
  assert.deepEqual(a.routes().map((r) => r.route), ['GET /orders']);
  assert.deepEqual(a.tests, ['test/orders.test.js']);
});

test('a function that only moved has not changed for others; one with another default has', async () => {
  const base = { 'a.js': 'export function take(o = { a: 1 }) {\n  return o;\n}\n' }, change = async (text) => { const { repo, files } = open(makeRepo(base, { 'a.js': text })); return (await analyzeChange(repo, files)).changedSymbols.map((s) => `${s.name} ${s.change}`); };
  assert.deepEqual(await change('// moved\n\nexport function take(o = { a: 1 }) {\n  return { ...o };\n}\n'), ['take body']);
  assert.deepEqual(await change('export function take(o = { b: 1 }) {\n  return o;\n}\n'), ['take signature']);
});

test('a file the graph does not read is shown with the block it is in, what that stands under, the files it names and who names it', async () => {
  const job = (n, run) => `  job${n}:\n    runs-on: ubuntu\n    steps:\n${Array.from({ length: 40 }, (_, i) => `      - run: echo ${n}.${i}\n`).join('')}      - run: ${run}\n        env:\n          MODE: fast\n`;
  const flow = (mode) => `name: build\non: push\njobs:\n${job(1, './a.sh')}${job(2, './b.sh')}${job(3, 'bash scripts/ship.sh').replace('fast', mode)}${job(4, './c.sh')}`;
  const base = { '.github/workflows/build.yml': flow('fast'), 'scripts/ship.sh': 'set -e\nship() {\n  echo one\n}\nship\n', 'package.json': '{ "scripts": { "ship": "bash scripts/ship.sh" } }\n', 'Dockerfile': 'FROM node\nCOPY scripts/ship.sh /\n' };
  const { repo, files } = open(makeRepo(base, { '.github/workflows/build.yml': flow('slow').replace('bash scripts/ship.sh', 'bash scripts/ship.sh --all'), 'scripts/ship.sh': base['scripts/ship.sh'].replace('one', 'two') }));
  const all = await partsOf(repo, files, await analyzeChange(repo, files)), of = (f) => all.filter((q) => q.file.endsWith(f)).map((q) => q.text).join('\n');
  const yml = of('build.yml'), sh = of('ship.sh');
  assert.match(yml, /\n +96 {3}job3:\n/, 'the whole job');
  assert.match(yml, /MODE: slow/);
  assert.doesNotMatch(yml, /echo 2\.0/);
  assert.match(yml, /IT STANDS UNDER\n +3 jobs:\n/);
  assert.match(yml, /FILES OF THE PROJECT IT NAMES\n-- scripts\/ship\.sh\n +1 set -e/);
  assert.match(sh, /\n +1 set -e\n +2 ship\(\) \{\n[^]* 3\+ {2}echo two\n/);
  assert.match(sh, /WHERE ship\.sh IS NAMED[^]*Dockerfile:2 COPY scripts\/ship\.sh[^]*package\.json:1/);
});

test('where something was only taken out, the place it stood in counts', async () => {
  const at = (n) => Array.from({ length: 60 }, (_, i) => `  ${n}${i}: 1\n`).join(''), text = (gone) => `first:\n${at('a')}second:\n${at('b')}  hosts:\n    type: list\n${gone ? '' : '    default: x\n'}third:\n${at('c')}`;
  const { repo, files } = open(makeRepo({ 'settings.yml': text(false) }, { 'settings.yml': text(true) }));
  const [part] = await partsOf(repo, files, { changedSymbols: [] });
  assert.match(part.text, / +62 second:\n/);
  assert.doesNotMatch(part.text, /third:|first:/);
});

test('uncommitted work is read as it is on disk', async () => {
  const dir = makeRepo(BASE, CHANGED);
  fs.writeFileSync(path.join(dir, 'src/new.ts'), "import { Orders } from './orders';\nexport function late(o: Orders) {\n  return o.save('3', true);\n}\n");
  const { repo, files } = open(dir, 'WORKTREE');
  assert.ok((await analyzeChange(repo, files)).callers.some((c) => c.file === 'src/new.ts' && c.caller === 'late'));
});

test('a commit that is not checked out is read from git', async () => {
  const dir = makeRepo(BASE, CHANGED);
  const head = revParse(dir, 'HEAD');
  execFileSync('git', ['checkout', '-q', 'main'], { cwd: dir });
  const { repo, files } = open(dir, head);
  assert.equal((await analyzeChange(repo, files)).callers.length, 2);
});

test('a removed function that is still used is a fact; a namesake elsewhere is not', async () => {
  const gone = { 'src/orders.ts': 'export class Orders {\n  keep() {}\n}\n' };
  const { repo, files } = open(makeRepo(BASE, gone));
  const facts = (await analyzeChange(repo, files)).facts;
  assert.equal(facts.length, 1);
  assert.match(facts[0].detail, /src\/checkout\.ts:3/);
  assert.doesNotMatch(facts[0].detail, /signup/);
  const fixed = open(makeRepo(BASE, { ...gone, 'src/checkout.ts': 'export function pay() {}\n', 'test/checkout.test.ts': '' }));
  assert.deepEqual((await analyzeChange(fixed.repo, fixed.files)).facts, []);
});

test('a question shows the definition the new code really uses, and who really calls it', async () => {
  const { repo, files } = open(makeRepo(BASE, { ...CHANGED, 'src/signup.ts': "import { Users } from './users';\nexport function join(users: Users) {\n  return users.save('2');\n}\n" }));
  const a = await analyzeChange(repo, files), all = await partsOf(repo, files, a), of = (f) => all.find((q) => q.file === f).text;
  assert.equal(all.length, 2);
  assert.match(of('src/signup.ts'), /WHAT IT CALLS[^]*-- src\/users\.ts:2 Users\.save/);
  assert.doesNotMatch(of('src/signup.ts'), /src\/orders\.ts/);
  assert.match(of('src/orders.ts'), /THE CLASS AROUND IT, Orders/);
  assert.match(of('src/orders.ts'), /WHO CALLS IT[^]*src\/checkout\.ts:3 uses save inside pay[^]*\[test\]/);
  assert.doesNotMatch(of('src/orders.ts'), /signup/);
  assert.match(aboutChange({ title: 'T', commits: ['one'] }, files, a.changedSymbols), /src\/orders\.ts \(modified, \+2\/-2\): save/);
});

test('what a reader is not shown is said: how many there are, and how to see the rest', async () => {
  const calls = Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`src/use${i}.ts`, `import { tax } from './tax';\nexport function total${i}() {\n  return tax(${i});\n}\n`]));
  const { repo, files } = open(makeRepo({ 'src/tax.ts': 'export function tax(n: number) {\n  return n * 2;\n}\n', ...calls }, { 'src/tax.ts': 'export function tax(n: number) {\n  return n * 3;\n}\n' }));
  const [{ text }] = await partsOf(repo, files, await analyzeChange(repo, files));
  assert.match(text, /WHO CALLS IT\n\(8 of 11 are shown here; the others you would have to look up\)\n-- src\/use/);
  assert.equal(text.match(/^-- src\/use\d+\.ts:3 uses tax/gm).length, 8);
});

test('the changed methods of a long class and the things used on one line are never cut without a word', async () => {
  const names = Array.from({ length: 8 }, (_, i) => `step${i}`), long = (by) => `export class Plan {\n${Array.from({ length: 45 }, (_, i) => `  a${i} = ${i};\n`).join('')}${names.map((n) => `  ${n}(n: number) {\n    return n * ${by};\n  }\n`).join('')}}\n`;
  const parts = Object.fromEntries(names.map((n) => [`src/${n}.ts`, `export function ${n}(n: number) {\n  return n;\n}\n`])), all = `${names.map((n) => `import { ${n} } from './${n}';\n`).join('')}export function run() {\n  return ${names.map((n) => `${n}(1)`).join(' + ')};\n}\n`;
  const use = (v) => `import { Plan } from './plan';\nexport function go(p: Plan) {\n  return p.step0(${v});\n}\nexport const made = (): Plan => new Plan();\n`;
  const { repo, files } = open(makeRepo({ 'src/plan.ts': long(1), 'src/go.ts': use(1), ...parts, 'src/all.ts': all }, { 'src/plan.ts': long(2), 'src/go.ts': use(2).replace('=> new Plan()', '=> { return new Plan(); }') }));
  const text = (await partsOf(repo, files, await analyzeChange(repo, files))).find((q) => q.file === 'src/go.ts').text;
  assert.match(text, /not shown, and changed too: step5, step6, step7\)/);
  assert.match(await lookUp(repo, 'defined_at', { path: 'src/all.ts', line: 10 }), /\n\n2 more: step6 \(src\/step6\.ts:1\), step7 \(src\/step7\.ts:1\)$/);
});

test('a search that fails ends the question, not the review, and never says that there is nothing', async () => {
  const dir = makeRepo(BASE, CHANGED);
  await assert.rejects(grepMany(dir, 'no-such-commit', ['save']), /could not be searched/);
  assert.deepEqual(await grepMany(dir, 'HEAD', ['nowhere to be found']), { hits: [], broke: null });
  const wide = makeRepo({ 'b.js': '' }, { 'a.js': `const packed = "${'x'.repeat(3000)}";\n` });
  assert.equal((await grepMany(wide, 'HEAD', ['packed'])).hits[0].line, 1, 'a long line is cut, not left out');
});

test('a search that broke off gives what it found and says that there may be more, to the question and to who looks something up', async () => {
  const text = 'set -e\necho one\n', { repo, files } = open(makeRepo({ 'ship.sh': text, 'a.txt': 'ship.sh\n', 'b.txt': 'nothing\n' }, { 'ship.sh': text.replace('one', 'two') })), find = repo.find.bind(repo);
  repo.find = async (...a) => ({ hits: (await find(...a)).hits, broke: 'maxBuffer length exceeded' });
  const [part] = await partsOf(repo, files, { changedSymbols: [] });
  assert.match(part.text, /WHERE ship\.sh IS NAMED\n\(1 of at least 1 are shown here; the search broke off, so there may be more: maxBuffer length exceeded\)\na\.txt:1/);
  assert.match(await lookUp(repo, 'search', { text: 'ship.sh' }), /^a\.txt:1 ship\.sh\nThe search broke off \(maxBuffer length exceeded\): there may be more/);
  assert.match(await lookUp(repo, 'search', { text: 'not in it' }), /^Nothing found so far\. The search broke off/);
});

test('a call through an interface names the class that answers', async () => {
  const base = { 'a.ts': 'export interface Store { get(k: string): string }\nexport class Disk implements Store {\n  get(k: string) { return k; }\n}\n', 'b.ts': "import { Store } from './a';\nexport function read(s: Store) {\n  return '';\n}\n" };
  const { repo, files } = open(makeRepo(base, { 'b.ts': base['b.ts'].replace("''", "s.get('x')") }));
  assert.match((await partsOf(repo, files, await analyzeChange(repo, files)))[0].text, /REALLY GO\nline 3 get\(\) may run Disk\.get \(a\.ts:3\)/);
});

test('what the graph proves needs no model: wrong arguments, a method that is not there, one written twice', async () => {
  const base = { 'app/pay.py': 'class Pay:\n    def charge(self, user, amount):\n        return amount\n', 'app/shop.py': 'from app.pay import Pay\n\ndef buy(user):\n    return Pay().charge(user, 1)\n', 'app/__init__.py': '' };
  const changed = { 'app/pay.py': 'class Pay:\n    def charge(self, user, amount, currency):\n        return amount\n    def refund(self): ...\n    def refund(self, all): ...\n', 'app/new.py': 'from app.pay import Pay\n\ndef go(*args):\n    p = Pay()\n    p.charge(*args)\n    p.void()\n    p.charge(1, 2, currency="x")\n' };
  const { repo, files } = open(makeRepo(base, changed));
  const { facts, undecided } = await analyzeChange(repo, files);
  // (Python: a program can add a method while it runs)
  assert.deepEqual(undecided.map((f) => `${f.kind} ${f.file}:${f.line}`), ['missing-method app/new.py:6']);
  assert.deepEqual(facts.map((f) => `${f.kind} ${f.file}:${f.line}`).sort(), ['written-twice app/pay.py:5', 'wrong-call app/shop.py:4'].sort());
  assert.match(facts.find((f) => f.kind === 'wrong-call').detail, /called with 2 arguments, but it takes 3: app\/pay\.py:2/);
});

test('a name imported or passed on from a file that does not have it is a fact; where the file may give it unseen, that is listed and is none', async () => {
  const base = { 'src/pool.ts': 'export function closeByToken() {}\nexport type Pool = { n: number };\nexport enum Mode { A }\nexport const { one, two } = make();\n', 'src/all.ts': "export * from './pool';\nexport * from 'elsewhere';\n", 'src/only.ts': "export * from './pool';\n", 'src/old.js': 'module.exports = { a: 1 };\n', 'src/named.js': 'const api = module.exports = { a: 1 };\napi.far = 2;\n', 'src/keys.js': "module.exports = { a: 1, ['k' + 'ey']: 2 };\n", 'src/handed.js': "module.exports = { a: 1 };\nObject.assign(module.exports, require('shop-kit'));\n", 'src/lib.mjs': 'export const run = () => {};\n', 'src/lib.d.mts': 'export interface Options { a: string }\n', 'src/x.ts': 'export {};\n' };
  const { repo, files } = open(makeRepo(base, { 'src/x.ts': "export { close, closeByToken } from './pool';\nimport { Pool, Mode, one } from './pool';\nimport { gone } from './all';\nimport {\n  closeByToken as c,\n  lost,\n} from './only';\nimport { a, b } from './old';\nimport { run, type Options } from './lib.mjs';\nimport { far } from './named';\nimport { key } from './keys';\nimport { hand } from './handed';\n" }));
  const { facts, unchecked } = await analyzeChange(repo, files);
  // `b` is not in the one object that old.js gives, and nobody else has that object
  assert.deepEqual(facts.map((f) => `${f.kind} ${f.symbol} ${f.line}`), ['missing-import close 1', 'missing-import lost 6', 'missing-import b 8']);
  // a star of a library, a second name for the object, a key that is worked out, the object handed to a function
  assert.deepEqual(unchecked.map((u) => `${u.file} ${/whether (\S+) gives `(\w+)`/.exec(u.reason).slice(1).join(' ')}`), ['src/x.ts src/all.ts gone', 'src/x.ts src/named.js far', 'src/x.ts src/keys.js key', 'src/x.ts src/handed.js hand']);
  assert.match(facts[0].detail, /`close` is taken from `\.\/pool`, but src\/pool\.ts does not export that name/);
});

test('a removed name is no fact where it still means something: another import, a constant, a value from elsewhere', async () => {
  const base = {
    'src/hook.js': 'export const useCheck = () => {\n  function check(v) { return !!v; }\n  return { check };\n};\n',
    'src/page.js': "import { useCheck } from './hook';\nexport function Page(p) {\n  const { check } = useCheck();\n  return check(p.a);\n}\n",
    'src/run.js': "import { app } from './app';\nfunction ask(q) { return app(q); }\nexport function one() {\n  return ask(1);\n}\n",
    'src/app.js': 'export function app(q) { return q; }\nexport function other(q) { return q; }\n',
    'src/own.js': "function plain(v) { return !!v; }\nfunction three(v) { return plain(v); }\n",
    'src/two.js': "import { other } from './app';\nexport function two() {\n  return other(2);\n}\n",
  };
  const { repo, files } = open(makeRepo(base, {
    'src/hook.js': "import { useCallback } from 'react';\nexport const useCheck = () => {\n  const check = useCallback((v) => !!v, []);\n  return { check };\n};\n",
    'src/run.js': "import { app as ask } from './app';\nexport function one() {\n  return ask(1);\n}\n",
    'src/app.js': 'export function app(q) { return q; }\n',
    'src/own.js': "const plain = require('lodash/isPlainObject');\nfunction three(v) { return plain(v); }\n",
  }));
  const facts = (await analyzeChange(repo, files)).facts;
  assert.deepEqual(facts.map((f) => f.symbol), ['other']);
  assert.match(facts[0].detail, /src\/two\.js:3/);
});

test('a question shows where a long function reads what changed, and where imported names are defined', async () => {
  const filler = Array.from({ length: 130 }, (_, i) => `  log(${i});`).join('\n');
  const page = (v, more) => `const { check${more} } = require('./hook');\nfunction Page(p) {\n  const seen = ${v};\n${filler}\n  if (seen.warn) log(p);\n  return [1].map((seen) => seen);\n}\n`;
  const { repo, files } = open(makeRepo({ 'src/hook.js': 'function check(v) { return { warn: !v }; }\nfunction extra() {}\nmodule.exports = { check, extra };\n', 'src/page.js': page('p', '') }, { 'src/page.js': page('check(p)', ', extra') }));
  const text = (await partsOf(repo, files, await analyzeChange(repo, files))).map((q) => q.text).join('\n');
  assert.match(text, /WHERE WHAT IT SETS IS READ\n +134 {3}if \(seen\.warn\) log\(p\);\n\n/);
  assert.match(text, /DEFINED\n[^]*extra: src\/hook\.js:2 function extra\(\) \{\}/);
});

test('a reader is told what could not be opened, and not that it is nowhere', async () => {
  const { repo } = open(makeRepo(BASE, CHANGED)), ask = (name, input) => lookUp(repo, name, input);
  repo.changed = new Change(repo.root, repo.base, repo.head, { room: () => ({ left: Infinity, full: false, near() { return this.full; } }) });
  await repo.links('head');
  repo.change.room.full = true;   // from here on nothing more is let in
  assert.match(await ask('who_uses', { path: 'src/orders.ts', name: 'save' }), /src\/checkout\.ts:3 in pay[^]*This may not be all/);
  repo.change.out.add('src/orders.ts');
  assert.match(await ask('who_uses', { path: 'src/orders.ts', name: 'save' }), /^src\/orders\.ts is not in the code graph: there was not enough memory to open it\. So what it defines and who uses save is not known/);
  assert.match(await ask('defined_at', { path: 'src/orders.ts', line: 2 }), /not in the code graph/);
  assert.match(await ask('field', { path: 'src/checkout.ts', line: 3, name: 'force' }), /NOT LOOKED AT: src\/orders\.ts\./);
});

test('a reader can look things up on both sides of the change, and is told plainly when there is nothing', async () => {
  const { repo } = open(makeRepo(BASE, CHANGED)), ask = (name, input) => lookUp(repo, name, input);
  assert.deepEqual(LOOKUPS.map((t) => t.name), ['read', 'search', 'who_uses', 'field', 'defined_at']);
  assert.match(await ask('read', { path: 'src/orders.ts', from: 2, to: 3 }), /lines 2 to 3 of 6\n +2 {3}save\(id: string, force: boolean\) \{\n +3 {5}return force/);
  assert.match(await ask('read', { path: './src/orders.ts', from: 2, to: 2, before: true }), /before the change, lines 2 to 2[^]*save\(id: string\) \{/);
  assert.match(await ask('read', { path: 'src/nope.ts', from: 1, to: 2 }), /There is no file src\/nope\.ts/);
  assert.match(await ask('search', { text: 'force ?' }), /^src\/orders\.ts:3 return force/);
  assert.match(await ask('search', { text: 'force ?', before: true }), /is nowhere before the change/);
  assert.match(await ask('search', { text: 'save(', folder: 'test' }), /^test\/checkout\.test\.ts:2 [^\n]*$/);
  const uses = await ask('who_uses', { path: 'src/orders.ts', name: 'save' });
  assert.match(uses, /src\/checkout\.ts:3 in pay/); assert.doesNotMatch(uses, /signup/);
  assert.match(await ask('who_uses', { path: 'src/orders.ts', name: 'gone' }), /defines nothing called gone\. It defines Orders, save/);
  assert.match(await ask('defined_at', { path: 'src/checkout.ts', line: 3 }), /^src\/orders\.ts:2 Orders\.save/);
  assert.match(await ask('field', { path: 'src/checkout.ts', line: 3, name: 'nothingHere' }), /^nothingHere IS SET: nowhere\n\nnothingHere IS READ: nowhere$/);
});
