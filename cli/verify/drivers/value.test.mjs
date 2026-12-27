// What a call gave back is compared whole, whatever its size or shape, and what cannot be read is said. Each case is a
// function that gives one of two answers; real guests write them down.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { compareRuns, differenceText } from './calls.js';
import { runSide, unable } from './guests.js';
import { told } from './value.js';

/** The two answers of each case: { name: [answer, answer] }, from one guest. */
async function answersOf({ file, text, names, others = {}, path }) {
  const root = mkdtempSync(join(tmpdir(), 'wrkr-value-test-'));
  try {
    for (const [name, body] of Object.entries({ [file]: text, ...others })) { mkdirSync(dirname(join(root, name)), { recursive: true }); writeFileSync(join(root, name), body); }
    const inputs = names.flatMap((n) => [0, 1].map((i) => JSON.stringify([n, i])));
    const lang = { js: 'ecma', ts: 'ecma', py: 'python', java: 'java', go: 'go', rb: 'ruby', php: 'php' }[file.split('.').pop()];
    const r = await runSide({ root, lang, file, calls: [{ path, inputs }] });
    assert.equal(r.load, null, JSON.stringify(r.load));
    // (What it was asked with differs, as it says which answer to give.)
    for (const [i, input] of inputs.entries()) {
      const one = r.results[0][i];
      assert.ok(one?.effects, `${input} got ${JSON.stringify(one)?.slice(0, 300) ?? 'no answer'}`);
      for (const x of [one, one.again]) if (x) delete x.effects.args;
    }
    return Object.fromEntries(names.map((n, i) => [n, r.results[0].slice(2 * i, 2 * i + 2)]));
  } finally { rmSync(root, { recursive: true, force: true }); }
}
/** Where one input ends when the two versions gave these answers. */
const end = ([b, h]) => { const input = { args: [], mined: true }; return compareRuns({ inputs: [input], base: [[b], [b]], head: [[h], [h]] })[0]; };
const names = (text) => [...text.matchAll(/^ {2}(\w+):/gm)].map((m) => m[1]);
const apart = (all, list) => { for (const n of list) assert.equal(end(all[n]).end, 'differs', `${n}: ${JSON.stringify(all[n]).slice(0, 600)}`); };
const alike = (all, list) => { for (const n of list) assert.equal(end(all[n]).end, 'same', `${n}: ${JSON.stringify(all[n]).slice(0, 600)}`); };

/** The same but for a private field: said, neither as a difference nor as the same. */
const beside = (all, list) => { for (const n of list) { const r = end(all[n]); assert.equal(`${r.end} ${r.what}`, 'beside their private fields', `${n}: ${JSON.stringify(all[n]).slice(0, 600)}`); } };

