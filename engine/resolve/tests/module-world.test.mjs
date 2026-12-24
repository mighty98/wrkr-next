import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  ModuleWorldBudgetError,
  directRuntimeImportRequirements,
  directStaticImports,
  discoverModuleWorldClosure,
  inspectModuleWorldImports,
  missingClosedWorldImports,
  moduleWorldClosureRequirements,
  moduleWorldRequiresCallEvidence,
  parseInvocationArguments,
  parseModuleWorld,
  requestedLocalModuleCuts,
  synthesizeModuleWorld,
  validateModuleWorldGuards,
} from '../dist/simulation/module-world.js';

const sha = value => createHash('sha256').update(value).digest('hex');
const roots = [];
async function workspace(files) {
  const root = await mkdtemp(join(tmpdir(), 'resolve-module-world-'));
  roots.push(root);
  for (const [path, body] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), body);
  }
  return root;
}
test.after(async () => { await Promise.all(roots.map(root => rm(root, { recursive: true, force: true }))); });

const graphFiles = {
  'src/a.ts': 'import { b } from "./b.js";\nimport fs from "node:fs";\nimport * as z from "zod";\nimport "./side";\nimport type { T } from "./types";\nexport function a(){ return b(z.string()); }\n',
  'src/b.ts': 'import { c } from "./c";\nexport const b = (x) => c(x);\n',
  'src/c.ts': 'import lodash from "lodash";\nexport function c(x){ return lodash.identity(x); }\n',
  'src/side.js': 'globalThis.x = 1;\n',
  'src/unreached.ts': 'import "never";\nexport const u = 1;\n',
};

test('direct inspection reports only immediate imports, classifies them, and never certifies', async () => {
  const root = await workspace(graphFiles);
  const result = await inspectModuleWorldImports(join(root, 'src/a.ts'), root);
  assert.equal(result.kind, 'module-world-direct-inspection');
  assert.equal(result.ready, false);
  assert.equal(result.certifies, false);
  assert.equal(result.boundaryPath, 'src/a.ts');
  assert.equal(result.sourceSha256, sha(graphFiles['src/a.ts']));
  assert.deepEqual(result.imports.map(({ specifier, kind, target, forms, requiredExports, namespaceBindings }) => ({ specifier, kind, target, forms, requiredExports, namespaceBindings })), [
    { specifier: './b.js', kind: 'owned', target: { path: 'src/b.ts', sha256: sha(graphFiles['src/b.ts']) }, forms: ['named'], requiredExports: ['b'], namespaceBindings: [] },
    { specifier: 'node:fs', kind: 'builtin', target: null, forms: ['default'], requiredExports: ['default'], namespaceBindings: [] },
    { specifier: 'zod', kind: 'external', target: null, forms: ['namespace'], requiredExports: ['string'], namespaceBindings: ['z'] },
    { specifier: './side', kind: 'owned', target: { path: 'src/side.js', sha256: sha(graphFiles['src/side.js']) }, forms: ['side-effect'], requiredExports: [], namespaceBindings: [] },
  ]);
  // Transitive imports (./c, lodash) and type-only imports are not inspected.
  assert.ok(!result.imports.some(item => ['./c', 'lodash', './types'].includes(item.specifier)));
  assert.deepEqual(result.localCutCandidates.map(({ from, specifier, to }) => `${from} ${specifier} ${to}`), ['src/a.ts ./b.js src/b.ts', 'src/a.ts ./side src/side.js']);
  const { inspectionSha256, ...body } = result;
  assert.equal(inspectionSha256, sha(JSON.stringify(body)));
});

test('direct inspection refusals', async () => {
  const root = await workspace({ 'data.json': '{}', 'src/missing.ts': 'import { x } from "./nope";\n', 'src/many.ts': Array.from({ length: 257 }, (_, i) => `import "pkg-${i}";`).join('\n') });
  await assert.rejects(inspectModuleWorldImports(join(root, 'data.json'), root), /requires an ECMAScript source file/);
  await assert.rejects(inspectModuleWorldImports(join(root, 'src/missing.ts'), root), /cannot resolve local import '\.\/nope'.*incomplete/);
  await assert.rejects(inspectModuleWorldImports(join(root, 'src/many.ts'), root), /exceeds 256 immediate imports/);
  const outside = await workspace({ 'x.ts': 'export {}' });
  await assert.rejects(inspectModuleWorldImports(join(outside, 'x.ts'), root), /escapes the frozen workspace/);
});

