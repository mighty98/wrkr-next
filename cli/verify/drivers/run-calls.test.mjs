// What calling a changed function on both versions must notice: what it asks of the functions it is
// given, and what a first call leaves behind for a second one. Real git repositories, real processes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { changes } from '../git.js';
import { forget, runSide, toolsOf, unable } from './guests.js';
import { verifyCalls } from './run-calls.js';

/** The findings of verify's calls for one file changed from `before` to `after`. */
async function changed(before, after, file = 'src/a.js', others = {}) {
  const root = mkdtempSync(join(tmpdir(), 'wrkr-calls-test-'));
  const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'core.autocrlf=false', ...a], { cwd: root, encoding: 'utf8' });
  const put = (text) => { const p = join(root, file); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, text); };
  try {
    git('init', '-q', '-b', 'main');
    writeFileSync(join(root, 'package.json'), '{"name":"a","version":"1.0.0"}');
    for (const [name, text] of Object.entries(others)) { mkdirSync(dirname(join(root, name)), { recursive: true }); writeFileSync(join(root, name), text); }
    put(before); git('add', '-A'); git('commit', '-qm', 'before');
    git('switch', '-qc', 'change');
    put(after); git('commit', '-qam', 'after');
    const r = await verifyCalls({ root, change: changes(root, 'main'), log: process.env.WRKR_DEBUG ? console.error : undefined });
    if (process.env.WRKR_DEBUG) console.error(r.notes, r.findings.map((f) => f.message));
    return Object.assign(r.findings.map((f) => f.message), { said: r.notes.join('\n'), called: /called with \d+ inputs: (?:what they returned|alike)/.test(r.notes.join('\n')) });
  } finally { rmSync(root, { recursive: true, force: true }); }
}

test('java: a class of the project that has the name of one in a library of it is named', { skip: unable('java', process.cwd()) ?? false }, async () => {
  const at = mkdtempSync(join(tmpdir(), 'wrkr-calls-test-'));
  try {
    mkdirSync(join(at, 'shop'));
    writeFileSync(join(at, 'shop/Rate.class'), 'x');
    execFileSync('jar', ['cf', 'rates.jar', 'shop'], { cwd: at });
    const text = (x) => `package shop;\npublic class A {\n  public static int f(int n) { return n * Rate.OF + ${x}; }\n  static int use() { return f(1); }\n}\n`;
    const found = await changed(text('0'), text('(1 - 1)'), 'src/shop/A.java', { 'src/shop/Rate.java': 'package shop;\npublic class Rate { public static final int OF = Integer.parseInt("2"); }\n', 'lib/rates.jar': readFileSync(join(at, 'rates.jar')) });
    assert.equal(found.length, 0);
    assert.match(found.said, /shop\.Rate stands in the project and in its library rates\.jar, and the one of the project was used/);
  } finally { rmSync(at, { recursive: true, force: true }); }
});

test('a function it is given is asked once more than before', async () => {
  const [m] = await changed(
    'export async function save(row, store) {\n  await store.write(row.id, row);\n  return row.id;\n}\n',
    'export async function save(row, store) {\n  await store.write(row.id, row);\n  await store.write(row.id, row);\n  return row.id;\n}\n');
  assert.match(m, /it called write\(\) once before and calls it twice now/);
});

// What a call leaves for later: [what it is, the code, what is said of 10 turned into 99].
const LATER = [
  ['a timer calls back', (x) => `export function save(n, done) {\n  setTimeout(() => done(null, n + ${x}), 5000);\n}\nsave(1);\n`, /it called done\(\)|was given .*10.* before and is given .*99/],
  ['the answer is filled in', (x) => `export function list(n) {\n  const out = [n];\n  Promise.resolve().then(() => out.push(${x}));\n  return out;\n}\nlist(1);\n`, /later, in its answer, .*it had 10 before and has 99 now/],
  ['the clock moves on', (x) => `export async function slow(n) {\n  const from = Date.now();\n  await new Promise((done) => setTimeout(done, ${x}));\n  return n + Date.now() - from;\n}\nslow(1);\n`, /it had 11 before and has 100 now/],
  ['nobody catches it', (x) => `export function go(n) {\n  Promise.reject(new Error('no ${x}'));\n  return n;\n}\ngo(1);\n`, /something it leaves for later failed with Error: no 10 before and with Error: no 99 now/],
];
for (const [name, text, says] of LATER) test(`later: ${name}`, async () => { const found = await changed(text(10), text(99)); assert.equal(found.length, 1); assert.match(found[0], says); });

for (const [lang, file, text] of [
  ['python', 'shop/pay.py', (x) => `import threading\n\ndef late(tell):\n    threading.Timer(0.05, lambda: tell(${x})).start()\n`],
  ['ruby', 'pay.rb', (x) => `def late(tell)\n  Thread.new { sleep 0.01; tell.call(${x}) }\n  nil\nend\n`],
]) test(`later, ${lang}: what is asked of an argument only later is learned too`, { skip: unable(lang, process.cwd()) ?? false }, async () => {
  const found = await changed(text(10), text(99), file);
  assert.equal(found.length, 1, found.said);
  assert.match(found[0], /was given \[10\] before and is given \[99\] now/);
});

