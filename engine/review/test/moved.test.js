// A method leaves its class and comes back in another way: that is never told as certain. Where it is simply gone, it is.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyzeChange } from '../src/graph/analyze.js';
import { parseDiff } from '../src/source/diff.js';
import { diffText, revParse } from '../src/source/git.js';
import { Repo } from '../src/source/repo.js';
import { summaryMarkdown, toSarif } from '../src/report/output.js';
import { makeRepo } from './helpers.js';

const ts = { 'shelf.ts': 'export class Shelf {\n  one() { return 1; }\n  far() { return 2; }\n}\n', 'b.ts': "import { Shelf } from './shelf';\nexport const all = (s: Shelf) => s.far();\n", 'more.ts': 'export {};\n' }, tsGone = 'export class Shelf {\n  one() { return 1; }\n}\n';
const py = { 'shelf.py': 'class Shelf:\n    def one(self):\n        return 1\n\n    def far(self):\n        return 2\n', 'b.py': 'from shelf import Shelf\n\ndef all(s: Shelf):\n    return s.far()\n', 'more.py': '' }, pyGone = 'class Shelf:\n    def one(self):\n        return 1\n';
const cs = { 'Shelf.cs': 'using Kit;\nnamespace S;\npublic class Shelf {\n  public int One() => 1;\n  public int Far() => 2;\n}\n', 'B.cs': 'using Kit;\nnamespace S;\npublic class B {\n  public int All(Shelf s) => s.Far();\n}\n' };
const java = { 's/Shelf.java': 'package s;\npublic class Shelf {\n  int one() { return 1; }\n  int far() { return 2; }\n}\n', 's/B.java': 'package s;\npublic class B {\n  int all(Shelf s) { return s.far(); }\n}\n' };
const go = { 'go.mod': 'module s\n\ngo 1.22\n', 'a.go': 'package s\n\ntype Shelf struct{}\n\nfunc (s Shelf) Far() int { return 2 }\n', 'b.go': 'package s\n\nfunc All(s Shelf) int { return s.Far() }\n' };