test('closure discovery keeps every reachable owned source real and exposes only external/builtin imports as mockable', async () => {
  const root = await workspace(graphFiles);
  const phases = [];
  const closure = await discoverModuleWorldClosure(join(root, 'src/a.ts'), root, [], undefined, { onProgress: async phase => { phases.push(phase); } });
  assert.equal(closure.schemaVersion, 2);
  assert.equal(closure.boundaryPath, 'src/a.ts');
  assert.deepEqual(closure.sourceFiles, ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/side.js'].map(path => ({ path, sha256: sha(graphFiles[path]) })));
  assert.deepEqual(closure.localEdges, [
    { from: 'src/a.ts', specifier: './b.js', to: 'src/b.ts' },
    { from: 'src/a.ts', specifier: './side', to: 'src/side.js' },
    { from: 'src/b.ts', specifier: './c', to: 'src/c.ts' },
  ]);
  assert.deepEqual(closure.localCuts, []);
  assert.deepEqual(closure.mockableImports, ['lodash', 'node:fs', 'zod']);
  assert.equal(closure.resources.inspectedSourceBytes, ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/side.js'].reduce((sum, path) => sum + Buffer.byteLength(graphFiles[path]), 0));
  assert.equal(closure.resources.maxSourceBytes, 8 * 1024 * 1024);
  assert.equal(closure.resources.maxManifestBytes, 2 * 1024 * 1024);
  const { sha256: digest, ...body } = closure;
  assert.equal(digest, sha(JSON.stringify(body)));
  assert.ok(phases.includes('module-world:closure-complete:4'));
  assert.ok(phases.some(phase => phase.startsWith('module-world:import:')));

  const requirements = moduleWorldClosureRequirements(closure);
  assert.deepEqual(requirements.requiredClosedWorldImports, ['lodash', 'zod']);
  assert.deepEqual(requirements.closure.realSourceFiles, ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/side.js']);
  assert.deepEqual(requirements.requiredLocalCuts, []);
  // Deterministic for unchanged bytes.
  assert.deepEqual(await discoverModuleWorldClosure(join(root, 'src/a.ts'), root), closure);
});

test('an explicit importer-specific cut replaces exactly one edge, stops traversal there, and charges its bytes', async () => {
  const root = await workspace(graphFiles);
  const closure = await discoverModuleWorldClosure(join(root, 'src/a.ts'), root, [{ from: 'src/a.ts', specifier: './b.js' }]);
  assert.deepEqual(closure.sourceFiles.map(({ path }) => path), ['src/a.ts', 'src/side.js']);
  assert.deepEqual(closure.localEdges, [{ from: 'src/a.ts', specifier: './side', to: 'src/side.js' }]);
  assert.deepEqual(closure.localCuts, [{ from: 'src/a.ts', specifier: './b.js', to: 'src/b.ts', sha256: sha(graphFiles['src/b.ts']) }]);
  assert.deepEqual(closure.mockableImports, ['node:fs', 'zod']);
  assert.equal(closure.resources.inspectedSourceBytes, ['src/a.ts', 'src/b.ts', 'src/side.js'].reduce((sum, path) => sum + Buffer.byteLength(graphFiles[path]), 0));
  assert.deepEqual(moduleWorldClosureRequirements(closure).requiredLocalCuts, closure.localCuts);
  assert.deepEqual(missingClosedWorldImports(closure, { schemaVersion: 2, modules: [] }), ['zod', 'src/a.ts -> ./b.js']);
});

test('closure discovery refuses partial worlds', async () => {
  const root = await workspace({
    ...graphFiles,
    'src/missing.ts': 'import { x } from "./nope";\nexport const m = x;\n',
    'src/absolute.ts': 'import x from "/etc/passwd";\n',
  });
  // The message names each cut readably, never with the internal NUL key separator.
  await assert.rejects(discoverModuleWorldClosure(join(root, 'src/a.ts'), root, [{ from: 'src/c.ts', specifier: './nope' }]), error => /not reachable exact runtime edges: 'src\/c\.ts' -> '\.\/nope'\.$/.test(error.message) && !error.message.includes('\0'));
  await assert.rejects(discoverModuleWorldClosure(join(root, 'src/a.ts'), root, [{ from: 'src/unreached.ts', specifier: 'never' }]), /not reachable exact runtime edges/);
  await assert.rejects(discoverModuleWorldClosure(join(root, 'src/a.ts'), root, [{ from: 'src/a.ts', specifier: './b.js' }, { from: 'src/a.ts', specifier: './b.js' }]), /local cut is duplicated/);
  await assert.rejects(discoverModuleWorldClosure(join(root, 'src/a.ts'), root, [{ from: '../src/a.ts', specifier: './b.js' }]), /not a clean workspace-relative path/);
  await assert.rejects(discoverModuleWorldClosure(join(root, 'src/missing.ts'), root), /cannot resolve local import '\.\/nope' from 'src\/missing\.ts'\. The execution closure is incomplete/);
  await assert.rejects(discoverModuleWorldClosure(join(root, 'src/absolute.ts'), root), /is absolute and cannot be source-bound portably/);
  const outside = await workspace({ 'secret.ts': 'export const s = 1;\n' });
  await symlink(join(outside, 'secret.ts'), join(root, 'src/link.ts'));
  await writeFile(join(root, 'src/uses-link.ts'), 'import { s } from "./link";\nexport const u = s;\n');
  await assert.rejects(discoverModuleWorldClosure(join(root, 'src/uses-link.ts'), root), /escapes the frozen workspace/);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(discoverModuleWorldClosure(join(root, 'src/a.ts'), root, [], undefined, { signal: controller.signal }), { name: 'AbortError' });
});

test('planning envelope exhaustion raises ModuleWorldBudgetError with no partial closure', async () => {
  const big = size => `//${'x'.repeat(size - 3)}\n`;
  const single = await workspace({ 'src/a.ts': big(8 * 1024 * 1024 + 1) });
  await assert.rejects(discoverModuleWorldClosure(join(single, 'src/a.ts'), single), error => error instanceof ModuleWorldBudgetError && error.name === 'ModuleWorldBudgetError' && /source byte budget exceeded at/.test(error.message));
  // Each file fits alone; the cumulative closure does not.
  const cumulative = await workspace({ 'src/a.ts': 'import "./one";\nimport "./two";\n', 'src/one.ts': big(5 * 1024 * 1024), 'src/two.ts': big(5 * 1024 * 1024) });
  await assert.rejects(discoverModuleWorldClosure(join(cumulative, 'src/a.ts'), cumulative), error => error instanceof ModuleWorldBudgetError && /source byte budget exceeded/.test(error.message));
  // A local cut's bytes are charged against the same envelope.
  await assert.rejects(discoverModuleWorldClosure(join(cumulative, 'src/a.ts'), cumulative, [{ from: 'src/a.ts', specifier: './one' }]), ModuleWorldBudgetError);
  // Many small retained records exhaust the independent manifest envelope.
  const manifest = await workspace({ 'src/a.ts': Array.from({ length: 2200 }, (_, i) => `import "pkg-${String(i).padStart(4, '0')}-${'m'.repeat(1000)}";`).join('\n') });
  await assert.rejects(discoverModuleWorldClosure(join(manifest, 'src/a.ts'), manifest), error => error instanceof ModuleWorldBudgetError && /manifest byte budget exceeds 2097152 bytes.*no partial closure was admitted/.test(error.message));
  // Direct inspection has its own bounded read and is not a budget-envelope error.
  await assert.rejects(inspectModuleWorldImports(join(single, 'src/a.ts'), single), error => !(error instanceof ModuleWorldBudgetError) && /exceeds its byte limit/.test(error.message));
});

const synthesisFiles = { 'src/a.ts': 'import { flag } from "cfg";\nimport * as z from "zod";\nimport "polyfill";\nimport { readFileSync } from "node:fs";\nexport function a(){ if (flag) return z.string(); return readFileSync; }\n' };
async function synthesisClosure() {
  const root = await workspace(synthesisFiles);
  return { closure: await discoverModuleWorldClosure(join(root, 'src/a.ts'), root), sources: Object.entries(synthesisFiles).map(([path, body]) => ({ path, body })) };
}

test('synthesis guards only interceptable uses and demands explicit controls for value-sensitive or side-effect imports', async () => {
  const { closure, sources } = await synthesisClosure();
  const draft = synthesizeModuleWorld(closure, sources);
  assert.equal(draft.ready, false);
  assert.equal(draft.moduleMocksJson, null);
  assert.equal(draft.closureSha256, closure.sha256);
  assert.deepEqual(draft.guardedCoordinates, ['cfg#flag', 'zod#string']);
  assert.deepEqual(draft.requiredExplicitControls, [
    { coordinate: 'cfg#flag', reason: 'value-sensitive-import' },
    { coordinate: 'polyfill', reason: 'side-effect-or-dynamic-module' },
  ]);
  // Built-ins stay real unless explicitly controlled.
  assert.ok(!JSON.parse(draft.draftModuleMocksJson).modules.some(module => module.specifier === 'node:fs'));
  assert.throws(() => validateModuleWorldGuards(closure, sources, JSON.parse(draft.draftModuleMocksJson)), /Guard 'cfg#flag' has a non-interceptable value-sensitive use/);

  const controls = JSON.stringify({ schemaVersion: 1, exports: [{ specifier: 'cfg', exportName: 'flag', node: { kind: 'value', value: true } }], emptyModules: [{ specifier: 'polyfill' }] });
  const ready = synthesizeModuleWorld(closure, sources, controls);
  assert.equal(ready.ready, true);
  assert.deepEqual(ready.requiredExplicitControls, []);
  assert.deepEqual(ready.guardedCoordinates, ['zod#string']);
  assert.equal(ready.moduleMocksJson, ready.draftModuleMocksJson);
  const spec = JSON.parse(ready.moduleMocksJson);
  validateModuleWorldGuards(closure, sources, spec);
  // Guards and the empty-module marker are not behaviour; the supplied control is.
  assert.equal(moduleWorldRequiresCallEvidence({ schemaVersion: 1, modules: spec.modules.filter(module => module.specifier !== 'cfg') }), false);
  assert.equal(moduleWorldRequiresCallEvidence(spec), true);

  const installed = synthesizeModuleWorld(closure, sources, undefined, 'installed');
  assert.equal(installed.ready, true);
  assert.deepEqual(installed.retainedInstalledImports, ['cfg', 'polyfill', 'zod']);
  assert.equal(installed.draftModuleMocksJson, '{"schemaVersion":1,"modules":[]}');
});

test('synthesis and guard validation refuse caller-authored guards, foreign modules, and mismatched source', async () => {
  const { closure, sources } = await synthesisClosure();
  assert.throws(() => synthesizeModuleWorld(closure, sources, JSON.stringify({ schemaVersion: 1, exports: [{ specifier: 'other', exportName: 'x', node: { kind: 'value', value: 1 } }], emptyModules: [] })), /outside the exact closure/);
  assert.throws(() => synthesizeModuleWorld(closure, sources, JSON.stringify({ schemaVersion: 1, exports: [{ specifier: 'cfg', exportName: 'flag', node: { kind: 'guard', coordinate: 'cfg#flag' } }], emptyModules: [] })), /malformed or is not permitted/);
  assert.throws(() => synthesizeModuleWorld(closure, sources, JSON.stringify({ schemaVersion: 1, exports: [], emptyModules: [], extra: 1 })), /controlsJson must be either/);
  assert.throws(() => synthesizeModuleWorld(closure, sources, 'not json'), /not valid JSON/);
  assert.throws(() => synthesizeModuleWorld(closure, [{ path: 'src/a.ts', body: `${synthesisFiles['src/a.ts']} ` }]), /does not match the exact closure/);
  assert.throws(() => synthesizeModuleWorld(closure, []), /lacks exact source: src\/a\.ts/);
  assert.throws(() => validateModuleWorldGuards(closure, sources, { schemaVersion: 1, modules: [{ specifier: 'other', exports: { x: { kind: 'guard', coordinate: 'other#x' } } }] }), /outside the exact closure/);
  assert.throws(() => validateModuleWorldGuards(closure, sources, { schemaVersion: 1, modules: [{ specifier: 'zod', exports: { string: { kind: 'guard', coordinate: 'zod#other' } } }] }), /does not match 'zod#string'/);
  assert.throws(() => validateModuleWorldGuards(closure, sources, { schemaVersion: 1, modules: [{ specifier: 'zod', exports: { string: { kind: 'object', properties: { x: { kind: 'guard', coordinate: 'zod#string' } } } } }] }), /must occupy one complete imported export/);
});

test('the module-world DSL admits only host-discovered coordinates and exact node shapes', async () => {
  const { closure } = await synthesisClosure();
  const valid = JSON.stringify({ schemaVersion: 1, modules: [{ specifier: 'zod', exports: { string: { kind: 'function', mode: 'sync', outcomes: [{ kind: 'return', value: 'ok' }] } } }] });
  const parsed = parseModuleWorld(valid, closure);
  assert.equal(parsed.spec.modules[0].specifier, 'zod');
  assert.equal(parsed.canonicalJson, JSON.stringify(parsed.spec));
  const reject = (value, pattern) => assert.throws(() => parseModuleWorld(typeof value === 'string' ? value : JSON.stringify(value), closure), pattern);
  reject('{', /not valid JSON/);
  reject({ schemaVersion: 3, modules: [] }, /must have exactly/);
  reject({ schemaVersion: 1, modules: [], extra: true }, /must have exactly/);
  reject({ schemaVersion: 1, modules: [{ specifier: 'lodash', exports: { x: { kind: 'value', value: 1 } } }] }, /not a host-discovered mockable import/);
  reject({ schemaVersion: 1, modules: [{ specifier: 'zod', exports: { a: { kind: 'value', value: 1 } } }, { specifier: 'zod', exports: { b: { kind: 'value', value: 1 } } }] }, /is duplicated/);
  reject({ schemaVersion: 1, modules: [{ from: 'src/a.ts', specifier: 'zod', exports: { a: { kind: 'value', value: 1 } } }] }, /is malformed/);
  reject({ schemaVersion: 2, modules: [{ from: 'src/a.ts', specifier: 'zod', exports: { a: { kind: 'value', value: 1 } } }] }, /not a host-discovered mockable import or local edge/);
  reject({ schemaVersion: 1, modules: [{ specifier: 'zod', exports: {} }] }, /needs 1-80 exports/);
  reject({ schemaVersion: 1, modules: [{ specifier: 'zod', exports: { 'bad-name': { kind: 'value', value: 1 } } }] }, /invalid export 'bad-name'/);
  reject({ schemaVersion: 1, modules: [{ specifier: 'zod', exports: { s: { kind: 'value', value: { $resolveMockNode: 1 } } } }] }, /not finite plain JSON/);
  reject({ schemaVersion: 1, modules: [{ specifier: 'zod', exports: { s: { kind: 'function', mode: 'sync', outcomes: [] } } }] }, /Function mock 'zod#s' is malformed/);
  reject({ schemaVersion: 1, modules: [{ specifier: 'zod', exports: { s: { kind: 'function', mode: 'sync', outcomes: [{ kind: 'defer', gate: 'g', outcome: { kind: 'return' } }] } } }] }, /cannot use a deferred gate outcome/);
  reject({ schemaVersion: 1, modules: [{ specifier: 'zod', exports: { s: { kind: 'absent', authority: {} } } }] }, /requires an exact host-issued source optional-property authority/);
  reject({ schemaVersion: 1, modules: [{ specifier: 'zod', exports: { s: { kind: 'object', properties: { p: { kind: 'absent', authority: { schemaVersion: 1 } } } } } }] }, /requires an exact host-issued source optional-property authority/);
  reject({ schemaVersion: 1, modules: [{ specifier: 'zod', exports: { s: { kind: 'script', code: 'x' } } }] }, /unsupported kind 'script'/);
  // A plain allow-set carries no local cuts.
  assert.throws(() => parseModuleWorld(JSON.stringify({ schemaVersion: 2, modules: [{ from: 'src/a.ts', specifier: './b', exports: { b: { kind: 'value', value: 1 } } }] }), new Set(['zod'])), /not a host-discovered/);
});

test('requested local cuts are read strictly before discovery', () => {
  assert.deepEqual(requestedLocalModuleCuts(JSON.stringify({ schemaVersion: 2, modules: [{ specifier: 'zod', exports: {} }, { from: 'src/a.ts', specifier: './b', exports: {} }] })), [{ from: 'src/a.ts', specifier: './b' }]);
  assert.deepEqual(requestedLocalModuleCuts(JSON.stringify({ schemaVersion: 1 })), []);
  assert.throws(() => requestedLocalModuleCuts(JSON.stringify({ schemaVersion: 1, modules: [{ from: 'src/a.ts', specifier: './b', exports: {} }] })), /require schemaVersion 2/);
  assert.throws(() => requestedLocalModuleCuts(JSON.stringify({ schemaVersion: 2, modules: [{ from: 'src/a.ts', specifier: '/abs', exports: {} }] })), /require schemaVersion 2/);
  assert.throws(() => requestedLocalModuleCuts('nope'), /not valid JSON/);
});

test('runtime import inventory ignores comments, strings, and type-only edges', () => {
  const source = [
    '// import "commented";', '/* import "block" */', 'const s = "import \'quoted\'";', 'const t = `import "template"`;',
    'import type { T } from "types-only";', 'export type { U } from "types-reexport";',
    'import def, { named as alias, type Skip } from "mixed";', 'import * as ns from "ns"; ns.alpha(); ns.beta;',
    'const r = require("cjs"); r.gamma();', 'await import("dyn");', 'import "side";', 'export { e } from "reexport";', 'export * from "star";',
    'obj.import("not-an-import");',
  ].join('\n');
  assert.deepEqual([...directStaticImports(source)].sort(), ['cjs', 'dyn', 'mixed', 'ns', 'reexport', 'side', 'star']);
  assert.deepEqual(directRuntimeImportRequirements(source), [
    { specifier: 'cjs', requiredExports: ['gamma'], namespaceBindings: ['r'], forms: ['require'] },
    { specifier: 'dyn', requiredExports: [], namespaceBindings: [], forms: ['dynamic'] },
    { specifier: 'mixed', requiredExports: ['default', 'named'], namespaceBindings: [], forms: ['default', 'named'] },
    { specifier: 'ns', requiredExports: ['alpha', 'beta'], namespaceBindings: ['ns'], forms: ['namespace'] },
    { specifier: 'reexport', requiredExports: ['e'], namespaceBindings: [], forms: ['re-export'] },
    { specifier: 'side', requiredExports: [], namespaceBindings: [], forms: ['side-effect'] },
    { specifier: 'star', requiredExports: [], namespaceBindings: [], forms: ['re-export'] },
  ]);
});

test('invocation arguments must be finite plain JSON; callable ports only via $resolveMockNode', () => {
  const parsed = parseInvocationArguments([{ b: 1, a: [true, null] }, { $resolveMockNode: { kind: 'function', mode: 'sync', outcomes: [{ kind: 'return' }] } }]);
  assert.equal(parsed.hasMocks, true);
  assert.equal(parsed.canonicalJson, JSON.stringify(parsed.value));
  assert.deepEqual(Object.keys(parsed.value[0]), ['a', 'b']);
  assert.equal(parseInvocationArguments([1, 'x']).hasMocks, false);
  assert.throws(() => parseInvocationArguments({}), /JSON array/);
  assert.throws(() => parseInvocationArguments([Number.NaN]), /not finite plain JSON/);
  assert.throws(() => parseInvocationArguments([{ $resolveMockNode: { kind: 'value', value: 1 }, extra: 1 }]), /must contain only \$resolveMockNode/);
  assert.throws(() => parseInvocationArguments([{ $resolveMockNode: { kind: 'guard', coordinate: 'x' } }]), /not permitted in this world/);
  let deep = 0; for (let i = 0; i < 22; i++) deep = [deep];
  assert.throws(() => parseInvocationArguments([deep]), /too deep/);
});