test('later: an interval that is not stopped any more, and one that never was', async () => {
  const text = (stop) => `export function watch(n, tell) {\n  let i = 0;\n  const t = setInterval(() => { tell(i); if (++i === 3) { ${stop} } }, 10);\n  return n;\n}\nwatch(1);\n`;
  const [found] = await changed(text('clearInterval(t);'), text(''));
  assert.match(found, /it called .* 3 times before and calls it 20 times now/);
  const same = await changed(text(''), text(';'));
  assert.equal(same.length, 0);
  assert.doesNotMatch(same.said, /was alike on base and head/);
  assert.match(same.said, /\d+ of \d+ calls began something that still went on/);
});

test('chance is not compared and said, and what stands beside it is compared', async () => {
  const quiet = [
    ['export function id(n) {\n  return n + Math.random();\n}\nid(1);\n', 'export function id(n) {\n  Math.random();\n  return n + Math.random();\n}\nid(1);\n'],
    ['export function pick(list) {\n  return list[Math.floor(Math.random() * list.length)];\n}\npick(["a", "b", "c", "d", "e", "f", "g", "h"]);\n', 'export function pick(list) {\n  return [...list].sort(() => Math.random() - 0.5)[0];\n}\npick(["a", "b", "c", "d", "e", "f", "g", "h"]);\n'],
  ];
  for (const [before, after] of quiet) {
    const m = await changed(before, after);
    assert.equal(m.length, 0, m.join('\n'));
    assert.match(m.said, /answers? holds? what is not the same twice on one version/);
  }
  const order = (x, more = '') => `import { randomUUID } from 'node:crypto';\nexport function order(n) {\n${more}  return { id: randomUUID(), price: n * ${x} };\n}\norder(2);\n`;
  const [m] = await changed(order(10), order(99, '  randomUUID();\n'));
  assert.match(m, /at \.price it had 20 before and has 198 now/);
});

// What waits for a time by asking for it gets there, in a call and while the file is loaded.
const BUSY = {
  js: ['a.js', (wait) => `const from = Date.now();\n${wait ? 'while (Date.now() - from < 5);\n' : ''}export function rest(n) {\n${wait ? '  const t = performance.now();\n  while (performance.now() - t < 5);\n' : ''}  return n;\n}\nrest(1);\n`],
  python: ['a.py', (wait) => `import time\nfrom datetime import datetime, timedelta\n\ndef rest(n):\n${wait ? '    t = time.monotonic()\n    while time.monotonic() - t < 0.005: pass\n    end = datetime.now() + timedelta(milliseconds=5)\n    while datetime.now() < end: pass\n' : ''}    return n\n\nrest(1)\n`],
  java: ['A.java', (wait) => `import java.time.*;\npublic class A {\n  public static int rest(int n) {\n${wait ? '    long t = System.nanoTime();\n    while (System.nanoTime() - t < 5_000_000L) ;\n    Clock c = Clock.systemUTC();\n    long m = c.millis();\n    while (c.millis() - m < 5) ;\n    Instant end = Instant.now().plusMillis(5);\n    while (Instant.now().isBefore(end)) ;\n' : ''}    return n;\n  }\n}\n`],
  ruby: ['a.rb', (wait) => `def rest(n)\n${wait ? '  t = Process.clock_gettime(Process::CLOCK_MONOTONIC)\n  nil while Process.clock_gettime(Process::CLOCK_MONOTONIC) - t < 0.005\n  from = Time.now\n  nil while Time.now - from < 0.005\n' : ''}  n\nend\n`],
  php: ['a.php', (wait) => `<?php\nfunction rest(int $n): int {\n${wait ? '  $t = microtime(true);\n  while (microtime(true) - $t < 0.005);\n  $t = hrtime(true);\n  while (hrtime(true) - $t < 5000000);\n' : ''}  return $n;\n}\n`],
  go: ['a.go', (wait) => `package shop\n\n${wait ? 'import "time"\n\n' : ''}func Rest(n int) int {\n${wait ? '\tt := time.Now()\n\tfor time.Since(t) < 5*time.Millisecond {\n\t}\n' : ''}\treturn n\n}\n`],
};
for (const [lang, [file, text]] of Object.entries(BUSY)) test(`${lang}: what waits by asking for the time comes to its end`, { skip: (lang !== 'js' && unable(lang, process.cwd())) ?? false }, async () => {
  const r = await changed(text(false), text(true), file, lang === 'go' ? { 'go.mod': 'module example.com/shop\n\ngo 1.21\n' } : {});
  assert.deepEqual([...r], [], r.said);
  assert.ok(r.called, r.said);
});

test('what hangs on the time, or on how often it is asked for, is no difference', async () => {
  const took = (more) => `export function took(n) {\n  const t = Date.now();\n${more}  return { n, ms: performance.now(), at: t, day: new Date().getDay() };\n}\n`;
  const r = await changed(took(''), took('  for (let i = 0; i < 40; i++) performance.now();\n'));
  assert.deepEqual([...r], [], r.said);
  const [m] = await changed(took(''), took('  n++;\n'));
  assert.match(m, /at \.n it had/);
});

