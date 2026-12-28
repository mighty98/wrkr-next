// What is told of a name that is gone, or of arguments that do not fit, hangs on which file or package the language takes, on
// whether something can have been changed or given from elsewhere, and on files that nobody sees. Programs that run or compile
// after the change, and beside them the same mistake where nothing speaks against it: that one stays certain.
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyzeChange } from '../src/graph/analyze.js';
import { parseDiff } from '../src/source/diff.js';
import { diffText, revParse } from '../src/source/git.js';
import { Repo } from '../src/source/repo.js';
import { makeRepo } from './helpers.js';

test('Where nothing can be written into the project the same is found', async () => {
  const pay = 'export const pay = 1;\n', root = makeRepo({ '.wrkr': 'a file where the folder would be\n', 'src/pay.ts': `${pay}export const z = 1;\n`, 'src/b.ts': "import { pay } from './pay';\nexport const b = pay;\n" }, { 'src/pay.ts': 'export const z = 1;\n' });
  const [base, head] = ['main', 'HEAD'].map((x) => revParse(root, x)), r = await analyzeChange(new Repo({ root, base, head }), parseDiff(diffText(root, base, head)));
  assert.deepEqual([r.facts.length, r.partly], [1, null]);
});

/** 'certain', 'not decided' or 'nothing', for a change. */
async function told(before, after, remove = [], kept = []) {
  const root = makeRepo(before, after, { remove }), git = (args, input) => execFileSync('git', args, { cwd: root, encoding: 'utf8', input }).trim();
  // (kept by git as a link to another place, or as another repository, on every system)
  for (const [path, to] of kept) git(['update-index', '--add', '--cacheinfo', to ? `120000,${git(['hash-object', '-w', '--stdin'], to)},${path}` : `160000,${'1'.repeat(40)},${path}`]);
  if (kept.length) git(['commit', '-qm', 'kept']);
  const [base, head] = ['main', 'HEAD'].map((x) => revParse(root, x));
  const r = await analyzeChange(new Repo({ root, base, head }), parseDiff(diffText(root, base, head)));
  for (const f of r.undecided) { assert.ok(f.stops.length && f.stops.every((s) => s.what && 'file' in s && 'line' in s), JSON.stringify(f)); assert.ok(f.why, f.detail); }
  return r.facts.length ? 'certain' : r.undecided.length ? 'not decided' : 'nothing';
}
const all = (cases) => async () => { const wrong = []; for (const [name, want, ...change] of cases) { const got = await told(...change); if (!want.split(' or ').includes(got)) wrong.push(`${name}: ${got}, not ${want}`); } assert.deepEqual(wrong, []); };
const RIGHT = 'not decided or nothing';

const lib = 'package lib\n\ntype S struct{ A int }\n\nfunc (s S) Far() int { return s.A }\n\nfunc Pay() int { return 1 }\n', lib0 = 'package lib\n\ntype S struct{ A int }\n';
const shop = (mod = '', more = {}) => ({ 'go.mod': `module m\n\ngo 1.22\n\nrequire e.com/lib v1.0.0\n${mod}`, 'lib/go.mod': 'module e.com/lib\n\ngo 1.22\n', 'lib/a.go': lib, 'c/c.go': 'package c\n\nimport "e.com/lib"\n\nfunc C(s lib.S) int { return s.Far() + lib.Pay() }\n', ...more });
test('Go: a module of the project is only what is built where something leads to its folder', all([
  ['the published version', RIGHT, shop(), { 'lib/a.go': lib0 }],
  ['a copy in vendor', RIGHT, shop('', { 'vendor/modules.txt': '# e.com/lib v1.0.0\n## explicit; go 1.22\ne.com/lib\n', 'vendor/e.com/lib/a.go': lib }), { 'lib/a.go': lib0 }],
  ['replaced by another folder', RIGHT, shop('replace e.com/lib => ./third/lib\n', { 'third/lib/go.mod': 'module e.com/lib\n', 'third/lib/a.go': lib }), { 'lib/a.go': lib0 }],
  ['replaced by a version of something else', RIGHT, shop('replace e.com/lib => e.com/fork v1.2.0\n'), { 'lib/a.go': lib0 }],
  ['replaced for one version', RIGHT, shop('replace e.com/lib v0.9.0 => ./lib\n'), { 'lib/a.go': lib0 }],
  ['go.work has both', 'certain', shop('', { 'go.work': 'go 1.22\n\nuse (\n\t.\n\t./lib // beside it\n)\n' }), { 'lib/a.go': lib0 }],
  ['go.work has only one of them', RIGHT, shop('', { 'go.work': 'go 1.22\n\nuse .\n' }), { 'lib/a.go': lib0 }],
  ['replaced by it', 'certain', shop('replace (\n\te.com/lib => ./lib\n)\n'), { 'lib/a.go': lib0 }],
  ['a word in go.mod that nobody here has heard of', RIGHT, shop('replace e.com/lib => ./lib\nswap e.com/lib ./third\n'), { 'lib/a.go': lib0 }],
  ['a folder with a module of its own is no part of the one around it', RIGHT, { 'go.mod': 'module m\n', 'in/go.mod': 'module m/in\n', 'in/a.go': lib.replace('package lib', 'package in'), 'c/c.go': 'package c\n\nimport "m/in"\n\nfunc C() int { return in.Pay() }\n' }, { 'in/a.go': 'package in\n' }],
]));

const S = lib.replace('package lib', 'package in'), S0 = lib0.replace('package lib', 'package in'), own = { 'go.mod': 'module m\n\ngo 1.22\n', 'in/a.go': S, 'in/b.go': 'package in\n\nfunc B(s S) int { return s.Far() }\n' };
const mock = (mark) => ({ 'in/a_mock.go': `${mark}package in\n\ntype Mock struct{}\n` });
test('Go: a part of the package that nobody sees', all([
  ['alone', 'certain', own, { 'in/a.go': S0 }],
  ['git leaves such files out', 'certain', own, { 'in/a.go': S0, '.gitignore': '*_gen.go\n' }],
  ['git leaves them out in another folder', 'certain', own, { 'in/a.go': S0, '.gitignore': '/out/zz_*.go\n*.exe\nvendor/\n.env*\n' }],
  ['git takes them in again', 'certain', own, { 'in/a.go': S0, '.gitignore': '*_gen.go\n!*_gen.go\n' }],
  ['the only such file is there', 'certain', { ...own, 'in/wire_gen.go': 'package in\n' }, { 'in/a.go': S0, '.gitignore': '/in/wire_gen.go\n' }],
  ['a function of the package', 'certain', { ...own, 'c/c.go': 'package c\n\nimport "m/in"\n\nfunc C() int { return in.Pay() }\n' }, { 'in/a.go': `${S0}\nfunc (s S) Far() int { return s.A }\n`, '.gitignore': '*.pb.go\n' }],
  ['a call with too many arguments, beside such a program: the language allows no second function of the name', 'certain', { ...own, 'c/c.go': 'package c\n\nimport "m/in"\n\nfunc C() int { return in.Pay(1) }\n', 'in/a.go': `//go:generate go run ../tools/far\n${S0}\nfunc Pay(a int) int { return a }\n` }, { 'in/a.go': `//go:generate go run ../tools/far\n${S0}\nfunc Pay() int { return 1 }\n` }],
  ['a program writes into it', RIGHT, own, { 'in/a.go': `//go:generate go run ../tools/far\n${S0}` }],
  ['what the program writes is there', 'certain', own, { 'in/a.go': `//go:generate mockgen -source=a.go -destination=a_mock.go\n${S0}`, ...mock('// Code generated by MockGen. DO NOT EDIT.\n\n') }],
  ['the same, and the folder is named apart from the file', 'certain', { ...own, 'in/a_mock.go': '// Code generated by mockery. DO NOT EDIT.\n\npackage in\n' }, { 'in/a.go': `//go:generate mockery --name S --output ./ --filename a_mock.go\n${S0}` }],
  ['it writes into a folder below', 'certain', { ...own, 'in/fakes/x.go': 'package fakes\n', 'c/c.go': '//go:generate go run ../tools/far -out ../in/fakes\npackage c\n' }, { 'in/a.go': S0 }],
  ['it writes into this one from elsewhere', RIGHT, { ...own, 'c/c.go': '//go:generate go run ../tools/far -out ../in\npackage c\n' }, { 'in/a.go': S0 }],
  ['the file it names is no result', RIGHT, own, { 'in/a.go': `//go:generate go run a_mock.go\n${S0}`, ...mock('') }],
]));

