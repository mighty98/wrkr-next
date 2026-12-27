// Every changed function and every difference ends somewhere, and where is told. "Same answers" is only said of what was
// called in both versions and gave the same each time.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { changes } from '../git.js';
import { unable } from './guests.js';
import { verifyCalls } from './run-calls.js';

/** What the call check says of a project whose files go from `before` to `after` (a file that is null is not there). */
async function check(before, after, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'wrkr-ends-test-'));
  const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'core.autocrlf=false', ...a], { cwd: root, encoding: 'utf8' });
  const put = (files) => { for (const [name, text] of Object.entries(files)) if (text === null) rmSync(join(root, name)); else { mkdirSync(dirname(join(root, name)), { recursive: true }); writeFileSync(join(root, name), text); } };
  try {
    git('init', '-q', '-b', 'main');
    put({ 'package.json': '{"name":"a","version":"1.0.0"}', ...before }); git('add', '-A'); git('commit', '-qm', 'before');
    git('switch', '-qc', 'change');
    put(after); git('add', '-A'); git('commit', '-qm', 'after');
    const r = await verifyCalls({ root, change: changes(root, 'main'), ...options });
    if (process.env.WRKR_DEBUG) console.error(r.notes.join('\n'), r.findings.map((f) => f.message));
    return { ...r, said: r.notes.join('\n') };
  } finally { rmSync(root, { recursive: true, force: true }); }
}
const judge = (verdict) => async (_, { differences }) => Object.fromEntries(differences.map((d) => [d.id, { verdict, why: 'Prices are whole now.' }]));

