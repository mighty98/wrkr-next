// Call-diff driver: what a diff reaches, what inputs the repo gives it, and the base-vs-head run end
// to end on a small git repo (no AI: a crash on head is broken, a changed value needs a look).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { loadTypescript, changedLiterals, scanModule, changedEntries, mineCalls, inputsFor, compareRuns, isCallable } from './calls.js';
import { verifyCalls } from './run-calls.js';
import { runSide, unable } from './guests.js';
import { changes } from '../git.js';

const ts = loadTypescript();
const noTs = ts ? false : 'TypeScript is not here';

test('the literals of changed lines', () => {
  const literals = changedLiterals([
    'diff --git a/x.js b/x.js', '--- a/x.js', '+++ b/x.js',
    '@@ -3,2 +3,3 @@ function f(a) {', '-  if (a > 5) return "big";', '+  if (a >= 5) return "large";',
    '@@ -10,0 +12,1 @@', '+  x();', '@@ -20 +21,0 @@', '-  // only a comment 99',
  ].join('\n'));
  assert.deepEqual(new Set(literals), new Set(['big', 5, 'large']));
});

test('which exports a change reaches: CJS object, ES exports, helpers, constants, static methods', { skip: noTs }, () => {
  const src = [
    'const LIMIT = 10;',                                  // 1
    'function helper(x) {',                               // 2
    '  return x * 2;',                                    // 3
    '}',                                                  // 4
    'function parse(s) { return helper(s.length); }',     // 5
    'const clamp = (n) => Math.min(n, LIMIT);',           // 6
    'function unused() { return 1; }',                    // 7
    'class Box { static make(v) { return new Box(v); } constructor(v) { this.v = v; } }', // 8
    'module.exports = { parse, clamp, Box, inline: (a) => a + 1 };', // 9
  ].join('\n');
  const scan = scanModule(ts, src, 'lib.js');
  const paths = (ranges) => changedEntries(scan, ranges).map((e) => e.path.join('.')).sort();
  assert.deepEqual(paths([[3, 3]]), ['parse'], 'a helper change reaches the export calling it');
  assert.deepEqual(paths([[1, 1]]), ['clamp'], 'a constant change reaches the export reading it');
  assert.deepEqual(paths([[7, 7]]), [], 'an unexported function nobody exported calls reaches nothing');
  assert.deepEqual(paths([[9, 9]]), ['inline']);
  assert.deepEqual(paths([[8, 8]]), ['Box', 'Box.make'], 'and what making one does');
  const cls = scanModule(ts, 'class Res {\n  constructor(r) { this.r = r; }\n  get(n) {\n    return this.r[n];\n  }\n  #hidden() { return 1; }\n}\nmodule.exports = Res;', 'res.js');
  assert.deepEqual(changedEntries(cls, [[4, 4]]).map((e) => [e.path.join('.'), e.method]), [['', 'get']], 'an instance method of an exported class');
  const esm = scanModule(ts, 'export function a(x) { return x; }\nexport default function b(y) { return y; }\nconst c = (z) => z;\nexport { c as see };', 'm.ts');
  assert.deepEqual(changedEntries(esm, [[1, 4]]).map((e) => e.path.join('.')).sort(), ['a', 'default', 'see']);
});