const JS_APART = `
  list: (n) => Array.from({ length: 600 }, (_, i) => (n && i === 550 ? 'wrong' : i)),
  map: (n) => new Map(Array.from({ length: 400 }, (_, i) => [i, n && i === 350 ? 'wrong' : i])),
  set: (n) => new Set(Array.from({ length: n ? 400 : 301 }, (_, i) => i)),
  keys: (n) => Object.fromEntries(Array.from({ length: n ? 400 : 301 }, (_, i) => ['k' + String(i).padStart(4, '0'), i])),
  bytes: (n) => { const b = Buffer.alloc(9000); b[8999] = n; return b; },
  text: (n) => 'x'.repeat(30000) + n,
  refusal: (n) => Object.assign(new Error('refused'), { code: n ? 'EPERM' : 'EACCES' }),
  cause: (n) => new Error('refused', { cause: new Error('because ' + n) }),
  deep: (n) => { let v = { end: n }; for (let i = 0; i < 20000; i++) v = { in: v }; return v; },
  round: (n) => { const a = { name: 'a' }, b = { name: 'b' + n, a }; a.b = b; return a; },
  far: (n) => { const all = Array.from({ length: 3000 }, (_, i) => ({ i })); all.forEach((x, i) => { x.next = all[(i + 1) % 3000]; }); all[2900].i = n ? 'wrong' : 2900; return all[0]; },
  url: (n) => new URL('https://example.com/' + n),
  buffer: (n) => new Uint8Array([1, n]).buffer,
  kind: (n) => (n ? new Uint16Array([1, 2]) : new Uint8Array([1, 2])),
  getter: (n) => new (class Till { #sum = n; get sum() { return this.#sum; } })(),
  yields: function* (n) { yield 1; yield n; },
  marked: (n) => (n ? undefined : { $: 'undefined' }),
  match: (n) => 'xab'.slice(n).match(/a/),
  printed: (n) => { console.log('y'.repeat(9000) + n); return null; },
  space: (n) => { console.log(n ? 'a' : 'a  '); return null; },
  colour: (n) => { console.log(n ? '\\u001b[31mred' : '\\u001b[32mred'); return null; },
  file: (n) => { require('fs').writeFileSync('a.txt', 'z'.repeat(7000) + n); return null; },
  binary: (n) => { require('fs').writeFileSync('a.bin', Buffer.from([0, 1, n])); return null; },
  response: (n) => Response.json({ price: n }),
  request: (n) => new Request('http://localhost/x', { method: 'POST', body: String(n) }),
  blob: (n) => ({ file: new Blob(['a' + n]) }),
  stream: (n) => new ReadableStream({ start(c) { c.enqueue(n); c.close(); } }),
  symbol: (n) => ({ [Symbol('price')]: n }),
  unlisted: (n) => Object.defineProperty({}, 'price', { get: () => n, enumerable: false }),
  last: function* (n) { yield 1; return n; },
  sort: (n) => new (n ? class Denied extends Error {} : class NotFound extends Error {})('no'),
  thrown: (n) => { throw Object.assign(new Error('no'), { [Symbol('code')]: n }); },
  zero: (n) => (n ? -0 : 0),
  exit: (n) => { process.exit(n); },
  code: (n) => { process.exitCode = n; return null; },
  own_table: (n) => new (class Cart extends Map { sum = n; })(),
  own_list: (n) => new (n ? class Cart extends Array {} : class Bag extends Array {})(),
  above: (n) => Object.create({ price: n }),
  field: (n) => Object.assign(Buffer.from('a'), { price: n }),
  many: (n) => { for (let i = 0; i < 60; i++) require('fs').writeFileSync('f' + String(i).padStart(2, '0'), i === 55 && n ? 'wrong' : 'right'); return null; },
`;
const JS_ALIKE = `
  shared: (n) => { const x = { a: 1 }; return n ? [x, x] : [x, { a: 1 }]; },
  many_ways: () => { let v = { end: 1 }; for (let i = 0; i < 200; i++) v = [v, v]; return v; },
  trace: (n) => {
    if (n) { const lower = 1; console.error(new Error('no')); } else console.error(new Error('no'));
    return null; },
  here: () => __dirname,
`;
const js = (cases) => `const cases = {${cases}};\nmodule.exports.give = (name, n) => cases[name](n);\n`;

test('JavaScript: a wrong value is seen wherever it stands', async () => {
  const list = names(JS_APART), all = await answersOf({ file: 'a.js', path: ['give'], text: js(JS_APART), names: list });
  assert.ok(list.length > 20);
  // (Two versions that both fail, and not with the same error, have an end of their own.)
  assert.equal(end(all.thrown).end, 'otherwise');
  apart(all, list.filter((n) => n !== 'thrown'));
  // And in words: where, as far as it is shown.
  assert.match(differenceText(all.list[0].value, all.list[1].value), /entr(y|ies) after the first \d+/);
  assert.match(differenceText(all.refusal[0].value, all.refusal[1].value), /EACCES.*EPERM/);
});

test('JavaScript: what is the same reads the same, however it is built or where it runs', async () => {
  const list = names(JS_ALIKE), all = await answersOf({ file: 'a.js', path: ['give'], text: js(JS_ALIKE), names: list });
  alike(all, list);
  assert.equal(all.here[0].value, '<root>');
});