test('a difference the AI judged as meant is told as that, and not as the same answers', async () => {
  const text = (round) => `export function price(cents) {\n  return ${round}(cents / 100);\n}\nprice(1250);\n`;
  const r = await check({ 'a.js': text('') }, { 'a.js': text('Math.round') }, { judge: judge('intended') });
  assert.equal(r.findings.length, 0);
  assert.doesNotMatch(r.said, /same answers/);
  assert.match(r.said, /1 changed export answers differently on head: 0 told, (1 judged as meant, 0 open|0 judged as meant, 1 open)/);
  assert.match(r.said, /price \(.*it had \S+ before and has \S+ now/);
});

test('each changed function that was not called is named, with the reason', async () => {
  const before = 'export function kept(n) {\n  return n + 1;\n}\nexport function goes(n) {\n  return n;\n}\nfunction alone(n) {\n  return n;\n}\nexport const mode = { a: 1 };\nkept(1);\ngoes(1);\n';
  const after = 'export function kept(n) {\n  return (n + 1);\n}\nexport function comes(n) {\n  return n;\n}\nfunction alone(n) {\n  return n * 2;\n}\nexport const mode = { a: 1 };\nkept(1);\ncomes(1);\n';
  const r = await check({ 'a.js': before, 'b.js': 'export const x = 1;\n' }, { 'a.js': after, 'b.js': 'export const x = 2;\n', 'c.js': 'export const y = (n) => n;\n' });
  assert.match(r.said, /1 changed export called with \d+ inputs, same answers on base and head/);
  assert.match(r.said, /1 changed export not checked, it is not there any more with the change \(goes\)/);
  assert.match(r.said, /1 changed export not checked, it is not there before the change \(comes\)/);
  assert.match(r.said, /1 changed function not checked, no export of its file leads to it \(alone\)/);
  // (What is exported and is no function is read, and is a difference like any other.)
  assert.match(r.findings[0].message, /x is not the same: it had 1 before and has 2 now/);
  assert.match(r.said, /1 changed line not compared, it stands outside every function.*\(a\.js:12\)/);
  assert.match(r.said, /1 changed file not called, it is not there before the change \(c\.js\)/);
});

test('what is beyond a limit is counted', async () => {
  const text = (n) => `${Array.from({ length: 5 }, (_, i) => `export function f${i}(n) {\n  return ${n} + n + ${i};\n}\nf${i}(1);`).join('\n')}\n`;
  const same = (n) => `export function g(n) {\n  return ${n};\n}\ng(2);\n`;
  const r = await check({ 'a.js': text('0'), 'b.js': same('n') }, { 'a.js': text('0 + 0'), 'b.js': same('n + 0') }, { maxEntries: 2, maxFiles: 1 });
  assert.match(r.said, /3 changed exports not checked, they are beyond the 2 functions one check calls \(f2; f3; f4\)/);
  assert.match(r.said, /1 changed file not called, it is beyond the 1 files one check looks at \(b\.js\)/);
  assert.match(r.said, /2 changed exports called with \d+ inputs, same answers on base and head/);
});

test('answers that cannot be compared to the end, or that the types forbid, are not called the same', async () => {
  const share = (none) => `export const share = ({ price, sum }: { price: number; sum: number }) => {\n  return ${none} ? 0 : sum / price;\n};\n`;
  const later = (n) => `export function later(n: number) {\n  const more = ${n};\n  return { more, run: () => more };\n}\nlater(1);\n`;
  const r = await check({ 'a.ts': share('!price'), 'b.ts': later('n + 1') }, { 'a.ts': share('price === 0'), 'b.ts': later('(n + 1)') });
  assert.equal(r.findings.length, 0, r.findings.map((f) => f.message).join('\n'));
  assert.doesNotMatch(r.said, /inputs, same answers on base and head/);
  assert.match(r.said, /share \(\d+ of \d+ inputs answers? differently, and the types do not allow (it|them)\)/);
  assert.match(r.said, /later \(\d+ of \d+ answers holds? what cannot be read \(function\)/);
});

// `if` never goes this way, whatever the function is called with.
const NEVER = {
  ecma: ['a.js', (x) => `export function part(n) {\n  const all = n + ${x};\n  if (all > all) {\n    return ${x};\n  }\n  return all;\n}\nexport function none(n) {\n  if (n > 5 && n < 5) {\n    return ${x};\n  }\n  return n;\n}\npart(1);\nnone(1);\n`, '1', '(1)'],
  python: ['a.py', (x) => `def part(n):\n    all = n + ${x}\n    if all > all:\n        return ${x}\n    return all\n\n\ndef none(n):\n    if n > 5 and n < 5:\n        return ${x}\n    return n\n\n\npart(1)\nnone(1)\n`, '1', '1 + 0'],
  go: ['a.go', (x) => `package shop\n\nfunc Part(n int) int {\n\tall := n + ${x}\n\tif all > all {\n\t\treturn ${x}\n\t}\n\treturn all\n}\n\nfunc None(n int) int {\n\tif n > 5 && n < 5 {\n\t\treturn ${x}\n\t}\n\treturn n\n}\n`, '1', '1 + 0'],
  java: ['A.java', (x) => `public class A {\n  public static int part(int n) {\n    int all = n + ${x};\n    if (all > all) {\n      return ${x};\n    }\n    return all;\n  }\n  public static int none(int n) {\n    if (n > 5 && n < 5) {\n      return ${x};\n    }\n    return n;\n  }\n}\n`, '1', '1 + 0'],
  ruby: ['a.rb', (x) => `def part(n)\n  all = n + ${x}\n  if all > all\n    return ${x}\n  end\n  all\nend\ndef none(n)\n  if n > 5 && n < 5\n    return ${x}\n  end\n  n\nend\npart(1)\nnone(1)\n`, '1', '1 + 0'],
  php: ['a.php', (x) => `<?php\nfunction part(int $n): int {\n  $all = $n + ${x};\n  if ($all > $all) {\n    return ${x};\n  }\n  return $all;\n}\nfunction none(int $n): int {\n  if ($n > 5 && $n < 5) {\n    return ${x};\n  }\n  return $n;\n}\n`, '1', '1 + 0'],
};
for (const [lang, [file, text, was, is]] of Object.entries(NEVER)) test(`${lang}: "the same" is said of a function when the change in it ran, else which lines did not`, { skip: unable(lang, process.cwd()) ?? false }, async () => {
  const more = lang === 'go' ? { 'go.mod': 'module example.com/shop\n\ngo 1.21\n' } : {}, line = text(was).split('\n').findIndex((l) => l.trim() === `return ${was}` || l.trim() === `return ${was};`) + 1;
  const r = await check({ [file]: text(was), ...more }, { [file]: text(is) });
  assert.equal(r.findings.length, 0, r.findings.map((f) => f.message).join('\n'));
  assert.doesNotMatch(r.said, /inputs, same answers on base and head/);
  assert.match(r.said, new RegExp(`same answers as far as they were compared: (A\\.)?part \\(.*the calls that were compared did not run changed line ${line}`, 'i'));
  assert.match(r.said, /1 changed export not checked, it was called, and no call whose answers were compared ran the change in it \((A\.)?none\)/i);
  assert.equal(r.left, '1 changed export was not checked, 1 changed export was compared only in part');
});

test('a changed line that no function has is compared through what it is, or what reads it, or is told', async () => {
  const text = (x) => `const most = ${x};\nconst twice = most * 2;\nexport const quick = ((f) => (n) => f(n))((n) => n + ${x});\nexport class Till {\n  open = ${x};\n  constructor(n) { this.n = n + ${x}; }\n  get sum() {\n    return this.n + ${x};\n  }\n}\nexport function reads(n) {\n  return n + twice;\n}\nglobalThis.seen = ${x};\n// ${x}\n`;
  const same = await check({ 'a.js': text('1'), 'b.js': 'export const f = (n) => n;\n' }, { 'a.js': text('(1)'), 'b.js': '// new\nexport const f = (n) => n;\n' });
  assert.equal(same.findings.length, 0);
  assert.match(same.said, /3 changed exports called with \d+ inputs, same answers on base and head/);
  assert.match(same.said, /1 changed line not compared, it stands outside every function.*\(a\.js:14\)/);
  assert.match(same.said, /1 changed file with nothing to run in the change, only comments, types or brackets \(b\.js\)/);
  assert.equal(same.left, '1 changed line was not compared');
  const other = await check({ 'a.js': text('1') }, { 'a.js': text('2') });
  assert.deepEqual(other.findings.map((f) => f.title.replace(/.*: /, '')).sort(), ['Till()', 'quick', 'reads()']);
  // (Read, and not in any call that was made.)
  const never = (x) => `const most = ${x};\nexport function f(n) {\n  if (n > 5 && n < 5) return most;\n  return n;\n}\nf(1);\n`;
  const r = await check({ 'a.js': never('1') }, { 'a.js': never('2') });
  assert.match(r.said, /1 changed export not checked, it was called, and no call whose answers were compared ran the change in it \(f\)/);
});

// A call can give the same because what changed was never worked out: [language, what it is, file, before, after, what is said].
const js = (body, ...calls) => `export function f(n) {\n  ${body}\n}\n${calls.join('\n') || 'f(1);'}\n`;
const UNSEEN = [
  ['js', 'a bracket moved', 'a.js', js('let t = n;\n  if (n > n) {\n    t = 1;\n  }\n  t = t;\n  return t;'), js('let t = n;\n  if (n > n) {\n    t = 1;\n  t = t;\n  }\n  return t;'), /f\)|f \(.*did not run/],
  ['js', 'asked of something that is not there', 'a.js', js('({}).before?.(10);\n  return n;'), js('({}).before?.(20);\n  return n;'), /did not run|ran the change in it \(f\)/],
  ['js', 'behind an error that is caught', 'a.js', js('try { return JSON.parse("x").rate * 10; } catch { return 0; }'), js('try { return JSON.parse("x").rate * 20; } catch { return 0; }'), /ran the change in it \(f\)/],
  ['js', 'a file that is loaded for what it does', 'a.js', `import './p.js';\n${js('return n;')}`, `import './q.js';\n${js('return n;')}`, /1 changed file not called.*\(a\.js\)/],
  ['js', 'a value that is given away, and a parameter with its name', 'a.js', `const rate = 10;\nglobalThis.rate = rate;\n${js('return g(n);')}function g(rate) { return rate; }\n`, `const rate = 20;\nglobalThis.rate = rate;\n${js('return g(n);')}function g(rate) { return rate; }\n`, /ran the change in it \(f\)/],
  ['js', 'a table that is not frozen any more', 'a.js', `const T = Object.freeze({ a: 1 });\nglobalThis.t = T;\n${js('return n;')}`, `const T = { a: 1 };\nglobalThis.t = T;\n${js('return n;')}`, /1 changed file not called.*\(a\.js\)/],
  ['python', 'behind an error that is caught', 'a.py', 'import json\n\ndef f(n):\n    try:\n        return json.loads("x")["rate"] * 10\n    except ValueError:\n        return 0\n\nf(1)\n', 'import json\n\ndef f(n):\n    try:\n        return json.loads("x")["rate"] * 20\n    except ValueError:\n        return 0\n\nf(1)\n', /ran the change in it \(f\)/],
  ['python', 'the end of a comparison', 'a.py', 'def f(n):\n    return 5 < 3 < 10\n\nf(1)\n', 'def f(n):\n    return 5 < 3 < 20\n\nf(1)\n', /ran the change in it \(f\)/],
  ['python', 'for each of none', 'a.py', 'def f(n):\n    return [x * 10 for x in ()]\n\nf(1)\n', 'def f(n):\n    return [x * 20 for x in ()]\n\nf(1)\n', /ran the change in it \(f\)/],
  ['java', 'behind an error that is caught', 'A.java', 'public class A {\n  public static int f(int n) {\n    try { return Integer.parseInt("x") * 10; } catch (NumberFormatException e) { return 0; }\n  }\n}\n', 'public class A {\n  public static int f(int n) {\n    try { return Integer.parseInt("x") * 20; } catch (NumberFormatException e) { return 0; }\n  }\n}\n', /ran the change in it \(f\)/],
  ['java', 'a bracket moved', 'A.java', 'public class A {\n  public static int f(int n) {\n    int t = n;\n    if (n > n) {\n      t = 1;\n    }\n    t = t;\n    return t;\n  }\n}\n', 'public class A {\n  public static int f(int n) {\n    int t = n;\n    if (n > n) {\n      t = 1;\n    t = t;\n    }\n    return t;\n  }\n}\n', /f\)|f \(.*did not run/],
];
for (const [lang, name, file, before, after, says] of UNSEEN) test(`${lang}: not the same, as it did not run: ${name}`, { skip: (lang !== 'js' && unable(lang, process.cwd())) || false }, async () => {
  const more = { 'p.js': 'globalThis.p = 1;\n', 'q.js': 'globalThis.p = 2;\n' }, r = await check({ ...more, [file]: before }, { [file]: after });
  assert.equal(r.findings.length, 0, r.findings.map((f) => f.message).join('\n'));
  assert.match(r.said, says);
  assert.ok(r.left, r.said);
});

test('a mark does not stand in the way of what changed, and what differs in form alone is no change', async () => {
  const strict = await check({ 'a.js': js('return (function () { return typeof this; })();').replace('export ', 'exports.f = f;\n') }, { 'a.js': js("'use strict';\n  return (function () { return typeof this; })();").replace('export ', 'exports.f = f;\n') });
  assert.match(strict.findings[0]?.message ?? strict.said, /object.*undefined/);
  const text = await check({ 'a.js': js('return f.toString().length;') }, { 'a.js': js('return (f.toString().length);') });
  assert.match(text.findings[0]?.message ?? text.said, /the answer changed/);
  const form = await check({ 'a.ts': js('return [n, 1];') }, { 'a.ts': js('return [\n    n, // the first\n    1\n  ];').replace('(n)', '(n: number): number[]') });
  assert.match(form.said, /1 changed file with nothing to run in the change/);
  assert.equal(form.left, null);
});

test('a change that ran is not told as one that did not, and a call that only fails later compared nothing', async () => {
  const id = (more) => `export function id(n) {\n  ${more}return n + Math.random();\n}\nid(1);\n`;
  const chance = await check({ 'a.js': id('') }, { 'a.js': id('Math.random(); ') });
  assert.equal(chance.findings.length, 0);
  assert.match(chance.said, /same answers as far as they were compared: id \(\d+ of \d+ answers hold what is not the same twice on one version\)/);
  const later = (x) => `export function late(n, tell) {\n  setTimeout(() => tell(n + ${x}), 5);\n}\nlate(1, 'not a function');\n`;
  const r = await check({ 'a.js': later('1') }, { 'a.js': later('(1)') });
  assert.equal(r.findings.length, 0);
  assert.match(r.said, /\d+ of \d+ calls left something for later that fails on both versions/);
});

test('what a test is, the tool that runs it says, and no folder name', async () => {
  const text = (x) => `export function price(n) {\n  return n * ${x};\n}\nprice(3);\n`;
  const r = await check({ 'src/test/price.js': text(10), 'a.js': text(1) }, { 'src/test/price.js': text(99), 'a.js': text('(1)') });
  assert.deepEqual(r.findings.map((f) => f.file), ['src/test/price.js']);
  const mine = { 'package.json': '{"name":"a","version":"1.0.0","devDependencies":{"vitest":"4.1.0"}}' };
  const t = await check({ ...mine, 'src/price.test.js': text(10) }, { 'src/price.test.js': text(99) });
  assert.equal(t.findings.length, 0);
  assert.match(t.said, /1 changed file is a test and not called here \(src\/price\.test\.js\)/);
});

test('a call that does not come to an end shows nothing', async () => {
  const text = (x) => `export const f = (n) => new Promise((done) => {\n  if (n > 1) done(n + ${x});\n});\nexport const g = async (n) => {\n  await new Promise(() => {});\n  return n + ${x};\n};\nf(5);\nf(0);\ng(1);\n`;
  const r = await check({ 'a.js': text('1') }, { 'a.js': text('(1)') });
  assert.match(r.said, /same answers as far as they were compared: f \(\d+ of \d+ calls did not come to an end/);
  assert.match(r.said, /1 changed export not checked, no call of it came to an end in the time a call has \(g\)/);
});

test('differences beyond those that are judged are counted, and a finding says how many more there are', async () => {
  const text = (n) => `export function kind(n) {\n  return n + ${n};\n}\nkind(1); kind(2); kind(3); kind(4); kind(5);\n`;
  const all = { 'a.js': text(1) }, now = { 'a.js': text(2) };
  const told = await check(all, now);
  assert.match(told.findings[0].message, /\d+ more calls of it answer differently\./);
  const meant = await check(all, now, { judge: judge('intended') });
  assert.equal(meant.findings.length, 0);
  assert.match(meant.said, /1 changed export answers differently on head: 0 told, 0 judged as meant, 1 open/);
  assert.match(meant.said, /not all of it was judged: kind \(3 of \d+ differences judged as meant; \d+ not, as only the first 3 of a function are judged: Called kind\(/);
});

test('a test that does not come to a function with other values is said, and not taken for a program that stopped', { skip: unable('python', process.cwd()) ?? false }, async () => {
  const text = (is) => `import re\n\ndef parse(text):\n    tokens = [{'value': t, 'group': None} for t in re.findall(r'\\w+', text)]\n    group(tokens)\n    return tokens\n\ndef group(tokens):\n    for t in tokens:\n        if t['value']${is} == 'AS':\n            t['group'] = 'select'\n`;
  const tests = "from pay import parse\n\ndef test_as():\n    assert parse('CREATE AS')[1]['group'] == 'select'\n";
  const { said } = await check({ 'pytest.ini': '[pytest]\n', 'pay.py': text('.upper()'), 'test_pay.py': tests }, { 'pay.py': text('') });
  assert.doesNotMatch(said, /the program had stopped/);
  assert.match(said, /\d+ of \d+ inputs are a call from a test that does not come to it/);
});

test('of one function, a difference of another kind is judged before a second of the same, and what is left of the inputs is said', async () => {
  const text = (more, last) => `export function kind(n) {\n  if (n === 'zz') ${last};\n  return { a: Number(n) ${more} };\n}\nfunction use() { kind(1); kind(2); kind(3); kind(4); kind('zz'); }\n`;
  const seen = [];
  await check({ 'a.js': text('', 'return null') }, { 'a.js': text('+ 1', "throw new Error('no')") }, { judge: async (_, { differences }) => { seen.push(...differences); return {}; } });
  assert.match(seen.map((d) => d.head).slice(0, 2).join(' '), /Error: no/);
  assert.equal(seen.length, 3);
  const many = (x) => `export function big(n) {\n  return n === 9999 ? ${x} : 0;\n}\n${Array.from({ length: 30 }, (_, i) => `big(${i});\n`).join('')}`;
  assert.match((await check({ 'a.js': many(1) }, { 'a.js': many(2) })).said, /there was more to call with than was tried \(at most 200 inputs for one function\).*big/);
});

test('what gets no end is told as lost', async () => {
  const { Ends, WHY } = await import('./ends.js');
  const ends = new Ends();
  ends.enter('export', 'pay', 'a.js');
  ends.open(ends.enter('export', 'send', 'a.js'), WHY.load, 'Error: no');
  const it = ends.enter('export', 'save', 'a.js');
  ends.same(it, 3);
  ends.differ(it, { text: 'Called save(1): it is different.' });
  const said = ends.notes().join('\n');
  assert.match(said, /1 changed export lost by this check, a fault of ours: pay/);
  assert.match(said, /not checked, its file could not be loaded outside the app \(send: Error: no\)/);
  assert.match(said, /0 told, 0 judged as meant, 1 open/);
  assert.doesNotMatch(said, /same answers/);
  assert.deepEqual(ends.result().all.map((x) => x.end), ['lost', 'open', 'open']);
});

test('the ways through a function: as many as there are, or as there is time for, and then how many are left', async () => {
  const { everyWay } = await import('./ways.js');
  // A function that decides `n` times: each way through it reads something else.
  const deciding = (n) => async (turns) => ({ shape: { way: turns.join('') }, arity: 1, trace: Array.from({ length: n }, (_, i) => [turns[i] ?? 0, 2]) });
  const all = await everyWay(deciding(8), await deciding(8)([]));
  assert.equal(all.left, 0);
  assert.equal(all.tried, 256);
  const cut = await everyWay(async (t) => { await new Promise((done) => { setTimeout(done, 5); }); return deciding(40)(t); }, await deciding(40)([]), 100);
  assert.ok(cut.left > 0 && cut.tried > 1, JSON.stringify([cut.left, cut.tried]));
});