test('a changed line belongs to an export however that is written', { skip: noTs }, () => {
  const reaches = (text, ...lines) => { const scan = scanModule(ts, text.join('\n'), 'm.ts'); return lines.map((l) => changedEntries(scan, [[l, l]]).map((e) => [e.path.join('.'), e.method, e.construct && 'new'].filter(Boolean).join(' ')).sort()); };
  assert.deepEqual(reaches(['export class Till {', '  limit = 5;', '  get open() {', '    return 1;', '  }', '  constructor(n) {', '    this.n = n;', '  }', '  pay(n) {', '    return n;', '  }', '  static most = 9;', '}'], 2, 4, 7, 10, 12),
    [['Till new', 'Till pay'], ['Till new', 'Till pay'], ['Till new', 'Till pay'], ['Till pay'], ['Till.most']]);
  assert.deepEqual(reaches(['const slow = (n) => n * 2;', 'export const quick = memo(slow);', 'export const { a, b: [c] } = parts();', 'export const table = {', '  one: 1,', '  get two() { return 2; },', '  three() { return 3; },', '};', 'export enum Kind { A = 1 }'], 1, 2, 3, 5, 6, 7, 9),
    [['quick'], ['quick'], ['a', 'c'], ['table.one'], ['table.two'], ['table.three'], ['Kind']]);
  assert.deepEqual(reaches(['export default {', '  price(n) { return n; },', '  rate: 2,', '};'], 2, 3), [['default.price'], ['default.rate']]);
  assert.deepEqual(reaches(['export default class {', '  pay() { return 1; }', '}'], 2), [['default pay']]);
  assert.deepEqual(reaches(['export default wrap(() => {', '  return 1;', '});'], 2), [['default']]);
  assert.deepEqual(reaches(['function A(n) { this.n = n; }', 'A.prototype.pay = function () {', '  return 1;', '};', 'module.exports = A;'], 1, 3), [['', 'pay'], ['pay']]);
  assert.deepEqual(reaches(['exports.go = wrap(1);', 'module.exports.at = 5;'], 1, 2), [['go'], ['at']]);
  assert.deepEqual(reaches(['export interface A {', '  a: string;', '}', '', '// a word', 'export const f = (', '  a: string,', ') => a;'], 2, 4, 5, 7), [[], [], [], ['f']]);
  const turned = scanModule(ts, 'const n = () => 1, m = () => 2;\nmodule.exports = { n, m };', 'm.js');
  assert.deepEqual(changedEntries(turned, [[2, 2]], { turned: new Set(['["m"]']) }).map((e) => e.path[0]), ['m'], 'a name that stands for something else now');
  const scan = scanModule(ts, "import { a, b } from './x';\nexport const f = () => a();\nexport const g = () => b();\nexport { c as d } from './y';\n", 'm.ts');
  assert.deepEqual([...scan.imports], [['a', 'a of ./x'], ['b', 'b of ./x'], ['export d', 'c of ./y']]);
  assert.deepEqual(changedEntries(scan, [], { other: new Set(['b', 'export d']) }).map((e) => e.path[0]), ['g', 'd'], 'a name of another module that is not the same any more');
});

test('inputs: literal calls the repo makes, names resolved in scope; variations around them', { skip: noTs }, () => {
  const testSrc = [
    "const req = { url: 'http://x/a', method: 'GET', headers: { a: '1' } };",
    "it('works', () => { const n = 3; expect(build(req, n)).toEqual(1); expect(util.build('s', [1, 2], -1, null, undefined)).toBe(2); });",
    'build(someVariable);',
    "build(`id-${'x'}`);",
  ].join('\n');
  const mined = mineCalls(ts, testSrc, 'a.test.js', new Set(['build']));
  assert.deepEqual(mined, [
    [{ url: 'http://x/a', method: 'GET', headers: { a: '1' } }, 3],
    ['s', [1, 2], -1, null, undefined],
    ['id-x'],
  ]);
  const inputs = inputsFor([[{ a: 'x', n: 2 }]], ['y', 7]);
  assert.equal(inputs[0].mined, true);
  assert.ok(inputs.slice(1).every((i) => !i.mined));
  assert.ok(inputs.some((i) => i.args[0]?.a === 'y'), 'a changed line\'s string literal replaces a string');
  assert.ok(inputs.some((i) => i.args[0]?.n === 7), 'and its number a number');
  assert.ok(inputs.some((i) => i.args[0] && !('a' in i.args[0])), 'a property can be missing');
});

