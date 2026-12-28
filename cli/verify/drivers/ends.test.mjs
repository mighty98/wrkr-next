// Every changed function and every difference ends somewhere, and where is told. "Same answers" is only said of what was
// called in both versions and gave the same each time.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
    put({ 'package.json': '{"name":"a","version":"1.0.0"}', ...(Object.keys(before).some((f) => f.endsWith('.go')) ? { 'go.mod': 'module shop\n\ngo 1.18\n' } : {}), ...before }); git('add', '-A'); git('commit', '-qm', 'before');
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
  assert.doesNotMatch(r.said, /alike/);
  assert.match(r.said, /1 changed export answers differently on head: 0 told, (1 judged as meant, 0 open|0 judged as meant, 1 open)/);
  assert.match(r.said, /price \(.*it had \S+ before and has \S+ now/);
});

test('each changed function that was not called is named, with the reason', async () => {
  const before = 'export function kept(n) {\n  return n + 1;\n}\nexport function goes(n) {\n  return n;\n}\nfunction alone(n) {\n  return n;\n}\nexport const mode = { a: 1 };\nkept(1);\ngoes(1);\n';
  const after = 'export function kept(n) {\n  return (n + 1);\n}\nexport function comes(n) {\n  return n;\n}\nfunction alone(n) {\n  return n * 2;\n}\nexport const mode = { a: 1 };\nkept(1);\ncomes(1);\n';
  const r = await check({ 'a.js': before, 'b.js': 'export const x = 1;\n' }, { 'a.js': after, 'b.js': 'export const x = 2;\n', 'c.js': 'export const y = (n) => n;\n' });
  assert.match(r.said, /1 changed export called with \d+ inputs: what they returned, printed, wrote, sent and left behind was alike on base and head/);
  assert.match(r.said, /1 changed export not checked, it is not there any more with the change \(goes\)/);
  assert.match(r.said, /1 changed export not checked, it is not there before the change \(comes\)/);
  assert.match(r.said, /1 changed function not checked, no export of its file leads to it \(alone\)/);
  // (What is exported and is no function is read, and is a difference like any other.)
  assert.match(r.findings[0].message, /x is not the same: it had 1 before and has 2 now/);
  assert.match(r.said, /1 changed line not compared, it stands outside every function.*\(a\.js:12\)/);
  assert.match(r.said, /1 changed file not called, it is not there before the change \(c\.js\)/);
  // The list for the whole verify: the same things, each with its reason and the changed lines it hangs on.
  const open = Object.fromEntries(r.open.map((x) => [x.what, x]));
  assert.deepEqual(open['alone in a.js'], { what: 'alone in a.js', why: 'no export of its file leads to it', lines: open['alone in a.js'].lines });
  assert.ok(open['alone in a.js'].lines.includes('a.js:8'));
  assert.deepEqual(open['a.js:12'].lines, ['a.js:12']);
  assert.deepEqual(open['c.js'], { what: 'c.js', why: 'it is not there before the change' });
  assert.ok(!r.open.some((x) => /^kept/.test(x.what)), JSON.stringify(r.open));
});

// `React` is asked for by name, or the runtime of its own is: the project's settings say which, and where they leave it open, whether the file has the name.
const REACT = { 'node_modules/react/package.json': '{"name":"react","version":"19.0.0"}', 'node_modules/react/index.js': 'exports.createElement = (type, props, ...children) => ({ by: "React", type, props: { ...props, children } });\n',
  'node_modules/react/jsx-runtime.js': 'exports.jsx = exports.jsxs = (type, props) => ({ by: "its runtime", type, props });\n', 'node_modules/other/package.json': '{"name":"other","version":"1.0.0"}', 'node_modules/other/jsx-runtime.js': 'exports.jsx = exports.jsxs = (type, props) => ({ by: "the other", type, props });\n' };
const settings = (compilerOptions, more = {}) => JSON.stringify({ ...more, ...(compilerOptions ? { compilerOptions } : {}) });
for (const [name, more, first, by] of [
  ['react-jsx', { 'tsconfig.json': settings({ jsx: 'react-jsx' }) }, '', 'its runtime'], ['react', { 'tsconfig.json': settings({ jsx: 'react' }) }, "import React from 'react';\n", 'React'],
  ['settings that go on from others', { 'tsconfig.json': settings(null, { extends: './base.json' }), 'base.json': settings({ jsx: 'react-jsx', jsxImportSource: 'other' }) }, '', 'the other'],
  ['preserve, and the file has no React', { 'tsconfig.json': settings({ jsx: 'preserve' }) }, "import type React from 'react';\n", 'its runtime'], ['no settings, and the file has React', {}, "import * as React from 'react';\n", 'React'],
]) test(`js: markup is compiled as the project says: ${name}`, async () => {
  const page = (n) => `${first}export function Page(n: number) {\n  return <p title="${n}">{n}</p>;\n}\nPage(1);\n`;
  const r = await check({ ...REACT, ...more, 'src/a.tsx': page(10) }, { 'src/a.tsx': page(99) });
  assert.equal(r.findings.length, 1, r.said);
  assert.match(r.findings[0].evidence.base, new RegExp(`by"?: ?"${by}"`));
});

test('what there was no time for is counted', async () => {
  const text = (n) => `${Array.from({ length: 5 }, (_, i) => `export function f${i}(n) {\n  return ${n} + n + ${i};\n}\nf${i}(1);`).join('\n')}\n`;
  const same = (n) => `export function g(n) {\n  return ${n};\n}\ng(2);\n`;
  const r = await check({ 'a.js': text('0'), 'b.js': same('n') }, { 'a.js': text('0 + 0'), 'b.js': same('n + 0') }, { maxMinutes: 0 });
  assert.match(r.said, /2 changed files not called, the time for them was over \(a\.js; b\.js\)/);
  assert.doesNotMatch(r.said, /alike/);
});

test('answers that cannot be compared to the end, or that the types forbid, are not called the same', async () => {
  const share = (none) => `export const share = ({ price, sum }: { price: number; sum: number }) => {\n  return ${none} ? 0 : sum / price;\n};\n`;
  const later = (n) => `export function later(n: number) {\n  const more = ${n};\n  return { more, run: () => more };\n}\nlater(1);\n`;
  const r = await check({ 'a.ts': share('!price'), 'b.ts': later('n + 1') }, { 'a.ts': share('price === 0'), 'b.ts': later('(n + 1)') });
  assert.equal(r.findings.length, 0, r.findings.map((f) => f.message).join('\n'));
  assert.doesNotMatch(r.said, /inputs: what they returned, printed, wrote, sent and left behind was alike on base and head/);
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
  assert.doesNotMatch(r.said, /inputs: what they returned, printed, wrote, sent and left behind was alike on base and head/);
  assert.match(r.said, new RegExp(`alike as far as they were compared: (A\\.)?part \\(.*the calls that were compared did not run changed line ${line}`, 'i'));
  assert.match(r.said, /1 changed export not checked, it was called, and no call whose answers were compared ran the change in it \((A\.)?none\)/i);
  assert.equal(r.left, '1 changed export was not checked, 1 changed export was compared only in part');
});

