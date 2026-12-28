// Which of the changed lines ran (marks.js): the same small function in every language, called with more and more inputs. A
// line of it is there only when all of it ran, also when one line decides between two things.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { changesIn, markSide, notRun } from './marks.js';
import { runSide, unable } from './guests.js';

/** The marks for a file in which everything is new. */
const allNew = async (file, text) => markSide((await changesIn(file, ['', text])).sides[1]);

// What is asked: more than 10 is 5 or 6, less than 0 and exactly 3 is 0, anything else is itself.
const SAME = {
  ecma: ['a.ts', ['price'], "// a comment\nexport function price(n: number, vip: boolean): number {\n  if (n > 10)\n    return vip ? 5 : 6;\n  const low = n < 0 || n === 3;\n  return low ? 0 : n;\n}\n"],
  'ecma, as it is': ['a.js', ['price'], "// a comment\nexports.price = (n, vip) => {\n  if (n > 10)\n    return vip ? 5 : 6;\n  const low = n < 0 || n === 3;\n  return low ? 0 : n;\n};\n"],
  python: ['a.py', ['price'], '# a comment\ndef price(n, vip):\n    """What it costs."""\n    if n > 10:\n        return 5 if vip else 6\n    low = n < 0 or n == 3\n    return 0 if low else n\n'],
  go: ['a.go', ['Price'], 'package shop\n\n// a comment\nfunc Price(n int, vip bool) int {\n\tif n > 10 {\n\t\tif vip { return 5 } else { return 6 }\n\t}\n\tlow := n < 0 || n == 3\n\tif low { return 0 }; return n\n}\n'],
  java: ['src/shop/A.java', ['A', 'price'], 'package shop;\npublic class A {\n  // a comment\n  public static int price(int n, boolean vip) {\n    if (n > 10)\n      return vip ? 5 : 6;\n    boolean low = n < 0 || n == 3;\n    return low ? 0 : n;\n  }\n}\n'],
  ruby: ['a.rb', ['price'], '# a comment\ndef price(n, vip)\n  if n > 10\n    return vip ? 5 : 6\n  end\n  low = n < 0 || n == 3\n  low ? 0 : n\nend\n'],
  php: ['a.php', ['price'], '<?php\n// a comment\nfunction price(int $n, bool $vip): int {\n  if ($n > 10)\n    return $vip ? 5 : 6;\n  $low = $n < 0 || $n === 3;\n  return $low ? 0 : $n;\n}\n'],
};
for (const [name, [file, path, text]] of Object.entries(SAME)) {
  const lang = name.split(',')[0];
  test(`${name}: a line ran when all of it ran`, { skip: unable(lang, process.cwd()) ?? false }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'wrkr-marks-'));
    try {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), text);
      if (lang === 'go') writeFileSync(join(root, 'go.mod'), 'module example.com/shop\n\ngo 1.21\n');
      execFileSync('git', ['init', '-q'], { cwd: root });
      const { lines, ...marked } = await allNew(file, text), at = (says) => text.split('\n').findIndex((l) => l.includes(says)) + 1;
      const pick = at('5'), low = at('< 0'), last = ['return n', '? 0 : n', 'else n', '? 0 : $n'].map(at).find(Boolean);
      assert.ok(!lines.has(at('a comment')) && lines.has(pick) && ![...lines.values()].some((x) => x.blind));
      const inputs = [[20, true], [20, false], [3, true], [4, true]].map((x) => JSON.stringify(x));
      const { load, ran: loaded, results: [rows] } = await runSide({ root, lang, file, marked: { [file]: lang === 'python' ? marked.at : marked.text }, calls: [{ path, inputs }] });
      assert.deepEqual([load, rows.map((r) => r.value)], [null, [5, 6, 0, 4]]);
      const after = (n) => notRun(lines, new Set([...loaded, ...rows.slice(0, n).flatMap((r) => r.ran)]));
      assert.deepEqual([1, 2, 3, 4].map(after), [[pick, low, last], [low, last], [last], []]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}