test('first difference: the path where two answers part', async () => {
  const { firstDiff, differenceText } = await import('./calls.js');
  assert.deepEqual(firstDiff({ a: 1, r: { h: [1, 2] } }, { a: 1, r: { h: [1, 3] } }), { path: '.r.h[1]', a: 2, b: 3 });
  assert.deepEqual(firstDiff({ a: 1 }, { a: 1, b: null }), { path: '.b', a: { $: 'undefined' }, b: null });
  assert.equal(differenceText({ $: 'Res', v: { size: 2 } }, { $: 'Res', v: { size: 3 } }), 'at .size it had 2 before and has 3 now');
});

test('shapes: merged from both sides, made concrete, one leaf varied at a time', async () => {
  const { mergeShapes, valuesFromShape } = await import('./calls.js');
  const base = { k: { 0: { t: { array: 1 }, e: { k: { tests: { t: { array: 1 }, e: { k: { status: { t: { string: 1 } } } } } } } } } };
  const head = { k: { 0: { t: { array: 1 }, e: { k: { runDuration: { t: { number: 1 } } } } } } };
  const shape = mergeShapes(base, head);
  const values = valuesFromShape(shape, ['pass', 'fail']);
  assert.deepEqual(values[0], [[{ runDuration: 1, tests: [{ status: 'pass' }] }]]);
  assert.ok(values.some((v) => v[0]?.[0]?.tests?.[0]?.status === ''), 'a string leaf empty');
  assert.ok(values.some((v) => v[0]?.[0]?.tests?.length === 2), 'an array of two');
  assert.ok(values.some((v) => Array.isArray(v[0]) && v[0].length === 0), 'an array empty');
  assert.ok(values.some((v) => v[0]?.[0] && !('runDuration' in v[0][0])), 'a field missing');
  // Every text field a value of its own: code reading the url where it meant the path shows.
  const two = { k: { 0: { k: { path: { t: { string: 1 } }, request: { k: { url: {} } }, name: {} } } } };
  const own = valuesFromShape(two, ['pass']);
  assert.equal(own[0][0].path, own[0][0].request.url, 'the first value: the code\'s own literal everywhere');
  assert.ok(own.some((v) => v[0].path === 'path' && v[0].request.url === 'url' && v[0].name === 'name'), JSON.stringify(own.slice(0, 3)));
  // The falsy round (one value, unread fields left out) never clones a left-out marker.
  assert.deepEqual(valuesFromShape({ k: { 0: { t: { array: 1 }, e: {} } } }, ['x'], { max: 1, falsy: true }).length, 1);
  // More places than are varied: that is said.
  const wide = (n) => { const said = []; valuesFromShape({ k: { 0: { k: Object.fromEntries(Array.from({ length: n }, (_, i) => [`f${i}`, { t: { string: 1 } }])) } } }, ['x'], { cut: (all) => said.push(all) }); return said; };
  assert.deepEqual([wide(32), wide(40)], [[], [40]]);
});