/** [name, where it is told, before, after] */
const CASES = [
  ['TypeScript, gone', 'facts', ts, { 'shelf.ts': tsGone }],
  // (the compiler rejects the call whatever a program puts there while it runs: a class has what is declared of it)
  ['TypeScript, on the prototype', 'facts', ts, { 'shelf.ts': `${tsGone}(Shelf.prototype as any).far = () => 2;\n` }],
  ['TypeScript, on the prototype from another file', 'facts', ts, { 'shelf.ts': tsGone, 'more.ts': "import { Shelf } from './shelf';\nObject.assign(Shelf.prototype, { far: () => 2 });\n", 'all.ts': "import './more';\nimport './b';\n" }],
  ['TypeScript, by a decorator', 'undecided', ts, { 'shelf.ts': `import { more } from 'kit';\n@more\n${tsGone}` }],
  ['TypeScript, declared elsewhere', 'nothing', ts, { 'shelf.ts': tsGone, 'more.ts': "import './shelf';\ndeclare module './shelf' { interface Shelf { far(): number } }\n" }],
  ['TypeScript, any name', 'undecided', ts, { 'shelf.ts': tsGone.replace('{\n', '{\n  [name: string]: any;\n') }],
  ['Python, gone', 'undecided', py, { 'shelf.py': pyGone }],
  ['Python, put there', 'undecided', py, { 'shelf.py': `${pyGone}\nShelf.far = lambda self: 2\n` }],
  ['Python, setattr from another file', 'undecided', py, { 'shelf.py': pyGone, 'more.py': 'from shelf import Shelf\n\nsetattr(Shelf, "far", lambda self: 2)\n' }],
  ['Python, by a decorator', 'undecided', py, { 'shelf.py': `from kit import more\n\n@more\n${pyGone}` }],
  ['C#, a library may have an extension', 'undecided', cs, { 'Shelf.cs': cs['Shelf.cs'].replace('  public int Far() => 2;\n', '') }],
  ['Java, gone', 'facts', java, { 's/Shelf.java': java['s/Shelf.java'].replace('  int far() { return 2; }\n', '') }],
  ['Java, a mark on the class', 'undecided', java, { 's/Shelf.java': java['s/Shelf.java'].replace('  int far() { return 2; }\n', '').replace('public class', '@Data public class') }],
  ['Go, gone', 'facts', go, { 'a.go': 'package s\n\ntype Shelf struct{}\n' }],
];
test('a method that leaves its class is told as certain only where nobody can have put it back', async () => {
  const wrong = [];
  for (const [name, want, before, after] of CASES) {
    const root = makeRepo(before, after), [base, head] = ['main', 'HEAD'].map((x) => revParse(root, x)), a = await analyzeChange(new Repo({ root, base, head }), parseDiff(diffText(root, base, head)));
    const got = ['facts', 'undecided'].filter((k) => a[k].some((f) => /^far$/i.test(f.symbol))).join() || 'nothing';
    if (got !== want) wrong.push(`${name}: ${got}, not ${want}`);
  }
  assert.deepEqual(wrong, []);
});
/** A file that goes and is still taken in: [name, where it is told, before, after, which file goes] */
const js = { 'a.js': 'export const pay = 1;\n', 'b.js': "import { pay } from './a.js';\nexport const b = pay;\n" }, pack = { 'shop/__init__.py': '', 'shop/a.py': 'pay = 1\n', 'shop/b.py': 'from shop.a import pay\n' };
const FILES = [
  ['JavaScript, gone', 'facts', js, {}, 'a.js'], ['JavaScript, a program writes it now', 'undecided', js, { '.gitignore': '/a.js\n' }, 'a.js'], ['JavaScript, there with another ending', 'undecided', { ...js, 'b.js': "import { pay } from './a';\n" }, { 'a.vue': '' }, 'a.js'],
  ['JavaScript, the program goes on without it', 'nothing', { ...js, 'b.js': "let a = null;\ntry { a = require('./a.js'); } catch { a = {}; }\nmodule.exports = a;\n" }, {}, 'a.js'],
  ['Python, built from C under its name', 'undecided', pack, { 'setup.py': "from setuptools import setup, Extension\nsetup(name='shop', ext_modules=[Extension('shop.a', ['src/a.c'])])\n" }, 'shop/a.py'],
  ['Python, gone', 'facts', pack, {}, 'shop/a.py'], ['Python, taken from its folder', 'facts', { ...pack, 'shop/b.py': 'from . import a\n' }, {}, 'shop/a.py'], ['Python, a program writes it now', 'undecided', pack, { '.gitignore': 'a.py\n' }, 'shop/a.py'],
  ['Python, a library may have the name', 'undecided', { 'a.py': 'pay = 1\n', 'b.py': 'from a import pay\n' }, {}, 'a.py'], ['Python, the folder looks elsewhere', 'undecided', pack, { 'shop/__init__.py': "__path__.append('more')\n" }, 'shop/a.py'], ['Python, only when it runs on one system', 'undecided', { ...pack, 'shop/b.py': 'import sys\nif sys.platform == "win32":\n    from shop.a import pay\n' }, {}, 'shop/a.py'],
];
test('a file that goes and is still taken in is told as certain only where nothing else can be meant and the program needs it', async () => {
  const wrong = [];
  for (const [name, want, before, after, remove] of FILES) {
    const root = makeRepo(before, after, { remove: [remove] }), [base, head] = ['main', 'HEAD'].map((x) => revParse(root, x)), a = await analyzeChange(new Repo({ root, base, head }), parseDiff(diffText(root, base, head)));
    const got = ['facts', 'undecided'].filter((k) => a[k].some((f) => f.kind === 'missing-file')).join() || 'nothing';
    if (got !== want) wrong.push(`${name}: ${got}, not ${want} ${a.undecided.map((f) => f.why)}`);
  }
  assert.deepEqual(wrong, []);
});
test('a file that the graph leaves out, because no person wrote it, is read before a finding is certain', async () => {
  const wrong = [], marks = { '.gitattributes': 'made/** linguist-generated\n*.pb.go linguist-generated\n' };
  for (const [name, before, after] of [
    ['Go, a part of the package', { ...marks, ...go }, { 'a.go': 'package s\n\ntype Shelf struct{}\n', 'a.pb.go': 'package s\n\nfunc (s Shelf) Far() int { return 2 }\n' }],
    ['TypeScript, declared for every object', { ...marks, ...ts }, { 'shelf.ts': tsGone, 'made/all.d.ts': 'interface Object { far(): number }\n' }],
    ['TypeScript, declared there', { ...marks, ...ts }, { 'shelf.ts': tsGone, 'made/more.d.ts': "import '../shelf';\ndeclare module '../shelf' { interface Shelf { far(): number } }\n" }],
    ['Python, put there', { ...marks, 'shop.py': 'def far():\n    return 1\n', 'b.py': 'from shop import far\n' }, { 'shop.py': '', 'made/more.py': 'import shop\nshop.far = 1\n' }],
    ['Java, a class between', { ...marks, ...java }, { 's/Shelf.java': 'package s;\npublic class Shelf extends Mid {\n  int one() { return 1; }\n}\n', 'made/s/Mid.java': 'package s;\npublic class Mid { int far() { return 2; } }\n' }],
  ]) {
    const root = makeRepo(before, after), [base, head] = ['main', 'HEAD'].map((x) => revParse(root, x)), a = await analyzeChange(new Repo({ root, base, head }), parseDiff(diffText(root, base, head)));
    if (a.facts.length) wrong.push(`${name}: ${a.facts.map((f) => f.detail)}`);
  }
  assert.deepEqual(wrong, []);
});
test('where it is not asked whether a method exists, the report says that', async () => {
  const said = async (before, after) => { const root = makeRepo(before, after), [base, head] = ['main', 'HEAD'].map((x) => revParse(root, x)); return (await analyzeChange(new Repo({ root, base, head }), parseDiff(diffText(root, base, head)))).noted.map((x) => `${x.file}: ${x.reason}`); };
  const cs = await said({ 'A.cs': 'class A { }\n', 'a.go': 'package a\n' }, { 'A.cs': 'class A { int One() => 1; }\n', 'a.go': 'package a\n\nfunc One() {}\n' });
  const report = { summary: { headline: 'Nothing found', walkthrough: [] }, findings: [], blast_radius: { changed_symbols: [], untouched_callers: 0, affected_files: [], routes: [], tests: [], cochange_missing: [] }, cost: { calls: [] }, mode: 'static', noted: [{ file: 'A.cs', reason: 'whether it exists was not checked' }] };
  assert.match(summaryMarkdown(report), /### Not checked\n- `A\.cs`: whether it exists was not checked/, 'in the pull request');
  assert.equal(toSarif(report).runs[0].invocations[0].toolExecutionNotifications[0].message.text, 'A.cs: whether it exists was not checked', 'and beside the results for another program');
  assert.deepEqual(cs, ['A.cs: whether a method that is called here exists was not checked: that is done for Go, Java, Python and TypeScript']);
});