test('Java: an order that nothing fixes is no difference', { skip: unable('java', process.cwd()) ?? false }, async () => {
  const text = (all, set) => `import java.util.*;\nimport java.util.stream.*;\npublic class A {\n  static class Item { final int n; Item(int n) { this.n = n; } }\n  public static List<Integer> many(int n) {\n    List<Integer> out = Collections.synchronizedList(new ArrayList<>());\n    IntStream.${all}.parallel().forEach(out::add);\n    return out;\n  }\n  public static List<Integer> kept(int n) {\n    Set<Item> all = new ${set}<>();\n    for (int i = 0; i < 9; i++) all.add(new Item(${set === 'HashSet' ? '8 - i' : 'i'} + n));\n    List<Integer> out = new ArrayList<>();\n    for (Item x : all) out.add(x.n);\n    return out;\n  }\n}\n`;
  const r = await changed(text('range(0, 90)', 'LinkedHashSet'), text('rangeClosed(0, 89)', 'HashSet'), 'A.java');
  assert.deepEqual([...r], [], r.said);
});

test('Python: the order of a set is chance', { skip: unable('python', process.cwd()) ?? false }, async () => {
  const m = await changed('def words(n):\n    return list({"a", "b", "c", "d", str(n)})\n\n\nwords(1)\n', 'def words(n):\n    return list(set([str(n), "d", "c", "b", "a"]))\n\n\nwords(1)\n', 'a.py');
  assert.equal(m.length, 0, m.join('\n'));
});

test('the name of a function that is given out is not compared', async () => {
  const m = await changed('export function make(n) {\n  return (x) => x + n;\n}\nmake(2);\n', 'export function make(n) {\n  const adder = (x) => x + n;\n  return adder;\n}\nmake(2);\n');
  assert.equal(m.length, 0, m.join('\n'));
  const [other] = await changed('export function make(n) {\n  return function adder(x) { return x + n; };\n}\nmake(2);\n', 'export function make(n) {\n  return n;\n}\nmake(2);\n');
  assert.match(other, /it had a function adder\(\) before/);
});

test('the temp folder and the project are two places', async () => {
  const text = (x) => `import os from 'node:os';\nimport { fileURLToPath } from 'node:url';\nconst here = fileURLToPath(new URL('..', import.meta.url)).slice(0, -1);\nexport function dir(n) {\n  return [n, ${x}];\n}\ndir(1);\n`;
  const [m] = await changed(text('os.tmpdir()'), text('here'));
  assert.match(m, /it had "<the temp folder>" before and has "<root>" now/);
});

test('a file with nothing to call in it is loaded', async () => {
  const [m] = await changed('globalThis.seen = 1;\n', "globalThis.seen = 1;\nimport './gone.js';\n");
  assert.match(m, /failed to load: Cannot find module '\.\/gone\.js'/);
});

