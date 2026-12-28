// A method that is called and does not stand in the class: is it told as missing, as not decided, or not at all?
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openGraph } from './index.mjs';

/** 'missing', 'not decided' or 'nothing', for the call of `far` in these files. */
async function said(files) {
  const g = await openGraph(Object.entries(files).map(([path, text]) => ({ path, text })));
  const l = Object.keys(files).flatMap((p) => g.proofs(p).missing).filter((m) => m.name === 'far');
  return !l.length ? 'nothing' : l.some((m) => !m.why) ? 'missing' : 'not decided';
}
const all = async (cases) => { const wrong = []; for (const [name, want, files] of cases) { const got = await said(files); if (got !== want) wrong.push(`${name}: ${got}, not ${want}`); } assert.deepEqual(wrong, []); };

const ts = { 'shelf.ts': 'export class Shelf { one() { return 1; } }\n', 'b.ts': "import { Shelf } from './shelf';\nexport const b = new Shelf().far();\n" };
test('TypeScript: missing where everybody who can add it is seen and nobody does', () => all([
  ['nobody', 'missing', ts],
  ['a field that says what it holds', 'missing', { ...ts, 'b.ts': "import { Shelf } from './shelf';\nexport class B {\n  constructor(private s: Shelf) {}\n  all() { return this.s.far(); }\n}\n" }],
  ['a field that may hold something else', 'not decided', { ...ts, 'b.ts': "import { Shelf } from './shelf';\nexport class B {\n  s: any = new Shelf();\n  all() { return this.s.far(); }\n}\n" }],
  ['plain JavaScript has the class', 'not decided', { 'shelf.js': ts['shelf.ts'], 'b.ts': ts['b.ts'] }],
  ['declared for every object', 'nothing', { ...ts, 'c.ts': 'export {};\ndeclare global { interface Object { far(): number } }\n' }],
  ['declared where the class stands', 'nothing', { ...ts, 'c.ts': "import './shelf';\ndeclare module './shelf' { interface Shelf { far(): number } }\n" }],
  ['declared where the class is passed on', 'nothing', { ...ts, 'index.ts': "export * from './shelf';\n", 'c.ts': "import './index';\ndeclare module './index' { interface Shelf { far(): number } }\n" }],
  ['declared where it is passed on under another name', 'nothing', { ...ts, 'index.ts': "export { Shelf as Rack } from './shelf';\n", 'c.ts': "import './index';\ndeclare module './index' { interface Rack { far(): number } }\n" }],
  ['something else is declared for it, and that takes in a library', 'not decided', { ...ts, 'c.ts': "import { Far } from 'kit';\nimport './shelf';\ndeclare module './shelf' { interface Shelf extends Far { near(): number } }\n" }],
  ['declared for another class', 'missing', { ...ts, 'other.ts': 'export class Other {}\n', 'c.ts': "import './other';\ndeclare module './other' { interface Other { far(): number } }\n" }],
  // (a TypeScript file asks whether the compiler accepts it: understood/ecma/names.mjs)
  ['put into the prototype by a cast, which the compiler does not see', 'missing', { ...ts, 'c.ts': "import { Shelf } from './shelf';\n(Shelf.prototype as any).far = () => 1;\n", 'all.ts': "import './c';\nimport './b';\n" }],
  ['put into the prototype, in a file that nothing loads together with it', 'missing', { ...ts, 'c.ts': "import { Shelf } from './shelf';\n(Shelf.prototype as any).far = () => 1;\n" }],
  ['put into the prototype with others', 'missing', { ...ts, 'c.ts': "import { Shelf } from './shelf';\nObject.assign(Shelf.prototype, { far: () => 1 });\n", 'all.ts': "import './c';\nimport './b';\n" }],
  ['put into the class itself by a cast', 'missing', { ...ts, 'all.ts': "import './c';\nimport './b';\n", 'b.ts': "import { Shelf } from './shelf';\nexport const b = Shelf.far();\n", 'c.ts': "import { Shelf } from './shelf';\n(Shelf as any).far = () => 1;\n" }],
  ['an index signature', 'nothing', { ...ts, 'shelf.ts': 'export class Shelf { [name: string]: any; one() { return 1; } }\n' }],
  ['a decorator', 'not decided', { ...ts, 'shelf.ts': "import { more } from 'kit';\n@more\nexport class Shelf { one() { return 1; } }\n" }],
  ['a decorator behind the export', 'not decided', { ...ts, 'shelf.ts': "import { more } from 'kit';\nexport @more class Shelf { one() { return 1; } }\n" }],
  ['a parent from a library', 'nothing', { ...ts, 'shelf.ts': "import { Base } from 'kit';\nexport class Shelf extends Base { one() { return 1; } }\n" }],
]));

const py = { 'shelf.py': 'class Shelf:\n    def one(self):\n        return 1\n', 'b.py': 'from shelf import Shelf\n\ndef b():\n    return Shelf().far()\n' };
test('Python: missing where no line puts it there', () => all([
  ['nobody', 'missing', py], ['put there elsewhere', 'not decided', { ...py, 'c.py': 'from shelf import Shelf\nShelf.far = lambda self: 1\nsetattr(Shelf, "far", 1)\n' }],
  ['a metaclass or a decorator', 'nothing', { ...py, 'shelf.py': 'from kit import more\n@more\nclass Shelf(metaclass=more):\n    pass\n' }],
  ['its own names for every object', 'nothing', { ...py, 'b.py': 'from shelf import Shelf\n\ndef far():\n    return Shelf().__reduce__()\n' }],
]));

test('Kotlin and C#: a library can have it for every class, so nothing is said', () => all([
  ['Kotlin', 'nothing', { 'Shelf.kt': 'package s\nimport kit.far\nclass Shelf\nfun b() = Shelf().far()\n' }],
  ['C#', 'nothing', { 'Shelf.cs': 'using Kit;\nnamespace S;\npublic class Shelf { public object B() => new Shelf().far(); }\n' }],
]));

const java = (mark) => ({ 'Shelf.java': `package s;\n${mark}public class Shelf { int one() { return 1; } }\n`, 'B.java': 'package s;\npublic class B { int b() { return new Shelf().far(); } }\n' });
test('Java: missing, unless the class has a mark by which Lombok writes into it', () => all([
  ['nobody', 'missing', java('')], ['a mark of the language', 'missing', java('@Deprecated ')], ['a mark from elsewhere', 'missing', java('import kit.Entity;\n@Entity ')], ['one that comes from nowhere', 'not decided', java('@Entity ')], ['one of Lombok', 'not decided', java('@lombok.Data ')],
]));
