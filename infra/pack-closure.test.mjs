// node --test infra/pack-closure.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { findImports, packClosure } from './pack-closure.mjs';

function tree(files) {
  const root = mkdtempSync(join(tmpdir(), 'wrkr-closure-'));
  for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); }
  return root;
}

test('findImports: static, side-effect, dynamic, require, new URL; never code inside a string or comment', () => {
  const src = [
    "import a from './a.js';",
    "export { b } from \"./b.js\";",
    "import './side.js';",
    "const c = await import('./c.js');",
    "const d = require('d-pkg');",
    "const e = new URL('./data.json', import.meta.url);",
    "const t = await import(`./drivers/${name}.js`);",
    "// import x from './commented.js';",
    "/* import y from './blocked.js'; */",
    "const gen = \"import { test } from '@playwright/test';\";",
    "const page = `import base from './${base}';`;",
  ].join('\n');
  assert.deepEqual(findImports(src), [
    { spec: './a.js', kind: 'import' },
    { spec: './b.js', kind: 'import' },
    { spec: './side.js', kind: 'import' },
    { spec: './c.js', kind: 'dynamic' },
    { spec: 'd-pkg', kind: 'require' },
    { spec: './data.json', kind: 'url' },
    { spec: './drivers/${name}.js', kind: 'template' },
  ]);
});

test('a file the CLI imports but "files" leaves out is reported (the thewrkr@1.0.0 verify drivers)', () => {
  const root = tree({
    'cli/wrkr.js': "import { verify } from './verify/index.js';",
    'cli/verify/index.js': "import { run } from './drivers/run-cli.js'; export const verify = run;",
    'cli/verify/drivers/run-cli.js': 'export const run = 1;',
  });
  const pkg = { name: 'thewrkr', bin: { wrkr: 'cli/wrkr.js' } };
  const r = packClosure({ root, pkg, packed: new Set(['cli/wrkr.js', 'cli/verify/index.js']) });
  assert.deepEqual(r.missing, [{ file: 'cli/verify/drivers/run-cli.js', from: 'cli/verify/index.js' }]);
  const ok = packClosure({ root, pkg, packed: new Set(['cli/wrkr.js', 'cli/verify/index.js', 'cli/verify/drivers/run-cli.js']) });
  assert.deepEqual(ok.missing, []);
});

test('undeclared packages are reported; declared, built-in and guarded optional ones are not', () => {
  const root = tree({
    'cli/wrkr.js': [
      "import yaml from 'yaml';",
      "import { join } from 'node:path';",
      "import fs from 'fs';",
      "import left from 'left-pad';",
      "const j = await import('jev-dom/agent');",
    ].join('\n'),
  });
  const pkg = { name: 'thewrkr', bin: { wrkr: 'cli/wrkr.js' }, dependencies: { yaml: '^2' } };
  const r = packClosure({ root, pkg, packed: new Set(['cli/wrkr.js']) });
  assert.deepEqual(r.undeclared.map((u) => u.name), ['left-pad']);
});

test('an optional package imported statically is still reported (only a guarded dynamic import may be optional)', () => {
  const root = tree({ 'cli/wrkr.js': "import { agent } from 'jev-dom/agent';" });
  const r = packClosure({ root, pkg: { name: 'thewrkr', bin: { wrkr: 'cli/wrkr.js' } }, packed: new Set(['cli/wrkr.js']) });
  assert.deepEqual(r.undeclared.map((u) => u.name), ['jev-dom']);
});

test('"#" imports resolve through package.json imports, including * patterns', () => {
  const root = tree({
    'cli/wrkr.js': "import { review } from '#review'; import { x } from '#review/src/model/x.js';",
    'engine/review/src/index.js': 'export const review = 1;',
    'engine/review/src/model/x.js': 'export const x = 1;',
  });
  const pkg = { name: 'thewrkr', bin: { wrkr: 'cli/wrkr.js' }, imports: { '#review': './engine/review/src/index.js', '#review/*': './engine/review/*' } };
  const r = packClosure({ root, pkg, packed: new Set(['cli/wrkr.js', 'engine/review/src/index.js']) });
  assert.deepEqual(r.missing.map((m) => m.file), ['engine/review/src/model/x.js']);
  assert.deepEqual(r.unresolved, []);
});

test('a template import whose folder has nothing packed is reported; data files from new URL are checked', () => {
  const root = tree({
    'cli/wrkr.js': "const d = await import(`./drivers/${k}.js`); const w = new URL('./wcag22.json', import.meta.url);",
    'cli/drivers/a.js': '',
    'cli/wcag22.json': '{}',
  });
  const r = packClosure({ root, pkg: { name: 'thewrkr', bin: { wrkr: 'cli/wrkr.js' } }, packed: new Set(['cli/wrkr.js']) });
  assert.deepEqual(r.missing.map((m) => m.file).sort(), ['cli/drivers/', 'cli/wcag22.json']);
});

test('a computed import in a reached file fails unless it is listed with a reason (the thewrkr@1.0.0 wrkr fix)', () => {
  const root = tree({
    'cli/wrkr.js': "import { m } from '../fix/code.js';".replace('../', './'),
    'fix/code.js': "export const m = (f) => import(pathToFileURL(join(dir, 'src', f)).href);",
    'cli/check-worker.js': 'const p = await import(spec.module);',
  });
  const pkg = { name: 'thewrkr', bin: { wrkr: 'cli/wrkr.js' } };
  writeFileSync(join(root, 'cli/wrkr.js'), "import { m } from '../fix/code.js'; import './check-worker.js';");
  const r = packClosure({ root, pkg, packed: new Set(['cli/wrkr.js', 'fix/code.js', 'cli/check-worker.js']) });
  assert.deepEqual(r.computed.map((c) => c.from), ['fix/code.js']);
});

test('a method called import is no import', () => {
  const kinds = (src) => findImports(src).filter((x) => x.kind === 'computed').map((x) => x.spec);
  assert.deepEqual(kinds('const x = { import(i, mod, put) { return this.import(i, mod); } };'), []);
  assert.deepEqual(kinds('const x = await import(where(1));'), ['where(1']);
});
