// Links between the repo's own modules: a name asked of a file of the repo that does not export it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { loadTypescript } from './calls.js';
import { brokenLinks, exportsOf, linksOf } from './links.js';
import { verifyCalls } from './run-calls.js';
import { changes } from '../git.js';

const ts = loadTypescript();
const sideFrom = (files) => ({ has: (p) => p in files, text: (p) => files[p] ?? null });

test('exports: ES names and types, export * followed, CommonJS objects; unknown when computed', { skip: !ts }, () => {
  const side = sideFrom({
    'a.ts': 'export function f() {}\nexport const { x, y: [z] } = o;\nexport interface T {}\nexport default 1;\nexport { g as h } from "./b";\nexport * from "./b";\n',
    'b.ts': 'export const g = 1;\nexport const k = 2;\nexport default 3;\n',
    'c.js': 'const one = () => 1;\nmodule.exports = { one, two: 2 };\nmodule.exports.three = 3;\n',
    'd.js': 'module.exports = build();\n',
    'e.js': 'Object.assign(exports, { a: 1 });\n',
    'f.js': 'exports.a = 1;\nconst m = { exports: 1 };\n',
    'g.ts': 'export * from "lodash";\n',
  });
  assert.deepEqual([...exportsOf(ts, side, 'a.ts').names].sort(), ['default', 'f', 'g', 'h', 'k', 'T', 'x', 'z'].sort());
  assert.deepEqual([...exportsOf(ts, side, 'c.js').names].sort(), ['one', 'three', 'two']);
  assert.equal(exportsOf(ts, side, 'd.js'), null, 'module.exports = a computed value: not known');
  assert.equal(exportsOf(ts, side, 'e.js'), null, 'exports used another way: not known');
  assert.deepEqual([...exportsOf(ts, side, 'f.js').names], ['a'], 'a property named exports is not the module');
  assert.equal(exportsOf(ts, side, 'g.ts'), null, 'export * from a package: not known');
});

test('links: named imports, re-exports and destructured requires; type-only and namespace imports left out', { skip: !ts }, () => {
  const src = [
    "import def, { a, b as c, type T } from './x';", "import type { U } from './x';", "import * as ns from './x';",
    "export { d, e as f } from './y';", "export type { V } from './y';", "const { g, h: i } = require('./z');",
    "const j = require('./z').k;", "import { lodash } from 'lodash';", ''].join('\n');
  assert.deepEqual(linksOf(ts, src, 'm.ts').map((l) => `${l.kind}:${l.spec}:${l.name}`), [
    'import:./x:default', 'import:./x:a', 'import:./x:b', 're-export:./y:d', 're-export:./y:e', 'require:./z:g', 'require:./z:h', 'require:./z:k']);
});

test('end to end: a re-export renamed on one side only, and an export removed that a caller still takes, are broken', { skip: !ts, timeout: 120_000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrkr-links-e2e-'));
  const sh = (...a) => execFileSync('git', a, { cwd: root, stdio: 'pipe' });
  const write = (p, s) => { fs.mkdirSync(path.dirname(path.join(root, p)), { recursive: true }); fs.writeFileSync(path.join(root, p), s); };
  write('package.json', '{"name":"pool","version":"1.0.0"}');
  write('src/pool.ts', 'export function closeByToken(t: string) { return t; }\nexport function closeAll() { return 0; }\n');
  write('src/index.ts', "export { closeByToken, closeAll } from './pool';\nexport type { Opts } from './types';\n");
  write('src/types.ts', 'export interface Opts { a: number }\n');
  write('src/util.js', 'function trim(s) { return s.trim(); }\nfunction pad(s) { return ` ${s}`; }\nmodule.exports = { trim, pad };\n');
  write('src/use.js', "const { trim, pad } = require('./util');\nmodule.exports = (s) => pad(trim(s));\n");
  write('src/old.js', "const { gone } = require('./util');\nmodule.exports = gone;\n");
  sh('init', '-q', '-b', 'main'); sh('config', 'user.email', 't@t'); sh('config', 'user.name', 't');
  sh('add', '.'); sh('commit', '-qm', 'base');
  sh('checkout', '-qb', 'change');
  write('src/index.ts', "export { closeSession, closeAll } from './pool';\nexport type { Opts } from './types';\n");
  write('src/util.js', 'function trim(s) { return s.trim(); }\nmodule.exports = { trim };\n');
  sh('commit', '-qam', 'Update src/index.ts and src/util.js');
  try {
    const change = changes(root, 'main');
    const links = brokenLinks(ts, { root, mergeBase: change.mergeBase, files: ['src/index.ts', 'src/util.js'] });
    assert.deepEqual(links.map((l) => `${l.file}:${l.name}`).sort(), ['src/index.ts:closeSession', 'src/use.js:pad'], JSON.stringify(links));
    assert.ok(!links.some((l) => l.file === 'src/old.js'), 'broken before the change: not the change');
    const r = await verifyCalls({ root, change });
    const broken = r.findings.filter((f) => f.rule === 'verify/broken-link');
    assert.equal(broken.length, 2, JSON.stringify(r.findings, null, 1));
    assert.ok(broken.every((f) => f.severity === 'high'));
    assert.match(broken.find((f) => f.file === 'src/index.ts').message, /re-exports "closeSession" from \.\/pool, which has no such export/);
    assert.match(broken.find((f) => f.file === 'src/use.js').message, /takes "pad" from \.\/util, which no longer exports it/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('removing a base checkout never deletes through a linked node_modules (root or a workspace package)', async () => {
  const { checkoutBase, linkedModules } = await import('../git.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wrkr-base-links-'));
  const sh = (...a) => execFileSync('git', a, { cwd: root, stdio: 'pipe' });
  const write = (p, s) => { fs.mkdirSync(path.dirname(path.join(root, p)), { recursive: true }); fs.writeFileSync(path.join(root, p), s); };
  write('package.json', '{"name":"mono","workspaces":["packages/*"]}');
  write('packages/a/package.json', '{"name":"a"}');
  write('.gitignore', 'node_modules\n');
  sh('init', '-q', '-b', 'main'); sh('config', 'user.email', 't@t'); sh('config', 'user.name', 't'); sh('add', '.'); sh('commit', '-qm', 'base');
  write('node_modules/dep/index.js', 'module.exports = 1;');
  write('packages/a/node_modules/inner/index.js', 'module.exports = 2;');
  const dir = path.join(os.tmpdir(), `wrkr-base-links-co-${process.pid}`);
  try {
    const co = checkoutBase(root, 'HEAD', dir);
    assert.ok(co.linked);
    // The base gets the workspace package's dependencies as well, as a link.
    assert.ok(fs.existsSync(path.join(dir, 'packages/a/node_modules/inner/index.js')));
    assert.equal(linkedModules(dir).length, 2);
    co.remove();
    assert.ok(!fs.existsSync(dir), 'the base is gone');
    assert.ok(fs.existsSync(path.join(root, 'node_modules/dep/index.js')) && fs.existsSync(path.join(root, 'packages/a/node_modules/inner/index.js')), 'head\'s dependencies are not');
  } finally {
    for (const l of fs.existsSync(dir) ? (await import('../git.js')).linkedModules(dir) : []) fs.unlinkSync(l);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});