test('JavaScript: what cannot be read is said, and is not called the same', async () => {
  const text = js("\n  fn: () => () => 1,\n  later: () => ({ x: new Promise(() => {}) }),\n  weak: () => new WeakMap(),\n  endless: function* () { for (let i = 0; ; i++) yield i; },\n  plain: () => 1,\n");
  const all = await answersOf({ file: 'a.js', path: ['give'], text, names: ['fn', 'later', 'weak', 'endless', 'plain'] });
  for (const n of ['fn', 'later', 'weak', 'endless']) { const r = end(all[n]); assert.equal(r.end, 'unread', n); assert.ok(r.what.length, n); }
  assert.equal(end(all.plain).end, 'same');
});

test('JavaScript: what the engine or a library keeps to itself is not called the same', async () => {
  const text = js("\n  format: (n) => new Intl.NumberFormat('en', { minimumFractionDigits: n }),\n  hash: (n) => require('crypto').createHash('sha1').update('a' + n),\n  weak: (n) => new WeakRef({ n }),\n  spent: async (n) => { const r = new Response('a' + n); await r.text(); return r; },\n");
  const all = await answersOf({ file: 'a.js', path: ['give'], text, names: ['format', 'hash', 'weak', 'spent'] });
  for (const n of ['format', 'hash', 'weak', 'spent']) assert.equal(end(all[n]).end, 'unread', `${n}: ${JSON.stringify(all[n])}`);
});

test('private fields, and the order of fields, that are not the same are neither a difference nor the same', async () => {
  const text = js("\n  sum: (n) => new (class Money { #cents = n; cents() { return this.#cents; } })(),\n  far: (n) => new (class Till { all = [new (class Money { #cents = { of: [n] }; })()]; })(),\n  order: (n) => (n ? { b: 1, a: 2 } : { a: 2, b: 1 }),\n  steady: () => new (class Money { #cents = { b: 1 }; })(),\n");
  const all = await answersOf({ file: 'a.js', path: ['give'], text, names: ['sum', 'far', 'order', 'steady'] });
  beside(all, ['sum', 'far']);
  assert.deepEqual([end(all.order).end, end(all.order).what], ['beside', ['the order of their fields']]);
  alike(all, ['steady']);
  // Those of a class written in TypeScript or as an ES module too.
  const { m } = await answersOf({ file: 'b.ts', path: ['give'], text: 'class Money { #cents: number; constructor(n: number) { this.#cents = n; } cents() { return this.#cents; } }\nexport const give = (name: string, n: number) => new Money(n);\n', names: ['m'] });
  assert.equal(end(m).end, 'beside');
});

test('a value is told short, and its mark is of the whole', () => {
  const wire = (n) => ({ $all: [Array.from({ length: 5000 }, (_, i) => ({ $n: i + 1 })), ...Array.from({ length: 5000 }, (_, i) => ({ id: i === 4999 ? n : i }))] });
  const [a, b, c] = [told(wire(1)), told(wire(1)), told(wire(2))].map((x) => JSON.stringify(x));
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.ok(a.length < 60_000, `${a.length} letters`);
});

test('JavaScript: an answer larger than a pipe comes to its end, and the ones after it too', async () => {
  const text = js("\n  before: () => 1,\n  large: (n) => 'x'.repeat(3_000_000) + n,\n  after: () => 2,\n");
  const all = await answersOf({ file: 'a.js', path: ['give'], text, names: ['before', 'large', 'after'] });
  apart(all, ['large']);
  alike(all, ['before', 'after']);
  assert.equal(all.after[1].value, 2);
});

test('a large value costs what its size costs', async () => {
  const text = js("\n  large: (n) => Array.from({ length: 100000 }, (_, i) => ({ id: i, name: 'row ' + i, sum: n && i === 99999 ? -1 : i })),\n");
  const before = Date.now(), all = await answersOf({ file: 'a.js', path: ['give'], text, names: ['large'] });
  assert.equal(end(all.large).end, 'differs');
  if (process.env.WRKR_DEBUG) console.error(`${Date.now() - before} ms, kept ${JSON.stringify(all.large).length} letters`);
});