const pk = JSON.stringify, pay = 'export const pay = 1;\nexport const z = 1;\n', pay0 = 'export const z = 1;\n', takes = "import { pay } from '@x/pay';\nexport const b = pay;\n";
const space = (app, version = '2.0.0', more = {}) => ({ 'package.json': pk({ workspaces: ['packages/*'] }), 'packages/pay/package.json': pk({ name: '@x/pay', version, main: 'index.ts' }), 'packages/pay/index.ts': pay, 'packages/app/package.json': pk({ name: 'app', dependencies: app }), 'packages/app/b.ts': takes, ...more });
const near = { 'src/pay.ts': 'export const pay = 1;\n', 'src/b.ts': "import { pay } from './pay';\nexport const b = pay;\n" };
const lay = (file, options, more = {}) => ({ ...near, [file]: JSON.stringify({ compilerOptions: options, include: ['../src', '../gen'] }), ...more });
test('TypeScript: settings count wherever they lie, and what they are called', all([
  ['folders laid over each other, in a folder beside', RIGHT, lay('config/tsconfig.app.json', { rootDirs: ['../src', '../gen'] }), { 'gen/pay.ts': 'export const pay = 1;\n' }, ['src/pay.ts']],
  ['the same in a file of any name', RIGHT, lay('build/ts.json', { rootDirs: ['../src', '../gen'] }), { 'gen/pay.ts': 'export const pay = 1;\n' }, ['src/pay.ts']],
  ['the same further up, behind others that are nearer', RIGHT, { ...near, 'src/tsconfig.json': '{ "compilerOptions": { "strict": true } }', 'tsconfig.build.json': '{ "compilerOptions": { "rootDirs": ["src", "gen"] } }' }, { 'gen/pay.ts': 'export const pay = 1;\n' }, ['src/pay.ts']],
  ['files for one platform, in a folder beside', RIGHT, lay('config/tsconfig.ios.json', { moduleSuffixes: ['.ios', ''] }, { 'src/pay.ios.ts': 'export const pay = 1;\n' }), { 'src/pay.ts': 'export {};\n' }],
  ['a name leads elsewhere by one of two', RIGHT, { 'src/pay.ts': near['src/pay.ts'], 'src/b.ts': near['src/b.ts'].replace('./pay', '~/pay'), 'mock/pay.ts': near['src/pay.ts'], 'tsconfig.json': '{ "compilerOptions": { "paths": { "~/*": ["./src/*"] } } }', 'build/ts.json': '{ "compilerOptions": { "paths": { "~/*": ["../mock/*"] } }, "include": ["../src"] }' }, { 'src/pay.ts': 'export {};\n' }],
  ['both lead to the same', 'certain', { 'src/pay.ts': near['src/pay.ts'], 'src/b.ts': near['src/b.ts'].replace('./pay', '~/pay'), 'tsconfig.json': '{ "compilerOptions": { "paths": { "~/*": ["./src/*"] } } }', 'build/ts.json': '{ "compilerOptions": { "paths": { "~/*": ["../src/*"] } }, "include": ["../src"] }' }, { 'src/pay.ts': 'export {};\n' }],
  ['settings of another folder', 'certain', { ...near, 'other/tsconfig.json': '{ "compilerOptions": { "rootDirs": ["src", "gen"], "moduleRoads": 1 } }' }, { 'x.ts': 'export {};\n' }, ['src/pay.ts']],
]));
const apartFrom = { 'lib/pay.ts': near['src/pay.ts'], 'src/b.ts': near['src/b.ts'].replace('./pay', '../lib/pay') };
test('What git keeps as a link or as another repository is not followed', all([
  ['a file is a link', RIGHT, near, { 'src/core.ts': near['src/pay.ts'] }, ['src/pay.ts'], [['src/pay.ts', 'core.ts']]],
  ['a folder is one', RIGHT, apartFrom, { 'shared/pay.ts': near['src/pay.ts'] }, ['lib/pay.ts'], [['lib', 'shared']]],
  ['a folder is another repository', RIGHT, apartFrom, { 'x.ts': 'export {};\n' }, ['lib/pay.ts'], [['lib']]],
  ['the folder is gone, and that is all', 'certain', apartFrom, { 'x.ts': 'export {};\n' }, ['lib/pay.ts']],
  ['a link elsewhere', 'certain', near, { 'x.ts': 'export {};\n' }, ['src/pay.ts'], [['docs', 'src']]],
]));
const js = { 'package.json': '{ "type": "module" }', 'src/pay.js': 'export const pay = 1;\n', 'src/b.js': "import { pay } from './pay.js';\nconsole.log(pay);\n", 'src/x.js': 'export {};\n' };
test('JavaScript: something is seen that can turn an address', all([
  ['nothing is', 'certain', js, { 'src/x.js': "import { pay } from './pay.js';\nimport { isBuiltin } from 'node:module';\nconsole.log(pay, isBuiltin('fs'));\n" }, ['src/pay.js']],
  ['a hook of Node', RIGHT, js, { 'src/x.js': "import { register } from 'node:module';\nregister('./own.js', import.meta.url);\n", 'src/all.js': "import './x.js';\nimport './b.js';\n" }, ['src/pay.js']],
  ['the same, in a run of its own', 'certain', js, { 'src/x.js': "import { register } from 'node:module';\nregister('./own.js', import.meta.url);\n" }, ['src/pay.js']],
  ['the same, and the program is started with it', RIGHT, js, { 'src/x.js': "import { register } from 'node:module';\nregister('./own.js', import.meta.url);\n", 'package.json': '{ "type": "module", "scripts": { "start": "node --import ./src/x.js src/b.js" } }' }, ['src/pay.js']],
  ['the same in an older way', RIGHT, js, { 'src/x.js': "import Module from 'module';\nModule._resolveFilename = () => 'x';\n", 'src/all.js': "import './x.js';\nimport './b.js';\n" }, ['src/pay.js']],
  ['a test takes another file for it, by its address', RIGHT, js, { 'src/pay.test.js': "import { vi } from 'vitest';\nvi.mock('./pay.js', () => ({ pay: 1 }));\n" }, ['src/pay.js']],
  ['the same, by an import', RIGHT, js, { 'src/pay.test.js': "import { vi } from 'vitest';\nvi.mock(import('./pay.js'), () => ({ pay: 1 }));\n" }, ['src/pay.js']],
  ['it is loaded there when it is needed', 'certain', js, { 'src/x.js': "export const x = async () => (await import('./pay.js')).pay;\n" }, ['src/pay.js']],
  ['the address is named to a tool', RIGHT, js, { 'pack.config.js': "export default { alias: { './pay.js': './lib/pay.js' } };\n" }, ['src/pay.js']],
]));
test('npm: a package of the project is only what is taken where the workspace links it', all([
  ['an example outside of the workspace', RIGHT, { ...space({}), 'examples/app/package.json': pk({ name: 'x', dependencies: { '@x/pay': '1.0.0' } }), 'examples/app/b.ts': takes, 'packages/app/b.ts': '' }, { 'packages/pay/index.ts': pay0 }],
  ['another version is asked for', RIGHT, space({ '@x/pay': '^1.0.0' }), { 'packages/pay/index.ts': pay0 }],
  ['a member', 'certain', space({ '@x/pay': 'workspace:*' }), { 'packages/pay/index.ts': pay0 }],
  ['a member, by a version before the first one', 'certain', space({ '@x/pay': '2.0.0-pre' }, '2.0.0-pre'), { 'packages/pay/index.ts': pay0 }],
  ['a member, by its version', 'certain', space({ '@x/pay': '^2.0.0' }), { 'packages/pay/index.ts': pay0 }],
  ['another version is written down for all', RIGHT, { ...space({ '@x/pay': '^2.0.0' }), 'package.json': pk({ workspaces: ['packages/*'], resolutions: { '@x/pay': '0.9.0' } }) }, { 'packages/pay/index.ts': pay0 }],
  ['the same for npm', RIGHT, { ...space({ '@x/pay': '^2.0.0' }), 'package.json': pk({ workspaces: ['packages/*'], overrides: { app: { '@x/pay@^2': 'npm:pay@1' } } }) }, { 'packages/pay/index.ts': pay0 }],
  ['another version of something else is', 'certain', { ...space({ '@x/pay': '^2.0.0' }), 'package.json': pk({ workspaces: ['packages/*'], resolutions: { '@x/pay-old': '0.9.0', left: '1' } }) }, { 'packages/pay/index.ts': pay0 }],
  ['its files are elsewhere for some versions of TypeScript', RIGHT, space({ '@x/pay': '^2.0.0' }, '2.0.0', { 'packages/pay/package.json': pk({ name: '@x/pay', version: '2.0.0', types: 'index.ts', typesVersions: { '*': { 'index.ts': ['new/index.ts'] } } }), 'packages/pay/new/index.ts': pay }), { 'packages/pay/index.ts': pay0 }],
  ['an entry that nobody here has heard of names another file', RIGHT, space({ '@x/pay': '^2.0.0' }, '2.0.0', { 'packages/pay/package.json': pk({ name: '@x/pay', version: '2.0.0', main: 'index.ts', 'own:entry': './new/index.ts' }), 'packages/pay/new/index.ts': pay }), { 'packages/pay/index.ts': pay0 }],
  ['the same, for one of its files', RIGHT, space({ '@x/pay': '^2.0.0' }, '2.0.0', { 'packages/pay/package.json': pk({ name: '@x/pay', version: '2.0.0', main: 'index.ts', own: { './index.ts': './new/index.ts' } }), 'packages/pay/new/index.ts': pay }), { 'packages/pay/index.ts': pay0 }],
  ['a setting there goes by the name of a file', 'certain', space({ '@x/pay': '^2.0.0' }, '2.0.0', { 'packages/pay/package.json': pk({ name: '@x/pay', version: '2.0.0', main: 'index.ts', own: { seed: 'run it' } }), 'packages/pay/seed.ts': pay }), { 'packages/pay/index.ts': pay0 }],
  ['the same, and what it names is no file', 'certain', space({ '@x/pay': '^2.0.0' }, '2.0.0', { 'packages/pay/package.json': pk({ name: '@x/pay', version: '2.0.0', main: 'index.ts', own: { level: 'high' } }) }), { 'packages/pay/index.ts': pay0 }],
  ['a plugin of yarn, which only prints', 'certain', space({ '@x/pay': '^2.0.0' }, '2.0.0', { '.yarnrc.yml': 'nodeLinker: pnp\nplugins:\n  - path: .yarn/plugins/out.cjs\n    spec: "https://x.dev/out"\n', '.yarn/plugins/out.cjs': 'module.exports = { name: "out", factory: () => ({ commands: [] }) };\n' }), { 'packages/pay/index.ts': pay0 }],
  ['a plugin of yarn: what it did stands in the lockfile', 'certain', space({ '@x/pay': '^2.0.0' }, '2.0.0', { '.yarnrc.yml': 'plugins:\n  - path: .yarn/plugins/own.cjs\n', '.yarn/plugins/own.cjs': 'module.exports = { name: "own", factory: () => ({ hooks: { reduceDependency: (d) => d } }) };\n' }), { 'packages/pay/index.ts': pay0 }],
  ['a list of packages that Next compiles too', 'certain', space({ '@x/pay': '^2.0.0' }, '2.0.0', { 'packages/app/next.config.js': "module.exports = { transpilePackages: ['@x/pay'] };\n" }), { 'packages/pay/index.ts': pay0 }],
  ['a list under a key that nobody here has heard of', RIGHT, space({ '@x/pay': '^2.0.0' }, '2.0.0', { 'packages/app/next.config.js': "module.exports = { swapPackages: ['@x/pay', '@x/other'] };\n" }), { 'packages/pay/index.ts': pay0 }],
  ['names that webpack leaves as they are', 'certain', space({ '@x/pay': '^2.0.0' }, '2.0.0', { 'packages/app/webpack.config.ts': "export default { externals: ['@x/pay', ({ request }, done) => done()] };\n" }), { 'packages/pay/index.ts': pay0 }],
  ['webpack takes another one for it', RIGHT, space({ '@x/pay': '^2.0.0' }, '2.0.0', { 'packages/app/webpack.config.ts': "export default { externals: { '@x/pay': 'other' } };\n" }), { 'packages/pay/index.ts': pay0 }],
  ['a module that is made with it (AMD)', 'certain', space({ '@x/pay': '^2.0.0' }, '2.0.0', { 'packages/app/own.js': "define(['@x/pay'], function (pay) { return pay; });\n" }), { 'packages/pay/index.ts': pay0 }],
  ['the same, and the function is one of the project', RIGHT, space({ '@x/pay': '^2.0.0' }, '2.0.0', { 'packages/app/own.js': "import { define } from './swap';\ndefine(['@x/pay'], './x.js');\n", 'packages/app/swap.js': 'export function define(a, b) { globalThis.swap = [a, b]; }\n' }), { 'packages/pay/index.ts': pay0 }],
  ['its own content is put under its address', 'certain', space({ '@x/pay': '^2.0.0' }, '2.0.0', { 'packages/app/own.ts': "import * as all from '@x/pay';\nexport const shared = { '@x/pay': all };\n" }), { 'packages/pay/index.ts': pay0 }],
  ['something else is', RIGHT, space({ '@x/pay': '^2.0.0' }, '2.0.0', { 'packages/app/own.ts': "import * as all from './b';\nexport const shared = { '@x/pay': all };\n" }), { 'packages/pay/index.ts': pay0 }],
  ['it stands in a sentence', 'certain', space({ '@x/pay': '^2.0.0' }, '2.0.0', { 'packages/app/own.ts': "import { old } from './old';\nexport const f = () => old('f', '@x/pay');\n", 'packages/app/old.ts': 'export const old = (a: string, b?: string) => {\n  let m = `${a} is old`;\n  if (b) {\n    m += `, take ${b}`;\n  }\n  console.warn(m);\n};\n' }), { 'packages/pay/index.ts': pay0 }],
  ['the same, and it is also kept', RIGHT, space({ '@x/pay': '^2.0.0' }, '2.0.0', { 'packages/app/own.ts': "import { old } from './old';\nexport const f = () => old('f', '@x/pay');\n", 'packages/app/old.ts': 'export const old = (a: string, b: string) => {\n  console.warn(`take ${b}`);\n  (globalThis as any).swap = b;\n};\n' }), { 'packages/pay/index.ts': pay0 }],
  ['settings that are no program send it elsewhere', RIGHT, space({ '@x/pay': '^2.0.0' }, '2.0.0', { 'packages/app/.babelrc': '{ "plugins": [["module-resolver", { "alias": { "@x/pay": "./own/pay" } }]] }\n' }), { 'packages/pay/index.ts': pay0 }],
  ['they only name its version', 'certain', space({ '@x/pay': '^2.0.0' }, '2.0.0', { 'versions.json': '{ "@x/pay": "2.0.0" }\n' }), { 'packages/pay/index.ts': pay0 }],
  ['a member takes itself in', 'certain', space({}, '2.0.0', { 'packages/pay/own.ts': takes, 'packages/app/b.ts': '' }), { 'packages/pay/index.ts': pay0 }],
  ['the same, and there is no workspace', RIGHT, { ...space({}, '2.0.0', { 'packages/pay/own.ts': takes, 'packages/app/b.ts': '' }), 'package.json': '{}' }, { 'packages/pay/index.ts': pay0 }],
  ['any version', 'certain', space({ '@x/pay': '*' }), { 'packages/pay/index.ts': pay0 }],
  ['a folder is named', 'certain', { ...space({ '@x/pay': 'file:../pay' }), 'package.json': '{}' }, { 'packages/pay/index.ts': pay0 }],
  ['another folder is named', RIGHT, space({ '@x/pay': 'link:../../old/pay' }, '2.0.0', { 'old/pay/package.json': pk({ name: '@x/pay', main: 'index.ts' }), 'old/pay/index.ts': pay }), { 'packages/pay/index.ts': pay0 }],
  ['another package of this name, not a member', RIGHT, space({ '@x/pay': '*' }, '2.0.0', { 'old/pay/package.json': pk({ name: '@x/pay', main: 'index.ts' }), 'old/pay/index.ts': pay }), { 'old/pay/index.ts': pay0 }],
  ['pnpm, a member', 'certain', { ...space({ '@x/pay': 'workspace:^' }), 'package.json': '{}', 'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n  - '!packages/old'\n" }, { 'packages/pay/index.ts': pay0 }],
  ['pnpm, no member', RIGHT, { ...space({ '@x/pay': '*' }), 'package.json': '{}', 'pnpm-workspace.yaml': 'packages: [packages/app]\n' }, { 'packages/pay/index.ts': pay0 }],
  ['its address is what the build makes', RIGHT, space({ '@x/pay': '*' }, '2.0.0', { 'packages/pay/package.json': pk({ name: '@x/pay', version: '2.0.0', main: 'dist/index.js' }) }), { 'packages/pay/index.ts': pay0 }],
]));

const shelf = { 'shelf.ts': 'export class Shelf {\n  one() { return 1; }\n  far() { return 1; }\n}\n', 'b.ts': "import { Shelf } from './shelf';\nexport const b = (s: Shelf) => s.far();\n" }, shelf0 = 'export class Shelf {\n  one() { return 1; }\n}\n';
test('TypeScript: folders that are laid over each other, and declarations that nobody sees', all([
  ['the file is gone', 'certain', near, { 'x.ts': 'export {};\n' }, ['src/pay.ts']],
  ['it is in the other folder', RIGHT, { ...near, 'tsconfig.json': '{ "compilerOptions": { "rootDirs": ["src", "./gen"] } }' }, { 'gen/pay.ts': 'export const pay = 1;\n' }, ['src/pay.ts']],
  ['it is in neither folder', 'certain', { ...near, 'tsconfig.json': '{ "compilerOptions": { "rootDirs": ["src", "./gen"] } }' }, { 'gen/x.ts': 'export {};\n' }, ['src/pay.ts']],
  ['a file for one platform comes before it', RIGHT, { ...near, 'tsconfig.json': '{ "compilerOptions": { "moduleSuffixes": [".ios", ""] } }', 'src/pay.ios.ts': 'export const pay = 1;\n' }, { 'src/pay.ts': 'export {};\n' }],
  ['a setting that nobody here has heard of', RIGHT, { ...near, 'tsconfig.json': '{ "compilerOptions": { "moduleRoads": "x" } }' }, { 'src/pay.ts': 'export {};\n' }],
  ['settings that have nothing to do with it', 'certain', { ...near, 'tsconfig.json': '{ "extends": "./base.json", "compilerOptions": { "strict": true, "jsx": "preserve", "moduleResolution": "bundler" } }', 'base.json': '{ "compilerOptions": { "lib": ["dom"] } }' }, { 'src/pay.ts': 'export {};\n' }],
  ['settings from a package that is not here', 'certain', { ...near, 'tsconfig.json': '{ "extends": "@tsconfig/own/tsconfig.json" }' }, { 'src/pay.ts': 'export {};\n' }],
  ['the same, and the file is gone', RIGHT, { ...near, 'tsconfig.json': '{ "extends": "@tsconfig/own/tsconfig.json" }' }, { 'x.ts': 'export {};\n' }, ['src/pay.ts']],
  ['the same, and a file for one platform is named in another way', RIGHT, { ...near, 'tsconfig.json': '{ "extends": "@tsconfig/own/tsconfig.json" }', 'src/pay-ios.ts': 'export const pay = 1;\n' }, { 'src/pay.ts': 'export {};\n' }],
  ['the same, and it is taken in by a name', 'certain', { ...space({ '@x/pay': '^2.0.0' }), 'packages/app/tsconfig.json': '{ "extends": "@tsconfig/own/tsconfig.json" }' }, { 'packages/pay/index.ts': pay0 }],
  ['the same, and what names mean is said here', 'certain', { ...space({ '@x/pay': '^2.0.0' }), 'packages/app/tsconfig.json': '{ "extends": "@tsconfig/own/tsconfig.json", "compilerOptions": { "paths": { "~/*": ["./*"] } } }' }, { 'packages/pay/index.ts': pay0 }],
  ['a suffix that no file has', 'certain', { ...near, 'tsconfig.json': '{ "compilerOptions": { "moduleSuffixes": [".ios", ""] } }' }, { 'src/pay.ts': 'export {};\n' }],
  ['the same, and what stands beside it is something else', 'certain', { ...near, 'tsconfig.json': '{ "extends": "@tsconfig/own/tsconfig.json" }', 'src/pay.story.ts': 'export const story = 1;\n' }, { 'src/pay.ts': 'export {};\n' }],
  ['the same, and what stands beside it is its test', 'certain', { ...near, 'src/b.ts': "import * as all from './pay';\nexport const b = all.pay;\n", 'tsconfig.json': '{ "extends": "@tsconfig/own/tsconfig.json" }', 'src/pay.test.ts': "import { pay } from './pay';\nimport { test } from 'node:test';\ntest('pay', () => { pay; });\n" }, { 'src/pay.ts': 'export {};\n' }],
  ['the same, and there is a file for one platform', RIGHT, { ...near, 'tsconfig.json': '{ "extends": "@tsconfig/own/tsconfig.json" }', 'src/pay.ios.ts': 'export const pay = 1;\n' }, { 'src/pay.ts': 'export {};\n' }],
  ['a method is gone', 'certain', shelf, { 'shelf.ts': shelf0, '.gitignore': 'dist/\nnode_modules\n*.log\n.env*\n' }],
  ['a line for logs could take a declaration too', 'certain', shelf, { 'shelf.ts': shelf0, '.gitignore': 'yarn-error.log*\n' }],
  ['git leaves out all of another folder', 'certain', shelf, { 'shelf.ts': shelf0, 'tools/.gitignore': '*\n!.gitignore\n' }],
  ['git leaves out a file that could declare it, and nothing speaks of it', 'certain', shelf, { 'shelf.ts': shelf0, '.gitignore': 'types.gen.d.ts\n' }],
]));

const lost = 'exports.start = (K) => { K.prototype.far = () => 1; };\n@@@ ( {{{\n', yarn = { '.yarnrc.yml': 'yarnPath: .yarn/releases/yarn-4.0.0.cjs\nplugins:\n  - path: .yarn/plugins/out.cjs\n    spec: out\n', '.yarn/releases/yarn-4.0.0.cjs': lost, '.yarn/plugins/out.cjs': lost };
const page = (line) => ({ ...shelf, 'page.ts': `import { Shelf } from './shelf';\nexport const run = (name: string, s: Shelf) => {\n  ${line}\n};\n` });
test('TypeScript: who can put more into a class', all([
  ['nobody', 'certain', page('return name;'), { 'shelf.ts': shelf0 }],
  ['yarn itself, which cannot be read', 'certain', { ...shelf, ...yarn }, { 'shelf.ts': shelf0 }],
  ['a file that cannot be read and that is taken in', RIGHT, { ...shelf, 'lost.cjs': lost, 'load.cjs': "require('./lost.cjs').start(require('./shelf').Shelf);\nrequire('./b');\n" }, { 'shelf.ts': shelf0 }],
  ['a file that cannot be read, and nothing says who loads it', RIGHT, { ...shelf, 'lost.cjs': lost }, { 'shelf.ts': shelf0 }],
  ['a test writes into it, and what it loads does not lead here', 'certain', { ...shelf, 'x.test.ts': "import { Shelf } from './shelf';\n(Shelf.prototype as any).far = () => 1;\n" }, { 'shelf.ts': shelf0 }],
  ['a test does, and it loads this', RIGHT, { ...shelf, 'x.test.ts': "import { Shelf } from './shelf';\nimport './all';\n(Shelf.prototype as any).far = () => 1;\n", 'all.ts': "import './b';\n" }, { 'shelf.ts': shelf0 }],
  ['a test does, and only its types lead here', 'certain', { ...shelf, 'x.test.ts': "import { Shelf } from './shelf';\nimport type { All } from './all';\nimport type Own from './own';\n(Shelf.prototype as any).far = () => 1;\n", 'all.ts': "import './b';\nexport type All = 1;\n", 'own.d.ts': "import { b } from './b';\nexport default b;\n" }, { 'shelf.ts': shelf0 }],
  ['a file does, and a program takes in all of its folder', RIGHT, { ...shelf, 'more/far.ts': "import { Shelf } from '../shelf';\n(Shelf.prototype as any).far = () => 1;\n", 'main.ts': "import.meta.glob('./more/*.ts', { eager: true });\nimport './b';\n" }, { 'shelf.ts': shelf0 }],
  ['the same, and it is another folder', 'certain', { ...shelf, 'more/far.ts': "import { Shelf } from '../shelf';\n(Shelf.prototype as any).far = () => 1;\n", 'main.ts': "import.meta.glob('./less/*.ts', { eager: true });\nimport './b';\n" }, { 'shelf.ts': shelf0 }],
  ['a file does that the settings of the tests name', RIGHT, { ...shelf, 'before.ts': "import { Shelf } from './shelf';\n(Shelf.prototype as any).far = () => 1;\n", 'jest.config.json': '{ "setupFiles": ["<rootDir>/before.ts"] }\n' }, { 'shelf.ts': shelf0 }],
  ['a file cannot be read, and only a test takes it in', 'certain', { ...shelf, 'lost.ts': lost, 'x.test.ts': "import './lost';\n" }, { 'shelf.ts': shelf0 }],
  ['a class of the browser, read', 'certain', page('return Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;'), { 'shelf.ts': shelf0 }],
  ['a class of the browser, written', 'certain', page('(window as any).HTMLInputElement.prototype.far = () => 1;'), { 'shelf.ts': shelf0 }],
  ['the same, and its type is declared for everybody', 'certain', { ...page('(window as any).HTMLInputElement.prototype.far = () => 1;'), 'more.ts': 'export {};\ndeclare global {\n  interface HTMLInputElement { far(): number }\n}\n' }, { 'shelf.ts': shelf0 }],
  ['the same, and a variable is, which nobody puts anything into', 'certain', { ...page('(window as any).Own.prototype.far = () => 1;'), 'more.ts': 'export {};\ndeclare global {\n  var Own: any;\n}\n' }, { 'shelf.ts': shelf0 }],
  ['the same, and somebody puts the class there', RIGHT, { ...page('(window as any).Own.prototype.far = () => 1;'), 'more.ts': "import { Shelf } from './shelf';\ndeclare global {\n  var Own: any;\n}\nglobalThis.Own = Shelf;\nexport const more = 1;\n" }, { 'shelf.ts': shelf0 }],
  ['the class itself under a name of the page, written', RIGHT, page('(window as any).Own = Shelf; (window as any).Own.prototype.far = () => 1;'), { 'shelf.ts': shelf0 }],
  ['the same, put there with others', RIGHT, page('Object.assign(window, { Own: Shelf }); (window as any).Own.prototype.far = () => 1;'), { 'shelf.ts': shelf0 }],
  ['the same, put there under a name that is worked out', RIGHT, page('(window as any)[name] = Shelf; (window as any).Own.prototype.far = () => 1;'), { 'shelf.ts': shelf0 }],
  ['the class itself, read', 'certain', page('return [Object.keys(Shelf.prototype), Shelf.prototype.one, Shelf.prototype.hasOwnProperty(name), s instanceof Shelf];'), { 'shelf.ts': shelf0 }],
  ['the class itself, written', RIGHT, page('(Shelf.prototype as any).far = () => 1;'), { 'shelf.ts': shelf0 }],
  ['the class itself, by a name that is worked out', RIGHT, page('(Shelf.prototype as any)[name] = () => 1;'), { 'shelf.ts': shelf0 }],
  ['the class itself, by __defineGetter__', RIGHT, page('(Shelf.prototype as any).__defineGetter__("far", () => () => 1);'), { 'shelf.ts': shelf0 }],
  ['the class itself, handed on', RIGHT, page('Object.assign(Shelf.prototype, { far: () => 1 });'), { 'shelf.ts': shelf0 }],
  ['the class itself, held under another name', RIGHT, page('const p: any = Shelf.prototype; p.far = () => 1;'), { 'shelf.ts': shelf0 }],
  ['every object, written', RIGHT, page('(Object.prototype as any).far = () => 1;'), { 'shelf.ts': shelf0 }],
  ['every object, read', 'certain', page('return Object.prototype.hasOwnProperty.call(s, name);'), { 'shelf.ts': shelf0 }],
  ['every object by way of the page, written', RIGHT, page('(window as any).Object.prototype.far = () => 1;'), { 'shelf.ts': shelf0 }],
]));

const block = (what, at = './pay') => `declare module '${at}' {\n  ${what}\n}\nexport {};\n`, go = 'export function go(a: number) { return a; }\nexport const z = 1;\n', typed = 'export interface Go { a: number }\nexport const z = 1;\n';
test('TypeScript: another file declares it for this one, before the change or with it', all([
  ['nobody does', 'certain', { 'src/pay.ts': go, 'src/b.ts': "import { go } from './pay';\nexport const b = go(1);\n" }, { 'src/pay.ts': pay0 }],
  ['a function, with the change', RIGHT, { 'src/pay.ts': go, 'src/b.ts': "import { go } from './pay';\nexport const b = go(1);\n" }, { 'src/pay.ts': pay0, 'src/plug.ts': block('export function go(a: number): number;') }],
  ['a function, before', RIGHT, { 'src/pay.ts': go, 'src/b.ts': "import { go } from './pay';\nexport const b = go(1);\n", 'src/plug.ts': block('export function go(a: number): number;') }, { 'src/pay.ts': pay0 }],
  ['a type, in a file that was there', RIGHT, { 'src/pay.ts': typed, 'src/b.ts': "import { Go } from './pay';\nexport const b = (g: Go) => g.a;\n", 'src/plug.ts': 'export {};\n' }, { 'src/pay.ts': pay0, 'src/plug.ts': block('interface Go { a: number }') }],
  ['it did, and does not any more', 'certain', { 'src/pay.ts': typed, 'src/b.ts': "import { Go } from './pay';\nexport const b = (g: Go) => g.a;\n", 'src/plug.ts': block('interface Go { a: number }') }, { 'src/pay.ts': pay0, 'src/plug.ts': 'export {};\n' }],
  ['it did, and is gone', 'certain', { 'src/pay.ts': typed, 'src/b.ts': "import { Go } from './pay';\nexport const b = (g: Go) => g.a;\n", 'src/plug.ts': block('interface Go { a: number }') }, { 'src/pay.ts': pay0 }, ['src/plug.ts']],
  ['for a file that is taken in by require', RIGHT, { 'src/pay.js': 'exports.go = 1;\nexports.z = 1;\n', 'src/b.js': "const { go } = require('./pay');\nexports.b = go;\n" }, { 'src/pay.js': 'exports.z = 1;\n', 'src/plug.ts': block('export const go: number;') }],
  ['a method, for whoever writes the class', RIGHT, { ...shelf, 'far.ts': 'export {};\n' }, { 'shelf.ts': shelf0, 'far.ts': block('interface Shelf { far(): number }', './shelf') }],
  ['nothing of this name', 'certain', { ...shelf, 'far.ts': 'export {};\n' }, { 'shelf.ts': shelf0, 'far.ts': block('interface Shelf { near(): number }', './shelf') }],
]));
const built = (ext, more = {}) => ({ [`src/api.${ext}`]: 'export const pay = 1;\n', 'src/b.ts': "import { pay } from './api';\nexport const b = pay;\n", ...more });
test('TypeScript: a test puts another file in the place of one', all([
  ['for its own run', 'certain', { ...near, 'x.test.ts': "jest.mock('./src/pay', () => ({ pay: 1 }));\n", 'y.test.ts': "vi.mock('./pay', () => ({ pay: 1 }));\n" }, { 'src/pay.ts': 'export {};\n' }],
  ['and it loads what asks', RIGHT, { ...near, 'src/x.test.ts': "jest.mock('./pay', () => ({ pay: 1 }));\nimport './b';\n" }, { 'src/pay.ts': 'export {};\n' }],
  ['a program that builds is told so, and it is loaded by nobody', RIGHT, { ...near, 'build.mjs': "import { build } from 'esbuild';\nbuild({ alias: { './pay': './x.js' } });\n" }, { 'src/pay.ts': 'export {};\n' }],
  ['the word alone', 'certain', { ...near, 'x.test.ts': "import { pay } from './module';\ndescribe('module', () => {});\n", 'module.ts': 'export const pay = 1;\n' }, { 'src/pay.ts': 'export {};\n' }],
]));
test('A file that is named and is not there, and that git leaves out: a program writes it', all([
  ['git leaves out something else', 'certain', built('ts'), { '.gitignore': 'src/apis.ts\ndist/\n*.log\n' }, ['src/api.ts']],
  ['the file itself', RIGHT, built('ts'), { '.gitignore': 'src/api.ts\n' }, ['src/api.ts']],
  ['under another ending', RIGHT, built('ts'), { '.gitignore': 'src/api.js\n' }, ['src/api.ts']],
  ['what is built from it, by a pattern', RIGHT, built('ts'), { '.gitignore': 'src/*.js\n' }, ['src/api.ts']],
  ['a folder of its name', RIGHT, built('ts'), { '.gitignore': 'src/api/\n' }, ['src/api.ts']],
  ['a folder of its name, Python', RIGHT, { 'shop/__init__.py': '', 'shop/pb.py': 'def go(a):\n    return a\n', 'main.py': 'from shop.pb import go\ngo(1)\n' }, { '.gitignore': 'shop/pb/\n' }, ['shop/pb.py']],
  ['a file beside the one that is there, which comes before it', RIGHT, { 'src/api.js': pay, 'src/b.ts': "import { pay } from './api';\nexport const b = pay;\n" }, { 'src/api.js': pay0, '.gitignore': 'src/api.d.ts\n' }],
]));

const py = { 'pay.py': 'def pay(a, b=1):\n    return a + b\n', 'main.py': 'from pay import pay\nprint(pay(1))\n' }, py0 = 'def pay(a, b):\n    return a + b\n';
const made = { 'p.py': 'class C:\n    def __init__(self, a, b=1):\n        pass\n', 'main.py': 'from p import C\nC(1)\n' }, made0 = 'class C:\n    def __init__(self, a, b):\n        pass\n';
test('Python: what a call goes by can be written anew', all([
  ['a function', 'certain', py, { 'pay.py': py0 }],
  ['its defaults, where it stands', RIGHT, py, { 'pay.py': `${py0}\npay.__defaults__ = (1,)\n` }],
  ['its defaults, from elsewhere', RIGHT, py, { 'pay.py': py0, 'main.py': 'import pay\npay.pay.__defaults__ = (1,)\nprint(pay.pay(1))\n' }],
  ['its code, by setattr', RIGHT, py, { 'pay.py': `${py0}\nsetattr(pay, "__code__", (lambda a: a).__code__)\n` }],
  ['the defaults of another one', 'certain', py, { 'pay.py': `${py0}\ndef z(a):\n    return a\n\nz.__defaults__ = (1,)\n` }],
  ['a class', 'certain', made, { 'p.py': made0 }],
  ['its constructor', RIGHT, made, { 'p.py': `${made0}\nC.__init__ = lambda self, *a: None\n` }],
  ['its constructor, from elsewhere', RIGHT, made, { 'p.py': made0, 'main.py': 'from p import C\nC.__init__ = lambda self, *a: None\nC(1)\n' }],
  ['what makes its objects', RIGHT, made, { 'p.py': made0, 'main.py': 'from p import C\nC.__new__ = lambda cls, *a: 3\nC(1)\n' }],
  ['a parent gives each class a constructor', RIGHT, { ...made, 'p.py': 'class P:\n    def __init_subclass__(cls):\n        cls.__init__ = lambda self, *a: None\nclass C(P):\n    def __init__(self, a, b=1):\n        pass\n' }, { 'p.py': 'class P:\n    def __init_subclass__(cls):\n        cls.__init__ = lambda self, *a: None\nclass C(P):\n    def __init__(self, a, b):\n        pass\n' }],
  ['a name that is worked out, put on the class', RIGHT, made, { 'p.py': `${made0}\nfor name in ["__init__"]:\n    setattr(C, name, lambda self, *a: None)\n` }],
  ['the same, on the function', RIGHT, py, { 'pay.py': `${py0}\nfor name in ["__code__"]:\n    pay.__setattr__(name, (lambda a: a).__code__)\n` }],
  ['the same, on something else', 'certain', py, { 'pay.py': `${py0}\nclass Z:\n    pass\nfor name in ["one"]:\n    setattr(Z, name, 1)\n` }],
  ['it is handed to code that is not in the project', RIGHT, made, { 'p.py': `import kit\n${made0}\nkit.known(C)\n` }],
  ['the same, in a list', RIGHT, made, { 'p.py': made0, 'main.py': 'import kit\nfrom p import C\nkit.ALL = [C]\nC(1)\n' }],
  ['the language and the project are handed it', 'certain', made, { 'p.py': made0, 'main.py': 'from p import C\ndef name(c):\n    return c.__name__\nclass D(C):\n    pass\nprint(isinstance(1, C), name(C))\nC(1)\n' }],
  ['another parent', RIGHT, { ...made, 'main.py': 'from p import C\nclass D:\n    pass\nC.__bases__ = (D,)\nC(1)\n' }, { 'p.py': made0 }],
]));

const word = { 'app.py': 'def _(s):\n    return s\n\ndef hi():\n    return _("hi")\n', 'main.py': 'import app\nprint(app.hi())\n' }, word0 = 'def hi():\n    return _("hi")\n';
test('Python: a name that every file is given', all([
  ['nobody gives it that is seen', RIGHT, { ...word, 'main.py': 'import json, os.path as p\nfrom typing import Any\nimport app\nprint(app.hi())\n' }, { 'app.py': word0 }],
  ['gettext does', RIGHT, word, { 'app.py': word0, 'main.py': 'import gettext\ngettext.install("app")\nimport app\nprint(app.hi())\n' }],
  ['gettext does in another way', RIGHT, word, { 'app.py': word0, 'main.py': 'from gettext import NullTranslations\nNullTranslations().install()\nimport app\nprint(app.hi())\n' }],
  ['a library can do it', RIGHT, word, { 'app.py': word0, 'main.py': 'import kit\nkit.start()\nimport app\nprint(app.hi())\n' }],
  ['the file has a hold of them', RIGHT, word, { 'app.py': word0, 'main.py': 'name = "_"\nsetattr(__builtins__, name, lambda s: s)\nimport app\nprint(app.hi())\n' }],
  ['through a function', RIGHT, word, { 'app.py': word0, 'main.py': 'import app\napp.hi.__globals__["_"] = lambda s: s\nprint(app.hi())\n' }],
]));

const gone = { 'pay.py': 'def pay(a):\n    return a\n', 'main.py': 'from pay import pay\npay(1)\n' }, gone0 = 'def z():\n    return 1\n';
const two = { 'src/shop/__init__.py': '', 'src/shop/pay.py': gone['pay.py'], 'lib/shop/__init__.py': '', 'lib/shop/pay.py': gone['pay.py'], 'src/main.py': 'from shop.pay import pay\npay(1)\n' };
const third = { 'p.py': `${made['p.py']}\ndef go(a, b=1):\n    return a\n`, 'boot.py': '', 'main.py': 'import boot\nimport p\np.go(1)\n' }, third0 = `${made0}\ndef go(a, b):\n    return a\n`, by = (text, more = {}) => [third, { 'p.py': third0, 'boot.py': text, ...more }];
test('Python: a third file puts something into the file, or another in its place', all([
  ['nobody does', 'certain', ...by('import json\n')],
  ['another file in its place', RIGHT, ...by('import sys\nimport fake\nsys.modules["p"] = fake\n', { 'fake.py': 'def go(a):\n    return a\n' })],
  ['another file in the place of another', 'certain', ...by('import sys\nimport fake\nsys.modules["q"] = fake\n', { 'fake.py': 'def go(a):\n    return a\n' })],
  ['it only asks whether it is there', 'certain', ...by('import sys\nif "p" in sys.modules:\n    print(1)\n')],
  ['by a name that is worked out', RIGHT, ...by('import sys\nimport fake\nfor n in ["p"]:\n    sys.modules[n] = fake\n', { 'fake.py': 'def go(a):\n    return a\n' })],
  ['through the list of files', RIGHT, ...by('import sys\nsys.modules["p"].__dict__["go"] = lambda a: a\n')],
  ['by the list under another name', RIGHT, ...by('from sys import modules as m\nm["p"].go = lambda a: a\n')],
  ['a test does', RIGHT, ...by('', { 'pytest.ini': '[pytest]\n', 'test_p.py': 'import sys\nimport p\nsys.modules["p"] = 1\n' })],
  ['what belongs to the tests does', RIGHT, ...by('', { 'pytest.ini': '[pytest]\n', 'conftest.py': 'import p\np.go = lambda a: a\n' })],
  ['by an address as a text', RIGHT, ...by('from unittest.mock import patch\npatch("p.go", lambda a: a).start()\n')],
  ['the text goes to the log', RIGHT, ...by('import logging\nlogging.getLogger("p.go").info("p.go")\n'.replace('.info("p.go")', '.info("x")'))],
  ['taken in by its address', RIGHT, ...by('from importlib import import_module\nimport_module("p").go = lambda a: a\n')],
  ['the same by an address that is worked out', RIGHT, ...by('from importlib import import_module\nname = "p"\nq = import_module(name)\nq.go = lambda a: a\n')],
  ['vars', RIGHT, ...by('import p\nvars(p)["go"] = lambda a: a\n')],
  ['vars of what nobody knows, and the file was handed to nobody', 'certain', ...by('def put(x):\n    vars(x)["go"] = lambda a: a\n')],
  ['what an object has inside', 'certain', ...by('class Z:\n    def __init__(self):\n        self.__dict__["go"] = 1\n')],
  ['a text that is run', RIGHT, ...by('exec("import p\\np.go = 1")\n')],
  ['a text that is run and speaks of something else', 'certain', ...by('print(eval("1 + 1"))\n')],
  ['how files are found', RIGHT, ...by('import sys\nimport own\nsys.meta_path.insert(0, own.Finder())\n', { 'own.py': 'class Finder:\n    pass\n' })],
  ['a mark of somebody else stands above a class in it', RIGHT, third, { 'p.py': `import enum\n${third0}\n@enum.global_enum\nclass E(enum.Enum):\n    A = 1\n` }],
  ['a mark of the project does', 'certain', third, { 'p.py': `${third0}\ndef same(c):\n    return c\n\n@same\nclass E:\n    A = 1\n` }],
  ['a text from elsewhere runs in another file', 'certain', ...by('import builtins\nbuiltins.exec(open("x").read())\n')],
  ['a text from elsewhere runs in it', RIGHT, third, { 'p.py': `${third0}\nexec(open("x").read())\n` }],
  ['it looks at its own names', 'certain', third, { 'p.py': `${third0}\ndef show():\n    a = 1\n    return globals().get("go"), locals(), sorted(vars())\n` }],
  ['it puts one among them', RIGHT, third, { 'p.py': `${third0}\nnames = globals()\nnames["go"] = print\n` }],
  ['marks of the library stand in it', 'certain', third, { 'p.py': `import enum\nfrom dataclasses import dataclass\n${third0}\n@enum.unique\nclass E(enum.Enum):\n    A = 1\n\n@dataclass(frozen=True)\nclass D:\n    a: int\n` }],
  ['the files of a package are looked through and loaded', 'certain', ...by('import pkgutil\nimport kit\nfor _, name, _ in pkgutil.walk_packages(kit.__path__, prefix="kit."):\n    __import__(name)\n')],
  ['another function in the place of __import__, which hands on all of it', 'certain', ...by('import builtins\nreal = builtins.__import__\ndef look(name, globals=None, locals=None, fromlist=(), level=0):\n    print(name)\n    return real(name, globals, locals, fromlist, level)\nbuiltins.__import__ = look\n')],
  ['the same, and it gives back something else', RIGHT, ...by('import builtins\nreal = builtins.__import__\ndef look(name, globals=None, locals=None, fromlist=(), level=0):\n    if name == "p":\n        return print\n    return real(name, globals, locals, fromlist, level)\nbuiltins.__import__ = look\n')],
  ['the files that are loaded are looked at', 'certain', ...by('import sys\nfor name, m in list(sys.modules.items()):\n    print(name)\nprint(sys.modules.get(input()))\n')],
  ['one is taken out by a name that is worked out', 'certain', ...by('import sys\nfor name in list(sys.modules):\n    del sys.modules[name]\n')],
  ['the words of the language by another way', RIGHT, ...by('import builtins\nbuiltins.exec("import p\\np.go = 1")\n')],
  ['an answer to every name', RIGHT, third, { 'p.py': made0, 'boot.py': 'import p\np.__getattr__ = lambda n: print\n' }],
]));
const pack = (more, changed = {}) => [{ 'shop/__init__.py': '', 'shop/pay.py': gone['pay.py'], 'main.py': 'import boot\nfrom shop.pay import pay\npay(1)\n', 'boot.py': '', 'top.py': 'from shop import pay\n' }, { 'shop/pay.py': gone0, 'boot.py': more, ...changed }];
test('Python: a file as a whole gets away, or a package it is in', all([
  ['nobody lets go of it', 'certain', ...pack('import shop.pay\nimport top\nprint(shop.pay.z(), top.pay.z())\n')],
  ['the package is handed on', RIGHT, ...pack('import kit\nimport shop\nkit.change(shop)\n')],
  ['the package is handed to the library', RIGHT, ...pack('from functools import reduce\nimport shop.pay\nreduce(getattr, ["pay"], shop).pay = lambda a: a\n')],
  ['a file that has it under a name is handed on', RIGHT, ...pack('import kit\nimport top as t\nkit.change(t)\n')],
  ['by way of that file', RIGHT, ...pack('import kit\nimport top\nkit.change(top.pay)\n')],
  ['by way of another one', RIGHT, ...pack('import kit\nfrom top import pay as p\nkit.change(p)\n')],
  ['all that a file has is taken in', RIGHT, ...pack('import kit\nfrom top import *\nkit.change(pay)\n')],
  ['the package says where its files are', RIGHT, ...pack('', { 'shop/__init__.py': 'import os\n__path__.insert(0, os.environ["MORE"])\n' })],
  ['somebody else says it', RIGHT, ...pack('import shop\nshop.__path__ = ["more"]\n')],
  ['somebody else puts one more in', RIGHT, ...pack('import shop\nshop.__path__.append("more")\n')],
  ['somebody only looks', 'certain', ...pack('import pkgutil\nimport shop\nprint([m.name for m in pkgutil.iter_modules(shop.__path__)], shop.__path__[0])\n')],
]));
const S1 = 'class Shelf:\n    def one(self):\n        return self.two()\n\n    def two(self):\n        return 2\n\n    def far(self):\n        return 1\n', S2 = S1.replace(/\n    def far[^]*/, ''), use = 'from shelf import Shelf\ns = Shelf()\nprint(s.far())\n';
const kept = (more = {}, own = S1, own2 = S2, b = use) => [{ 'shelf.py': own, 'main.py': b, 'boot.py': '' }, { 'shelf.py': own2, ...more }];
test('Python: a class does not have a method any more', all([
  ['nobody gives it', 'certain', ...kept()],
  ['another file puts it there', RIGHT, ...kept({ 'boot.py': 'from shelf import Shelf\nShelf.far = lambda self: 1\n' })],
  ['by a name that is worked out', RIGHT, ...kept({ 'boot.py': 'from shelf import Shelf\nfor n in ["fa" + "r"]:\n    setattr(Shelf, n, lambda self: 1)\n' })],
  ['by its text', RIGHT, ...kept({ 'boot.py': 'import shelf\nsetattr(shelf.Shelf, "far", lambda self: 1)\n' })],
  ['the class is put on something of a library', RIGHT, ...kept({ 'boot.py': 'import kit\nfrom shelf import Shelf\nsetattr(kit, "ALL", Shelf)\n' })],
  ['the class is handed to a library', RIGHT, ...kept({ 'boot.py': 'import kit\nfrom shelf import Shelf\nkit.equip(Shelf)\n' })],
  ['it takes what it is handed as its own names', RIGHT, ...kept({}, S1, `${S2}\n    def __init__(self, **more):\n        self.__dict__.update(more)\n`)],
  ['the same by vars', RIGHT, ...kept({}, S1, `${S2}\n    def __init__(self, **more):\n        vars(self).update(more)\n`)],
  ['it only looks at its names', 'certain', ...kept({}, S1, `${S2}\n    def show(self):\n        return dict(self.__dict__), vars(self)["a"]\n`)],
  ['it answers to every name', RIGHT, ...kept({}, S1, `${S2}\n    def __getattr__(self, n):\n        return lambda: 1\n`)],
  ['it is given to the object', RIGHT, ...kept({}, S1, `${S2}\n    def __init__(self):\n        self.far = lambda: 1\n`)],
  ['the names of the class are made while it is read', RIGHT, ...kept({}, S1, `${S2}\n    for n in ["far"]:\n        locals()[n] = lambda self: 1\n`)],
  ['a parent has it', RIGHT, ...kept({}, S1, `class Old:\n    def far(self):\n        return 1\n\n${S2.replace('Shelf:', 'Shelf(Old):')}`)],
  ['a parent from elsewhere can have it', RIGHT, ...kept({}, S1, `from kit import Old\n\n${S2.replace('Shelf:', 'Shelf(Old):')}`)],
  ['a class of the language that makes classes', RIGHT, ...kept({}, S1, `from kit import Meta\n\n${S2.replace('Shelf:', 'Shelf(metaclass=Meta):')}`)],
  ['a mark of the library that writes only its own', 'certain', ...kept({}, `from dataclasses import dataclass\n\n@dataclass\n${S1}`, `from dataclasses import dataclass\n\n@dataclass\n${S2}`)],
  ['another mark', RIGHT, ...kept({}, `from kit import full\n\n@full\n${S1}`, `from kit import full\n\n@full\n${S2}`)],
  ['the program asks first', RIGHT, ...kept({}, S1, S2, 'from shelf import Shelf\ns = Shelf()\nif hasattr(s, "far"):\n    print(s.far())\n')],
  ['the program goes on without it', RIGHT, ...kept({}, S1, S2, 'from shelf import Shelf\ns = Shelf()\ntry:\n    print(s.far())\nexcept AttributeError:\n    pass\n')],
  ['on itself, and nobody is made from it', 'certain', ...kept({}, S1.replace('self.two()', 'self.far()'), S2.replace('self.two()', 'self.far()'), '')],
  ['on itself, and one made from it has it from another parent', RIGHT, ...kept({ 'far.py': 'class Far:\n    def far(self):\n        return 1\n', 'both.py': 'from far import Far\nfrom shelf import Shelf\n\nclass Both(Shelf, Far):\n    pass\n' }, S1.replace('self.two()', 'self.far()'), S2.replace('self.two()', 'self.far()'), '')],
]));
test('Python: the file that an address means', all([
  ['a file', 'certain', gone, { 'pay.py': gone0 }],
  ['a folder of the same name comes before it', 'nothing', gone, { 'pay.py': gone0, 'pay/__init__.py': 'def pay(a):\n    return a\n' }],
  ['one that is built comes before it', RIGHT, { ...gone, 'pay.pyx': 'def pay(a):\n    return a\n' }, { 'pay.py': gone0 }],
  ['the one beside the program', 'certain', { 'src/shop/__init__.py': '', 'src/shop/pay.py': gone['pay.py'], 'lib/shop/__init__.py': '', 'lib/shop/pay.py': gone['pay.py'], 'src/main.py': 'from shop.pay import pay\npay(1)\n' }, { 'src/shop/pay.py': gone0 }],
  ['there are two, and the program puts one first', RIGHT, { ...two, 'src/main.py': `import sys\nsys.path.insert(0, "lib")\n${gone['main.py'].replace('pay', 'shop.pay')}` }, { 'src/shop/pay.py': gone0 }],
  ['there are two, and a Makefile puts one first', RIGHT, { ...two, Makefile: 'run:\n\tPYTHONPATH=lib:src python -m app.run\n' }, { 'src/shop/pay.py': gone0 }],
  ['there is one, and a Makefile says where', 'certain', { ...gone, Makefile: 'run:\n\tPYTHONPATH=. python main.py\n' }, { 'pay.py': gone0 }],
  ['the settings say that the packages are elsewhere', RIGHT, { 'src/shop/__init__.py': '', 'src/shop/pay.py': gone['pay.py'], 'tests/main.py': 'from shop.pay import pay\npay(1)\n', 'pyproject.toml': '[project]\nname = "shop"\n\n[tool.setuptools.packages.find]\nwhere = ["python"]\n' }, { 'src/shop/pay.py': gone0 }],
  ['a tool that nobody here knows builds it', RIGHT, { 'src/shop/__init__.py': '', 'src/shop/pay.py': gone['pay.py'], 'tests/main.py': 'from shop.pay import pay\npay(1)\n', 'pyproject.toml': '[build-system]\nbuild-backend = "own.build"\n[project]\nname = "shop"\n' }, { 'src/shop/pay.py': gone0 }],
  ['there are two, and none is beside it', RIGHT, { 'a/shop/__init__.py': '', 'a/shop/pay.py': gone['pay.py'], 'b/shop/__init__.py': '', 'b/shop/pay.py': gone['pay.py'], 'c/main.py': 'from shop.pay import pay\npay(1)\n' }, { 'a/shop/pay.py': gone0 }],
  ['it can be a library of that name', RIGHT, { 'third/shop/__init__.py': '', 'third/shop/pay.py': gone['pay.py'], 'c/main.py': 'from shop.pay import pay\npay(1)\n' }, { 'third/shop/pay.py': gone0 }],
  ['a test asks for it, and it stands in src', 'certain', { 'src/shop/__init__.py': '', 'src/shop/pay.py': gone['pay.py'], 'tests/main.py': 'from shop.pay import pay\npay(1)\n', 'pyproject.toml': '[project]\nname = "shop"\n' }, { 'src/shop/pay.py': gone0 }],
  ['the same, and nothing says that a package is built there', RIGHT, { 'src/shop/__init__.py': '', 'src/shop/pay.py': gone['pay.py'], 'tests/main.py': 'from shop.pay import pay\npay(1)\n' }, { 'src/shop/pay.py': gone0 }],
]));

const J = (p, body, more = '') => `package ${p};\n${more}public class S {\n  public int one() { return 1; }\n${body}}\n`, far = '  public int far() { return 1; }\n', java = (a, b, more = {}, remove = []) => [{ 's/S.java': J('s', far, a), 's/B.java': b, ...more }, { 's/S.java': J('s', '', a) }, remove];
const B = 'package s;\nclass B { int b(S s) { return s.far(); } }\n', entity = 'import jakarta.persistence.Entity;\n@Entity ', tool = (mark) => ({ 'p/Proc.java': `package p;\nimport javax.annotation.processing.*;\n@SupportedAnnotationTypes("${mark}")\npublic class Proc extends AbstractProcessor { }\n` });
test('Java: who else can give a class a method', all([
  ['nobody', 'certain', ...java('', B)],
  ['AspectJ', RIGHT, ...java('', B, { 's/Far.aj': 'package s;\npublic aspect Far {\n  public int S.far() { return 1; }\n}\n' })],
  ['AspectJ, for something else', 'certain', ...java('', B, { 's/Far.aj': 'package s;\npublic aspect Far {\n  public int S.near() { return 1; }\n}\n' })],
  ['a mark of the standards', 'certain', ...java(entity, B)],
  ['a tool of the project is run for it: it can only write new files', 'certain', ...java(entity, B, tool('jakarta.persistence.*'))],
  ['a tool of the project is run for another', 'certain', ...java(entity, B, tool('p.Own'))],
  ['a mark of a library that nobody runs a tool for', 'certain', ...java('import org.junit.Test;\n@Test ', B)],
  ['Lombok', RIGHT, ...java('import lombok.Data;\n@Data ', B)],
  ['Lombok, taken in as a whole', RIGHT, ...java('import lombok.*;\n@Data ', B)],
  ['a tool that goes into the compiler', RIGHT, ...java('', B, { 'pom.xml': '<project>\n<compilerArgs>\n<arg>-Xplugin:Own</arg>\n</compilerArgs>\n</project>\n' })],
  ['the same for another module', 'certain', { 'a/s/S.java': J('s', far), 'a/s/B.java': B, 'a/pom.xml': '<project/>\n', 'b/pom.xml': '<project><arg>-Xplugin:Own</arg></project>\n' }, { 'a/s/S.java': J('s', '') }],
  ['a class that git leaves out is nearer', RIGHT, { 's/S.java': J('s', far), 't/S.java': J('t', far), 's/B.java': `package s;\nimport t.*;\n${B.split('\n')[1]}\n` }, { 't/S.java': J('t', ''), '.gitignore': 's/S.java\n' }, ['s/S.java']],
  ['@Override beside a package that is taken in as a whole', 'certain', ...java('import jakarta.ws.rs.core.*;\n', B, {}).map((x) => (x['s/S.java'] ? { ...x, 's/S.java': x['s/S.java'].replace('  public int one', '  @Override public String toString() { return ""; }\n  public int one') } : x))],
  ['what every object and every enum has', 'nothing', { 's/E.java': 'package s;\npublic interface E { enum K { A }\n}\n' }, { 's/B.java': 'package s;\nclass B { Object a(E.K k) { return E.K.values(); } String b(E.K k) { return k.name(); } String c(E e) { return e.getClass().getName(); } }\n' }],
  ['a method of a class in another one is gone', 'certain', { 's/O.java': 'package s;\npublic class O { public static class In { public static int far() { return 1; } } }\n', 's/B.java': 'package s;\nclass B { int b() { return O.In.far(); } }\n' }, { 's/O.java': 'package s;\npublic class O { public static class In { } }\n' }],
  ['one name in two blocks', 'certain', ...java('', 'package s;\nclass B { int b(int x) { if (x > 1) { S s = new S(); return s.one(); } S s = new S(); return s.far(); } }\n')],
]));

const T = 'package t;\nimport s.S;\nclass B { int b(S s) { return s.far(); } }\n', apart = (more) => [{ 'lib/src/main/java/s/S.java': J('s', far), 'app/src/main/java/t/B.java': T, ...more }, { 'lib/src/main/java/s/S.java': J('s', '') }];
const needs = (id, version) => `<dependencies><dependency><groupId>g</groupId><artifactId>${id}</artifactId>${version}</dependency></dependencies>`, pom = (id, more = '') => `<project>\n<!-- one of them -->\n<parent><groupId>g</groupId><artifactId>all</artifactId><version>1.0</version></parent>\n<artifactId>${id}</artifactId>\n${more}\n</project>\n`;
const maven = (version, above = '', to = 'lib') => ({ 'pom.xml': `<?xml version="1.0"?>\n<project xmlns="x"><groupId>g</groupId><artifactId>all</artifactId><version>1.0</version><properties><own>1.0</own></properties>${above}</project>\n`, 'lib/pom.xml': pom('lib'), 'app/pom.xml': pom('app', needs(to, version)) });
const one = (more, from = 'src/main/java/t/B.java') => [{ 'src/main/java/s/S.java': J('s', far), [from]: T, ...more }, { 'src/main/java/s/S.java': J('s', '') }];
test('Java: only inside of one module it is certain what a class is built with', all([
  ['one module', 'certain', ...one({ 'pom.xml': '<project/>' })],
  ['its tests', 'certain', ...one({ 'build.gradle.kts': '' }, 'src/test/java/t/B.java')],
  ['a module below another build file', 'certain', ...one({ 'pom.xml': '<project/>', 'old/pom.xml': '<project/>' })],
  ['no build file, and one folder of packages', 'certain', ...one({})],
  ['no build file, and two', RIGHT, ...apart({})],
  ['two modules of Maven, and nothing says that one asks for the other', RIGHT, ...apart({ 'pom.xml': '<project/>', 'lib/pom.xml': '<project/>', 'app/pom.xml': '<project/>' })],
  ['one that asks for the other', 'certain', ...apart(maven('<version>${project.version}</version>'))],
  ['the same, and the version stands above', 'certain', ...apart(maven('', '<dependencyManagement><dependencies><dependency><groupId>g</groupId><artifactId>lib</artifactId><version>${own}</version></dependency></dependencies></dependencyManagement>'))],
  ['the same by way of a third', 'certain', ...apart({ ...maven('<version>1.0</version>', '', 'mid'), 'mid/pom.xml': pom('mid', needs('lib', '<version>1.0</version>')) })],
  ['a profile gives its version another value', RIGHT, ...apart(((m) => ({ ...m, 'app/pom.xml': m['app/pom.xml'].replace('</project>', '<properties><v>1.0</v></properties><profiles><profile><id>old</id><properties><v>0.9</v></properties></profile></profiles></project>') }))(maven('<version>${v}</version>')))],
  ['the same value, and Maven is told another', RIGHT, ...apart(((m) => ({ ...m, '.mvn/maven.config': '-Dv=0.9\n', 'app/pom.xml': m['app/pom.xml'].replace('</project>', '<properties><v>1.0</v></properties></project>') }))(maven('<version>${v}</version>')))],
  ['the same value, and nobody says another', 'certain', ...apart(((m) => ({ ...m, 'app/pom.xml': m['app/pom.xml'].replace('</project>', '<properties><v>1.0</v></properties></project>') }))(maven('<version>${v}</version>')))],
  ['it asks for an older version of it', RIGHT, ...apart(maven('<version>0.9</version>'))],
  ['nothing says which version', RIGHT, ...apart(maven(''))],
  ['two of Gradle, by files of any name', RIGHT, ...apart({ 'settings.gradle': "include ':lib', ':app'\n", 'lib/lib.gradle': '', 'app/app.gradle': "dependencies { implementation project(':lib') }\n" })],
  ['one build file for both', RIGHT, ...apart({ 'build.sbt': 'lazy val lib = project\nlazy val app = project.settings(libraryDependencies += "g" % "lib" % "0.9")\n' })],
  ['only one of them has a build file', RIGHT, ...apart({ 'app/BUILD.bazel': '' })],
]));
const kit = "package t;\nimport s.S;\nimport lombok.experimental.ExtensionMethod;\n@ExtensionMethod(X.class)\nclass B { int b(S s) { return s.far(); } }\n";
test('Java: Lombok can let a call mean another method', all([
  ['a mark on the class that calls', RIGHT, { 's/S.java': J('s', far), 't/B.java': T }, { 's/S.java': J('s', ''), 't/B.java': kit }],
  ['a mark of somebody else on what a method is handed', 'certain', { 's/S.java': J('s', far), 't/B.java': T }, { 's/S.java': J('s', ''), 'x/X.java': 'package x;\nimport s.S;\nimport kit.This;\npublic class X { public static int far(@This S s) { return 1; } }\n' }],
  ['the same method without a mark', 'certain', { 's/S.java': J('s', far), 't/B.java': T }, { 's/S.java': J('s', ''), 'x/X.java': 'package x;\nimport s.S;\npublic class X { public static int far(S s) { return 1; } }\n' }],
]));

const Q = (parts) => [{ 's/Q.java': `package s;\npublic record Q(${parts}) { }\n`, 's/B.java': 'package s;\nclass B { }\n' }, { 's/B.java': 'package s;\nclass B { Object go(Q q) { return q.b(); } int no(Q q) { return q.c(); } }\n' }];
test('Java: the parts of a record are its methods', async () => {
  for (const parts of ['int a, int b', 'int a, int... b', 'int a, java.util.List<String> b', 'int a, @Deprecated int b']) {
    const root = makeRepo(...Q(parts)), [base, head] = ['main', 'HEAD'].map((x) => revParse(root, x)), r = await analyzeChange(new Repo({ root, base, head }), parseDiff(diffText(root, base, head)));
    assert.deepEqual(r.facts.map((f) => f.symbol), ['c'], parts);
  }
});