test('what called code is kept from is no difference: it is said', async () => {
  // While the file is loaded: the error that ends it, or one that another comes of.
  const f = 'export const f = (n) => n + 1;\n';
  for (const [first, why] of [
    ["import fs from 'node:fs';\nfs.writeFileSync('log.txt', 'x');\n", /could not be loaded outside the app \(.*writing .*log\.txt, which is outside its temp folder/],
    ["import { execSync } from 'node:child_process';\nlet v;\ntry { v = execSync('git --version'); } catch {}\nv.toString();\n", /could not be loaded outside the app/],
  ]) {
    const r = await changed(f, first + f);
    assert.deepEqual([...r], [], r.said);
    assert.match(r.said, why);
  }
  // In a call.
  const text = (more) => `import fs from 'node:fs';\nexport function f(n) {\n  ${more}\n  return n + 1;\n}\n`;
  for (const more of ["fs.writeFileSync('new.txt', 'x'); fs.fsyncSync(fs.openSync('new.txt', 'r+'));", "fs.writeFileSync(new URL('./new.txt', import.meta.url), 'x');"]) {
    const r = await changed(text(''), text(more));
    assert.deepEqual([...r], [], r.said);
    assert.match(r.said, /answers hold what cannot be read \((what Node refuses here|what was to be written outside the temp folder)/);
  }
  // What breaks without that is told as ever.
  const quiet = "import { execSync } from 'node:child_process';\ntry { execSync('git --version'); } catch {}\n";
  assert.match((await changed(quiet + f, `${quiet}null.x;\n${f}`)).join(), /failed to load/);
});

test('Python: a file that is kept from something while it is loaded is no broken one', { skip: unable('python', process.cwd()) ?? false }, async () => {
  const f = 'def f(n):\n    return n + 1\n', g = f.replace('n + 1', '1 + n');
  const r = await changed(f, `import subprocess\nsubprocess.run(['git', '--version'])\n${g}`, 'a.py');
  assert.deepEqual([...r], [], r.said);
  assert.match(r.said, /could not be loaded outside the app/);
  assert.match((await changed(f, `None.x\n${g}`, 'a.py')).join(), /failed to load/);
});

test('it is given something else than before', async () => {
  const [m] = await changed(
    'export function tell(user, send) {\n  send(user.mail, user.name);\n}\n',
    'export function tell(user, send) {\n  send(user.name, user.mail);\n}\n');
  assert.match(m, /call 1 of argument 2\(\) was given .* before and is given .* now/);
});

test('what a refused first try leaves behind shows the second time', async () => {
  const [m] = await changed(
    'export function pay(order, card) {\n  order.busy = !order.busy;\n  const ok = order.busy && card.charge(order.sum);\n  order.busy = false;\n  return ok;\n}\n',
    'export function pay(order, card) {\n  order.busy = !order.busy;\n  const ok = order.busy && card.charge(order.sum);\n  if (ok) order.busy = false;\n  return ok;\n}\n');
  assert.match(m, /it left \.busy of argument 1 at false before and leaves it at true now/);
});

test('an answer that fails is handled as before, or it says so', async () => {
  const [m] = await changed(
    'export async function load(api) {\n  try { return await api.fetchAll(); } catch { return []; }\n}\n',
    'export async function load(api) {\n  return api.fetchAll();\n}\n');
  assert.match(m, /fetchAll\(\) that fails/);
});

test('the same behaviour written differently gives no difference', async () => {
  assert.deepEqual([...await changed(
    'export async function each(list, tell) {\n  for (const x of list) await tell(x.id);\n  return list.length;\n}\n',
    'export async function each(items, notify) {\n  let done = 0;\n  for (const item of items) { await notify(item.id); done++; }\n  return done;\n}\n')], []);
});

test('code that only fails outside the app is not called checked', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wrkr-calls-test-'));
  const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd: root, encoding: 'utf8' });
  try {
    git('init', '-q', '-b', 'main');
    writeFileSync(join(root, 'package.json'), '{"name":"a","version":"1.0.0"}');
    writeFileSync(join(root, 'look.css'), '.a { color: red }');
    const text = (word) => `import './look.css';\nexport function Card(props) {\n  document.title = props.name;\n  return '${word}';\n}\nexport const mode = () => import.meta.env.MODE ?? '${word}';\n`;
    writeFileSync(join(root, 'a.js'), text('one')); git('add', '-A'); git('commit', '-qm', 'before'); git('switch', '-qc', 'change');
    writeFileSync(join(root, 'a.js'), text('two')); git('commit', '-qam', 'after');
    const r = await verifyCalls({ root, change: changes(root, 'main') });
    assert.match(r.notes.join('\n'), /1 changed export not checked, it fails on every input outside the app \(Card: document is not defined\)/);
    assert.match(r.findings.map((f) => f.message).join('\n'), /Called mode\(\): the answer changed, it had "one" before and has "two" now/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a function it hands over is called back', async () => {
  const [m] = await changed(
    "export function listen(bus, box) {\n  bus.on('paid', (order) => { box.last = order.id; });\n}\n",
    "export function listen(bus, box) {\n  bus.on('paid', (order) => { box.last = order.sum; });\n}\n");
  assert.match(m, /the function it gives to on\(\) as argument 2, called with .*\.last/);
});

test('a store shows it after other functions have run', async () => {
  const text = (n) => `const tabs = [{ id: 'a' }];\nlet next = 0;\nexport const all = () => tabs;\nexport function open() { tabs.push({ id: 'tab' + next++ }); }\nexport function close(id) {\n  const i = tabs.findIndex((t) => t.id === id);\n  if (i < 0 || tabs.length === 1) return;\n  tabs.splice(i, ${n});\n}\n`;
  const [m] = await changed(text(1), text(2));
  assert.match(m, /Called all\(\), then open\(\), then close\("a"\)/);
});

const noPython = unable('python', process.cwd()) ?? false;
const py = (before, after) => changed(before, after, 'shop/pay.py');

test('Python: asked once more, and the way that only a value the code compares with takes', { skip: noPython }, async () => {
  const [m] = await py(
    'def save(row, store):\n    store.write(row["id"], row)\n    return row["id"]\n',
    'def save(row, store):\n    store.write(row["id"], row)\n    store.write(row["id"], row)\n    return row["id"]\n');
  assert.match(m, /it called write\(\) once before and calls it twice now/);
  const [n] = await py(
    'def fee(order):\n    if order.country == "NZ" and order.total >= 250:\n        return 0\n    return 5\n',
    'def fee(order):\n    if order.country == "NZ" and order.total > 250:\n        return 0\n    return 5\n');
  assert.match(n, /Called fee\(\{"country":"NZ","total":250\}\): the answer changed, it had 0 before and has 5 now/);
});

test('Python: a method, awaited code, a wrong default, and what is left behind', { skip: noPython }, async () => {
  const basket = (more) => `class Basket:\n    def __init__(self):\n        self.items = []\n\n    def add(self, item):\n        if len(self.items) ${more} 2:\n            raise ValueError('full')\n        self.items.append(item)\n        return len(self.items)\n\n    def clear(self):\n        self.items = []\n`;
  const [m] = await py(basket('>='), basket('>'));
  assert.match(m, /Called add\(.*then add\(.*the last one failed: full before and answered 3 now/);
  const [n] = await py(
    'async def pay(card, amount):\n    try:\n        return await card.charge(amount)\n    except Exception:\n        return None\n',
    'async def pay(card, amount):\n    try:\n        return await card.charge(amount)\n    except Exception:\n        return await card.charge(amount)\n');
  assert.match(n, /Called pay\(\{"charge":charge\(\) that fails\}, 1\): before the change it returned null; with the change it threw Exception: charge failed/);
  const [k] = await py(
    'def tags(new, seen=None):\n    seen = [] if seen is None else seen\n    seen.append(new)\n    return seen\n',
    'def tags(new, seen=[]):\n    seen.append(new)\n    return seen\n');
  assert.match(k, /tags\(/);
});

test('Python: the same behaviour written differently gives no difference; clock, chance and the network are held', { skip: noPython }, async () => {
  const quiet = (m) => { assert.equal(m.length, 0, m.join('\n')); assert.ok(m.called, 'it was called'); };
  const text = (body) => `import datetime\nimport random\nimport socket\nimport uuid\nimport not_installed_anywhere\n\ndef _helper(xs):\n    return [x for x in xs if x]\n\n${body}`;
  quiet(await py(
    text('def report(rows):\n    out = []\n    for r in rows:\n        if r:\n            out.append(str(r))\n    try:\n        socket.create_connection(("example.com", 80))\n    except OSError:\n        pass\n    return out, datetime.datetime.now(), random.random(), uuid.uuid4(), {1, 2, 3}\n'),
    text('def report(items):\n    made = [str(item) for item in _helper(items)]\n    try:\n        socket.create_connection(("example.com", 80))\n    except OSError:\n        pass\n    return made, datetime.datetime.now(), random.random(), uuid.uuid4(), {3, 2, 1}\n')));
});

test('Python: a private helper behind a public function, some tests that come to only one of two functions', { skip: noPython }, async () => {
  const text = (is) => `import re\n\ndef parse(text):\n    tokens = [{'value': t, 'group': None} for t in re.findall(r'\\w+', text)]\n    group(tokens)\n    return tokens\n\ndef group(tokens):\n    create = False\n    for t in tokens:\n        create = create or t['value'].upper() == 'CREATE'\n        if create and t['value']${is} == 'AS':\n            t['group'] = 'select'\n\ndef _key(data_key, name):\n    return ${is ? 'data_key if data_key is not None else name' : 'data_key or name'}\n`;
  const tests = "from shop.pay import parse, _key\n\ndef test_create():\n    assert parse('CREATE TABLE foo AS SELECT 1')[3]['group'] == 'select'\n\ndef test_key():\n    assert _key('bar', 'name') == 'bar'\n";
  const all = (await changed(text('.upper()'), text(''), 'shop/pay.py', { 'pytest.ini': '[pytest]\n', 'test_pay.py': tests })).join('\n');
  assert.match(all, /nearly as test_create calls it \(with "create table foo as select 1" for "CREATE TABLE foo AS SELECT 1"\)/);
  assert.match(all, /Called _key\("", "name"\), nearly as test_key calls it \(with "" for "bar"\): the answer changed, it had "" before and has "name" now/);
});

const go = (before, after) => changed(before, after, 'pay.go', { 'go.mod': 'module example.com/shop\n\ngo 1.21\n' });
const PAY = (body) => `package shop

import (
	"errors"
	"fmt"
	"os"
	"time"
)

type Order struct {
	ID    string
	Total int
	Paid  bool
	Notes []string
}

type Gateway interface {
	Charge(id string, cents int) (string, error)
	Refund(id string) error
}

type Till struct {
	gate Gateway
	sold int
}

func NewTill(gate Gateway) *Till { return &Till{gate: gate} }

${body}

var _ = errors.New
var _ = fmt.Sprint
var _ = os.Getenv
var _ = time.Now
`;

test('Python: what the project\'s own tests make for a function, and nearly that', { skip: noPython }, async () => {
  const shop = (is) => `from abc import ABC, abstractmethod\n\nclass Priced(ABC):\n    def __init__(self, lines):\n        self.lines = lines\n\n    @abstractmethod\n    def rate(self): ...\n\n    def total(self, currency):\n        full = sum(line.price for line in self.lines)\n        return full * self.rate() if currency${is} == 'EUR' else full\n\nclass Line:\n    def __init__(self, price):\n        self.price = price\n\nclass Card(Priced):\n    def rate(self):\n        return 2\n`;
  const tests = "import pytest\nfrom shop.pay import Card, Line\n\n@pytest.fixture\ndef card():\n    yield Card([Line(3), Line(4)])\n\n@pytest.mark.parametrize('currency, more', [('USD', 6), ('EUR', 13)])\ndef test_total(card, currency, more):\n    assert card.total(currency) > more\n";
  const all = await changed(shop('.upper()'), shop(''), 'shop/pay.py', { 'test_pay.py': tests });
  assert.match(all.join('\n'), /Called Priced\.total\(\{"lines":\[\{"price":3\},\{"price":4\}\]\}, "eur"\), nearly as test_total calls it \(with "eur" for "EUR"\): the answer changed, it had 14 before and has 7 now/);
});

test('Go: inputs from the types, an interface that is given, a boundary, a method and its state', { skip: unable('go', process.cwd()) ?? false }, async () => {
  const pay = (retry) => PAY(`func (t *Till) Pay(o *Order) (string, error) {\n\tref, err := t.gate.Charge(o.ID, o.Total)\n\tif err != nil {\n\t\t${retry}\n\t}\n\to.Paid = true\n\treturn ref, nil\n}`);
  const [m] = await go(pay('return "", err'), pay('ref, err = t.gate.Charge(o.ID, o.Total)'));
  assert.match(m, /Pay\(/);
  assert.match(m, /it called Charge\(\) once before and calls it twice now|threw .*Charge failed; |before the change it threw/);
  const fee = (op) => PAY(`func Fee(o Order) int {\n\tif o.Total ${op} 5000 {\n\t\treturn 0\n\t}\n\treturn 5\n}`);
  const [n] = await go(fee('>='), fee('>'));
  assert.match(n, /Called Fee\(\{.*"Total":5000.*\}\): the answer changed, it had 0 before and has 5 now/);
});

test('Go: the same behaviour written differently gives no difference; clock, files and network are held', { skip: unable('go', process.cwd()) ?? false }, async () => {
  const m = await go(
    PAY('func Report(names []string) (string, error) {\n\tout := ""\n\tfor _, n := range names {\n\t\tout += n + ","\n\t}\n\tif err := os.WriteFile("/etc/wrkr-test", []byte(out), 0o644); err != nil {\n\t\treturn out + time.Now().String(), nil\n\t}\n\treturn "", errors.New("written")\n}'),
    PAY('func Report(names []string) (string, error) {\n\tout := ""\n\tfor i := 0; i < len(names); i++ {\n\t\tout = fmt.Sprintf("%s%s,", out, names[i])\n\t}\n\tif err := os.WriteFile("/etc/wrkr-test", []byte(out), 0o644); err != nil {\n\t\treturn out + time.Now().String(), nil\n\t}\n\treturn "", errors.New("written")\n}'));
  assert.equal(m.length, 0, m.join('\n'));
  assert.ok(m.called, 'it was called');
});

const java = (before, after) => changed(before, after, 'src/main/java/shop/Till.java');
const TILL = (body) => `package shop;

import java.io.*;
import java.util.*;

public class Till {
  public interface Gateway { String charge(String id, long cents); }
  public static class Order {
    private final String id;
    private long total;
    private boolean paid;
    public Order(String id, long total) { this.id = id; this.total = total; }
    public String getId() { return id; }
    public long getTotal() { return total; }
    public boolean isPaid() { return paid; }
    public void setPaid(boolean p) { paid = p; }
  }
  private final Gateway gate;
  public Till(Gateway gate) { this.gate = gate; }
  ${body}
}
`;

test('Java: inputs from the types, an interface that is given, a boundary, one of two methods of a name', { skip: unable('java', process.cwd()) ?? false }, async () => {
  const pay = (retry) => TILL(`public String pay(Order o) {\n    String ref;\n    try { ref = gate.charge(o.getId(), o.getTotal()); } catch (RuntimeException e) { ${retry} }\n    o.setPaid(true);\n    return ref;\n  }`);
  const [m] = await java(pay('return null;'), pay('ref = gate.charge(o.getId(), o.getTotal());'));
  assert.match(m, /Called new Till\(\{"charge":charge\(\) that fails\}\)\.pay\(.*before the change it returned null; with the change it threw RuntimeException: charge failed/);
  const fee = (op) => TILL(`public static long fee(Order o) { return o.getTotal() ${op} 5000 ? 0 : 5; }\n  public static long fee(long total) { return total; }`);
  const [n] = await java(fee('>='), fee('>'));
  assert.match(n, /Called fee\(\{"total":5000\}\): the answer changed, it had 0 before and has 5 now/);
});

test('Java: the same behaviour written differently gives no difference; clock, chance and files are held', { skip: unable('java', process.cwd()) ?? false }, async () => {
  const text = (join) => TILL(`public static String report(List<String> names) {\n    try { new FileOutputStream("/etc/wrkr-test").close(); } catch (IOException e) { return ${join} + new Date() + System.nanoTime() + UUID.randomUUID() + new Random().nextInt() + Math.random(); }\n    return "written";\n  }`);
  const m = await java(text('String.join(",", names)'), text('names.stream().collect(java.util.stream.Collectors.joining(","))'));
  assert.equal(m.length, 0, m.join('\n'));
  assert.ok(m.called, 'it was called');
});

test('Java: which of two classes of one name is meant, only the build knows', { skip: unable('java', process.cwd()) ?? false }, async () => {
  const text = (x) => `package shop;\n\npublic class Till {\n  public static int fee(int n) {\n    return Rates.of(n) * ${x};\n  }\n}\n`, rates = (n) => `package shop;\n\npublic class Rates {\n  static int of(int n) { return n * ${n}; }\n}\n`, file = 'shop/src/shop/Till.java', use = { 'shop/src/shop/Use.java': 'package shop;\n\nclass Use {\n  static int two = Till.fee(2);\n}\n' };
  const beside = await changed(text(2), text(3), file, { ...use, 'shop/src/shop/Rates.java': rates(1), 'rates/test/shop/Rates.java': rates(5) });
  assert.match(beside[0], /Called fee\(2\): the answer changed, it had 4 before and has 6 now/);
  const apart = await changed(text(2), text(3), file, { ...use, 'rates/src/shop/Rates.java': rates(1), 'rates/test/shop/Rates.java': rates(5) });
  assert.deepEqual([...apart], []);
  assert.match(apart.said, /shop\.Rates is in this project more than once, and which one is meant is not known/);
  // (A folder that is named as tests are, and is none.)
  const named = await changed(text(2), text(3), file, { ...use, 'test/src/shop/Rates.java': rates(1) });
  assert.match(named[0], /it had 4 before and has 6 now/);
});

test('Java: a class that is kept from something while it is set up is not told as broken', { skip: unable('java', process.cwd()) ?? false }, async () => {
  const text = (up) => TILL(`static String up = up();\n  static String up() { ${up} }\n  public static int twice(int n) { return n * 2; }`);
  const m = await java(text('return "";'), text('try { new java.net.Socket("192.0.2.1", 9).close(); return ""; } catch (IOException e) { throw new IllegalStateException(e); }'));
  assert.deepEqual([...m], []);
  assert.match(m.said, /connection to 192\.0\.2\.1, which is refused here/);
});

test('Python: a package that is installed from a folder of the project is each version\'s own', { skip: unable('python', process.cwd()) ?? false }, async () => {
  const work = mkdtempSync(join(tmpdir(), 'wrkr-calls-test-')), [head, base] = ['head', 'base'].map((d) => join(work, d)), put = (at, text) => { mkdirSync(dirname(at), { recursive: true }); writeFileSync(at, text); };
  try {
    for (const [root, n] of [[base, 2], [head, 3]]) { put(join(root, 'rates/src/rates/__init__.py'), `def rate():\n    return ${n}\n`); put(join(root, 'shop/pay.py'), 'from rates import rate\n\n\ndef pay(n):\n    return n * rate()\n'); }
    execFileSync(toolsOf('python', head), ['-m', 'venv', '--without-pip', join(head, '.venv')], { windowsHide: true });
    forget();   // (the project's Python is another one now)
    // What `pip install -e` leaves: a folder of the project on Python's path, as it is now.
    const lib = execFileSync(toolsOf('python', head), ['-c', 'import sysconfig; print(sysconfig.get_path("purelib"))'], { encoding: 'utf8', windowsHide: true }).trim();
    writeFileSync(join(lib, 'rates.pth'), `${join(head, 'rates', 'src')}\n`);
    const of = async (root) => { const { load, results: [[r]] } = await runSide({ root, home: head, lang: 'python', file: 'shop/pay.py', calls: [{ path: ['pay'], inputs: ['[4]'] }] }); return load ?? r.value; };
    assert.deepEqual([await of(base), await of(head)], [8, 12]);
  } finally { rmSync(work, { recursive: true, force: true }); forget(); }
});

test('Python: an environment that came with the files of the project is not used, and said', { skip: unable('python', process.cwd()) ?? false }, async () => {
  const at = process.platform === 'win32' ? '.venv/Scripts/python.exe' : '.venv/bin/python', text = (n) => `def twice(n):\n    return n * ${n}\n\ntwice(4)\n`;
  const m = await changed(text(2), text(3), 'a.py', { '.venv/pyvenv.cfg': 'home = .\n', [at]: 'this is no Python' });
  assert.equal(m.length, 1, m.said);
  assert.match(m.said, /\.venv came with the project's files, so the Python in it is not started: .* was taken instead/);
  assert.doesNotMatch(m.said, /stand-ins/);
});

const rb = (before, after) => changed(before, after, 'lib/till.rb');
const RUBY = (body) => `require 'not_installed_anywhere'\nrequire 'time'\n\nmodule Shop\n  class Till\n    attr_reader :sold\n\n    def initialize(gate)\n      @gate = gate\n      @sold = []\n    end\n\n${body}\n  end\nend\n`;

test('Ruby: a boundary, an object that is given, a block, and a symbol the code compares with', { skip: unable('ruby', process.cwd()) ?? false }, async () => {
  const pay = (retry) => RUBY(`    def pay(order)\n      ref = @gate.charge(order[:id], order[:total])\n      @sold << ref\n      ref\n    rescue StandardError\n      ${retry}\n    end`);
  const [m] = await rb(pay('nil'), pay('@gate.charge(order[:id], order[:total])'));
  assert.match(m, /charge\(\) that fails.*pay\(.*before the change it returned null; with the change it threw RuntimeError: charge failed/);
  const fee = (op) => RUBY(`    def self.fee(order)\n      return 0 if order[:kind] == :gift && order[:total] ${op} 250\n\n      yield 5\n    end`);
  const [n] = await rb(fee('>='), fee('>'));
  assert.match(n, /Called fee\(\{":kind":":gift",":total":250\}\): before the change it returned 0; with the change/);
});

test('Ruby: the same behaviour written differently gives no difference; clock, chance, files and network are held', { skip: unable('ruby', process.cwd()) ?? false }, async () => {
  const text = (join) => RUBY(`    def self.report(names)\n      File.write('/etc/wrkr-test', 'x')\n      'written'\n    rescue Errno::EACCES\n      begin\n        TCPSocket.new('example.com', 80)\n      rescue SystemCallError\n        [${join}, Time.now, rand, SecureRandom.uuid]\n      end\n    end`);
  const m = await rb(text('names.map(&:to_s)'), text('names.each_with_object([]) { |n, all| all << n.to_s }'));
  assert.equal(m.length, 0, m.join('\n'));
  assert.ok(m.called, 'it was called');
});

const php = (before, after) => changed(before, after, 'src/Till.php', { 'composer.json': '{"autoload":{"psr-4":{"Shop\\\\":"src/"}}}' });
const PHP = (body) => `<?php\nnamespace Shop;\n\ninterface Gateway { public function charge(string $id, int $cents): string; }\n\nclass Till extends \\Not\\Installed\\Base\n{\n    private array $sold = [];\n\n    public function __construct(private Gateway $gate) {}\n\n${body}\n}\n`;

test('PHP: keys read of an array, a boundary, an interface that is given', { skip: unable('php', process.cwd()) ?? false }, async () => {
  const pay = (retry) => PHP(`    public function pay(array $order): ?string\n    {\n        try {\n            $ref = $this->gate->charge($order['id'], $order['total']);\n        } catch (\\RuntimeException $e) {\n            ${retry}\n        }\n        return $this->sold[] = $ref;\n    }`);
  const [m] = await php(pay('return null;'), pay("$ref = $this->gate->charge($order['id'], $order['total']);"));
  assert.match(m, /charge\(\) that fails.*pay\(.*before the change it returned null; with the change it threw RuntimeException: charge failed/);
  const fee = (op) => PHP(`    public static function fee(array $order): int\n    {\n        return $order['kind'] === 'gift' && $order['total'] ${op} 250 ? 0 : 5;\n    }`);
  const [n] = await php(fee('>='), fee('>'));
  assert.match(n, /Called fee\(\{.*"total":250.*\}\): the answer changed, it had 0 before and has 5 now/);
});

test('PHP: the same behaviour written differently gives no difference; clock, chance, files and network are held', { skip: unable('php', process.cwd()) ?? false }, async () => {
  const text = (join) => PHP(`    public static function report(array $names): array\n    {\n        $wrote = file_put_contents('/etc/wrkr-test', 'x');\n        $called = fsockopen('example.com', 80);\n        return [${join}, $wrote, $called, time(), random_int(1, 1000), new \\DateTimeImmutable(), date('Y-m-d H:i')];\n    }`);
  const m = await php(text("implode(',', $names)"), text("array_reduce($names, fn ($a, $n) => $a === null ? (string) $n : $a . ',' . $n) ?? ''"));
  assert.equal(m.length, 0, m.join('\n'));
  assert.ok(m.called, 'it was called');
});

test('a call without inputs that never ends is cut off and said, and takes nothing else with it', async () => {
  const { runSide } = await import('./guests.js');
  const root = mkdtempSync(join(tmpdir(), 'wrkr-endless-'));
  try {
    writeFileSync(join(root, 'a.js'), 'for (;;);');
    // (a sequence of steps has no inputs of its own)
    const r = await runSide({ root, file: 'a.js', calls: [{ path: ['a'], play: {} }], timeoutMs: 60_000, limitMs: 2500 });
    assert.ok(r.load?.message || r.results[0][0]?.timeout, JSON.stringify(r));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a difference only for arguments the declared types forbid is none; one they allow still is', async () => {
  const ts = (before, after) => changed(before, after, 'src/a.ts');
  const quiet = (m) => { assert.equal(m.length, 0, m.join('\n')); assert.ok(m.called, 'it was called'); };
  // nothing where a text is asked for
  quiet(await ts(
    'export function byName(search: string, boards: { name: string }[]) {\n  return boards.filter((b) => b.name.toLowerCase().includes(search.toLowerCase()));\n}\n',
    'export function byName(search: string, boards: { name: string }[]) {\n  const wanted = search.toLowerCase();\n  return boards.filter((b) => b.name.toLowerCase().includes(wanted));\n}\n'));
  // an object without a field it must have, its type written elsewhere
  const share = (none) => `interface Loan { price: number; sum: number }\nexport const share = ({ price, sum }: Loan) => {\n  return ${none} ? 0 : sum / price;\n};\n`;
  quiet(await ts(share('!price'), share('price === 0')));
  // it may be left out, and then the change breaks it
  const [m] = await ts(
    'export function greet(name?: string) {\n  return `Hello ${(name ?? "you").trim()}`;\n}\n',
    'export function greet(name?: string) {\n  return `Hello ${name!.trim()}`;\n}\n');
  assert.match(m, /Called greet\(/);
  const [n] = await ts(share('price > 100'), share('price >= 100'));
  assert.match(n, /Called share\(\{"price":100/);
  // a method, and the object it belongs to
  const box = (is) => `export class Box {\n  constructor(private most: number) {}\n  fits(size: { wide: number }) {\n    return size.wide ${is} this.most;\n  }\n}\n`;
  const [k] = await ts(box('<='), box('<'));
  assert.match(k, /fits\(/);
});

test('a folder called build is code like any other, unless a tool of the project writes there', async () => {
  const was = 'export function steps(n) {\n  return n + 1;\n}\n', now = 'export function steps(n) {\n  return n + 2;\n}\n';
  assert.equal((await changed(was, now, 'build/steps.js')).length, 1);
  assert.equal((await changed(was, now, 'dist/steps.js', { 'package.json': '{"name":"a","version":"1.0.0","devDependencies":{"vite":"8.0.0"}}' })).length, 0);
});