test('runner: what a call leaves behind (a file it wrote, an argument it filled in) is part of its answer', { skip: noTs }, async () => {
  const { encode, effectsText } = await import('./calls.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrkr-effects-'));
  try {
    fs.writeFileSync(path.join(root, 'tool.js'), [
      "const fs = require('fs'); const path = require('path');",
      "module.exports = {",
      "  report: (results, out) => { fs.mkdirSync('reports', { recursive: true }); fs.writeFileSync(path.join('reports', out), results.map((r) => `<case class=\"${r.path}\"/> at ${path.resolve(out)}`).join('\\n')); },",
      "  fill: (req) => { req.headers = { ...req.headers, 'x-id': '1' }; },",
      "  pure: (a) => a + 1,",
      "};", ''].join('\n'));
    const job = { root, file: 'tool.js', calls: [
      { path: ['report'], inputs: [encode([[{ path: 'a.bru' }], 'r.xml']), encode([[{ path: 'b.bru' }], 'r.xml'])] },
      { path: ['fill'], inputs: [encode([{ url: 'u', headers: {} }])] },
      { path: ['pure'], inputs: [encode([1])] }] };
    const { results } = await runSide(job);
    const at = (c, i) => results[c][i];
    assert.deepEqual(at(0, 0).effects.files, { 'reports/': 'folder', 'reports/r.xml': '<case class="a.bru"/> at <tmp>' + path.sep + 'r.xml' }, JSON.stringify(results));
    assert.deepEqual(Object.keys(at(0, 1).effects.files), ['reports/', 'reports/r.xml'], 'each input starts from an empty folder');
    assert.deepEqual(at(1, 0).effects, { args: [{ url: 'u', headers: { 'x-id': '1' } }], world: {}, beside: '' });
    assert.deepEqual(at(2, 0).effects, { args: [1], world: {}, beside: '' }, 'nothing changed: the argument as it was given');
    assert.deepEqual((await runSide(job)).results[0][0], at(0, 0), 'the same on every run (the temp folder reads as <tmp>)');
    assert.match(effectsText(at(0, 0).effects, at(0, 1).effects), /reports\/r\.xml it had .*a\.bru.* before and has .*b\.bru.* now/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('compare: only inputs both runs of each side agree on; a crash is hard only on a mined input', () => {
  const inputs = [{ args: [1], mined: true }, { args: [2], mined: false }, { args: [3], mined: true }, { args: [4], mined: true }];
  const v = (x) => ({ ok: true, value: x });
  const err = { ok: false, error: { name: 'TypeError', message: 'x' } };
  const base = [[v(1), v(2), v('t1'), v(4)], [v(1), v(2), v('t2'), v(4)]];
  const head = [[err, err, v('t3'), v(5)], [err, err, v('t3'), v(5)]];
  // Every input ends somewhere: the third one does not give the same twice on base, which says nothing about the change.
  const rows = compareRuns({ inputs, base, head }), differ = (all) => all.filter((r) => r.end === 'differs');
  assert.deepEqual(rows.map((r) => r.end), ['differs', 'differs', 'chance', 'differs']);
  const d = differ(rows);
  assert.deepEqual(d.map((x) => [x.input.args[0], x.kind, x.hard]), [[1, 'throws', true], [2, 'throws', false], [4, 'value', false]]);
  // The same value, but a different file or argument left behind: a difference too, never hard.
  const fx = (f) => ({ ok: true, value: { $: 'undefined' }, ...(f ? { effects: { files: { 'r.xml': f } } } : {}) });
  const e = compareRuns({ inputs: [{ args: [1], mined: true }, { args: [2], mined: true }], base: [[fx('a'), fx('a')], [fx('a'), fx('a')]], head: [[fx('b'), fx('a')], [fx('b'), fx('a')]] });
  assert.deepEqual(differ(e).map((x) => [x.input.args[0], x.kind, x.hard]), [[1, 'effects', false]]);
  assert.ok(isCallable('packages/x/src/a.ts') && isCallable('build/a.js') && !isCallable('src/a.d.ts') && !isCallable('src/a.css'));
});

test('the test case around a call: the whole it()/test() block, or nothing outside one', { skip: noTs }, async () => {
  const { testCaseAround } = await import('./run-calls.js');
  const src = ["describe('pac', () => {", "  const setup = 1;", "  it('resolves', async () => {", "    const r = await getPacResolver({ pacSource: 'x' });", "    expect(await r.resolve('http://a')).toBe('DIRECT');", '  });', '});', ''].join('\n');
  assert.deepEqual(testCaseAround(ts, src, 'pac.spec.ts', 4), [3, 6]);
  assert.equal(testCaseAround(ts, src, 'pac.spec.ts', 2), null);
});

test('runner: Electron main-process code gets real paths and no renderer modules', { skip: noTs }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrkr-electron-'));
  try {
    fs.writeFileSync(path.join(root, 'main.js'), "const { app, ipcRenderer, ipcMain } = require('electron');\nmodule.exports = { where: () => [typeof app.getPath('userData'), typeof ipcRenderer, typeof ipcMain.on] };\n");
    const { results } = await runSide({ root, file: 'main.js', calls: [{ path: ['where'], inputs: ['[]'] }] });
    assert.deepEqual(results[0][0]?.value, ['string', 'undefined', 'function']);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('runner: called code writes, moves or deletes only in its own folder, whatever way it takes', { skip: noTs }, async () => {
  const { encode } = await import('./calls.js');
  const root = fs.mkdtempSync(path.join(os.homedir(), '.wrkr-guard-'));
  try {
    fs.writeFileSync(path.join(root, 'keep.txt'), 'mine');
    fs.writeFileSync(path.join(root, 'tool.js'), [
      "const fs = require('fs'); const path = require('path'); const os = require('os');",
      "module.exports = {",
      "  wipe: (dir) => { fs.rmSync(path.join(dir, 'keep.txt'), { force: true }); return 'gone'; },",
      "  put: (dir) => { fs.writeFileSync(path.join(dir, 'new.txt'), 'x'); return 'written'; },",
      "  later: async (dir) => { await fs.promises.unlink(path.join(dir, 'keep.txt')); return 'gone'; },",
      "  scratch: () => { const f = path.join(os.tmpdir(), 'wrkr-guard-ok.txt'); fs.writeFileSync(f, 'ok'); fs.unlinkSync(f); fs.writeFileSync('here.txt', 'ok'); return 'ok'; },",
      "  report: (dir) => { process.report.writeReport(path.join(dir, 'new.txt')); return 'written'; },",
      "  heap: (dir) => { require('v8').writeHeapSnapshot(path.join(dir, 'new.txt')); return 'written'; },",
      "  inner: (dir) => { process.binding('fs'); return 'there'; },",
      "  database: (dir) => { new (require('node:sqlite').DatabaseSync)(path.join(dir, 'new.txt')).exec('create table a (b)'); return 'written'; },",
      "  thread: (dir) => { new (require('worker_threads').Worker)('', { eval: true }); return 'started'; },",
      "  leave: (dir) => { process.chdir(dir); fs.writeFileSync('new.txt', 'x'); return 'written'; },",
      "  quiet: (dir, n) => { try { fs.writeFileSync(path.join(dir, `new${n}.txt`), 'x'); } catch {} return 'done'; },",
      "  link: () => { try { fs.symlinkSync('a', 'b'); } catch {} return 'done'; },",
      "};", ''].join('\n'));
    const dir = encode([root]), ways = ['wipe', 'put', 'later', 'report', 'heap', 'inner', 'database', 'thread', 'leave'];
    const { results } = await runSide({ root, file: 'tool.js', calls: [...ways.map((n) => ({ path: [n], inputs: [dir] })), { path: ['scratch'], inputs: ['[]'] }, { path: ['quiet'], inputs: [encode([root, 1]), encode([root, 2])] }, { path: ['link'], inputs: ['[]'] }] }), [scratch, quiet, link] = results.slice(ways.length);
    ways.forEach((n, i) => assert.equal(results[i][0]?.ok, false, `${n}: ${JSON.stringify(results[i])}`));
    assert.equal(scratch[0]?.value, 'ok', JSON.stringify(scratch));
    // Refused, and the code goes on without a word: what it was to write is compared, and what was no write is said.
    assert.match(JSON.stringify(quiet[0].effects.calls), /<root>.*new1\.txt/);
    assert.match(JSON.stringify(quiet[1].effects.calls), /<root>.*new2\.txt/);
    assert.match(String(link[0].unread), /what Node refuses here/);
    assert.equal(fs.readFileSync(path.join(root, 'keep.txt'), 'utf8'), 'mine');
    assert.deepEqual(fs.readdirSync(root).sort(), ['keep.txt', 'tool.js']);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('runner: a library in machine code is not loaded: a file that needs one is said not to load, and where one is done without, that is said', { skip: noTs }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrkr-native-'));
  try {
    fs.writeFileSync(path.join(root, 'fast.node'), 'machine code');
    fs.writeFileSync(path.join(root, 'needs.js'), "const fast = require('./fast.node');\nmodule.exports.f = () => fast.f();\n");
    fs.writeFileSync(path.join(root, 'without.js'), "let fast = null;\ntry { fast = require('./fast.node'); } catch {}\nmodule.exports.f = () => (fast ? fast.f() : 1);\n");
    const of = (file) => runSide({ root, file, calls: [{ path: ['f'], inputs: ['[]'] }] });
    assert.match((await of('needs.js')).load?.message ?? '', /native addon/);
    const { results: [[r]] } = await of('without.js');
    assert.equal(r.value, 1);
    assert.match(String(r.unread), /fast\.node, a library in machine code, which is not loaded here/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('runner: called code gets nothing started and sends nothing out, and what it asked for is part of its answer', { skip: noTs }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrkr-start-'));
  try {
    fs.writeFileSync(path.join(root, 'child.js'), "require('fs').writeFileSync(process.argv[2] ?? require('worker_threads').workerData, 'x');\n");
    fs.writeFileSync(path.join(root, 'tool.js'), [
      "const cp = require('node:child_process'), { Worker } = require('worker_threads'), dgram = require('dgram'), net = require('net'), dns = require('dns');",
      "const at = (n) => require('path').join(__dirname, n), node = process.execPath, over = (c) => new Promise((ok, no) => { c.on('error', no); c.on('exit', ok); });",
      'const line = (n) => `"${node}" "${at(\'child.js\')}" "${at(n)}"`;',
      'const ways = {',
      "  execFileSync: (n) => cp.execFileSync(node, [at('child.js'), at(n)]),",
      "  spawnSync: (n) => { const r = cp.spawnSync(node, [at('child.js'), at(n)]); if (r.error) throw r.error; },",
      '  execSync: (n) => cp.execSync(line(n)),',
      "  spawn: (n) => over(cp.spawn(node, [at('child.js'), at(n)])),",
      '  exec: (n) => new Promise((ok, no) => cp.exec(line(n), (e) => (e ? no(e) : ok()))),',
      "  fork: (n) => over(cp.fork(at('child.js'), [at(n)])),",
      "  worker: (n) => over(new Worker(at('child.js'), { workerData: at(n), argv: [] })),",
      "  send: (n) => new Promise((ok, no) => { const s = dgram.createSocket('udp4'); s.send(n, 9, '192.0.2.1', (e) => { s.close(); e ? no(e) : ok(); }); }),",
      "  connect: (n) => over(net.connect({ host: '192.0.2.1', port: Number(n.at(-1)) })),",
      '  lookup: (n) => new Promise((ok, no) => dns.lookup(`${n}.invalid`, (e) => (e ? no(e) : ok()))),',
      '};',
      'module.exports.go = (way, n) => ways[way](way + n);', ''].join('\n'));
    const ways = ['execFileSync', 'spawnSync', 'execSync', 'spawn', 'exec', 'fork', 'worker', 'send', 'connect', 'lookup'];
    const { results: [all] } = await runSide({ root, file: 'tool.js', calls: [{ path: ['go'], inputs: ways.flatMap((w) => [1, 2].map((n) => JSON.stringify([w, n]))) }] });
    assert.deepEqual(fs.readdirSync(root).sort(), ['child.js', 'tool.js'], 'nothing it started did anything');
    ways.forEach((w, i) => {
      const [one, two] = all.slice(2 * i, 2 * i + 2), asked = (r) => JSON.stringify(r?.effects?.calls ?? null);
      assert.ok(one?.error, `${w}: ${JSON.stringify(one)}`);
      assert.notEqual(asked(one), 'null', `${w}: ${JSON.stringify(one)}`);
      assert.notEqual(asked(one), asked(two), `${w} asked for something else: ${asked(one)}`);
    });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a guest that stops before it loaded anything says with what it ended, and what it complained of', { skip: unable('python', process.cwd()) ?? false }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrkr-calls-stopped-'));
  try {
    fs.writeFileSync(path.join(root, 'a.py'), 'def f():\n    return 1\n');
    // (Python takes no such seed.)
    const { load } = await runSide({ root, lang: 'python', file: 'a.py', calls: [{ path: ['f'], inputs: ['[]'] }], seed: 'none' });
    assert.match(load.message, /ended with 1 before it loaded anything: .*PYTHONHASHSEED/s);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a call that never ends is ended when its time is over, and the next one is answered', { skip: unable('python', process.cwd()) ?? false }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrkr-calls-endless-'));
  try {
    fs.writeFileSync(path.join(root, 'a.py'), 'import threading\n\n\ndef f(n):\n    while n:\n        pass\n    return 1\n\n\ndef g(n):\n    threading.Thread(target=f, args=[1]).start()\n    return 2\n');
    const { results } = await runSide({ root, lang: 'python', file: 'a.py', timeoutMs: 1000, calls: [{ path: ['f'], inputs: ['[1]', '[0]'] }, { path: ['g'], inputs: ['[1]'] }, { path: ['f'], inputs: ['[0]'] }] });
    assert.deepEqual([results[0][0].timeout, results[0][1].value, results[1][0].value, results[2][0].value], [1, 1, 2, 1], JSON.stringify(results));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('end to end: a crash on head is broken, a changed value needs a look, an unchanged export is quiet', { skip: noTs, timeout: 120_000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrkr-calls-e2e-'));
  const sh = (...a) => execFileSync('git', a, { cwd: root, stdio: 'pipe' });
  const write = (p, s) => { fs.mkdirSync(path.dirname(path.join(root, p)), { recursive: true }); fs.writeFileSync(path.join(root, p), s); };
  write('package.json', '{"name":"shop","version":"1.0.0"}');
  write('src/price.js', [
    'function format(cents) { return "$" + (cents / 100).toFixed(2); }',
    'function total(items) { return items.reduce((s, i) => s + i.price * i.qty, 0); }',
    'function label(name) { return String(name).trim(); }',
    'module.exports = { format, total, label };', ''].join('\n'));
  write('src/res.js', 'class Res {\n  constructor(r) { this.h = r.headers; }\n  header(n) { return this.h[n.toLowerCase()]; }\n  has(n) { return n in this.h; }\n}\nmodule.exports = Res;\n');
  write('src/summary.js', 'function passed(results) {\n  return results.reduce((n, r) => n + r.tests.filter((t) => t.status === "pass").length, 0);\n}\nmodule.exports = { passed };\n');
  write('src/wire.js', 'const built = require("./built-bundle");\nfunction ok(x) { return x + 1; }\nmodule.exports = { ok };\n');
  write('test/res.test.js', "const Res = require('../src/res');\nconst r = new Res({ headers: { 'content-type': 'json' } });\nexpect(r.header('content-type')).toBe('json');\n");
  write('test/price.test.js', [
    "const { format, total, label } = require('../src/price');",
    "test('format', () => { expect(format(1250)).toMatch(/12/); });",
    "test('total', () => { expect(total([{ price: 1250, qty: 2 }])).toBeGreaterThan(0); });",
    "test('label', () => { expect(label(' Tea ')).toBe('Tea'); });", ''].join('\n'));
  sh('init', '-q', '-b', 'main'); sh('config', 'user.email', 't@t'); sh('config', 'user.name', 't');
  sh('add', '.'); sh('commit', '-qm', 'base');
  sh('checkout', '-qb', 'change');
  write('src/price.js', [
    'function format(cents) { return "$" + Math.round(cents / 100).toFixed(2); }',
    'function total(items) { return items.reduce((s, i) => s + i.cost.amount * i.qty, 0); }',
    'function label(name) { return String(name).trim(); }',
    'module.exports = { format, total, label };', ''].join('\n'));
  write('src/res.js', 'class Res {\n  constructor(r) { this.h = r.headers; }\n  header(n) { return this.h[n]; }\n  has(n) { return n.toLowerCase() in this.h; }\n}\nmodule.exports = Res;\n');
  write('src/summary.js', 'function passed(results) {\n  return results.reduce((n, r) => n + r.tests.filter((t) => t.status === "passed").length, 0);\n}\nmodule.exports = { passed };\n');
  // A build output missing on both sides is stood in; a module only the head asks for, and that is not there, breaks it.
  write('src/wire.js', 'const built = require("./built-bundle");\nconst gone = require("./renamed-away");\nfunction ok(x) { return x + 1; }\nmodule.exports = { ok };\n');
  sh('commit', '-qam', 'Update src/price.js');
  try {
    const change = changes(root, 'main');
    const r = await verifyCalls({ root, change });
    const by = Object.fromEntries(r.findings.map((f) => [f.title, f]));
    assert.equal(by['Broken: total()']?.severity, 'high', JSON.stringify(r, null, 1));
    assert.match(by['Broken: total()'].message, /threw TypeError/);
    assert.equal(by['Changed, needs a look: format()']?.severity, 'medium');
    assert.match(by['Changed, needs a look: format()'].message, /it had "\$12\.50" before and has "\$13\.00" now/);
    assert.ok(!r.findings.some((f) => /label/.test(f.title)), 'label did not change');
    // With an AI: its probes run like the repo's own calls, and its judge decides.
    const probe = { name: 'format odd cents', file: 'src/price.js', why: 'rounding', code: "return load('src/price.js').format(999);" };
    let judged = null;
    const ai = await verifyCalls({ root, change, provider: {}, writeProbe: async () => [probe], judge: async (p, { differences }) => { judged = differences; return Object.fromEntries(differences.map((d) => [d.id, { verdict: /format odd cents/.test(d.name) ? 'broken' : 'intended', why: 'Cents are lost.' }])); } });
    const p = ai.findings.find((f) => f.title === 'Broken: format odd cents');
    assert.equal(p?.severity, 'high', JSON.stringify(ai.findings, null, 1));
    assert.match(p.message, /Cents are lost\. Called the probe "format odd cents": the answer changed, it had "\$9\.99" before and has "\$10\.00" now/);
    assert.equal(p.evidence.probe, probe.code);
    assert.ok(judged.some((d) => d.stepsText.includes("format(999)")), 'the judge sees the probe code');
    assert.equal(ai.findings.length, 1, 'differences judged intended are not findings');
    assert.equal(by['Broken: src/wire.js']?.severity, 'high', JSON.stringify(r.findings.map((f) => f.title)));
    assert.match(by['Broken: src/wire.js'].message, /renamed-away/);
    // Nobody calls passed() with literals: its inputs come from what it reads (an array of results with tests with a status).
    const passed = r.findings.find((f) => f.title === 'Changed, needs a look: passed()');
    assert.ok(passed, JSON.stringify(r.findings.map((f) => f.title)));
    assert.match(passed.message, /passed\(\[\{"tests":\[\{"status":"pass(ed)?"\}\]\}\]\)/);
    const header = r.findings.find((f) => f.title === 'Changed, needs a look: Res.header()');
    assert.ok(header, 'a method that stopped matching other cases');
    assert.match(header.message, /new Res\(\{"headers":\{"content-type":"json"\}\}\)\.header\("(CONTENT-TYPE|Content-Type)"\)/);
    // Two methods of one class changed: each is called.
    assert.ok(r.findings.some((f) => f.title === 'Changed, needs a look: Res.has()'), JSON.stringify(r.findings.map((f) => f.title)));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
