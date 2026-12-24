// What calling a changed function on both versions must notice: what it asks of the functions it is
// given, and what a first call leaves behind for a second one. Real git repositories, real processes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { changes } from '../git.js';
import { unable } from './guests.js';
import { observeCalls, verifyCalls } from './run-calls.js';

/** The findings of verify's calls for one file changed from `before` to `after`. */
async function changed(before, after, file = 'src/a.js', others = {}) {
  const root = mkdtempSync(join(tmpdir(), 'wrkr-calls-test-'));
  const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'core.autocrlf=false', ...a], { cwd: root, encoding: 'utf8' });
  const put = (text) => { const p = join(root, file); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, text); };
  try {
    git('init', '-q', '-b', 'main');
    writeFileSync(join(root, 'package.json'), '{"name":"a","version":"1.0.0"}');
    for (const [name, text] of Object.entries(others)) writeFileSync(join(root, name), text);
    put(before); git('add', '-A'); git('commit', '-qm', 'before');
    git('switch', '-qc', 'change');
    put(after); git('commit', '-qam', 'after');
    const r = await verifyCalls({ root, change: changes(root, 'main'), log: process.env.WRKR_DEBUG ? console.error : undefined });
    if (process.env.WRKR_DEBUG) console.error(r.notes, r.findings.map((f) => f.message));
    return Object.assign(r.findings.map((f) => f.message), { called: /called with \d+ inputs, same answers/.test(r.notes.join('\n')) });
  } finally { rmSync(root, { recursive: true, force: true }); }
}

