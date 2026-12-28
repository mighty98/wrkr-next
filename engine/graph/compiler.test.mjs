// Two questions: does the TypeScript compiler accept it, and what is there when the program runs? Which one a finding answers, and
// what can turn it (understood/ecma/names.mjs).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openGraph } from './index.mjs';
import { Compiler } from './which/tsconfig.mjs';

const open = (files) => openGraph(Object.entries(files).map(([path, text]) => ({ path, text })));
const word = (why, by) => (why === null ? (by ? 'the compiler rejects it' : 'not there when it runs') : why === false ? 'there' : 'not decided');
/** What is said of `pay` in b.ts or b.js, which takes it by its first line. */
const taken = async (files, at = files['b.ts'] ? 'b.ts' : 'b.js') => {
  const g = await open(files), l = g.proofs(at), one = [...l.loose, ...l.unsure].find((i) => i.name === 'pay');
  return one ? word(one.why || null, one.rejected) : 'there';
};
const gone = async (files, from = './a', at = files['b.ts'] ? 'b.ts' : 'b.js') => {
  const g = await open(files), i = { line: 1, from, name: 'pay' };
  return word(g.nowhere(at, i, 'a.ts'), g.nowhere(at, i, 'a.ts', 'rejects'));
};
const each = async (how, cases) => { const wrong = []; for (const [name, want, files, ...more] of cases) { const got = await how(files, ...more); if (got !== want) wrong.push(`${name}: ${got}, and it is: ${want}`); } assert.deepEqual(wrong, []); };

const a = 'export const other = 1;\n', b = "import { pay } from './a';\npay(1);\n", alias = { 'build.js': "import { build } from 'kit';\nbuild({ alias: { './a': './mine/a' } });\n" };
test('a name that is not given', () => each(taken, [
  ['TypeScript alone', 'the compiler rejects it', { 'a.ts': a, 'b.ts': b }],
  ['a bundler sends the address elsewhere, which the compiler does not follow', 'the compiler rejects it', { 'a.ts': a, 'b.ts': b, ...alias }],
  ['a test puts another file there', 'the compiler rejects it', { 'a.ts': a, 'b.ts': `${b}vi.mock('./a', () => ({ pay() {} }));\n` }],
  ['JavaScript asks for it', 'not there when it runs', { 'a.ts': a, 'b.js': b }],
  ['JavaScript asks for it, and a bundler sends the address elsewhere', 'not decided', { 'a.ts': a, 'b.js': b, ...alias }],
  ['what JavaScript gives is not checked by the compiler', 'not there when it runs', { 'a.js': a, 'b.ts': b }],
  ['the same, and a bundler sends the address elsewhere', 'not decided', { 'a.js': a, 'b.ts': b, ...alias }],
  ['JavaScript stands behind a file that passes it on', 'not there when it runs', { 'c.js': a, 'a.ts': "export * from './c';\n", 'b.ts': b }],
  ['what require gives can be anything to the compiler', 'not there when it runs', { 'a.ts': a, 'b.ts': "const { pay } = require('./a');\nexport const c = pay(1);\n" }],
  ['the compiler is told to be silent', 'not decided', { 'a.ts': a, 'b.ts': `// @ts-ignore\n${b}` }],
  ['another file declares it', 'not decided', { 'a.ts': a, 'b.ts': b, 'c.d.ts': "import './a';\ndeclare module './a' { export function pay(n: number): void }\n" }],
]));

test('a file that is not there', () => each(gone, [
  ['TypeScript alone', 'the compiler rejects it', { 'b.ts': b }],
  ['a bundler sends the address elsewhere', 'the compiler rejects it', { 'b.ts': b, ...alias }],
  ['the same for JavaScript', 'not decided', { 'b.js': b, ...alias }],
  ['taken in without a name: the compiler says nothing', 'not there when it runs', { 'b.ts': "import './a';\nexport {};\n" }],
  ['by require', 'not there when it runs', { 'b.ts': "const { pay } = require('./a');\nexport const c = pay(1);\n" }],
  ['every such address is declared', 'not decided', { 'b.ts': "import pay from './a.svg';\nexport const c = pay;\n", 'c.d.ts': "declare module '*.svg' { const s: string; export default s }\n" }, './a.svg'],
]));

