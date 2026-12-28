// A call is called wrong only when nothing it can mean takes it: calls that are right, language by language, and one that is not.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openGraph } from './index.mjs';

const wrong = async (files) => { const g = await openGraph(Object.entries(files).map(([path, text]) => ({ path, text }))); return Object.keys(files).flatMap((p) => g.proofs(p).calls.map((c) => [p, c.line, c.given, c.min, c.max, ...(c.why ? ['not decided'] : [])])); };

test('Java: a record takes its fields, also where it checks them or has another constructor', async () => {
  assert.deepEqual(await wrong({ 'Kind.java': `record Kind(String group, String name) {
  public Kind { check(name); }
  static Kind of(String s) { return new Kind(s, s); }
}
record Pair(int a, int b) { Pair(int a) { this(a, a); } static Pair one() { return new Pair(1, 2); } }
class Shop { Shop(int a) {} static Shop two() { return new Shop(1, 2); } }
` }), [['Kind.java', 6, 2, 1, 1]]);
});

test('Java: a class that extends one of a library, and a call on what one of two versions gives', async () => {
  assert.deepEqual(await wrong({ 'Links.java': `import java.util.HashSet;
import org.other.Bags;
class Links extends HashSet<String> { Links add(int a, int b) { add(a + "-" + b); return this; } }
interface Model { Model parts(String a); Bags parts(); void clear(String s); }
class Use { void go(Model m) { m.parts().clear();
 m.clear(); } }
` }), [['Links.java', 5, 0, 1, 1, 'not decided'], ['Links.java', 6, 0, 1, 1]]);
});

test('Java: a name taken from two places', async () => {
  assert.deepEqual(await wrong({ 'b/Files.java': 'package b;\npublic class Files { public static void copy(String a, String b, int c) {} }\n', 'a/Use.java': 'package a;\nimport static org.other.Files.copy;\nimport static b.Files.copy;\nclass Use { void go() { copy("a", "b"); } }\n' }), []);
});

test('C#: a type and a field of one name, what every object has, extensions', async () => {
  assert.deepEqual(await wrong({ 'Node.cs': `class Key { public Key(byte[] b) {} }
class Node {
  public Key Key => new Key(data);
  protected bool Equals(Node other) { return Equals(name, other.name); }
  void Go(byte[] h) { System.Array.Resize(ref h, 32); this.Read(h, 1); this.Read(); this.Stop(1); }
  void Read(int a) {}
  void Stop() {}
  At Now() => new At();
}
struct At { public At(int n) {} public At(int n, int m) : this() {} static int Run(int a, int b, int c) => 1; static int All() => Run(1, b: 2, 3) + Run(a: 1, 2); }
static class More { public static byte[] Resize(this byte[] b) => b; public static void Read(this Node n, byte[] b, int at) {} }
` }), [['Node.cs', 5, 0, 1, 1, 'not decided'], ['Node.cs', 5, 1, 0, 0, 'not decided'], ['Node.cs', 10, 2, 3, 3, 'not decided']]);   // (C# has no second reader yet: understood/)
});

test('PHP, Ruby and Python: a function that is named, any number behind the first, the object handed over by hand', async () => {
  assert.deepEqual(await wrong({ 'A.php': "<?php\nclass A { function day($v) {} function all($l) { map($this->day(...), $l); $this->day(); } }\n" }), [['A.php', 2, 0, 1, 1, 'not decided']]);   // (PHP has no second reader yet)
  assert.deepEqual(await wrong({ 'a.rb': 'class A\n  def self.seen(verb, *)\n  end\n  def self.go\n    seen(1, 2, 3)\n    A.seen(1, 2)\n    seen\n    gone(1)\n  end\n  def self.gone\n  end\nend\n' }), [['a.rb', 7, 0, 1, Infinity, 'not decided'], ['a.rb', 8, 1, 0, 0, 'not decided']]);   // (nor has Ruby)
  assert.deepEqual(await wrong({ 'a.py': 'class A:\n    def two(self, at):\n        pass\nclass B(A):\n    def go(self):\n        A.two(self, 1)\n        A.two(self, 1, 2)\n        self.two(1, 2)\n' }), [['a.py', 7, 2, 1, 1], ['a.py', 8, 2, 1, 1]]);
});

test('Python: a name that is written there is there, however much else the file does while it runs', async () => {
  const says = async (text, name = 'tax') => (await openGraph([{ path: 'shop.py', text }])).gives('shop.py', name);
  const busy = ['import importlib\nimportlib.import_module(input()).tax = 1\n', 'globals()["pay"] = 1\n', 'exec("pay = 1")\n', 'import sys\nsys.modules[__name__] = None\n', 'def __getattr__(name):\n    return 1\n'];
  for (const text of busy) {
    assert.equal(await says(`${text}\n\ndef tax():\n    return 1\n`), true, text);
    assert.equal(await says(text), null, text);
  }
  // (another file is loaded, or put in the place of another one: that gives this one no name)
  for (const text of ['import importlib\nimportlib.import_module("plugins")\n', 'import sys\nsys.modules["pay"] = None\n']) assert.equal(await says(text), false, text);
  assert.deepEqual([await says('__version__ = "1"\n', '__version__'), await says('tax = 1\n', '__doc__'), await says('def pay():\n    return 1\n')], [true, null, false]);
});
