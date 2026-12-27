// The tables of what a setting does, compared with the tools themselves where they are here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import ts from 'typescript';
import { DECIDES, known } from './which/tsconfig.mjs';
import { Maven, xml } from './which/maven.mjs';
import { Gradle } from './which/gradle.mjs';
import { Built } from './which/python.mjs';

test('every option of the TypeScript that is here is known, and those that lead to other files are read', () => {
  assert.ok(ts.optionDeclarations.length > 100);
  assert.deepEqual(ts.optionDeclarations.map((o) => o.name).filter((n) => !known(n)), []);
  // what the compiler says has to do with finding files, and is not read: why it leads to no other file of the project
  const read = new Set(Object.keys(DECIDES)), other = ts.optionDeclarations.filter((o) => o.affectsModuleResolution && !read.has(o.name)).map((o) => o.name).sort();
  assert.deepEqual(other, ['checkJs', 'forceConsistentCasingInFileNames', 'jsx', 'jsxImportSource', 'maxNodeModuleJsDepth', 'module', 'moduleDetection', 'resolveJsonModule', 'target', 'typeRoots'].sort());
});
/** What TypeScript makes of an address in /p/src/b.ts, with these files and options. */
const leads = (files, name, options) => {
  const all = new Set(['/p/src/b.ts', ...files]), dirs = new Set([...all].flatMap((f) => f.split('/').slice(0, -1).map((_, i, l) => l.slice(0, i + 1).join('/') || '/')));
  return ['Node10', 'Bundler'].map((m) => ts.resolveModuleName(name, '/p/src/b.ts', { moduleResolution: ts.ModuleResolutionKind[m], ...options }, { fileExists: (f) => all.has(f), readFile: () => '', directoryExists: (d) => dirs.has(d.replace(/(.)\/$/, '$1')), getCurrentDirectory: () => '/p' }).resolvedModule?.resolvedFileName);
};
test('what a setting can do to an address at all: TypeScript says so itself', () => {
  const others = ['/p/gen/pay.ts', '/p/else/pay.ts', '/p/pay.ts'], own = '/p/src/pay.ts', twice = (x) => [x, x];
  const each = { baseUrl: { baseUrl: '/p/else' }, paths: { baseUrl: '/p', paths: { '*': ['else/*'], './*': ['else/*'], './pay': ['else/pay'] } }, rootDirs: { rootDirs: ['/p/gen', '/p/src'] }, 'rootDirs without its own': { rootDirs: ['/p/gen', '/p/else'] }, moduleSuffixes: { moduleSuffixes: ['.ios', ''] }, customConditions: { customConditions: ['x'] }, noResolve: { noResolve: true }, resolvePackageJsonExports: { resolvePackageJsonExports: false }, resolvePackageJsonImports: { resolvePackageJsonImports: false } };
  // a way to a file that is there
  for (const [name, o] of Object.entries(each)) assert.deepEqual(leads([own, ...others], './pay', name === 'customConditions' || name.startsWith('resolve') ? { ...o, moduleResolution: ts.ModuleResolutionKind.Bundler } : o), twice(own), name);
  // unless there is a file with that suffix, of whatever form
  for (const [suffix, file] of [['.ios', '/p/src/pay.ios.ts'], ['-ios', '/p/src/pay-ios.ts']]) assert.deepEqual(leads([own, file], './pay', { moduleSuffixes: [suffix, ''] }), twice(file), suffix);
  // a way to a file that is not there, and a name
  assert.deepEqual(leads(others, './pay', each.rootDirs), twice('/p/gen/pay.ts'));
  assert.deepEqual(leads(others, 'pay', each.baseUrl), twice('/p/else/pay.ts'));
  assert.deepEqual(leads(others, 'x/pay', { baseUrl: '/p', paths: { 'x/*': ['gen/*'] } }), twice('/p/gen/pay.ts'));
  // the project's own `paths` take the place of those that it takes over
  const host = { ...ts.sys, useCaseSensitiveFileNames: true, readDirectory: () => [], fileExists: (f) => f.endsWith('/far.json'), readFile: () => '{ "compilerOptions": { "paths": { "x/*": ["far/*"] } } }' };
  assert.deepEqual(ts.parseJsonConfigFileContent({ extends: './far.json', compilerOptions: { paths: { 'y/*': ['own/*'] } } }, host, '/p').options.paths, { 'y/*': ['own/*'] });
});
test('a pom is read as a tree, with the line of each part', () => {
  const p = xml('<?xml version="1.0"?>\n<!-- <a> -->\n<project a="1>2">\n  <empty/>\n  <version> 1.0 </version>\n  <x><![CDATA[<y>]]></x>\n</project>\n').kids[0];
  assert.deepEqual(p.kids.map((k) => [k.name, k.text.trim(), k.line]), [['empty', '', 4], ['version', '1.0', 5], ['x', '<y>', 6]]);
});
test('Maven and Gradle say why, and where', () => {
  const poms = { 'a/pom.xml': '<project><groupId>g</groupId><artifactId>a</artifactId><version>1</version>\n<dependencies>\n<dependency>\n<groupId>g</groupId><artifactId>b</artifactId><version>1</version></dependency></dependencies></project>', 'b/pom.xml': '<project><groupId>g</groupId><artifactId>b</artifactId><version>2</version></project>' };
  assert.deepEqual(new Maven(Object.keys(poms), (p) => poms[p]).doubt('a', 'b'), { path: 'a/pom.xml', line: 3, what: 'it asks for g:b 1, and the one in b is 2' });
  const gradle = { 'settings.gradle.kts': 'include(":a", ":lib-one:b")\n', 'a/build.gradle.kts': 'plugins { java }\ndependencies {\n  // all\n  implementation(projects.libOne.b)\n}\n', 'lib-one/b/build.gradle.kts': '' }, g = new Gradle(Object.keys(gradle), (p) => gradle[p]);
  assert.equal(g.doubt('a', 'lib-one/b'), null);
  assert.deepEqual(g.doubt('lib-one/b', 'a'), { path: 'lib-one/b/build.gradle.kts', line: 0, what: 'it does not lead to a' });
});
test('the folder src beside a pyproject.toml is what is built, unless something there may say otherwise', () => {
  const why = (text, paths = []) => new Built([{ path: 'pyproject.toml', text }], paths).doubt('src', 'tests/a.py');
  assert.equal(why('[project]\nname = "x"\n[tool.black]\nline = 1\n[tool.setuptools_scm]\n[tool.setuptools.dynamic]\nversion = 1\n'), null);
  assert.equal(why('[build-system]\nbuild-backend = "hatchling.build"\n[project]\nname = "x"\n[tool.hatch.version]\npath = "a"\n'), null);
  assert.equal(why('[project]\n[tool.setuptools]\npackage-dir = {"" = "lib"}\n').line, 3);
  assert.equal(why('[build-system]\nbuild-backend = "hatchling.build"\n[tool.hatch.build.targets.wheel]\npackages = ["lib/x"]\n').line, 3);
  assert.equal(why('[project]\n', ['setup.py']).path, 'setup.py');
  assert.equal(new Built([], []).doubt('src', 'tests/a.py'), undefined);
});
