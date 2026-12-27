// Little memory: a file that was left out is not taken for one that is gone. In every language, whichever file it is, nothing
// may be said that is not said with plenty, and where a changed file is missing that is told.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Change } from '../../graph/change.mjs';
import { parseDiff } from '../src/source/diff.js';
import { diffText, revParse } from '../src/source/git.js';
import { analyzeChange } from '../src/graph/analyze.js';
import { Repo } from '../src/source/repo.js';
import { lookUp } from '../../reading/lookup.js';
import { makeRepo } from './helpers.js';

/**
 * In each a function `price` changes only inside, `tax` moves from one changed file to another, `Shelf` has a method from a
 * class in a file that does not change, and one real mistake is made: `rest` is taken away and still used. [before, after]
 */
const PROJECTS = {
  javascript: [{
    'a.js': 'export function price(n) {\n  return n * 2;\n}\nexport function tax(n) { return n; }\nexport function rest(n) { return n; }\n',
    'c.js': 'export function other() { return 1; }\n', 'd.js': 'export class Base { count() { return 1; } }\n',
    'b.js': "import { price, rest } from './a.js';\nimport { tax } from './c2.js';\nimport { Shelf } from './e.js';\nexport const all = () => price(1) + tax(2) + rest(3) + new Shelf().count();\n",
    'c2.js': "export { tax } from './a.js';\n", 'e.js': "import { Base } from './d.js';\nexport class Shelf extends Base {}\n",
  }, { 'a.js': 'export function price(n) {\n  return n * 3;\n}\n', 'c.js': 'export function other() { return 1; }\nexport function tax(n) { return n; }\n', 'c2.js': "export { tax } from './c.js';\n" }],
  python: [{
    'shop/__init__.py': '', 'shop/a.py': 'def price(n):\n    return n * 2\n\ndef tax(n):\n    return n\n\ndef rest(n):\n    return n\n', 'shop/c.py': 'def other():\n    return 1\n', 'shop/d.py': 'class Base:\n    def count(self):\n        return 1\n',
    'shop/e.py': 'from shop.d import Base\n\nclass Shelf(Base):\n    pass\n', 'shop/names.py': 'from shop.a import tax\n', 'shop/b.py': 'from shop.a import price, rest\nfrom shop.names import tax\nfrom shop.e import Shelf\n\ndef total():\n    return price(1) + tax(2) + rest(3) + Shelf().count()\n',
  }, { 'shop/a.py': 'def price(n):\n    return n * 3\n', 'shop/c.py': 'def other():\n    return 1\n\ndef tax(n):\n    return n\n', 'shop/names.py': 'from shop.c import tax\n' }],
  go: [{
    'go.mod': 'module shop\n\ngo 1.22\n', 'p/a.go': 'package p\n\nfunc Price(n int) int {\n\treturn n * 2\n}\n\nfunc Tax(n int) int { return n }\n\nfunc Rest(n int) int { return n }\n', 'p/c.go': 'package p\n\nfunc Other() int { return 1 }\n', 'p/d.go': 'package p\n\ntype Base struct{}\n\nfunc (b Base) Count() int { return 1 }\n',
    'p/e.go': 'package p\n\ntype Shelf struct{ Base }\n', 'p/b.go': 'package p\n\nfunc Total() int { return Price(1) + Tax(2) + Rest(3) + Shelf{}.Count() }\n', 'q/f.go': 'package q\n\nimport "shop/p"\n\nfunc Far() int { return p.Price(4) + p.Tax(5) }\n',
  }, { 'p/a.go': 'package p\n\nfunc Price(n int) int {\n\treturn n * 3\n}\n', 'p/c.go': 'package p\n\nfunc Other() int { return 1 }\n\nfunc Tax(n int) int { return n }\n' }],
  rust: [{
    'Cargo.toml': '[package]\nname = "shop"\nversion = "0.1.0"\n', 'src/lib.rs': 'pub mod a;\npub mod b;\npub mod c;\npub mod d;\n', 'src/a.rs': 'pub fn price(n: i32) -> i32 {\n    n * 2\n}\npub fn tax(n: i32) -> i32 { n }\npub fn rest(n: i32) -> i32 { n }\n', 'src/c.rs': 'pub fn other() -> i32 { 1 }\n',
    'src/d.rs': 'pub struct Shelf;\nimpl Shelf { pub fn count(&self) -> i32 { 1 } }\n', 'src/b.rs': 'use crate::a::{price, rest};\nuse crate::d::Shelf;\npub fn total() -> i32 { price(1) + rest(3) + Shelf.count() }\n', 'src/g.rs': 'pub fn far() -> i32 { crate::a::price(4) }\n',
  }, { 'src/a.rs': 'pub fn price(n: i32) -> i32 {\n    n * 3\n}\n', 'src/c.rs': 'pub fn other() -> i32 { 1 }\npub fn tax(n: i32) -> i32 { n }\n' }],
  java: [{
    'src/main/java/s/A.java': 'package s;\npublic class A {\n  public static int price(int n) {\n    return n * 2;\n  }\n  public static int rest(int n) { return n; }\n}\n', 'src/main/java/s/C.java': 'package s;\npublic class C { public static int other() { return 1; } }\n', 'src/main/java/s/Base.java': 'package s;\npublic class Base { public int count() { return 1; } }\n',
    'src/main/java/s/Shelf.java': 'package s;\npublic class Shelf extends Base { }\n', 'src/main/java/s/B.java': 'package s;\npublic class B { int total() { return A.price(1) + A.rest(3) + new Shelf().count(); } }\n',
  }, { 'src/main/java/s/A.java': 'package s;\npublic class A {\n  public static int price(int n) {\n    return n * 3;\n  }\n}\n', 'src/main/java/s/C.java': 'package s;\npublic class C { public static int other() { return 1; } public static int tax(int n) { return n; } }\n' }],
  kotlin: [{
    'src/main/kotlin/s/A.kt': 'package s\n\nfun price(n: Int): Int {\n    return n * 2\n}\nfun tax(n: Int): Int = n\nfun rest(n: Int): Int = n\n', 'src/main/kotlin/s/C.kt': 'package s\n\nfun other(): Int = 1\n', 'src/main/kotlin/s/Base.kt': 'package s\n\nopen class Base { fun count(): Int = 1 }\n',
    'src/main/kotlin/s/Shelf.kt': 'package s\n\nclass Shelf : Base()\n', 'src/main/kotlin/s/B.kt': 'package s\n\nfun total(): Int = price(1) + tax(2) + rest(3) + Shelf().count()\n',
  }, { 'src/main/kotlin/s/A.kt': 'package s\n\nfun price(n: Int): Int {\n    return n * 3\n}\n', 'src/main/kotlin/s/C.kt': 'package s\n\nfun other(): Int = 1\nfun tax(n: Int): Int = n\n' }],
  csharp: [{
    'Shop.csproj': '<Project Sdk="Microsoft.NET.Sdk"></Project>\n', 'A.cs': 'namespace Shop;\npublic static class A {\n  public static int Price(int n) {\n    return n * 2;\n  }\n  public static int Rest(int n) => n;\n}\n', 'C.cs': 'namespace Shop;\npublic static class C { public static int Other() => 1; }\n', 'Base.cs': 'namespace Shop.Parts;\npublic class Base { public int Count() => 1; }\n',
    'Shelf.cs': 'using Shop.Parts;\nnamespace Shop;\npublic class Shelf : Base { }\n', 'B.cs': 'using Shop.Parts;\nnamespace Shop;\npublic class B { public int Total() => A.Price(1) + A.Rest(3) + new Shelf().Count(); }\n',
  }, { 'A.cs': 'namespace Shop;\npublic static class A {\n  public static int Price(int n) {\n    return n * 3;\n  }\n}\n', 'C.cs': 'namespace Shop;\npublic static class C { public static int Other() => 1; public static int Tax(int n) => n; }\n' }],
  php: [{
    'composer.json': '{"autoload": {"psr-4": {"Shop\\\\": "src/"}}}', 'src/A.php': '<?php\nnamespace Shop;\nclass A {\n    public static function price($n) {\n        return $n * 2;\n    }\n    public static function rest($n) { return $n; }\n}\n', 'src/C.php': '<?php\nnamespace Shop;\nclass C { public static function other() { return 1; } }\n', 'src/Base.php': '<?php\nnamespace Shop;\nclass Base { public function count() { return 1; } }\n',
    'src/Shelf.php': '<?php\nnamespace Shop;\nclass Shelf extends Base {}\n', 'src/B.php': '<?php\nnamespace Shop;\nclass B { public function total() { return A::price(1) + A::rest(3) + (new Shelf())->count(); } }\n',
  }, { 'src/A.php': '<?php\nnamespace Shop;\nclass A {\n    public static function price($n) {\n        return $n * 3;\n    }\n}\n', 'src/C.php': '<?php\nnamespace Shop;\nclass C { public static function other() { return 1; } public static function tax($n) { return $n; } }\n' }],
  ruby: [{
    'lib/a.rb': 'module A\n  def self.price(n)\n    n * 2\n  end\n  def self.rest(n)\n    n\n  end\nend\n', 'lib/c.rb': 'module C\n  def self.other\n    1\n  end\nend\n', 'lib/base.rb': 'class Base\n  def count\n    1\n  end\nend\n',
    'lib/shelf.rb': "require_relative 'base'\nclass Shelf < Base\nend\n", 'lib/b.rb': "require_relative 'a'\nrequire_relative 'shelf'\nclass B\n  def total\n    A.price(1) + A.rest(3) + Shelf.new.count\n  end\nend\n",
  }, { 'lib/a.rb': 'module A\n  def self.price(n)\n    n * 3\n  end\nend\n', 'lib/c.rb': 'module C\n  def self.other\n    1\n  end\n  def self.tax(n)\n    n\n  end\nend\n' }],
  swift: [{
    'Package.swift': '// swift-tools-version:5.9\nimport PackageDescription\nlet package = Package(name: "Shop", targets: [.target(name: "Shop")])\n', 'Sources/Shop/A.swift': 'func price(_ n: Int) -> Int {\n  return n * 2\n}\nfunc tax(_ n: Int) -> Int { return n }\nfunc rest(_ n: Int) -> Int { return n }\n', 'Sources/Shop/C.swift': 'func other() -> Int { return 1 }\n', 'Sources/Shop/Base.swift': 'class Base { func count() -> Int { return 1 } }\n',
    'Sources/Shop/Shelf.swift': 'class Shelf: Base {}\n', 'Sources/Shop/B.swift': 'func total() -> Int { return price(1) + tax(2) + rest(3) + Shelf().count() }\n',
  }, { 'Sources/Shop/A.swift': 'func price(_ n: Int) -> Int {\n  return n * 3\n}\n', 'Sources/Shop/C.swift': 'func other() -> Int { return 1 }\nfunc tax(_ n: Int) -> Int { return n }\n' }],
  cpp: [{
    'a.h': '#pragma once\nint price(int n);\nint tax(int n);\nint rest(int n);\n', 'a.cpp': '#include "a.h"\nint price(int n) {\n  return n * 2;\n}\nint tax(int n) { return n; }\nint rest(int n) { return n; }\n', 'c.cpp': '#include "a.h"\nint other() { return 1; }\n', 'base.h': '#pragma once\nclass Base { public: int count() { return 1; } };\n',
    'shelf.h': '#pragma once\n#include "base.h"\nclass Shelf : public Base {};\n', 'b.cpp': '#include "a.h"\n#include "shelf.h"\nint total() { return price(1) + tax(2) + rest(3) + Shelf().count(); }\n',
  }, { 'a.h': '#pragma once\nint price(int n);\nint tax(int n);\n', 'a.cpp': '#include "a.h"\nint price(int n) {\n  return n * 3;\n}\n', 'c.cpp': '#include "a.h"\nint other() { return 1; }\nint tax(int n) { return n; }\n' }],
};