/** `pay()` with nothing before it, in b.ts or b.js. */
const free = async (files, at = files['b.ts'] ? 'b.ts' : 'b.js') => { const g = await open(files), x = g.alive(at, 1, 'pay'); return x === true ? 'there' : x?.why ? 'not decided' : x?.rejected ? 'the compiler rejects it' : 'not there when it runs'; };
const use = 'export const c = () => pay(1);\n', both = { 'all.ts': "import './b';\nimport './c';\n" };
test('a name that nothing in the file declares', () => each(free, [
  ['TypeScript alone', 'the compiler rejects it', { 'b.ts': use }],
  ['put on the global object while the program runs', 'the compiler rejects it', { 'b.ts': use, 'c.js': 'globalThis.pay = () => 1;\n', ...both }],
  ['the same for JavaScript', 'not decided', { 'b.js': use, 'c.js': 'globalThis.pay = () => 1;\n', ...both }],
  ['a file that is never loaded with it declares it for everybody', 'not decided', { 'b.ts': use, 'c.ts': 'export {};\ndeclare global { function pay(n: number): void }\n' }],
  ['a tool can take it in without an import, and declares it then', 'not decided', { 'b.ts': use, 'c.ts': 'export const pay = () => 1;\n' }],
]));

test('JavaScript: what is done to the names of everybody counts in the programs that load it', () => each(free, [
  ['a page that loads both', 'not decided', { 'b.js': use, 'put.js': 'globalThis.pay = () => 1;\n', 'shop.html': '<script src="b.js"></script>\n<script src="put.js"></script>\n' }],
  ['a page of its own', 'not there when it runs', { 'b.js': use, 'put.js': 'globalThis.pay = () => 1;\n', 'shop.html': '<script src="b.js"></script>\n', 'story.html': '<script src="put.js"></script>\n' }],
  ['a text that names the file may load it', 'not decided', { 'b.js': use, 'put.js': 'globalThis.pay = () => 1;\n', 'run.yaml': 'load: "put.js"\n' }],
  ['the folder is taken in as a whole', 'not decided', { 'b.js': "const c = () => pay(1); require.context('.', true, /\\.js$/); export { c };\n", 'put.js': 'globalThis.pay = () => 1;\n' }, 'b.js'],
  ['only some files of the folder are', 'not there when it runs', { 'b.js': "const c = () => pay(1); require.context('.', true, /extensions\\/index\\.js$/); export { c };\n", 'put.js': 'globalThis.pay = () => 1;\n' }],
]));

test('which files the settings of the compiler list, as TypeScript itself has it', async (t) => {
  const ts = await import('typescript').then((m) => m.default, () => null), { sys, parseJsonConfigFileContent } = ts || {};
  if (!sys || !parseJsonConfigFileContent) return t.skip('there is no TypeScript here that can be asked');
  const paths = ['src/a.ts', 'src/in/b.ts', 'src/in/b.test.ts', 'c.ts', 'lib/d.ts'];
  for (const own of [{}, { include: ['src'] }, { include: ['src/*'] }, { include: ['src/**/*.ts'], exclude: ['**/*.test.ts'] }, { files: ['c.ts'] }, { files: ['c.ts'], include: ['lib'] }, { exclude: ['src/in'] }, { include: ['./src/**/b.ts'] }, { include: ['?.ts'] }, { files: [] , include: ['l*/*'] }]) {
    const text = (p) => (p === 'tsconfig.json' ? JSON.stringify(own) : null), here = new Compiler({ paths: ['tsconfig.json', ...paths], text, home: () => null });
    const host = { useCaseSensitiveFileNames: true, fileExists: () => true, readFile: () => null, readDirectory: (dir, ends, out, into) => ts.matchFiles('/p', ends, out, into, true, '/p', undefined, (d) => { const at = d.replace(/^\/p\/?/, ''), l = paths.filter((p) => !at || p.startsWith(`${at}/`)).map((p) => p.slice(at ? at.length + 1 : 0)); return { files: l.filter((p) => !p.includes('/')), directories: [...new Set(l.filter((p) => p.includes('/')).map((p) => p.split('/')[0]))] }; }, (x) => x) };
    assert.deepEqual(paths.filter((p) => here.lists(p)), parseJsonConfigFileContent(own, host, '/p').fileNames.map((p) => p.replace(/^\/p\//, '')).sort((x, y) => paths.indexOf(x) - paths.indexOf(y)), JSON.stringify(own));
  }
});