// Every place where a statement or a value may stand, once: the marks have to leave a file that still reads.
const EVERY = {
  'a.js': "'use strict';\nexport default { f(x) { 'use strict'; return 1 }, get y() { return 2 }, z: () => ({ a: 3 }) };\nclass A extends B { #p = 1; static q = 2; w = () => 1; constructor() { super(); } static { x() } }\nfunction f(a = 1, { b = 2 } = {}) { if (a) return 1; else if (b) x()\n else { y() } switch (a) { case 1: x(); break; case 2: default: y() } try { x() } catch (e) { } finally { z() } a ||= b; for (;;) x(); while (a) b && c()\n l: do x(); while (1); return a ? b : c ?? d }\nconst g = async function* () { yield 1 }, h = x => x;\nA.prototype.m = function () {};\n",
  'a.ts': "abstract class C<T> implements I { private x?: string; y: number = 1; abstract foo(): void; constructor(private readonly a: string, b?: number) {} bar(this: C, x: string = 'a'): x is string { return x as string satisfies string } }\nfunction o(a: string): void;\nfunction o(a: any): void { const b = a!; return <T>(x: T): T => x }\n",
  'a.py': 'class A:\n    q = 1\n    @dec\n    def m(self, a=1):\n        """doc"""\n    async def g(self, a):\n        global z\n        if a: return 1\n        elif a and z: pass\n        else: y()\n        try: x()\n        except ValueError as e: y()\n        finally: z()\n        match a:\n            case 1 if a: x()\n        return lambda z: await_(z)\n',
  'a.go': 'package a\n\nimport "x"\n\nfunc (a *T) f(b int) int { if x := g(); x > 1 { return 1 } else if b > 2 && b < 3 || b == 7 { h() } else { i() }\nswitch b { case 1: h(); fallthrough; default: i() }\nswitch b.(type) { case int: h() }\nselect { case <-c: h(); default: }\nl: for i := range b { h(); continue l }\ndefer func() { h() }()\nreturn 1 }\n',
  'A.java': 'package a;\nclass A extends B { static final int Q = 1; int p = 2; static { x(); } A(int a) { super(a); }\nint f(int a) { if (a > 1) return 1; else if (a > 2) x(); else y(); switch (a) { case 1: x(); break; default: y(); } int z = switch (a) { case 1 -> 2; default -> { yield 3; } }; try { x(); } catch (E e) { y(); } finally { z(); } for (;;) x(); while (a) x(); for (int i : l) x(); do x(); while (a); l: x(); Runnable r = () -> x(); return a && b ? c : !(o instanceof String s) || s.isEmpty() ? d : e; } }\n',
  'a.rb': "class A\n  attr_reader :a\n  def f(a, b = 1) = a\n  def s; end\n  def m(a)\n    x if a\n    return 1 unless a\n    if a then 1 elsif b then 2 else 3 end\n    a ? b : c || d\n    y and return 1\n    @z ||= 3\n    case a when 1 then x else y end\n    begin\n      x\n    rescue E => e\n      y\n    ensure\n      z\n    end\n    l.each { |i| x }\n    ->(q) { q }\n    x while a\n    x rescue nil\n  end\nend\n",
  'a.php': "<?php\ndeclare(strict_types=1);\nnamespace A;\nuse B\\C;\nclass A { public int $p = 1; public function __construct(private int $a = 1) {} function f($a) { if ($a) return 1; elseif ($b) x(); else { y(); } if ($a): x(); elseif ($b): y(); else: z(); endif; switch ($a) { case 1: x(); break; default: y(); } try { x(); } catch (E $e) { y(); } $r = match($a) { 1 => 2, default => throw new E }; $f = fn($x) => $x; foreach ($a as $b) x(); do x(); while (1); $a ??= 1; return $a && $b ? $c : ($d ?? $e) ?: 1; } }\n",
};
for (const [file, text] of Object.entries(EVERY)) test(`${file}: with marks everywhere it still reads`, async () => {
  const all = await allNew(file, text), { sides: [, one] } = await changesIn(file, [text, `${text}\n`]);
  assert.ok(all && all.next > 5, 'it has marks');
  assert.equal(all.text.split('\n').length, text.split('\n').length, 'no line moves');
  assert.deepEqual(one.changed, [], 'an empty line is no change');
});
