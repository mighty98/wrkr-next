// A file that is there and is not open: no memory was left for it, or it is too long. What seems to be gone elsewhere, or not to
// fit, may be in it, or may come from another file that it hands on without a word of what is in there.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Change } from '../../graph/change.mjs';
import { LONG } from '../../graph/project.mjs';
import { analyzeChange } from '../src/graph/analyze.js';
import { analyzeEarly } from '../src/graph/early.js';
import { parseDiff } from '../src/source/diff.js';
import { diffText, revParse } from '../src/source/git.js';
import { Repo } from '../src/source/repo.js';
import { makeRepo } from './helpers.js';

/** What is said of a change when these files are left out: { facts, open: what is found and not decided }. */
async function said(dir, out = []) {
  const [base, head] = ['main', 'HEAD'].map((x) => revParse(dir, x)), repo = new Repo({ root: dir, base, head }), files = parseDiff(diffText(dir, base, head));
  repo.changed = new Change(dir, base, head, { room: () => ({ left: Infinity, full: false, near: () => false, out: new Set(out) }) });
  const a = await analyzeChange(repo, files);
  return { facts: a.facts.map((f) => f.detail), open: a.undecided.map((f) => `${f.detail} Because ${f.why}`), early: async () => (await analyzeEarly(repo, files)).facts.map((f) => f.detail) };
}