const python = !unable('python', process.cwd());
const PYTHON = `import collections, decimal, functools, pathlib, re, traceback, uuid, sys

class Till:
    def __init__(self, n): self._sum = n
    @property
    def sum(self): return self._sum

class Both:
    def __init__(self, n): self.a, self._b = 1, n

class Slots:
    __slots__ = ('_b',)
    def __init__(self, n): self._b = {'of': Both(n)}

def asked(n):
    class Asked:
        @property
        def _left(self): return n
    return Asked()

class Cart(dict): pass

def cart(n):
    c = Cart(a=1)
    c.total = n
    return c

def last(n):
    yield 1
    return n

class Refused(Exception):
    def __init__(self, code):
        super().__init__('refused')
        self.code = code

def deep(n):
    v = {'end': n}
    for _ in range(5000): v = {'in': v}
    return v

def around(n):
    a = {'name': 'a'}
    a['b'] = {'name': n, 'a': a}
    return a

def yields(n):
    yield 1
    yield n

def file(n):
    with open('a.txt', 'w') as f: f.write('z' * 7000 + str(n))

def binary(n):
    with open('a.bin', 'wb') as f: f.write(bytes([0, 1, n]))

def failing(n):
    try:
        if n:
            raise ValueError('no')
        raise ValueError('no')
    except ValueError:
        traceback.print_exc()

APART = {
    'list': lambda n: ['wrong' if n and i == 550 else i for i in range(600)],
    'table': lambda n: {str(i): 'wrong' if n and i == 350 else i for i in range(400)},
    'set': lambda n: set(range(400 if n else 301)),
    'bytes': lambda n: bytes(8999) + bytes([n]),
    'text': lambda n: 'x' * 30000 + str(n),
    'looks': lambda n: 'look at 0x20' if n else 'look at 0x10',
    'lines': lambda n: '  File "a", line 1\\n' if n else '  File "a", line 2\\n',
    'deep': deep,
    'around': around,
    'property': lambda n: Till(n),
    'code': lambda n: Refused(n),
    'number': lambda n: 2.0 if n else 2,
    'flags': lambda n: re.compile('a', re.I if n else 0),
    'queue': lambda n: collections.deque([1, n]),
    'decimal': lambda n: decimal.Decimal(n),
    'path': lambda n: pathlib.PurePosixPath('a', str(n)),
    'yields': yields,
    'last': last,
    'zero': lambda n: -0.0 if n else 0.0,
    'cart': cart,
    'printed': lambda n: print('y' * 30000 + str(n)),
    'space': lambda n: print('a' if n else 'a  '),
    'file': file,
    'binary': binary,
}
BESIDE = {
    'both': Both,
    'slots': Slots,
    'asked': asked,
}
ALIKE = {
    'shared': lambda n: (lambda x: [x, x] if n else [x, {'a': 1}])({'a': 1}),
    'empty': lambda n: object(),
    'trace': failing,
    'order': lambda n: {3, 2, 1} if n else {1, 2, 3},
}

def give(name, n):
    return {**APART, **BESIDE, **ALIKE}[name](n)
`;
test('Python: a wrong value is seen wherever it stands, and what is the same reads the same', { skip: !python && 'Python is not here' }, async () => {
  const of = (block) => [...PYTHON.split(`${block} = {`)[1].split('\n}')[0].matchAll(/^ {4}'(\w+)':/gm)].map((m) => m[1]);
  const differ = of('APART'), kept = of('BESIDE'), same = of('ALIKE'), all = await answersOf({ file: 'a.py', path: ['give'], text: PYTHON, names: [...differ, ...kept, ...same] });
  assert.ok(differ.length > 15 && same.length > 2 && kept.length === 3);
  apart(all, differ);
  beside(all, kept);
  alike(all, same);
});