test('a function it is given is asked once more than before', async () => {
  const [m] = await changed(
    'export async function save(row, store) {\n  await store.write(row.id, row);\n  return row.id;\n}\n',
    'export async function save(row, store) {\n  await store.write(row.id, row);\n  await store.write(row.id, row);\n  return row.id;\n}\n');
  assert.match(m, /it called write\(\) once before and calls it twice now/);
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

test('what was seen, without an AI: which changed functions the calls came to, on which side, and why not', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wrkr-calls-test-'));
  const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'core.autocrlf=false', ...a], { cwd: root, encoding: 'utf8' });
  try {
    git('init', '-q', '-b', 'main');
    writeFileSync(join(root, 'package.json'), '{"name":"a","version":"1.0.0"}');
    const ts = (n) => `interface Row {\n  sum: number;\n}\nconst part = (r: Row): number => {\n  return r.sum * ${n};\n};\nexport function total(rows: Row[]) {\n  return rows.reduce((n, r) => n + part(r), 0);\n}\nexport function register(app: any) {\n  const answer = () => {\n    return ${n};\n  };\n  app.table.answer = answer;\n}\nfunction alone() {\n  return ${n};\n}\n${n === 3 ? 'export const fresh = (x: number) => x + 1;\n' : ''}`;
    const cjs = (n) => `function a(x) {\n  if (x === 'never') {\n    return ${n};\n  }\n  return 0;\n}\nmodule.exports = { a };\n`;
    writeFileSync(join(root, 'a.ts'), ts(2)); writeFileSync(join(root, 'b.js'), cjs(2)); git('add', '-A'); git('commit', '-qm', 'before'); git('switch', '-qc', 'change');
    writeFileSync(join(root, 'a.ts'), ts(3)); writeFileSync(join(root, 'b.js'), cjs(3).replace('return 0;', '// nothing of note\n  return 0;')); writeFileSync(join(root, 'c.js'), "document.title = 'x';\nexports.c = () => 1;\n"); git('add', '-A'); git('commit', '-qm', 'after');
    const { rowsOf, seenOf, sumsOf } = await import('../bench/calls-count.mjs');
    const observed = await observeCalls({ root, change: changes(root, 'main'), fresh: true }), rows = rowsOf(observed), of = (name) => { const { ran, reason, changed_lines_ran: lines, differs } = rows.find((r) => r.name === name); return { ran, reason, lines, differs }; };
    assert.deepEqual(rows.map((r) => r.name).sort(), ['a', 'alone', 'exports.c', 'fresh', 'part', 'register > answer']);
    assert.deepEqual(of('part'), { ran: 'both', reason: null, lines: 'all', differs: true });
    assert.deepEqual(of('a'), { ran: 'both', reason: null, lines: 'all', differs: true });
    assert.deepEqual(of('register > answer'), { ran: 'no', reason: 'called, but no input came to it', lines: 'none', differs: false });
    assert.deepEqual(of('alone'), { ran: 'no', reason: 'no exported function of its file leads to it', lines: 'none', differs: false });
    assert.deepEqual(of('fresh'), { ran: 'after', reason: 'new, runs as it is now', lines: 'all', differs: false });
    assert.deepEqual(of('exports.c'), { ran: 'no', reason: 'its file does not load', lines: 'none', differs: false });
    assert.deepEqual([sumsOf(rows).ran_on_both_sides, sumsOf(rows).ran_on_both_sides_with_changed_lines], [2, { all: 2 }]);
    // Of the calls that take the same way through the changed lines, one, with what came back.
    const seen = seenOf(observed, root), way = (name) => { const s = seen.find((x) => x.name === name); return s.ways.map((w) => [w.call, w.differs, w.before?.value, w.after?.value, w.lines.before, w.lines.after]); };
    assert.deepEqual(way('part'), [['total([{"sum":1}])', true, 2, 3, [5], [5]], ['total([{"sum":0}])', false, 0, 0, [5], [5]]]);
    assert.deepEqual(way('a'), [['a("never")', true, 2, 3, [3], [3]]]);
    assert.deepEqual(way('fresh').map(([call, differs, before, after, , lines]) => [call, differs, before, after, lines]), [['fresh(2)', false, undefined, 3, [19]]]);
    assert.deepEqual(way('alone'), []);
    assert.deepEqual(seen.find((x) => x.name === 'alone').after.never_ran, [17]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

const python = !unable('python', process.cwd());
const py = (before, after) => changed(before, after, 'shop/pay.py');

test('Python: asked once more, and the way that only a value the code compares with takes', { skip: !python }, async () => {
  const [m] = await py(
    'def save(row, store):\n    store.write(row["id"], row)\n    return row["id"]\n',
    'def save(row, store):\n    store.write(row["id"], row)\n    store.write(row["id"], row)\n    return row["id"]\n');
  assert.match(m, /it called write\(\) once before and calls it twice now/);
  const [n] = await py(
    'def fee(order):\n    if order.country == "NZ" and order.total >= 250:\n        return 0\n    return 5\n',
    'def fee(order):\n    if order.country == "NZ" and order.total > 250:\n        return 0\n    return 5\n');
  assert.match(n, /Called fee\(\{"country":"NZ","total":250\}\): the answer changed, it had 0 before and has 5 now/);
});

test('Python: a method, awaited code, a wrong default, and what is left behind', { skip: !python }, async () => {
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

test('Python: the same behaviour written differently gives no difference; clock, chance and the network are held', { skip: !python }, async () => {
  const quiet = (m) => { assert.equal(m.length, 0, m.join('\n')); assert.ok(m.called, 'it was called'); };
  const text = (body) => `import datetime\nimport random\nimport socket\nimport uuid\nimport not_installed_anywhere\n\ndef _helper(xs):\n    return [x for x in xs if x]\n\n${body}`;
  quiet(await py(
    text('def report(rows):\n    out = []\n    for r in rows:\n        if r:\n            out.append(str(r))\n    try:\n        socket.create_connection(("example.com", 80))\n    except OSError:\n        pass\n    return out, datetime.datetime.now(), random.random(), uuid.uuid4(), {1, 2, 3}\n'),
    text('def report(items):\n    made = [str(item) for item in _helper(items)]\n    try:\n        socket.create_connection(("example.com", 80))\n    except OSError:\n        pass\n    return made, datetime.datetime.now(), random.random(), uuid.uuid4(), {3, 2, 1}\n')));
});

test('Python: a private helper behind a public function, some tests that come to only one of two functions', { skip: !python }, async () => {
  const text = (is) => `import re\n\ndef parse(text):\n    tokens = [{'value': t, 'group': None} for t in re.findall(r'\\w+', text)]\n    group(tokens)\n    return tokens\n\ndef group(tokens):\n    create = False\n    for t in tokens:\n        create = create or t['value'].upper() == 'CREATE'\n        if create and t['value']${is} == 'AS':\n            t['group'] = 'select'\n\ndef _key(data_key, name):\n    return ${is ? 'data_key if data_key is not None else name' : 'data_key or name'}\n`;
  const tests = "from shop.pay import parse, _key\n\ndef test_create():\n    assert parse('CREATE TABLE foo AS SELECT 1')[3]['group'] == 'select'\n\ndef test_key():\n    assert _key('bar', 'name') == 'bar'\n";
  const all = (await changed(text('.upper()'), text(''), 'shop/pay.py', { 'test_pay.py': tests })).join('\n');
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

test('Python: what the project\'s own tests make for a function, and nearly that', { skip: !python }, async () => {
  const shop = (is) => `from abc import ABC, abstractmethod\n\nclass Priced(ABC):\n    def __init__(self, lines):\n        self.lines = lines\n\n    @abstractmethod\n    def rate(self): ...\n\n    def total(self, currency):\n        full = sum(line.price for line in self.lines)\n        return full * self.rate() if currency${is} == 'EUR' else full\n\nclass Line:\n    def __init__(self, price):\n        self.price = price\n\nclass Card(Priced):\n    def rate(self):\n        return 2\n`;
  const tests = "import pytest\nfrom shop.pay import Card, Line\n\n@pytest.fixture\ndef card():\n    yield Card([Line(3), Line(4)])\n\n@pytest.mark.parametrize('currency, more', [('USD', 6), ('EUR', 13)])\ndef test_total(card, currency, more):\n    assert card.total(currency) > more\n";
  const all = await changed(shop('.upper()'), shop(''), 'shop/pay.py', { 'test_pay.py': tests });
  assert.match(all.join('\n'), /Called Priced\.total\(\{"lines":\[\{"price":3\},\{"price":4\}\]\}, "eur"\), nearly as test_total calls it \(with "eur" for "EUR"\): the answer changed, it had 14 before and has 7 now/);
});

test('Go: inputs from the types, an interface that is given, a boundary, a method and its state', { skip: !!unable('go', process.cwd()) }, async () => {
  const pay = (retry) => PAY(`func (t *Till) Pay(o *Order) (string, error) {\n\tref, err := t.gate.Charge(o.ID, o.Total)\n\tif err != nil {\n\t\t${retry}\n\t}\n\to.Paid = true\n\treturn ref, nil\n}`);
  const [m] = await go(pay('return "", err'), pay('ref, err = t.gate.Charge(o.ID, o.Total)'));
  assert.match(m, /Pay\(/);
  assert.match(m, /it called Charge\(\) once before and calls it twice now|threw .*Charge failed; |before the change it threw/);
  const fee = (op) => PAY(`func Fee(o Order) int {\n\tif o.Total ${op} 5000 {\n\t\treturn 0\n\t}\n\treturn 5\n}`);
  const [n] = await go(fee('>='), fee('>'));
  assert.match(n, /Called Fee\(\{.*"Total":5000.*\}\): the answer changed, it had 0 before and has 5 now/);
});

test('Go: the same behaviour written differently gives no difference; clock, files and network are held', { skip: !!unable('go', process.cwd()) }, async () => {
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

test('Java: inputs from the types, an interface that is given, a boundary, one of two methods of a name', { skip: !!unable('java', process.cwd()) }, async () => {
  const pay = (retry) => TILL(`public String pay(Order o) {\n    String ref;\n    try { ref = gate.charge(o.getId(), o.getTotal()); } catch (RuntimeException e) { ${retry} }\n    o.setPaid(true);\n    return ref;\n  }`);
  const [m] = await java(pay('return null;'), pay('ref = gate.charge(o.getId(), o.getTotal());'));
  assert.match(m, /Called new Till\(\{"charge":charge\(\) that fails\}\)\.pay\(.*before the change it returned null; with the change it threw RuntimeException: charge failed/);
  const fee = (op) => TILL(`public static long fee(Order o) { return o.getTotal() ${op} 5000 ? 0 : 5; }\n  public static long fee(long total) { return total; }`);
  const [n] = await java(fee('>='), fee('>'));
  assert.match(n, /Called fee\(\{"total":5000\}\): the answer changed, it had 0 before and has 5 now/);
});

test('Java: the same behaviour written differently gives no difference; clock, chance and files are held', { skip: !!unable('java', process.cwd()) }, async () => {
  const text = (join) => TILL(`public static String report(List<String> names) {\n    try { new FileOutputStream("/etc/wrkr-test").close(); } catch (IOException e) { return ${join} + new Date() + System.nanoTime() + UUID.randomUUID() + new Random().nextInt() + Math.random(); }\n    return "written";\n  }`);
  const m = await java(text('String.join(",", names)'), text('names.stream().collect(java.util.stream.Collectors.joining(","))'));
  assert.equal(m.length, 0, m.join('\n'));
  assert.ok(m.called, 'it was called');
});

const rb = (before, after) => changed(before, after, 'lib/till.rb');
const RUBY = (body) => `require 'not_installed_anywhere'\nrequire 'time'\n\nmodule Shop\n  class Till\n    attr_reader :sold\n\n    def initialize(gate)\n      @gate = gate\n      @sold = []\n    end\n\n${body}\n  end\nend\n`;

test('Ruby: a boundary, an object that is given, a block, and a symbol the code compares with', { skip: !!unable('ruby', process.cwd()) }, async () => {
  const pay = (retry) => RUBY(`    def pay(order)\n      ref = @gate.charge(order[:id], order[:total])\n      @sold << ref\n      ref\n    rescue StandardError\n      ${retry}\n    end`);
  const [m] = await rb(pay('nil'), pay('@gate.charge(order[:id], order[:total])'));
  assert.match(m, /charge\(\) that fails.*pay\(.*before the change it returned null; with the change it threw RuntimeError: charge failed/);
  const fee = (op) => RUBY(`    def self.fee(order)\n      return 0 if order[:kind] == :gift && order[:total] ${op} 250\n\n      yield 5\n    end`);
  const [n] = await rb(fee('>='), fee('>'));
  assert.match(n, /Called fee\(\{":kind":":gift",":total":250\}\): before the change it returned 0; with the change/);
});

test('Ruby: the same behaviour written differently gives no difference; clock, chance, files and network are held', { skip: !!unable('ruby', process.cwd()) }, async () => {
  const text = (join) => RUBY(`    def self.report(names)\n      File.write('/etc/wrkr-test', 'x')\n      'written'\n    rescue Errno::EACCES\n      begin\n        TCPSocket.new('example.com', 80)\n      rescue SystemCallError\n        [${join}, Time.now, rand, SecureRandom.uuid]\n      end\n    end`);
  const m = await rb(text('names.map(&:to_s)'), text('names.each_with_object([]) { |n, all| all << n.to_s }'));
  assert.equal(m.length, 0, m.join('\n'));
  assert.ok(m.called, 'it was called');
});

const php = (before, after) => changed(before, after, 'src/Till.php', { 'composer.json': '{"autoload":{"psr-4":{"Shop\\\\":"src/"}}}' });
const PHP = (body) => `<?php\nnamespace Shop;\n\ninterface Gateway { public function charge(string $id, int $cents): string; }\n\nclass Till extends \\Not\\Installed\\Base\n{\n    private array $sold = [];\n\n    public function __construct(private Gateway $gate) {}\n\n${body}\n}\n`;

test('PHP: keys read of an array, a boundary, an interface that is given', { skip: !!unable('php', process.cwd()) }, async () => {
  const pay = (retry) => PHP(`    public function pay(array $order): ?string\n    {\n        try {\n            $ref = $this->gate->charge($order['id'], $order['total']);\n        } catch (\\RuntimeException $e) {\n            ${retry}\n        }\n        return $this->sold[] = $ref;\n    }`);
  const [m] = await php(pay('return null;'), pay("$ref = $this->gate->charge($order['id'], $order['total']);"));
  assert.match(m, /charge\(\) that fails.*pay\(.*before the change it returned null; with the change it threw RuntimeException: charge failed/);
  const fee = (op) => PHP(`    public static function fee(array $order): int\n    {\n        return $order['kind'] === 'gift' && $order['total'] ${op} 250 ? 0 : 5;\n    }`);
  const [n] = await php(fee('>='), fee('>'));
  assert.match(n, /Called fee\(\{.*"total":250.*\}\): the answer changed, it had 0 before and has 5 now/);
});

test('PHP: the same behaviour written differently gives no difference; clock, chance, files and network are held', { skip: !!unable('php', process.cwd()) }, async () => {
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