/** `rest` is taken away and still used, and another file has one that only gets there through a third: [before, after, the third] */
const HANDS = {
  'JavaScript, export *': [{ 'a.js': 'export function rest(n) { return n; }\n', 'more.js': 'export const one = 1;\n', 'd.js': 'export function rest(n) { return n; }\n', 'b.js': "import { rest } from './a.js';\nexport const all = () => rest(3);\n" },
    { 'a.js': "export * from './more.js';\n", 'more.js': "export * from './d.js';\n" }, 'more.js'],
  'Python, import *': [{ 'shop/__init__.py': '', 'shop/a.py': 'def rest(n):\n    return n\n', 'shop/more.py': 'one = 1\n', 'shop/d.py': 'def rest(n):\n    return n\n', 'shop/b.py': 'from shop.a import rest\n\ndef all():\n    return rest(3)\n' },
    { 'shop/a.py': 'from shop.more import *\n', 'shop/more.py': 'from shop.d import *\n' }, 'shop/more.py'],
  'Go, a type inside another': [{ 'go.mod': 'module shop\n\ngo 1.22\n', 'p/a.go': 'package p\n\ntype Shelf struct{}\n\nfunc (s Shelf) Rest(n int) int { return n }\n', 'p/c.go': 'package p\n\ntype Inner struct{}\n', 'p/d.go': 'package p\n\ntype Base struct{}\n\nfunc (b Base) Rest(n int) int { return n }\n', 'p/b.go': 'package p\n\nfunc All() int { return Shelf{}.Rest(3) }\n' },
    { 'p/a.go': 'package p\n\ntype Shelf struct{ Inner }\n', 'p/c.go': 'package p\n\ntype Inner struct{ Base }\n' }, 'p/c.go'],
  'Rust, a trait for everything': [{ 'Cargo.toml': '[package]\nname = "shop"\nversion = "0.1.0"\n', 'src/lib.rs': 'pub mod a;\npub mod b;\npub mod c;\npub mod d;\n', 'src/a.rs': 'pub struct Shelf;\nimpl Shelf { pub fn rest(&self) -> i32 { 1 } }\n', 'src/c.rs': 'pub fn one() -> i32 { 1 }\n', 'src/d.rs': 'pub trait Resting { fn rest(&self) -> i32 { 1 } }\n', 'src/b.rs': 'use crate::a::Shelf;\nuse crate::d::Resting;\npub fn all() -> i32 { Shelf.rest() }\n' },
    { 'src/a.rs': 'pub struct Shelf;\n', 'src/c.rs': 'pub fn one() -> i32 { 1 }\nimpl<T> crate::d::Resting for T {}\n' }, 'src/c.rs'],
  'Rust, use of all': [{ 'Cargo.toml': '[package]\nname = "shop"\nversion = "0.1.0"\n', 'src/lib.rs': 'pub mod a;\npub mod b;\npub mod c;\npub mod d;\n', 'src/a.rs': 'pub fn rest(n: i32) -> i32 { n }\n', 'src/c.rs': 'pub fn one() -> i32 { 1 }\n', 'src/d.rs': 'pub fn rest(n: i32) -> i32 { n }\n', 'src/b.rs': 'pub fn all() -> i32 { crate::a::rest(3) }\n' },
    { 'src/a.rs': 'pub use crate::c::*;\n', 'src/c.rs': 'pub use crate::d::*;\n' }, 'src/c.rs'],
  'Java, a class between': [{ 'src/s/Shelf.java': 'package s;\npublic class Shelf extends Mid { public int rest(int n) { return n; } }\n', 'src/s/Mid.java': 'package s;\npublic class Mid { }\n', 'src/s/Base.java': 'package s;\npublic class Base { public int rest(int n) { return n; } }\n', 'src/s/B.java': 'package s;\npublic class B { int all() { return new Shelf().rest(3); } }\n' },
    { 'src/s/Shelf.java': 'package s;\npublic class Shelf extends Mid { }\n', 'src/s/Mid.java': 'package s;\npublic class Mid extends Base { }\n' }, 'src/s/Mid.java'],
  'Kotlin, a class between': [{ 'src/s/Shelf.kt': 'package s\n\nclass Shelf : Mid() { override fun rest(n: Int): Int = n }\n', 'src/s/Mid.kt': 'package s\n\nopen class Mid : Base()\n', 'src/s/Base.kt': 'package s\n\nopen class Base { open fun rest(n: Int): Int = n }\n', 'src/s/B.kt': 'package s\n\nfun all(): Int = Shelf().rest(3)\n' },
    { 'src/s/Shelf.kt': 'package s\n\nclass Shelf : Mid()\n', 'src/s/Mid.kt': 'package s\n\nopen class Mid : Base() { val one = 1 }\n' }, 'src/s/Mid.kt'],
  'C#, a class written in parts': [{ 'Shop.csproj': '<Project Sdk="Microsoft.NET.Sdk"></Project>\n', 'Shelf.cs': 'namespace Shop;\npublic partial class Shelf { public int Rest(int n) => n; }\n', 'Part.cs': 'namespace Shop;\npublic partial class Shelf { public int One() => 1; }\n', 'Base.cs': 'namespace Shop;\npublic class Base { public int Rest(int n) => n; }\n', 'B.cs': 'namespace Shop;\npublic class B { public int All() => new Shelf().Rest(3); }\n' },
    { 'Shelf.cs': 'namespace Shop;\npublic partial class Shelf { }\n', 'Part.cs': 'namespace Shop;\npublic partial class Shelf : Base { public int One() => 1; }\n' }, 'Part.cs'],
  'C#, a using for everybody': [{ 'Shop.csproj': '<Project Sdk="Microsoft.NET.Sdk"></Project>\n', 'A.cs': 'namespace Shop;\npublic static class A { public static int Rest(int n) => n; }\n', 'Usings.cs': 'global using static Shop.A;\n', 'D.cs': 'namespace Shop;\npublic static class D { public static int Rest(int n) => n; }\n', 'B.cs': 'namespace Shop;\npublic class B { public int All() => Rest(3); }\n' },
    { 'A.cs': 'namespace Shop;\npublic static class A { }\n', 'Usings.cs': 'global using static Shop.D;\n' }, 'Usings.cs'],
  'C#, an extension made known to everybody': [{ 'Shop.csproj': '<Project Sdk="Microsoft.NET.Sdk"></Project>\n', 'Shelf.cs': 'namespace Shop;\npublic class Shelf { public int Rest(int n) => n; }\n', 'Usings.cs': 'global using System;\n', 'D.cs': 'namespace Shop.More;\npublic static class D { public static int Rest(this Shelf s, int n) => n; }\n', 'B.cs': 'namespace Shop;\npublic class B { public int All() => new Shelf().Rest(3); }\n' },
    { 'Shelf.cs': 'namespace Shop;\npublic class Shelf { }\n', 'Usings.cs': 'global using System;\nglobal using Shop.More;\n' }, 'Usings.cs'],
  'PHP, a trait': [{ 'composer.json': '{"autoload": {"psr-4": {"Shop\\\\": "src/"}}}', 'src/Shelf.php': '<?php\nnamespace Shop;\nclass Shelf extends Mid { public function rest($n) { return $n; } }\n', 'src/Mid.php': '<?php\nnamespace Shop;\nclass Mid {}\n', 'src/Resting.php': '<?php\nnamespace Shop;\ntrait Resting { public function rest($n) { return $n; } }\n', 'src/B.php': '<?php\nnamespace Shop;\nclass B { public function all() { return (new Shelf())->rest(3); } }\n' },
    { 'src/Shelf.php': '<?php\nnamespace Shop;\nclass Shelf extends Mid {}\n', 'src/Mid.php': '<?php\nnamespace Shop;\nclass Mid { use Resting; }\n' }, 'src/Mid.php'],
  'Ruby, include': [{ 'lib/shelf.rb': 'class Shelf\n  def rest(n)\n    n\n  end\nend\n', 'lib/more.rb': 'ONE = 1\n', 'lib/resting.rb': 'module Resting\n  def rest(n)\n    n\n  end\nend\n', 'lib/b.rb': "require_relative 'shelf'\nrequire_relative 'more'\nclass B\n  def all\n    Shelf.new.rest(3)\n  end\nend\n" },
    { 'lib/shelf.rb': 'class Shelf\nend\n', 'lib/more.rb': "require_relative 'resting'\ninclude Resting\n" }, 'lib/more.rb'],
  'Swift, a protocol': [{ 'Package.swift': '// swift-tools-version:5.9\nimport PackageDescription\nlet package = Package(name: "Shop", targets: [.target(name: "Shop")])\n', 'Sources/Shop/Shelf.swift': 'struct Shelf { func rest(_ n: Int) -> Int { return n } }\n', 'Sources/Shop/More.swift': 'let one = 1\n', 'Sources/Shop/Resting.swift': 'protocol Resting {}\nextension Resting { func rest(_ n: Int) -> Int { return n } }\n', 'Sources/Shop/B.swift': 'func all() -> Int { return Shelf().rest(3) }\n' },
    { 'Sources/Shop/Shelf.swift': 'struct Shelf {}\n', 'Sources/Shop/More.swift': 'let one = 1\nextension Shelf: Resting {}\n' }, 'Sources/Shop/More.swift'],
  'C++, a header': [{ 'a.h': '#pragma once\ninline int rest(int n) { return n; }\n', 'more.h': '#pragma once\nint one();\n', 'd.h': '#pragma once\ninline int rest(int n) { return n; }\n', 'b.cpp': '#include "a.h"\nint all() { return rest(3); }\n' },
    { 'a.h': '#pragma once\n#include "more.h"\n', 'more.h': '#pragma once\n#include "d.h"\n' }, 'more.h'],
};