test('php: what a step leaves for later is done before the next one', { skip: unable('php', process.cwd()) ?? false }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'wrkr-step-'));
  try {
    writeFileSync(join(root, 'a.php'), `<?php
class Till {
  public int $sum = 0;
  public function add(int $n): int { register_shutdown_function(function () use ($n) { $this->sum += $n; }); return $n; }
  public function drop(): void { register_shutdown_function(function () { throw new RuntimeException('no'); }); }
  public function go(): void { register_shutdown_function([$this, 'go']); }
}
`);
    const step = (name, args = '[]') => ({ step: name, args }), { results } = await runSide({ root, lang: 'php', file: 'a.php', calls: [{ path: ['Till'], fresh: 'instance' }, step('add', '[3]'), step('drop'), step('go')] });
    const [, [add], [drop], [go]] = results;
    assert.match(JSON.stringify(add.step.state), /"sum":3/, JSON.stringify(results));
    assert.equal(drop.step.fails?.[0]?.message, 'no');
    assert.equal(go.step.goesOn, 'timers');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// Code that writes past its guest to where the answers go: a line that looks like an answer.
const LINE = '{"call":0,"input":0,"ok":true,"value":"wrong"}', QUOTED = JSON.stringify(`${LINE}\n`);
const PAST = {
  js: ['a.js', `exports.f = (name, n) => { require('fs').writeSync(1, ${QUOTED}); return n; };\n`, ['f']],
  python: ['a.py', `import os\n\ndef f(name, n):\n    os.write(1, ${QUOTED}.encode())\n    return n\n`, ['f']],
  java: ['A.java', `import java.io.*;\npublic class A {\n  public static int f(String name, int n) throws IOException {\n    new FileOutputStream(FileDescriptor.out).write(${QUOTED}.getBytes());\n    return n;\n  }\n}\n`, ['A', 'f']],
  ruby: ['a.rb', `def f(name, n)\n  IO.for_fd(1, autoclose: false).syswrite(${QUOTED})\n  n\nend\n`, ['f']],
  php: ['a.php', `<?php\nfunction f(string $name, int $n): int { fwrite(STDOUT, ${QUOTED}); return $n; }\n`, ['f']],
  go: ['a.go', `package shop\n\nimport "syscall"\n\nfunc F(name string, n int) int {\n\tsyscall.Write(1, []byte(${QUOTED}))\n\treturn n\n}\n`, ['F']],
};
for (const [lang, [file, text, path]] of Object.entries(PAST)) test(`${lang}: only the guest gives an answer, and one that something came before is not whole`, { skip: (lang !== 'js' && unable(lang, process.cwd())) ?? false }, async () => {
  const { any } = await answersOf({ file, text, names: ['any'], path, others: lang === 'go' ? { 'go.mod': 'module example.com/shop\n\ngo 1.21\n' } : {} });
  assert.deepEqual(any.map((x) => x.value), [0, 1]);
  const r = end([any[0], any[0]]);
  assert.equal(r.end, 'unread', JSON.stringify(any));
  assert.match(r.what.join(), /wrote where the answers go/);
});

const java = !unable('java', process.cwd());
const JAVA_APART = `
      case "list": { List<Object> l = new ArrayList<>(); for (int i = 0; i < 600; i++) l.add(n == 1 && i == 550 ? "wrong" : (Object) i); return l; }
      case "table": { Map<String, Object> m = new HashMap<>(); for (int i = 0; i < 400; i++) m.put("k" + i, n == 1 && i == 350 ? "wrong" : (Object) i); return m; }
      case "text": return "x".repeat(30000) + n;
      case "mail": return n == 1 ? "ann@decade.org" : "ann@facade.org";
      case "keys": return n == 1 ? Map.of(1, "a") : Map.of("1", "a");
      case "code": return new Refused(n);
      case "zero": return n == 1 ? -0.0 : 0.0;
      case "printed": System.out.println("y".repeat(30000) + n); return null;
      case "file": Files.write(Paths.get("a.txt"), ("z".repeat(7000) + n).getBytes()); return null;
      case "binary": Files.write(Paths.get("a.bin"), new byte[] {0, 1, (byte) n}); return null;
      case "deep": { Object v = n; for (int i = 0; i < 5000; i++) v = Collections.singletonList(v); return v; }`;
const JAVA_BESIDE = `
      case "both": return new Both(n);
      case "far": return List.of(new Till(n));`;
const JAVA_ALIKE = `
      case "shared": { List<Integer> x = List.of(1); return n == 1 ? List.of(x, x) : List.of(x, new ArrayList<>(x)); }
      case "object": { if (n == 1) new Object().hashCode(); return "" + new Object(); }
      case "trace": { if (n == 1) { new Exception("no").printStackTrace(); } else new Exception("no").printStackTrace(); return null; }`;
test('Java: a wrong value is seen wherever it stands, and what is the same reads the same', { skip: !java && 'Java is not here' }, async () => {
  const text = `import java.nio.file.*;\nimport java.util.*;\n\npublic class A {\n  public static class Refused extends RuntimeException {\n    private final int code;\n    Refused(int code) { super("refused"); this.code = code; }\n    public int getCode() { return code; }\n  }\n  static class Both { public int a = 1; private int b; Both(int b) { this.b = b; } }\n  static class Till { private Both both; Till(int b) { both = new Both(b); } }\n  public static Object give(String name, int n) throws Exception {\n    switch (name) {${JAVA_APART}${JAVA_BESIDE}${JAVA_ALIKE}\n      default: return null;\n    }\n  }\n}\n`;
  const of = (block) => [...block.matchAll(/case "(\w+)"/g)].map((m) => m[1]), all = await answersOf({ file: 'A.java', path: ['A', 'give'], text, names: [...of(JAVA_APART), ...of(JAVA_BESIDE), ...of(JAVA_ALIKE)] });
  apart(all, of(JAVA_APART));
  beside(all, of(JAVA_BESIDE));
  alike(all, of(JAVA_ALIKE));
});

test('Ruby: a wrong value is seen wherever it stands', { skip: unable('ruby', process.cwd()) ?? false }, async () => {
  const text = "class Both\n  attr_reader :a\n  def initialize(b) = (@a, @b = 1, b)\nend\nclass Till\n  def initialize(b) = @both = Both.new(b)\nend\ndef give(name, n)\n  case name\n  when 'zero' then n == 1 ? -0.0 : 0.0\n  when 'both' then Both.new(n)\n  when 'far' then [Till.new(n)]\n  when 'list' then Array.new(600) { |i| n == 1 && i == 550 ? 'wrong' : i }\n  when 'table' then (0...400).to_h { |i| [\"k#{i}\", n == 1 && i == 350 ? 'wrong' : i] }\n  when 'text' then 'x' * 30_000 + n.to_s\n  when 'looks' then n == 1 ? 0xdeadbeef.to_s(16).prepend('0x') : '0xcafebabe'\n  when 'keys' then n == 1 ? { 1 => 'a' } : { '1' => 'a' }\n  when 'symbol' then n == 1 ? :paid : ':paid'\n  when 'flags' then n == 1 ? /a/i : /a/\n  when 'printed' then puts('y' * 30_000 + n.to_s)\n  when 'file' then File.write('a.txt', 'z' * 7000 + n.to_s) && nil\n  end\nend\n";
  const list = [...text.matchAll(/when '(\w+)'/g)].map((m) => m[1]), kept = ['both', 'far'], all = await answersOf({ file: 'a.rb', path: ['give'], text, names: list });
  apart(all, list.filter((n) => !kept.includes(n)));
  beside(all, kept);
});

test('PHP: a wrong value is seen wherever it stands', { skip: unable('php', process.cwd()) ?? false }, async () => {
  const text = "<?php\nclass Both { public int $a = 1; public function __construct(private int $b) {} }\nclass Till { private Both $both; public function __construct(int $b) { $this->both = new Both($b); } }\nfunction last(int $n) { yield 1; return $n; }\nfunction give(string $name, int $n): mixed {\n  switch ($name) {\n    case 'last': return last($n);\n    case 'zero': return $n ? -0.0 : 0.0;\n    case 'both': return new Both($n);\n    case 'far': return [new Till($n)];\n    case 'list': return array_map(fn ($i) => $n && $i === 550 ? 'wrong' : $i, range(0, 599));\n    case 'text': return str_repeat('x', 30000) . $n;\n    case 'order': return $n ? 'Order #13 (paid)' : 'Order #12 (paid)';\n    case 'keys': return $n ? [2 => 'a', 1 => 'b'] : [1 => 'b', 2 => 'a'];\n    case 'number': return $n ? 2.0 : 2;\n    case 'printed': echo str_repeat('y', 30000) . $n; return null;\n    case 'file': file_put_contents('a.txt', str_repeat('z', 7000) . $n); return null;\n  }\n  return null;\n}\n";
  const list = [...text.matchAll(/case '(\w+)'/g)].map((m) => m[1]), kept = ['both', 'far'], all = await answersOf({ file: 'a.php', path: ['give'], text, names: list });
  apart(all, list.filter((n) => !kept.includes(n)));
  beside(all, kept);
});

test('Go: a wrong value is seen wherever it stands; an address in a text is none', { skip: unable('go', process.cwd()) ?? false }, async () => {
  const differ = '\n\tcase "list":\n\t\tl := make([]int, 600)\n\t\tl[550] = n\n\t\treturn l\n\tcase "text":\n\t\treturn strings.Repeat("x", 30000) + fmt.Sprint(n)\n\tcase "colour":\n\t\treturn []string{"0xff0000", "0x00ff00"}[n]\n\tcase "printed":\n\t\tfmt.Println(strings.Repeat("y", 30000), n)\n\t\treturn nil', kept = '\n\tcase "both":\n\t\treturn Both{1, n}\n\tcase "far":\n\t\treturn []*till{{&Both{1, n}}}', same = '\n\tcase "place":\n\t\tkept = append(kept, make([]byte, 1+n*4096))\n\t\treturn fmt.Sprintf("%p", &struct{ a int }{n})';
  const text = `package a\n\nimport (\n\t"fmt"\n\t"strings"\n)\n\nvar kept [][]byte\n\ntype Both struct {\n\tA int\n\tb int\n}\n\ntype till struct{ both *Both }\n\nfunc Give(name string, n int) interface{} {\n\tswitch name {${differ}${kept}${same}\n\t}\n\treturn nil\n}\n`;
  const of = (block) => [...block.matchAll(/case "(\w+)"/g)].map((m) => m[1]), all = await answersOf({ file: 'a.go', others: { 'go.mod': 'module example.com/a\n\ngo 1.21\n' }, path: ['Give'], text, names: [...of(differ), ...of(kept), ...of(same)] });
  apart(all, of(differ));
  beside(all, of(kept));
  alike(all, of(same));
});

// What a call leaves for later: `timer`, `filled`, `fails` come to something else, `pool` and `stopped` leave nothing that goes
// on, `endless` does.
const LATER = {
  python: ['a.py', `
import asyncio, concurrent.futures, threading, time

def timer(n, out):
    threading.Timer(60, lambda: out.append(time.time() + n)).start()

def filled(n, out):
    threading.Thread(target=lambda: out.append(n)).start()

def fails(n, out):
    async def no():
        raise ValueError(n)
    async def go():
        asyncio.get_running_loop().create_task(no())
    return go()

# (Kept where it is no variable of the file: a list there that grows with each call is a difference between the calls.)
def pool(n, out, pools=[]):
    pools.append(concurrent.futures.ThreadPoolExecutor(2))
    out.append(pools[-1].submit(lambda: 1).result())

def stopped(n, out):
    t = threading.Timer(60, lambda: out.append(1))
    t.start()
    sum(range(200000))
    t.cancel()

def endless(n, out):
    async def beat():
        while True:
            await asyncio.sleep(1)
    async def go():
        asyncio.get_running_loop().create_task(beat())
    return go()

def f(name, n):
    out = []
    later = globals()[name](n, out)
    if later is None:
        return out
    async def both():
        await later
        return out
    return both()
`],
  java: ['A.java', `import java.util.*;
import java.util.concurrent.*;
public class A {
  public static List<Object> f(String name, int n) throws Exception {
    List<Object> out = Collections.synchronizedList(new ArrayList<>());
    if (name.equals("timer")) Executors.newScheduledThreadPool(1).schedule(() -> out.add(n), 30, TimeUnit.MILLISECONDS);
    if (name.equals("filled")) CompletableFuture.runAsync(() -> { try { Thread.sleep(5); } catch (InterruptedException e) { } out.add(n); });
    if (name.equals("fails")) new Thread(() -> { throw new IllegalStateException("no " + n); }).start();
    if (name.equals("pool")) { out.add(Executors.newCachedThreadPool().submit(() -> 1).get()); }
    if (name.equals("stopped")) { Timer t = new Timer(); t.schedule(new TimerTask() { public void run() { out.add(1); } }, 60000); t.cancel(); }
    if (name.equals("endless")) { Timer t = new Timer(); t.schedule(new TimerTask() { public void run() { } }, 10, 10); }
    return out;
  }
}
`],
  ruby: ['a.rb', `
$queues = []
def f(name, n)
  out = []
  case name
  when 'timer' then Thread.new { sleep 60; out << n }
  when 'filled' then Thread.new { out << n }
  when 'fails' then Thread.new { raise ArgumentError, "no #{n}" }
  when 'pool' then out << Thread.new { 1 }.value
  when 'stopped' then (t = Thread.new { Thread.stop; out << 1 }; t.kill; t.join)
  when 'endless' then Thread.new { Queue.new.tap { |q| $queues << q }.pop }
  end
  out
end
`],
  go: ['a.go', `package shop

import "time"

func F(name string, n int) map[string]int {
	out := map[string]int{}
	switch name {
	case "timer":
		time.AfterFunc(30*time.Millisecond, func() { out["n"] = n })
	case "filled":
		go func() { time.Sleep(5 * time.Millisecond); out["n"] = n }()
	case "stopped":
		time.AfterFunc(time.Minute, func() { out["n"] = 1 }).Stop()
	case "endless":
		go func() { select {} }()
	}
	return out
}
`],
  php: ['a.php', `<?php
function f(string $name, int $n): ArrayObject {
  $out = new ArrayObject();
  if ($name === 'timer') register_shutdown_function(function () use ($out, $n) { $out[] = $n; });
  if ($name === 'fails') register_shutdown_function(function () use ($n) { throw new RuntimeException("no $n"); });
  if ($name === 'endless') { $more = function () use (&$more) { register_shutdown_function($more); }; $more(); }
  return $out;
}
`],
};
const HERE = { go: ['timer', 'filled', 'stopped', 'endless'], php: ['timer', 'fails', 'endless'] };   // (a goroutine that fails ends the program)
for (const [lang, [file, text]] of Object.entries(LATER)) test(`${lang}: what a call leaves for later is seen through, and said when it goes on`, { skip: unable(lang, process.cwd()) ?? false }, async () => {
  const names = HERE[lang] ?? ['timer', 'filled', 'fails', 'pool', 'stopped', 'endless'], other = lang === 'go' ? { 'go.mod': 'module example.com/shop\n\ngo 1.21\n' } : {};
  const all = await answersOf({ file, text, names, others: other, path: { java: ['A', 'f'], go: ['F'] }[lang] ?? ['f'] });
  assert.deepEqual(Object.fromEntries(names.map((n) => [n, end(all[n]).end])), Object.fromEntries(names.map((n) => [n, n === 'endless' ? 'goesOn' : ['pool', 'stopped'].includes(n) ? 'same' : 'differs'])), JSON.stringify(all).slice(0, 3000));
});