test('a changed line that no function has is compared through what it is, or what reads it, or is told', async () => {
  const text = (x) => `const most = ${x};\nconst twice = most * 2;\nexport const quick = ((f) => (n) => f(n))((n) => n + ${x});\nexport class Till {\n  open = ${x};\n  constructor(n) { this.n = n + ${x}; }\n  get sum() {\n    return this.n + ${x};\n  }\n}\nexport function reads(n) {\n  return n + twice;\n}\nglobalThis.seen = ${x};\n// ${x}\n`;
  const same = await check({ 'a.js': text('1'), 'b.js': 'export const f = (n) => n;\n' }, { 'a.js': text('(1)'), 'b.js': '// new\nexport const f = (n) => n;\n' });
  assert.equal(same.findings.length, 0);
  assert.match(same.said, /3 changed exports called with \d+ inputs: what they returned, printed, wrote, sent and left behind was alike on base and head/);
  assert.match(same.said, /1 changed line not compared, it stands outside every function.*\(a\.js:14\)/);
  assert.match(same.said, /1 changed file with nothing to run in the change, only comments, types or brackets \(b\.js\)/);
  assert.equal(same.left, '1 changed line was not compared');
  const other = await check({ 'a.js': text('1') }, { 'a.js': text('2') });
  assert.deepEqual(other.findings.map((f) => f.title.replace(/.*: /, '')).sort(), ['Till()', 'a.js', 'quick', 'reads()'], 'a.js: what loading it leaves in globalThis');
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
  ['js', 'a table that is not frozen any more', 'a.js', `const T = Object.freeze({ a: 1 });\nglobalThis.t = T;\n${js('return n;')}`, `const T = { a: 1 };\nglobalThis.t = T;\n${js('return n;')}`, /1 changed file not called.*\(a\.js\)/],
  ['python', 'behind an error that is caught', 'a.py', 'import json\n\ndef f(n):\n    try:\n        return json.loads("x")["rate"] * 10\n    except ValueError:\n        return 0\n\nf(1)\n', 'import json\n\ndef f(n):\n    try:\n        return json.loads("x")["rate"] * 20\n    except ValueError:\n        return 0\n\nf(1)\n', /ran the change in it \(f\)/],
  ['python', 'the end of a comparison', 'a.py', 'def f(n):\n    return 5 < 3 < 10\n\nf(1)\n', 'def f(n):\n    return 5 < 3 < 20\n\nf(1)\n', /ran the change in it \(f\)/],
  ['python', 'for each of none', 'a.py', 'def f(n):\n    return [x * 10 for x in ()]\n\nf(1)\n', 'def f(n):\n    return [x * 20 for x in ()]\n\nf(1)\n', /ran the change in it \(f\)/],
  ['java', 'behind an error that is caught', 'A.java', 'public class A {\n  public static int f(int n) {\n    try { return Integer.parseInt("x") * 10; } catch (NumberFormatException e) { return 0; }\n  }\n}\n', 'public class A {\n  public static int f(int n) {\n    try { return Integer.parseInt("x") * 20; } catch (NumberFormatException e) { return 0; }\n  }\n}\n', /ran the change in it \(f\)/],
  ['java', 'a bracket moved', 'A.java', 'public class A {\n  public static int f(int n) {\n    int t = n;\n    if (n > n) {\n      t = 1;\n    }\n    t = t;\n    return t;\n  }\n}\n', 'public class A {\n  public static int f(int n) {\n    int t = n;\n    if (n > n) {\n      t = 1;\n    t = t;\n    }\n    return t;\n  }\n}\n', /f\)|f \(.*did not run/],
];
for (const [lang, name, file, before, after, says] of UNSEEN) test(`${lang}: not the same, as it did not run: ${name}`, { skip: (lang !== 'js' && unable(lang, process.cwd())) || false }, async () => {
  const r = await check({ [file]: before }, { [file]: after });
  assert.equal(r.findings.length, 0, r.findings.map((f) => f.message).join('\n'));
  assert.match(r.said, says);
  assert.ok(r.left, r.said);
});

// What a call sends out and what it leaves in the world is part of what it did: [what it is, files before, what changes, what is said of the difference].
const CALL = 'export const use = () => f(1);';   // (not when the file is loaded)
const py = (body, top = '') => `${top}def f(n):\n    ${body}\n\n\ndef use():\n    return f(1)\n`;
const java = (body, top = '') => `public class A {\n  ${top}\n  public static int f(int n) throws Exception {\n    ${body}\n    return n;\n  }\n}\n`;
const ruby = (body, top = '') => `${top}def f(n)\n  ${body}\nend\n\ndef use\n  f(1)\nend\n`;
const php = (body, top = '') => `<?php\n${top}function f(int $n): int {\n  ${body}\n  return $n;\n}\n`;
const go = (body, imports = '', top = '') => `package shop\n\n${imports}${top}func F(n int) int {\n\t${body}\n\treturn n\n}\n`;
/** The same sample with ten before and twenty after. */
const both = (file, text, more = {}) => [{ ...more, [file]: text('10') }, { [file]: text('20') }];
const LEFT = [
  ['a file that is loaded for what it does', { 'p.js': 'globalThis.p = 1;\n', 'q.js': 'globalThis.p = 2;\n', 'a.js': `import './p.js';\n${js('return n;')}` }, { 'a.js': `import './q.js';\n${js('return n;')}` }, /When a\.js is loaded, it left globalThis\.p at 1 before and leaves it at 2 now/],
  ['what a file does to another one when it is loaded', { 'state.js': 'export const state = { rate: 1 };\n', 'a.js': `import { state } from './state.js';\n${js('state.rate = 10;')}` }, { 'a.js': `import { state } from './state.js';\n${js('state.rate = 20;')}` }, /When a\.js is loaded, it left state\.rate in state\.js at 10 before and leaves it at 20 now/],
  ['the text of a request', { 'a.js': js("return fetch('http://shop.example/orders', { method: 'POST', body: 'ten' }).catch(() => 0);") }, { 'a.js': js("return fetch('http://shop.example/orders', { method: 'POST', body: 'twelve' }).catch(() => 0);") }, /fetch\(\).*ten.*twelve/],
  ['a header of a request', { 'a.js': js("return fetch('http://shop.example/orders', { headers: { a: 'ten' } }).catch(() => 0);") }, { 'a.js': js("return fetch('http://shop.example/orders', { headers: { a: 'twelve' } }).catch(() => 0);") }, /fetch\(\).*ten.*twelve/],
  ['the text of a request that is written bit by bit', { 'a.js': `const http = require('node:http');\nexports.f = (n) => { const r = http.request('http://shop.example/orders', { method: 'POST' }); r.on('error', () => {}); r.write('ten'); r.end(); };\nexports.f(1);\n` }, { 'a.js': `const http = require('node:http');\nexports.f = (n) => { const r = http.request('http://shop.example/orders', { method: 'POST' }); r.on('error', () => {}); r.write('twelve'); r.end(); };\nexports.f(1);\n` }, /request\(\).*ten.*twelve/],
  ['the text of a file outside the temp folder', { 'a.js': `import { writeFileSync } from 'node:fs';\n${js("try { writeFileSync('/wrkr-nowhere/a.txt', 'ten'); } catch { return 0; }")}` }, { 'a.js': `import { writeFileSync } from 'node:fs';\n${js("try { writeFileSync('/wrkr-nowhere/a.txt', 'twelve'); } catch { return 0; }")}` }, /write a file.*ten.*twelve/],
  ['a value that is given away when a file is loaded', { 'a.js': `const rate = 10;\nglobalThis.rate = rate;\n${js('return g(n);')}function g(rate) { return rate; }\n` }, { 'a.js': `const rate = 20;\nglobalThis.rate = rate;\n${js('return g(n);')}function g(rate) { return rate; }\n` }, /it left globalThis\.rate at 10 before and leaves it at 20 now/],
  ['an object of another file', { 'state.js': 'export const state = { rate: 1 };\n', 'a.js': `import { state } from './state.js';\n${js('state.rate = 10;', CALL)}` }, { 'a.js': `import { state } from './state.js';\n${js('state.rate = 20;', CALL)}` }, /state\.rate in state\.js at 10 before.*20 now/],
  ['a name of the whole program', { 'a.js': js('globalThis.rate = 10;', CALL) }, { 'a.js': js('globalThis.rate = 20;', CALL) }, /globalThis\.rate.*10 before.*20 now/],
  ['the environment', { 'a.js': js("process.env.RATE = '10';", CALL) }, { 'a.js': js("process.env.RATE = '20';", CALL) }, /process\.env\.RATE at "10" before.*"20" now/],
  ['a field of a class', { 'a.js': `export class A { static rate = 1; }\n${js('A.rate = 10;', CALL)}` }, { 'a.js': `export class A { static rate = 1; }\n${js('A.rate = 20;', CALL)}` }, /A\.rate in a\.js at 10 before.*20 now/],
  ['what every list has', { 'a.js': js('Array.prototype.rate = 10;', CALL) }, { 'a.js': js('Array.prototype.rate = 20;', CALL) }, /Array\.prototype\.rate.*10 before.*20 now/],
  ['an object of another file', ...both('a.py', (x) => py(`state.rate = ${x}`, 'import state\n\n\n'), { 'state.py': 'rate = 1\n' }), /rate in state\.py at 10 before.*20 now/],
  ['a field of a class', ...both('a.py', (x) => py(`A.rate = ${x}`, 'class A:\n    rate = 1\n\n\n')), /A\.rate in a\.py at 10 before.*20 now/],
  ['the environment', ...both('a.py', (x) => py(`os.environ["RATE"] = "${x}"`, 'import os\n\n\n')), /os\.environ\.RATE at "10" before.*"20" now/],
  ['a name of the whole program', ...both('a.py', (x) => py(`builtins.rate = ${x}`, 'import builtins\n\n\n')), /builtins\.rate at 10 before.*20 now/],
  ['the text of a request', ...both('a.py', (x) => py(`c = http.client.HTTPConnection("shop.example")\n    try:\n        c.request("POST", "/orders", body="${x}")\n    except OSError:\n        return 0`, 'import http.client\n\n\n')), /request\(\).*10.*20/],
  ['a header of a request', ...both('a.py', (x) => py(`r = urllib.request.Request("http://shop.example/orders", headers={"a": "${x}"})\n    try:\n        urllib.request.urlopen(r)\n    except OSError:\n        return 0`, 'import urllib.request\n\n\n')), /request\(\).*10.*20/],
  ['what a file does to another one when it is loaded', ...both('a.py', (x) => py('return n', `import state\n\nstate.rate = ${x}\n\n\n`), { 'state.py': 'rate = 1\n' }), /When a\.py is loaded, it left rate in state\.py at 10 before and leaves it at 20 now/],
  ['a field of another class', ...both('A.java', (x) => java(`State.rate = ${x};`), { 'State.java': 'public class State {\n  public static int rate = 1;\n}\n' }), /State\.rate at 10 before.*20 now/],
  ['a property of the whole program', ...both('A.java', (x) => java(`System.setProperty("rate", "${x}");`)), /the system property rate at "10" before.*"20" now/],
  ['the text of a request', ...both('A.java', (x) => java(`try { java.net.http.HttpClient.newHttpClient().send(java.net.http.HttpRequest.newBuilder(java.net.URI.create("http://shop.example/orders")).POST(java.net.http.HttpRequest.BodyPublishers.ofString("${x}")).build(), java.net.http.HttpResponse.BodyHandlers.ofString()); } catch (java.io.IOException e) { return 0; }`)), /request\(\).*10.*20/],
  ['the text of a file outside the temp folder', ...both('A.java', (x) => java(`try { java.nio.file.Files.writeString(java.nio.file.Path.of("/wrkr-nowhere/a.txt"), "${x}"); } catch (java.io.IOException e) { return 0; }`)), /write a file\(\).*10.*20/],
  ['an object of another file', ...both('a.rb', (x) => ruby(`State.rate = ${x}`, "require_relative 'state'\n\n"), { 'state.rb': 'module State\n  class << self\n    attr_accessor :rate\n  end\n  self.rate = 1\nend\n' }), /State\.rate.* at 10 before.*20 now/],
  ['a name of the whole program', ...both('a.rb', (x) => ruby(`$rate = ${x}`)), /\$rate at 10 before.*20 now/],
  ['the environment', ...both('a.rb', (x) => ruby(`ENV['RATE'] = '${x}'`)), /ENV\.RATE at "10" before.*"20" now/],
  ['the text of a request', ...both('a.rb', (x) => ruby(`Net::HTTP.post(URI('http://shop.example/orders'), '${x}') rescue 0`, "require 'net/http'\n\n")), /request\(\).*10.*20/],
  ['a field of another class', ...both('a.php', (x) => php(`require_once __DIR__ . '/state.php';\n  State::$rate = ${x};`), { 'state.php': '<?php\nclass State {\n  public static $rate = 1;\n}\n' }), /State::\$rate in state\.php at 10 before.*20 now/],
  ['a name of the whole program', ...both('a.php', (x) => php(`$GLOBALS['rate'] = ${x};`)), /\$rate at 10 before.*20 now/],
  ['the environment', ...both('a.php', (x) => php(`putenv('RATE=${x}');`)), /getenv\(RATE\) at "10" before.*"20" now/],
  ['the text of a file outside the temp folder', ...both('a.rb', (x) => ruby(`File.write('/wrkr-nowhere/a.txt', '${x}') rescue 0`)), /write a file\(\).*10.*20/],
  ['the text of a file outside the temp folder', ...both('a.php', (x) => php(`file_put_contents('/wrkr-nowhere/a.txt', '${x}');`)), /write a file\(\).*10.*20/],
  ['a variable of another package', ...both('a.go', (x) => go(`state.Rate = ${x}`, 'import "shop/state"\n\n'), { 'go.mod': 'module shop\n\ngo 1.18\n', 'state/state.go': 'package state\n\nvar Rate = 1\n' }), /Rate in state\/state\.go at 10 before.*20 now/],
  ['a variable of its package', ...both('a.go', (x) => go(`Rate = ${x}`, '', 'var Rate = 1\n\n')), /Rate in a\.go at 10 before.*20 now/],
  ['the environment', ...both('a.go', (x) => go(`os.Setenv("RATE", "${x}")`, 'import "os"\n\n')), /os\.Getenv\(RATE\) at "10" before.*"20" now/],
  ['the text of a request', ...both('a.go', (x) => go(`http.Post("http://shop.example/orders", "text/plain", strings.NewReader("${x}"))`, 'import (\n\t"net/http"\n\t"strings"\n)\n\n')), /request\(\).*10.*20/],
];
/** The language of a sample, by what ends its last file; and why it cannot be run here. */
const LANG = { js: 'js', mjs: 'js', jsx: 'js', py: 'python', java: 'java', rb: 'ruby', php: 'php', go: 'go' };
const langOf = (files) => LANG[Object.keys(files).at(-1).split('.').at(-1)];
const skipOf = (lang) => ({ skip: (lang !== 'js' && unable(lang, process.cwd())) || false });
for (const [name, before, after, says] of LEFT) test(`${langOf(after)}: a call is not the same when it differs in ${name}`, skipOf(langOf(after)), async () => {
  const r = await check(before, after);
  assert.match(r.findings[0]?.message ?? r.said, says);
});

// What nobody else sees, or nobody here can tell: no finding, and not the same either.
const HIDDEN = [
  ['a variable that a file keeps to itself', { 'a.js': `let rate = 1;\n${js('rate = 10;', CALL)}` }, { 'a.js': `let rate = 1;\n${js('rate = 20;', CALL)}` }, /the same but for what its files keep to themselves/],
  ['a library that is not there', { 'a.js': `import lib from 'wrkr-no-such-library';\n${js('lib.charge(10);\n  return n;')}` }, { 'a.js': `import lib from 'wrkr-no-such-library';\n${js('lib.charge(20);\n  return n;')}` }, /the same but for what was handed to a library that is not there/],
  ['a library that is not there, when the file is loaded', { 'a.js': `import lib from 'wrkr-no-such-library';\nconst rate = lib.make(10);\n${js('return rate.of(n);')}` }, { 'a.js': `import lib from 'wrkr-no-such-library';\nconst rate = lib.make(20);\n${js('return rate.of(n);')}` }, /the same but for what was handed to a library that is not there/],
  ['a page that is made with one', { 'a.jsx': `import React from 'react';\n${js('return <b>ten</b>;')}` }, { 'a.jsx': `import React from 'react';\n${js('return <b>twelve</b>;')}` }, /the same but for what was handed to a library that is not there/],
  ['a connection that is not a request', { 'a.js': `const net = require('node:net');\nexports.f = (n) => { const s = net.connect(25, 'mail.example'); s.on('error', () => {}); s.write('ten'); return n; };\nexports.f(1);\n` }, { 'a.js': `const net = require('node:net');\nexports.f = (n) => { const s = net.connect(25, 'mail.example'); s.on('error', () => {}); s.write('twelve'); return n; };\nexports.f(1);\n` }, /what was to be sent to mail\.example:25/],
  ['a variable that a file keeps to itself', ...both('a.py', (x) => py(`global _rate\n    _rate = ${x}`, '_rate = 1\n\n\n')), /the same but for what its files keep to themselves/],
  ['a library that is not there', ...both('a.py', (x) => py(`lib.charge(${x})`, 'import wrkr_no_such_library as lib\n\n\n')), /the same but for what was handed to a library that is not there/],
  ['how long it waits', ...both('a.py', (x) => py(`time.sleep(${x})`, 'import time\n\n\n')), /the same but for how long it waits/],
  ['a file outside the temp folder', ...both('a.py', (x) => py(`text = "${x}"\n    try:\n        open("/wrkr-nowhere/a.txt", "w").write(text)\n    except OSError:\n        return 0`)), /what was to be written outside the temp folder/],
  ['a connection that is not a request', ...both('a.py', (x) => py(`text = b"${x}"\n    try:\n        socket.create_connection(("mail.example", 25)).send(text)\n    except OSError:\n        return 0`, 'import socket\n\n\n')), /what was to be sent to mail\.example:25/],
  ['how long it waits', ...both('a.js', (x) => js(`return new Promise((r) => setTimeout(() => r(n), ${x}));`)), /the same but for how long it waits/],
  ['a variable that a class keeps to itself', ...both('A.java', (x) => java(`rate = ${x};`, 'private static int rate = 1;')), /the same but for what its files keep to themselves/],
  ['how long it waits', ...both('A.java', (x) => java(`Thread.sleep(${x});`)), /the same but for how long it waits/],
  ['a file outside the temp folder', ...both('A.java', (x) => java(`String text = "${x}";\n    try (java.io.PrintWriter w = new java.io.PrintWriter("/wrkr-nowhere/a.txt")) { w.print(text); } catch (java.io.IOException e) { return 0; }`)), /what was to be written outside the temp folder/],
  ['a connection that is not a request', ...both('A.java', (x) => java(`int text = ${x};\n    try (java.net.Socket s = new java.net.Socket("mail.example", 25)) { s.getOutputStream().write(text); } catch (java.io.IOException e) { return 0; }`)), /what was to be sent to mail\.example:25/],
  ['a variable that a file keeps to itself', ...both('a.rb', (x) => `module State\n  @rate = 1\n  def self.f(n)\n    @rate = ${x}\n    n\n  end\nend\n`), /the same but for what its files keep to themselves/],
  ['a library that is not there', ...both('a.rb', (x) => ruby(`NoSuchLibrary.charge(${x})\n  n`, "require 'no_such_library'\n\n")), /the same but for what was handed to a library that is not there/],
  ['how long it waits', ...both('a.rb', (x) => ruby(`sleep ${x}\n  n`)), /the same but for how long it waits/],
  ['a connection that is not a request', ...both('a.rb', (x) => ruby(`text = '${x}'\n  TCPSocket.new('mail.example', 25).write(text) rescue 0`, "require 'socket'\n\n")), /what was to be sent to mail\.example:25/],
  ['a variable that a class keeps to itself', ...both('a.php', (x) => `<?php\nclass State {\n  private static $rate = 1;\n  public static function f(int $n): int {\n    self::$rate = ${x};\n    return $n;\n  }\n}\n`), /the same but for what its files keep to themselves/],
  ['how long it waits', ...both('a.php', (x) => php(`sleep(${x});`)), /the same but for how long it waits/],
  ['a variable that a package keeps to itself', ...both('a.go', (x) => go(`rate = ${x}`, '', 'var rate = 1\n\n')), /the same but for what its files keep to themselves/],
  ['a file outside the temp folder', ...both('a.go', (x) => go(`os.WriteFile("/wrkr-nowhere/a.txt", []byte("${x}"), 0o644)`, 'import "os"\n\n')), /what was to be written outside the temp folder/],
  // (Before, the object is as it was: one version changes it, and the other does not.)
  ...[
    both('a.js', (x) => `class Box { #n = 10; put(x) { this.#n = x; } }\nexport const box = new Box();\n${js(`box.put(${x});\n  return n;`, CALL)}`),
    both('a.py', (x) => py(`box.put(${x})\n    return n`, 'class Box:\n    def __init__(self):\n        self._n = 10\n\n    def put(self, x):\n        self._n = x\n\n\nbox = Box()\n\n\n')),
    both('A.java', (x) => java(`box.put(${x});`, 'public static class Box { private int n = 10; void put(int x) { n = x; } }\n  public static final Box box = new Box();')),
    both('a.rb', (x) => ruby(`$box.put(${x})\n  n`, 'class Box\n  def initialize = @n = 10\n  def put(x) = @n = x\nend\n\n$box = Box.new\n\n')),
    both('a.php', (x) => php(`global $box;\n  $box->put(${x});`, 'class Box {\n  private $n = 10;\n  function put($x) { $this->n = $x; }\n}\n$box = new Box();\n')),
  ].map((files) => ['a field that an object keeps to itself', ...files, /the same but for what its files keep to themselves/]),
  ['a connection that is not a request', ...both('a.go', (x) => go(`text := []byte("${x}")\n\tif c, err := net.Dial("tcp", "mail.example:25"); err == nil {\n\t\tc.Write(text)\n\t}`, 'import "net"\n\n')), /what was to be sent to mail\.example:25/],
];
for (const [name, before, after, says] of HIDDEN) test(`${langOf(after)}: nothing is said to be the same of ${name}`, skipOf(langOf(after)), async () => {
  const r = await check(before, after);
  assert.equal(r.findings.length, 0, r.findings.map((f) => f.message).join('\n'));
  assert.match(r.said, says);
  assert.ok(r.open.length, r.said);
});

// What the code hands to code that is not the project's: [another way to give n back, the library, the file, the code around what changes, what changes from 10 to 99, what is said].
const HANDED = {
  js: ['return [n][0]', { 'node_modules/till/package.json': '{"name":"till","version":"1.0.0"}', 'node_modules/till/index.js': 'let all = [];\nclass Till { fee(n) { all.push(n); } }\nexports.till = new Till();\nexports.log = (n) => { all.push(n); };\nexports.conf = {};\n' }, 'a.js',
    (line) => `const { till, log, conf } = require('till');\nexports.f = (n) => {\n  ${line};\n  return n;\n};\nexports.f(1);\n`,
    [['a call of a method', 'till.fee(n * 10)', 'till.fee(n * 99)', /Till\.fee\(\d+\) before and Till\.fee\(\d+\) now/], ['a call of a function', 'log(10)', 'log(99)', /log\(10\) before and log\(99\) now/], ['a call that is not always one', 'till?.fee(10)', 'till?.fee(99)', /fee\(10\) before and Till\.fee\(99\) now/],
      ['a field', 'till.rate = 10', 'till.rate = 99', /Till\.rate\(10\) before and Till\.rate\(99\) now/], ['a call more', 'log(10)', 'log(10); log(99)', /nothing more before and log\(99\) now/], ['what the language does with it', 'Object.assign(conf, {}); new WeakMap().set(till, 10)', 'Object.assign(conf, {}); new WeakMap().set(till, 99)', /WeakMap\.set\(.*10\) before and WeakMap\.set\(.*99\) now/]]],
  python: ['return [n][0]', { 'site-packages/till.py': 'every = []\n\n\nclass Till:\n    def fee(self, n):\n        every.append(n)\n\n\ndef make():\n    return Till()\n\n\ndef log(n, end=0):\n    every.append(n)\n' }, 'a.py',
    (line) => `from till import Till, log, make\n\n\ndef f(n):\n    till = make()\n    ${line}\n    return n\n\n\nf(1)\n`,
    [['a call of a method', 'till.fee(n * 10)', 'till.fee(n * 99)', /Till\.fee\(\d+\) before and Till\.fee\(\d+\) now/], ['a call of a function', 'log(1, end=10)', 'log(1, end=99)', /log\(1,.*10.*\) before and log\(1,.*99.*\) now/],
      ['a field', 'till.rate = 10', 'till.rate = 99', /Till\.rate\(10\) before and Till\.rate\(99\) now/], ['a field that is counted up', 'till.rate = 1; till.rate += 10', 'till.rate = 1; till.rate += 99', /Till\.rate\(11\) before and Till\.rate\(100\) now/], ['a call more', 'log(10)', 'log(10); log(99)', /nothing more before and log\(99\) now/]]],
  java: ['return n + 0;', () => ({ 'lib/till.jar': jarOf('till/Till.java', 'package till;\npublic class Till {\n  public int rate;\n  public void fee(int n) {}\n  public static void log(int n) {}\n}\n') }), 'A.java',
    (line) => `import till.Till;\n\npublic class A {\n  public static int f(int n) {\n    Till till = new Till();\n    ${line}\n    return n;\n  }\n  static int use() { return f(1); }\n}\n`,
    [['a call of a method', 'till.fee(10);', 'till.fee(99);', /Till\.fee\(10\) before and Till\.fee\(99\) now/], ['a call of a function', 'Till.log(10);', 'Till.log(99);', /Till\.log\(10\) before and Till\.log\(99\) now/], ['a field', 'till.rate = 10;', 'till.rate = 99;', /Till\.rate\(10\) before and Till\.rate\(99\) now/]]],
  php: ['return [$n][0];', { 'composer.json': '{"autoload":{"files":["a.php"]}}', 'vendor/till/till.php': '<?php\nclass Till {\n  public $rate;\n  public function fee($n) {}\n}\nfunction till_log($n) {}\n' }, 'a.php',
    (line) => `<?php\nrequire_once __DIR__ . '/vendor/till/till.php';\nfunction f(int $n): int {\n  $till = new Till;\n  ${line}\n  return $n;\n}\nf(1);\n`,
    [['a call of a method', '$till->fee(10);', '$till->fee(99);', /Till\.fee\(10\) before and Till\.fee\(99\) now/], ['a call of a function', 'till_log(10);', 'till_log(99);', /till_log\(10\) before and till_log\(99\) now/], ['a field', '$till->rate = 10;', '$till->rate = 99;', /Till\.rate\(10\) before and Till\.rate\(99\) now/]]],
  go: ['return n + 0', { 'go.mod': 'module shop\n\ngo 1.18\n\nrequire example.com/till v0.0.0\n\nreplace example.com/till => ./till\n', 'till/go.mod': 'module example.com/till\n\ngo 1.18\n', 'till/till.go': 'package till\n\ntype Till struct{ Rate int }\n\nfunc (t *Till) Fee(n int) {}\n\nfunc Log(n int) {}\n' }, 'a.go',
    (line) => `package shop\n\nimport "example.com/till"\n\nfunc F(n int) int {\n\tt := &till.Till{}\n\tt.Fee(1)\n\t${line}\n\treturn n\n}\n\nvar _ = F(1)\n`,
    [['a call of a method', 't.Fee(10)', 't.Fee(99)', /Till\.Fee\(10\) before and Till\.Fee\(99\) now/], ['a call of a function', 'till.Log(10)', 'till.Log(99)', /till\.Log\(10\) before and till\.Log\(99\) now/], ['a field', 't.Rate = 10', 't.Rate = 99', /Till\.Rate\(10\) before and Till\.Rate\(99\) now/]]],
};
const filesOf = (library) => (typeof library === 'function' ? library() : library);
/** A Java library of one class. */
function jarOf(file, text) {
  const at = mkdtempSync(join(tmpdir(), 'wrkr-ends-test-'));
  try {
    mkdirSync(join(at, dirname(file)), { recursive: true });
    writeFileSync(join(at, file), text);
    execFileSync('javac', ['-d', 'out', file], { cwd: at });
    execFileSync('jar', ['cf', 'it.jar', '-C', 'out', '.'], { cwd: at });
    return readFileSync(join(at, 'it.jar'));
  } finally { rmSync(at, { recursive: true, force: true }); }
}
for (const [lang, [, library, file, around, cases]] of Object.entries(HANDED)) for (const [name, was, is, says] of cases) test(`${lang}: what is handed to code outside the project, and not as before, is no "same" and no finding: ${name}`, skipOf(lang), async () => {
  const r = await check({ ...filesOf(library), [file]: around(was) }, { [file]: around(is) });
  assert.deepEqual(r.findings.map((f) => f.message), []);
  assert.match(r.said, /calls handed something else to code outside the project, and what came of that was not seen/);
  assert.match(r.said, says);
  assert.doesNotMatch(r.said, /left behind was alike/);
});
for (const [lang, [other, library, file, around, [[, was]]]] of Object.entries(HANDED)) test(`${lang}: what is handed to code outside the project as before is as before`, skipOf(lang), async () => {
  const r = await check({ ...filesOf(library), [file]: around(was) }, { [file]: around(was).replace(/return \$?n;?(?=\n)/, () => other) });
  assert.deepEqual(r.findings.map((f) => f.message), []);
  assert.match(r.said, /left behind was alike/);
  assert.doesNotMatch(r.said, /outside the project/);
});

// What a call is kept from here says nothing about the change, nor does anything it does after that: [what was refused, files before, what changes].
const WRITING = /what was to be written outside the temp folder/, PROGRAM = /what comes after a program, which is not started here/, NETWORK = /what comes after a connection to shop\.example/;
const REFUSED = [
  ['a file', WRITING, ...both('a.js', (x) => js(x === '10' ? 'return n;' : "require('node:fs').writeFileSync('/wrkr-nowhere/a.txt', 'x');\n  return n;", CALL))],
  ['a file', WRITING, ...both('a.mjs', (x) => js(x === '10' ? 'return n;' : "fs.writeFileSync('/wrkr-nowhere/a.txt', 'x');\n  return n;", CALL).replace(/^/, "import fs from 'node:fs';\n"))],
  ['a file', WRITING, ...both('a.py', (x) => py(x === '10' ? 'return n' : "os.mkdir('/wrkr-nowhere/a')\n    return n", 'import os\n\n\n'))],
  ['a file', WRITING, ...both('A.java', (x) => java(x === '10' ? 'n += 0;' : 'java.nio.file.Files.writeString(java.nio.file.Path.of("/wrkr-nowhere/a.txt"), "x");'))],
  ['a file', WRITING, ...both('a.rb', (x) => ruby(x === '10' ? 'n' : "File.write('/wrkr-nowhere/a.txt', 'x')\n  n"))],
  ['a file', WRITING, ...both('a.php', (x) => php(x === '10' ? '$n += 0;' : "if (!mkdir('/wrkr-nowhere/a')) throw new Exception('no folder');"))],
  ['a file', WRITING, ...both('a.go', (x) => go(x === '10' ? 'n += 0' : 'if err := os.Mkdir("/wrkr-nowhere/a", 0o755); err != nil {\n\t\tpanic(err)\n\t}', 'import "os"\n\nvar _ = os.Args\n\n'))],
  ['a program', PROGRAM, ...both('a.js', (x) => js(x === '10' ? 'return n;' : "require('node:child_process').execFileSync('git', ['status']);\n  return n;", CALL))],
  ['a program, and the refusal is caught', PROGRAM, ...both('a.js', (x) => js(x === '10' ? 'return n;' : "try { require('node:child_process').execFileSync('git', ['status']); } catch { return 0; }\n  return n;", CALL))],
  ['a program', PROGRAM, ...both('a.py', (x) => py(x === '10' ? 'return n' : "subprocess.run(['git', 'status'])\n    return n", 'import subprocess\n\n\n'))],
  ['a program', PROGRAM, ...both('A.java', (x) => java(x === '10' ? 'n += 0;' : 'new ProcessBuilder("git", "status").start();'))],
  ['a program', PROGRAM, ...both('a.rb', (x) => ruby(x === '10' ? 'n' : "`git status`\n  n"))],
  ['a program', PROGRAM, ...both('a.php', (x) => php(x === '10' ? '$n += 0;' : "if (!shell_exec('git status')) throw new Exception('no git');"))],
  ['a program', PROGRAM, ...both('a.go', (x) => go(x === '10' ? 'n += 0' : 'if err := exec.Command("git", "status").Run(); err != nil {\n\t\tpanic(err)\n\t}', 'import "os/exec"\n\nvar _ = exec.Command\n\n'))],
  ['a program, and then it never ends', PROGRAM, ...both('a.js', (x) => js(x === '10' ? 'return n;' : "try { require('node:child_process').execFileSync('git', ['status']); } catch { for (;;); }\n  return n;", CALL))],
  ['a program, and then it never ends', PROGRAM, ...both('a.py', (x) => py(x === '10' ? 'return n' : "try:\n        subprocess.run(['git', 'status'])\n    except OSError:\n        while n > 0:\n            pass\n    return n", 'import subprocess\n\n\n'))],
  ['a program, and then it never ends', PROGRAM, ...both('A.java', (x) => java(x === '10' ? 'n += 0;' : 'try { new ProcessBuilder("git", "status").start(); } catch (java.io.IOException e) { while (n > 0) Thread.onSpinWait(); }'))],
  ['a program, and then it never ends', PROGRAM, ...both('a.rb', (x) => ruby(x === '10' ? 'n' : 'begin\n    `git status`\n  rescue SystemCallError\n    n += 0 while n > 0\n  end\n  n'))],
  ['a program, and then it never ends', PROGRAM, ...both('a.php', (x) => php(x === '10' ? '$n += 0;' : "if (!shell_exec('git status')) while ($n > 0) $n += 0;"))],
  ['a program, and then it never ends', PROGRAM, ...both('a.go', (x) => go(x === '10' ? 'n += 0' : 'if err := exec.Command("git", "status").Run(); err != nil {\n\t\tfor n > 0 {\n\t\t}\n\t}', 'import "os/exec"\n\nvar _ = exec.Command\n\n'))],
  ['a request of both versions', NETWORK, ...both('a.js', (x) => `export async function f(n) {\n  try { return (await fetch('http://shop.example/a')).status; } catch { return ${x}; }\n}\n${CALL}\n`)],
  ['a program, and it goes on with another way', PROGRAM, ...both('a.php', (x) => php(x === '10' ? '$n += 0;' : "if (!shell_exec('git status')) $n = 0;"))],
  ['a request to an address in numbers', /what comes after a connection to 192\.0\.2\.1/, ...both('a.js', (x) => `exports.f = (n) => new Promise((done) => require('node:http').get('http://192.0.2.1/a').on('error', () => done(${x})));\nexports.use = () => exports.f(1);\n`)],
  ['a request of both versions', NETWORK, ...both('a.py', (x) => py(`try:\n        return urllib.request.urlopen('http://shop.example/a').status\n    except OSError:\n        return ${x}`, 'import urllib.request\n\n\n'))],
  ['a request of both versions', NETWORK, ...both('A.java', (x) => java(`try { new java.net.Socket("shop.example", 80).close(); } catch (java.io.IOException e) { return ${x}; }`))],
  ['a request of both versions', NETWORK, ...both('a.rb', (x) => ruby(`Net::HTTP.get(URI('http://shop.example/a')) rescue ${x}`, "require 'net/http'\n\n"))],
  ['a request of both versions', NETWORK, ...both('a.php', (x) => php(`if (!@file_get_contents('http://shop.example/a')) return ${x};`))],
  ['a request of both versions', NETWORK, ...both('a.go', (x) => go(`if _, err := http.Get("http://shop.example/a"); err != nil {\n\t\treturn ${x}\n\t}`, 'import "net/http"\n\n'))],
];
for (const [name, says, before, after] of REFUSED) test(`${Object.keys(after)[0]}: what a call is kept from here is no finding: ${name}`, skipOf(langOf(after)), async () => {
  const r = await check(before, after);
  assert.equal(r.findings.length, 0, r.findings.map((f) => f.message).join('\n'));
  assert.match(r.said, says);
  assert.ok(r.open.length, r.said);
});

// What a file holds by itself is no doing of the one that begins to use it: [language, files before, what changes].
const USES = [
  ['js', { 'config.js': 'export const config = { rate: 5 };\n', 'a.js': js('return n * 5;') }, { 'a.js': `import { config } from './config.js';\n${js('return n * config.rate;')}` }],
  ['js, late', { 'config.js': 'exports.config = { rate: 5 };\n', 'a.js': 'exports.f = (n) => n * 5;\nexports.f(1);\n' }, { 'a.js': "exports.f = (n) => n * require('./config.js').config.rate;\nexports.f(1);\n" }],
  ['js, json', { 'config.json': '{ "rate": 5 }\n', 'a.js': 'exports.f = (n) => n * 5;\nexports.f(1);\n' }, { 'a.js': "exports.f = (n) => n * require('./config.json').rate;\nexports.f(1);\n" }],
  ['python', { 'config.py': 'rate = {"a": 5}\n', 'a.py': 'def f(n):\n    return n * 5\nf(1)\n' }, { 'a.py': 'def f(n):\n    from config import rate\n    return n * rate["a"]\nf(1)\n' }],
  ['java', { 'Config.java': 'public class Config {\n  public static final int[] RATE = {5};\n}\n', 'A.java': java('n *= 5;') }, { 'A.java': java('n *= Config.RATE[0];') }],
  ['ruby', { 'config.rb': 'module Config\n  RATE = { a: 5 }\nend\n', 'a.rb': ruby('n * 5') }, { 'a.rb': ruby("require_relative 'config'\n  n * Config::RATE[:a]") }],
  ['php', { 'config.php': '<?php\nclass Config {\n  public static $rate = [5];\n}\n', 'a.php': php('$n *= 5;') }, { 'a.php': php("require_once __DIR__ . '/config.php';\n  $n *= Config::$rate[0];") }],
];
for (const [lang, before, after] of USES) test(`${lang}: a file that is used now, and is as it was, is no difference`, skipOf(lang.split(',')[0]), async () => {
  const r = await check(before, after);
  assert.equal(r.findings.length, 0, r.findings.map((f) => f.message).join('\n'));
  assert.match(r.said, /called with \d+ inputs: what they returned/);
});

// A function that gives nothing back shows only what it did. [language, the text of a file around the function, the call of it, a thing nobody sees done, one that a method leaves on its object]
const QUIET = {
  ecma: [{ 'store.js': 'function made() {\n  let state = { rate: 0 };\n  return { put: (n) => { state = { rate: n }; } };\n}\nexport const store = made();\n' }, 'a.js',
    (x) => `import { store } from './store.js';\nexport function rate(n) {\n  store.put(n * ${x});\n}\nexport const use = () => rate(1);\n`,
    (x) => `export class Box {\n  rate = 0;\n  put(n) {\n    this.rate = n * ${x};\n  }\n}\nexport const use = () => new Box().put(1);\n`],
  python: [{}, 'a.py',
    (x) => `import logging\n\n\ndef rate(n):\n    logging.getLogger('a').setLevel(n * ${x})\n\n\nrate(1)\n`,
    (x) => `class Box:\n    def __init__(self):\n        self.rate = 0\n\n    def put(self, n):\n        self.rate = n * ${x}\n\n\nBox().put(1)\n`],
  java: [{ 'src/Use.java': 'public class Use {\n  static void go() { App.rate(2); new App().put(2); }\n}\n' }, 'src/App.java',
    (x) => `import java.util.logging.*;\n\npublic class App {\n  public static void rate(int n) {\n    Logger.getLogger("a").setLevel(n * ${x} > 20 ? Level.INFO : Level.SEVERE);\n  }\n  public void put(int n) { }\n}\n`,
    (x) => `public class App {\n  public int rate = 0;\n  public static void rate(int n) { }\n  public void put(int n) {\n    rate = n * ${x};\n  }\n}\n`],
  php: [{ 'use.php': '<?php\nrequire "a.php";\nrate(1);\n(new Box())->put(1);\n' }, 'a.php',
    (x) => `<?php\nfunction rate(int $n) {\n    ini_set('precision', (string) ($n * ${x}));\n}\nclass Box { public function put(int $n) { } }\n`,
    (x) => `<?php\nfunction rate(int $n) { }\nclass Box {\n    public int $rate = 0;\n    public function put(int $n) {\n        $this->rate = $n * ${x};\n    }\n}\n`],
  go: [{ 'use.go': 'package shop\n\nfunc use() { Rate(1); (&Box{}).Put(1) }\n' }, 'a.go',
    (x) => `package shop\n\nimport "runtime/debug"\n\nfunc Rate(n int) {\n\tdebug.SetGCPercent(n * ${x})\n}\n\ntype Box struct{ Rate int }\n\nfunc (b *Box) Put(n int) {}\n`,
    (x) => `package shop\n\nfunc Rate(n int) {}\n\ntype Box struct{ Rate int }\n\nfunc (b *Box) Put(n int) {\n\tb.Rate = n * ${x}\n}\n`],
};
for (const [lang, [beside, file, unseen, own]] of Object.entries(QUIET)) test(`${lang}: a function that gives nothing back, and does nothing that is seen, was not compared`, skipOf(lang), async () => {
  const r = await check({ ...beside, [file]: unseen(10) }, { [file]: unseen(99) });
  assert.deepEqual(r.findings, []);
  assert.match(r.said, /changed exports? not checked, .*gave nothing back, and nothing .* did was seen/);
  assert.doesNotMatch(r.said, /what they returned/);
  // (What a method leaves on its object is seen.)
  const other = await check({ ...beside, [file]: own(10) }, { [file]: own(99) }), same = await check({ ...beside, [file]: own(10) }, { [file]: own('(9 + 1)') });
  assert.match(other.findings[0]?.message ?? other.said, /rate of its object at \d+ before and leaves it at \d+ now/i);
  assert.deepEqual(same.findings, []);
  assert.match(same.said, /what they returned/);
});

// What a function holds of the one it was made in is a file's own affair, and is seen.
const CLOSED = {
  python: ['a.py', (x) => `def _made():\n    held = {}\n\n    def put(k, v):\n        held[k] = v\n    return put\n\n\nput = _made()\n\n\ndef rate(n):\n    put('rate', n * ${x})\n\n\nrate(1)\n`],
  java: ['App.java', (x) => `import java.util.*;\nimport java.util.function.*;\n\npublic class App {\n  static final BiConsumer<String, Integer> PUT = made();\n  static BiConsumer<String, Integer> made() { Map<String, Integer> held = new HashMap<>(); return (k, v) -> held.put(k, v); }\n  public static void rate(int n) {\n    PUT.accept("rate", n * ${x});\n  }\n  static void go() { rate(2); }\n}\n`],
  php: ['a.php', (x) => `<?php\nfunction counted(int $n) {\n    static $all = 0;\n    $all += $n * ${x};\n}\ncounted(1);\n`],
};
for (const [lang, [file, of]] of Object.entries(CLOSED)) test(`${lang}: what a function holds of the one it was made in is looked at after a call`, skipOf(lang), async () => {
  const r = await check({ [file]: of(10) }, { [file]: of(99) }), same = await check({ [file]: of(10) }, { [file]: of('(9 + 1)') });
  assert.match(r.said, /the same but for what its files keep to themselves/);
  assert.match(same.said, /what they returned/);
});

test('a call that takes longer than it is waited for is open, with both times: how long we wait is no fault of the change', async () => {
  const f = (x) => `export function f(n) {\n  let i = ${x};\n  while (i !== 0) i = i > 0 ? i : 0;\n  return n;\n}\n`, use = 'export const use = () => f(1);\n';
  for (const [end, says] of [[use, /f\(1\): before 0(\.\d+)? s, now longer than (9|10) s, not waited for any longer/], ['f(1);\n', /it was not loaded in \d+ s, and not waited for any longer/]]) {
    const begun = Date.now(), r = await check({ 'a.js': f('0') + end }, { 'a.js': f('1') + end });
    assert.deepEqual(r.findings, []);
    assert.match(r.said, says);
    assert.ok(Date.now() - begun < 400_000, `${Date.now() - begun} ms`);
  }
  // (A sequence of calls has a limit too.)
  const store = (x) => `let n = 0;\nexport function add() { n++; }\nexport function read(k) { let i = ${x}; while (i > 1) i = i; return k; }\nexport const use = [add(), read(1)];\n`;
  const r = await check({ 'a.js': store('0') }, { 'a.js': store('n') });
  assert.deepEqual(r.findings, []);
});

test('ecma: an error of the code with a field `permission` is one of the code, and is compared', async () => {
  const a = (x) => `export function f(n) {\n  return Object.assign(new Error('no'), { code: 'ERR_ACCESS_DENIED', permission: ${x} });\n}\nexport const use = () => f(1);\n`;
  const r = await check({ 'a.js': a("'read'") }, { 'a.js': a("n ? 'admin' : 'read'") });
  assert.doesNotMatch(r.said, /what Node refuses/);
  assert.match(r.findings[0]?.message ?? r.said, /admin/);
});

test('where the way from a changed function to one that can be called is too long, that is said', { skip: unable('python', process.cwd()) ?? false }, async () => {
  const uses = (name, of) => `from ${of} import _${of}\n\n\ndef ${name}(n):\n    return _${of}(n)\n`, others = { 'b.py': uses('_b', 'a'), 'c.py': uses('_c', 'b'), 'd.py': uses('_d', 'c'), 'e.py': uses('f', 'd') }, a = (x) => `def _a(n):\n    return n + ${x}\n`;
  const r = await check({ 'a.py': a('1'), ...others }, { 'a.py': a('2') });
  assert.match(r.said, /what uses it was followed over 3 calls, and no further.*_a/);
});

test('where more classes are made from a changed one than are used, that is said', { skip: unable('java', process.cwd()) ?? false }, async () => {
  const base = (x) => `public abstract class Base {\n  public int rate() {\n    return ${x};\n  }\n}\n`, heirs = Object.fromEntries(['A', 'B', 'C'].map((c) => [`${c}.java`, `public class ${c} extends Base {\n}\n`]));
  const r = await check({ 'Base.java': base('1'), ...heirs }, { 'Base.java': base('2') });
  assert.match(r.said, /used through 2 of the classes made from its own, and there are more.*rate/);
});

test('a changed file that nobody compared is named', async () => {
  const r = await check({ 'rates.json': '{ "a": 1 }\n', 'a.js': js('return n;') }, { 'rates.json': '{ "a": 2 }\n', 'a.js': js('return (n);').replace('return', '// so\n  return') });
  assert.deepEqual(r.open.map(({ what, lines }) => [what, lines]), [['rates.json', ['rates.json:1']]]);
  const alone = await check({ 'rates.json': '{ "a": 1 }\n' }, { 'rates.json': '{ "a": 2 }\n' });
  assert.deepEqual(alone.open.map((x) => x.what), ['rates.json']);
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
  assert.match(chance.said, /alike as far as they were compared: id \(\d+ of \d+ answers hold what is not the same twice on one version\)/);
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
  assert.match(r.said, /alike as far as they were compared: f \(\d+ of \d+ calls did not come to an end/);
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

test('a test of the project that cannot be run is said, as its calls are not known', { skip: unable('python', process.cwd()) ?? false }, async () => {
  const text = (n) => `def price(n):\n    return n * ${n}\n`, tests = (top) => `${top}from pay import price\n\ndef test_price():\n    assert price(3) > 1\n`;
  const said = async (top) => (await check({ 'pytest.ini': '[pytest]\n', 'pay.py': text(2), 'test_pay.py': tests(top) }, { 'pay.py': text(3) })).said;
  assert.match(await said('raise SystemExit\n'), /1 of the project's tests that lead to a file could not be run here, so how they call it is not known \(pay\.py\)/);
  assert.doesNotMatch(await said(''), /could not be run here/);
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

// (In a language with types the inputs come from the guest: one that does not come up gives none.)
for (const [lang, file, text, fine, fails] of [
  ['java', 'A.java', (x, more) => java(`n = ${x};`, more), '', 'static int shop = "none";'],
  ['go', 'a.go', (x, more) => go(`n = ${x}`, '', more), '', 'var shop int = "none"\n\n'],
]) test(`${lang}: a file that does not load is told as that, and not as one with nothing to call it with`, { skip: unable(lang, process.cwd()) ?? false }, async () => {
  const [never, now] = [await check({ [file]: text(1, fails) }, { [file]: text(2, fails) }), await check({ [file]: text(1, fine) }, { [file]: text(2, fails) })];
  assert.match(never.said, /its file could not be loaded outside the app/);
  assert.match(now.findings[0]?.message ?? now.said, /failed to load/);
});

test('a change that nothing here compares has the same parts in its result as any other', async () => {
  const [one, other] = [await check({ 'a.css': 'b {}' }, { 'a.css': 'i {}' }), await check({ 'a.js': js('return 1;') }, { 'a.js': js('return 1 + 0;') })];
  assert.deepEqual(Object.keys(one).sort(), Object.keys(other).sort());
  assert.deepEqual(one.ends.all.map((x) => [x.name, x.end]), [['a.css', 'open']]);
});

test('an answer that changed, and what the call left in the world, are both told', async () => {
  const text = (x) => ({ 'a.js': js(`return globalThis.rate = ${x};`, CALL) });
  assert.match((await check(text(10), text(20))).findings[0]?.message ?? '', /the answer changed, it had 10 before and has 20 now, and it left globalThis\.rate at 10 before and leaves it at 20 now/);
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
  assert.doesNotMatch(said, /alike/);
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