/** Where nothing else has it, that is a finding; in these the language lets a method come from a place that is not named, or the header may be another one. */
const NEVER_CERTAIN = /^(Rust, a trait|C#, (a class|an extension)|Ruby|Swift|C\+\+|Kotlin)/;
/** Not certain for now: these languages have no reader yet that looks at everything a finding rests on (understood/). Each of them is taken out of this line with its reader. */
const NO_READER = /^(Rust|C#|PHP)/;
/** In these the finding is read again in the text of the files, also of one that is not open in the graph: the name is found there, and nothing is told. */
const READ_AGAIN = /^(JavaScript|Python|Go|Java),/;
for (const [name, [before, after, third]] of Object.entries(HANDS)) test(`what a file that is not open hands on is not told as gone: ${name}`, async () => {
  const dir = makeRepo(before, after);
  assert.deepEqual((await said(dir)).facts, [], 'with everything open');
  const got = await said(dir, [third]);
  assert.deepEqual(got.facts, [], `without ${third}`);
  if (READ_AGAIN.test(name)) assert.deepEqual(got.open, [], 'it is found there'); else assert.match(got.open.join(), /rest` is gone/i, 'it is told as not decided');
  // the same when the third file hands on nothing
  const { [third]: _, ...less } = after;
  if (!NEVER_CERTAIN.test(name)) assert.match((await said(makeRepo(before, less)))[NO_READER.test(name) ? 'open' : 'facts'].join(), /rest` is gone/i);
});

/** A method that is called on a new line, and what else changes: [name, before, after, the file that has it or null, and then where it is told: 'facts', or 'silent' where any library may have it] */
const cs = { 'Shop.csproj': '<Project Sdk="Microsoft.NET.Sdk"></Project>\n', 'Shelf.cs': 'namespace Shop;\npublic partial class Shelf {\n  public int One() => 1;\n}\n', 'Base.cs': 'namespace Shop;\npublic class Base {\n  public int Far(int n) => n;\n}\n', 'Part.cs': 'namespace Shop;\npublic partial class Shelf {\n}\n', 'B.cs': 'namespace Shop;\npublic class B {\n  public int All() => 1;\n}\n' };
const call = { 'B.cs': 'namespace Shop;\npublic class B {\n  public int All() => new Shelf().Far(3);\n}\n' }, own = 'namespace Shop;\npublic partial class Shelf {\n  public int Far(int n) => n;\n}\n', from = 'namespace Shop;\npublic partial class Shelf : Base {\n}\n';
const kt = { 'src/s/Shelf.kt': 'package s\n\nclass Shelf {\n    fun one(): Int = 1\n}\n', 'src/s/More.kt': 'package s\n\nval x = 1\n', 'src/s/B.kt': 'package s\n\nfun all(): Int = 1\n' }, ktCall = { 'src/s/B.kt': 'package s\n\nfun all(): Int = Shelf().far(3)\n' }, ktFar = 'package s\n\nfun Shelf.far(n: Int): Int = n\n';
const go = { 'go.mod': 'module shop\n\ngo 1.22\n', 'p/a.go': 'package p\n\ntype Shelf struct{}\n\nfunc (s Shelf) One() int { return 1 }\n', 'p/c.go': 'package p\n\nvar X = 1\n', 'p/b.go': 'package p\n\nfunc All() int { return 1 }\n' }, goCall = { 'p/b.go': 'package p\n\nfunc All() int { return Shelf{}.Far(3) }\n' }, goFar = 'package p\n\nfunc (s Shelf) Far(n int) int { return n }\n';
const ts = { 'a.ts': 'export class Shelf { one() { return 1; } }\n', 'c.ts': 'export const x = 1;\n', 'b.ts': "import { Shelf } from './a';\nexport const all = () => 1;\n" }, tsCall = { 'b.ts': "import { Shelf } from './a';\nexport const all = () => new Shelf().far(3);\n" }, tsFar = "import { Shelf } from './a';\ndeclare module './a' { interface Shelf { far(n: number): number } }\nShelf.prototype.far = (n) => n;\n";
const CASES = [
  ['C#, nowhere', cs, call, null, 'silent'], ['C#, a part of the class has it', cs, { ...call, 'Part.cs': own }, 'Part.cs'], ['C#, a part brings the parent that has it', cs, { ...call, 'Part.cs': from }, 'Part.cs'],
  ['C#, the part did not change', { ...cs, 'Part.cs': own }, call, 'Part.cs'], ['C#, the part with the parent did not change', { ...cs, 'Part.cs': from }, call, 'Part.cs'], ['C#, the parent did not change', { ...cs, 'Part.cs': from }, call, 'Base.cs'],
  ['Kotlin, nowhere', kt, ktCall, null, 'silent'], ['Kotlin, an extension', kt, { ...ktCall, 'src/s/More.kt': ktFar }, 'src/s/More.kt'], ['Kotlin, the extension did not change', { ...kt, 'src/s/More.kt': ktFar }, ktCall, 'src/s/More.kt'],
  ['Go, nowhere', go, goCall, null, 'facts'], ['Go, in another file', go, { ...goCall, 'p/c.go': goFar }, 'p/c.go'], ['Go, the other file did not change', { ...go, 'p/c.go': goFar }, goCall, 'p/c.go'],
  ['TypeScript, nowhere', ts, tsCall, null, 'facts'], ['TypeScript, added to from outside', ts, { ...tsCall, 'c.ts': tsFar }, 'c.ts'], ['TypeScript, added to from outside, did not change', { ...ts, 'c.ts': tsFar }, tsCall, 'c.ts'],
];
test('a method is only told as missing when no file that is not open can have it', async () => {
  const wrong = [];
  for (const [name, before, after, shut, nowhere] of CASES) {
    const dir = makeRepo(before, after), all = await said(dir);
    if (shut ? all.facts.length || all.open.length : nowhere === 'silent' ? all.facts.length : !/no such method/.test(all.facts.join())) wrong.push(`${name}: ${all.facts} | ${all.open}`);
    if (shut) { const got = await said(dir, [shut]); if (got.facts.length) wrong.push(`${name}, without ${shut}: ${got.facts}`); }
  }
  assert.deepEqual(wrong, []);
});

test('a changed file that is too long to be opened is not taken for one that is gone or empty', async () => {
  const long = (mark) => `${mark} x\n`.repeat(LONG / 3), wrong = [];
  const go = { 'go.mod': 'module shop\n\ngo 1.22\n', 'p/a.go': 'package p\n\nfunc Pay() int { return 1 }\n', 'p/b.go': 'package p\n\nfunc B() int { return Pay() }\n' }, py = { 'shop/__init__.py': '', 'shop/a.py': 'def pay():\n    return 1\n', 'shop/b.py': 'from shop.a import pay\n\ndef b():\n    return pay()\n' };
  const js = { 'util.js': 'export const pay = (a) => a;\n', 'b.js': "import { pay } from './util';\nexport const b = pay(1);\n" };
  const web = { 'package.json': '{"dependencies":{"express":"4"}}', 'server.js': "import express from 'express';\nimport { more } from './more.js';\nconst app = express();\nmore(app);\napp.listen(3000);\n", 'more.js': "export function more(app) {\n  app.get('/api/things', (req, res) => res.json({ id: 1 }));\n}\n", 'page.js': "export async function load() {\n  const r = await fetch('/api/things');\n  return (await r.json()).id;\n}\n" };
  for (const [name, before, after, remove = []] of [
    ['JavaScript, a folder with an index now', js, { 'util/index.js': js['util.js'] + long('//') }, ['util.js']], ['JavaScript, it grew', js, { 'util.js': js['util.js'] + long('//') }],
    ['Python, a package now', py, { 'shop/a/__init__.py': py['shop/a.py'] + long('#') }, ['shop/a.py']], ['Python, it grew', py, { 'shop/a.py': py['shop/a.py'] + long('#') }],
    ['Go, it grew', go, { 'p/a.go': go['p/a.go'] + long('//') }], ['Go, moved into it', go, { 'p/a.go': 'package p\n', 'p/c.go': go['p/a.go'] + long('//') }],
    ['a route, moved into it', web, { 'more.js': "export { more } from './moved.js';\n", 'moved.js': web['more.js'] + long('//') }],
  ]) {
    const got = await said(makeRepo(before, after, { remove })), early = await got.early();
    if (got.facts.length || early.length) wrong.push(`${name}: ${got.facts} ${early}`);
  }
  assert.deepEqual(wrong, []);
  // one that has nothing to do with it takes nothing away
  const got = await said(makeRepo({ ...js, 'far.js': '' }, { 'util.js': 'export const other = 1;\n', 'far.js': long('//') }));
  assert.match(got.facts.join(), /`pay` is gone from util\.js/);
  assert.match((await got.early()).join(), /`pay` is gone from util\.js/);
});

test('a file that is not open only keeps a finding undecided when its language can give the name there, and the finding is told', async () => {
  const js = { 'util.js': 'export const pay = (a) => a;\n', 'b.js': "import { pay } from './util';\nexport const b = pay(1);\n" }, gone = { 'util.js': 'export const other = 1;\n' }, wrong = [];
  const long = (mark, word) => `${mark} ${word}\n`.repeat(LONG / 5), deep = `// pay\nexport const x = ${'['.repeat(20000)}${']'.repeat(20000)};\n`;
  const go = { 'go.mod': 'module shop\n\ngo 1.22\n', 'p/a.go': 'package p\n\nfunc Pay() int { return 1 }\n', 'p/b.go': 'package p\n\nfunc B() int { return Pay() }\n' }, noGo = { 'p/a.go': 'package p\n' };
  const java = { 'src/s/A.java': 'package s;\npublic class A { public static int pay() { return 1; } }\n', 'src/s/B.java': 'package s;\npublic class B { int b() { return A.pay(); } }\n' }, noJava = { 'src/s/A.java': 'package s;\npublic class A { }\n' };
  const rb = { 'lib/a.rb': 'class Shelf\n  def pay(n)\n    n\n  end\nend\n', 'lib/b.rb': "require_relative 'a'\nclass B\n  def b\n    Shelf.new.pay(1)\n  end\nend\n" }, noRb = { 'lib/a.rb': 'class Shelf\nend\n' };
  for (const [name, before, after, where] of [
    ['JavaScript, a long file far away', js, { ...gone, 'far.js': long('//', 'pay') }, 'facts'], ['JavaScript, a long Python file', js, { ...gone, 'far.py': long('#', 'pay') }, 'facts'], ['JavaScript, one too deep to read', js, { ...gone, 'far.js': deep }, 'facts'],
    ['JavaScript, a long file on the way', js, { 'util.js': "export * from './far';\n", 'far.js': long('//', 'pay') }, 'open'],
    ['Go, a long Ruby file', go, { ...noGo, 'far.rb': long('#', 'Pay') }, 'facts'], ['Go, a long file of another package', go, { ...noGo, 'q/far.go': `package q\n${long('//', 'Pay')}` }, 'facts'], ['Go, a long file of the package', go, { ...noGo, 'p/far.go': `package p\n${long('//', 'Pay')}` }, 'open'],
    ['Java, a mark there can lend the class a method', java, { ...noJava, 'src/s/Far.java': `package s;\n${long('//', 'pay')}class Far {}\n` }, 'open'],
    ['Ruby, a class can be written again anywhere', rb, { ...noRb, 'lib/far.rb': long('#', 'pay') }, 'open'],
  ]) {
    const got = await said(makeRepo(before, after)), early = await got.early();
    if (!/[Pp]ay` is gone/.test(got[where].join()) || got[where === 'facts' ? 'open' : 'facts'].length || (where === 'open' && early.length)) wrong.push(`${name}: ${got.facts} | ${got.open} | ${early}`);
  }
  assert.deepEqual(wrong, []);
});

test('a method that goes is seen also where it stands on one line with its class', async () => {
  const user = { 'src/s/B.java': 'package s;\npublic class B { int all() { return new Shelf().rest(3); } }\n' };
  const got = await said(makeRepo({ ...user, 'src/s/Shelf.java': 'package s;\npublic class Shelf { public int rest(int n) { return n; } }\n' }, { 'src/s/Shelf.java': 'package s;\npublic class Shelf { }\n' }));
  assert.match(got.facts.join(), /`rest` is gone from src\/s\/Shelf\.java/);
});