/** What is said of the change when `near(n)` says at the nth file whether there is room left. */
async function said(repo, diff, near) {
  let n = 0;
  repo.graphs = {};
  repo.changed = new Change(repo.root, repo.base, repo.head, { room: () => ({ left: Infinity, full: false, near: () => near(++n) }) });
  const files = parseDiff(diff), a = await analyzeChange(repo, files);
  const { out } = repo.change, twice = [...out].filter((p) => repo.change.paths.includes(p) && repo.change.graphs.some((g) => g.resolver.mods.has(p)));
  const others = [...new Set(repo.change.graphs.flatMap((g) => [...g.resolver.mods.keys()]))].filter((p) => !repo.change.paths.includes(p));
  return { n, out: [...out], twice, others, partly: a.partly, symbols: a.changedSymbols, files, facts: a.facts.map((f) => `${f.kind} ${f.file} ${f.symbol} ${f.elsewhere?.map((x) => `${x.file}:${x.line}`)}`), gone: a.changedSymbols.filter((s) => s.change === 'removed').map((s) => `${s.file} ${s.name}`), told: [...a.unchecked.map((u) => u.file)], open: a.unchecked.map((u) => u.reason).join('\n') };
}

for (const [lang, [before, after]] of Object.entries(PROJECTS)) test(`${lang}: whichever file there is no memory for`, async () => {
  const root = makeRepo(before, after), [base, head] = ['main', 'HEAD'].map((x) => revParse(root, x)), repo = new Repo({ root, base, head }), diff = diffText(root, base, head), all = await said(repo, diff, () => false), wrong = [];
  assert.deepEqual(all.out, []);
  assert.equal(all.partly, null);
  // what an AI is told when it asks who uses what changed, and what was there before
  const [price, rest] = [/price$/i, /rest$/i].map((x) => all.symbols.find((s) => x.test(s.name))), ask = async () => [await lookUp(repo, 'who_uses', { path: price.file, name: price.name }), await lookUp(repo, 'who_uses', { path: rest.file, name: rest.name, before: true })];
  for (const x of await ask()) assert.doesNotMatch(x, /defines nothing|Nothing uses|not be all/);
  assert.ok(all.gone.some((x) => / rest$/i.test(x)), all.gone.join());
  for (const [how, is] of [['only', (n, k) => n === k], ['from', (n, k) => n >= k]]) for (let k = 1, more = true; more; k++) {
    let got;
    try { got = await said(repo, diff, (n) => is(n, k)); } catch (e) { wrong.push(`${how} ${k}: ${e.stack.split('\n').slice(0, 2).join(' ')}`); break; }
    more = got.out.length > 0;
    for (const x of got.facts) if (!all.facts.includes(x)) wrong.push(`${how} ${k}, without ${got.out}: ${x}`);
    for (const x of got.gone) if (!all.gone.includes(x)) wrong.push(`${how} ${k}, without ${got.out}: ${x} is taken for removed`);
    for (const f of got.files) if (got.out.includes(f.path) && !got.told.includes(f.path)) wrong.push(`${how} ${k}: nothing is said of ${f.path}`);
    // the real mistake is still told where none of the files that are left out has that name. (An `#include` takes in all of a
    // file, with whatever that one includes: when one on the way there is closed, the name is told as not decided)
    const headers = got.out.some((p) => p.endsWith('.h'));
    if (!got.out.some((p) => /rest/i.test(`${before[p]}${after[p]}`))) for (const x of all.facts) if (!got.facts.includes(x) && !(headers && got.open.includes(`\`${x.split(' ')[2]}\``))) wrong.push(`${how} ${k}, without ${got.out}: ${x} is not told any more`);
    for (const p of got.twice) wrong.push(`${how} ${k}: ${p} was left out and is open`);
    if (got.out.length && !got.partly) wrong.push(`${how} ${k}, without ${got.out}: what was found is told as all there is`);
    // the changed files are let in before all others
    if (how === 'from' && got.others.length) for (const f of got.files) if (got.out.includes(f.path)) wrong.push(`from ${k}: ${f.path} is a changed file, and ${got.others} came before it`);
    if (how === 'only' && more) for (const x of await ask()) if (/defines nothing|Nothing uses/.test(x)) wrong.push(`only ${k}, without ${got.out}: ${x}`);
  }
  assert.deepEqual(wrong, []);
});
