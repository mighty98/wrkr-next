import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import {
  deriveBoundaryControlContract,
  deriveProcessBoundaryControlContract,
  deriveTrpcBoundaryControlContract,
  lookupBoundaryControlPort,
  validateBoundaryControlBinding,
  validateBoundaryControlContract,
  verifyBoundaryControlContract,
  verifyProcessBoundaryControlContract,
} from '../dist/simulation/boundary-control-contract.js';

// Characterisation tests: these pin the exact control surfaces the analyzer
// currently derives from source, and every refusal/open-finding it emits.

const sha = value => createHash('sha256').update(value).digest('hex');
const derive = (source, exportName = 'f', extra = {}) => deriveBoundaryControlContract({
  boundaryPath: extra.path ?? 'src/b.ts', exportName,
  sources: [{ path: extra.path ?? 'src/b.ts', source }, ...(extra.sources ?? [])],
  ...(extra.localEdges ? { localEdges: extra.localEdges } : {}),
  ...(extra.localCuts ? { localCuts: extra.localCuts } : {}),
});
const shape = contract => contract.ports.map(({ coordinate, injectionSurface, capabilities }) => ({ coordinate, injectionSurface, capabilities }));
const kinds = contract => contract.openFindings.map(({ kind, affectedCapabilities }) => `${kind}:${affectedCapabilities.join(',')}`).sort();
const sortShape = contract => shape(contract).map(item => JSON.stringify(item)).sort();
const arg = (parameterIndex, propertyPath = [], exportPath = ['f']) => ({
  coordinate: { kind: 'argument', exportPath, parameterIndex, propertyPath, operation: 'read' },
  injectionSurface: { kind: 'argument', parameterIndex, propertyPath }, capabilities: ['value'],
});

test('argument reads and direct callbacks become exact ports with a self-verifying contract', () => {
  const source = 'export function f(input, cb) { const r = cb(input); return r; }';
  const contract = derive(source);
  assert.equal(contract.completeness.status, 'exact');
  assert.deepEqual(contract.completeness.openFindingIds, []);
  assert.deepEqual(contract.openFindings, []);
  assert.deepEqual(sortShape(contract), [
    JSON.stringify(arg(0)),
    JSON.stringify({ coordinate: { kind: 'callback', exportPath: ['f'], parameterIndex: 1, propertyPath: [], invocationIndex: 0, via: 'direct' }, injectionSurface: { kind: 'argument', parameterIndex: 1, propertyPath: [] }, capabilities: ['callback', 'return', 'throw'] }),
  ].sort());
  assert.match(contract.id, /^BCON-[0-9A-F]{16}$/);
  assert.equal(contract.id, `BCON-${contract.contractSha256.slice(0, 16).toUpperCase()}`);
  assert.deepEqual(contract.sourceFiles, [{ path: 'src/b.ts', sha256: sha(source) }]);
  assert.ok(contract.ports.every(port => port.completeness === 'exact' && /^PORT-[0-9A-F]{16}$/.test(port.id)));
  assert.ok(contract.ports.every(port => port.anchor.path === 'src/b.ts' && port.anchor.sourceSha256 === sha(source)));
  assert.ok(contract.ports.every(port => port.anchor.anchorSha256 === sha(source.slice(port.anchor.start, port.anchor.end))));
  assert.equal(contract.invocation, undefined);
  validateBoundaryControlContract(contract);
  verifyBoundaryControlContract(contract, { boundaryPath: 'src/b.ts', exportName: 'f', sources: [{ path: 'src/b.ts', source }] });
  // Deterministic for the same source closure, independent of path spelling.
  assert.deepEqual(deriveBoundaryControlContract({ boundaryPath: './src/b.ts', exportName: 'f', sources: [{ path: 'src\\b.ts', source }] }), contract);
});

test('an ignored callback result grants throw but not return; each alias read is a distinct anchored port', () => {
  const contract = derive('export function f(input, cb) { const v = input.value; cb(v); return v; }');
  assert.equal(contract.completeness.status, 'exact');
  const callbacks = contract.ports.filter(port => port.coordinate.kind === 'callback');
  assert.equal(callbacks.length, 1);
  assert.deepEqual(callbacks[0].capabilities, ['callback', 'throw']);
  const reads = contract.ports.filter(port => port.coordinate.kind === 'argument');
  assert.equal(reads.length, 3);
  assert.ok(reads.every(port => JSON.stringify(port.coordinate.propertyPath) === '["value"]'));
  assert.equal(new Set(reads.map(port => port.anchor.start)).size, 3);
  // Every read of the same injection surface shares one conflict key.
  assert.equal(new Set(reads.map(port => port.conflictKey)).size, 1);
});

test('property lookup clears the direct-binding bit: method calls consume the receiver value, never a callback', () => {
  assert.deepEqual(shape(derive('export function f(url) { return url.replace("a", "b"); }')), [arg(0)]);
  assert.deepEqual(shape(derive('export function f(options) { return options.client.send(1); }')), [arg(0, ['client'])]);
  // A method call on a positional parameter is also a receiver value read.
  const contract = derive('export function f(x) { x.run(); }');
  assert.deepEqual(shape(contract), [arg(0)]);
  assert.ok(!contract.ports.some(port => port.capabilities.includes('callback')));
});

test('parameter destructuring binds exact property/index coordinates; rest members stay open', () => {
  const contract = derive('export function f({ a: { b }, c }, [d, , e]) { return b + c + d + e; }');
  assert.equal(contract.completeness.status, 'exact');
  assert.deepEqual(sortShape(contract), [arg(0, ['a', 'b']), arg(0, ['c']), arg(1, ['0']), arg(1, ['2'])].map(item => JSON.stringify(item)).sort());
  const rest = derive('export function f({ a, ...rest }) { return a; }');
  assert.equal(rest.completeness.status, 'open');
  assert.deepEqual(kinds(rest), ['computed-property:callback,value']);
  assert.deepEqual(shape(rest), [arg(0, ['a'])]);
  assert.deepEqual(kinds(derive('export function f([a, ...rest]) { return a; }')), ['computed-property:callback,value']);
});

test('top-level rest parameters stay open and never become positional ports', () => {
  // A rest parameter binds an array of the remaining arguments. Binding it as
  // one positional argument would claim an exact callback on argument 0 for
  // `cb()` and arguments[0][0] for `args[0]`; neither is what the caller binds.
  const restOpen = 'computed-property:callback,value';
  const callback = derive('export function f(...cb) { cb(); }');
  assert.ok(!callback.ports.some(port => port.coordinate.kind === 'callback'), 'a rest array is not a directly invocable argument');
  assert.equal(callback.completeness.status, 'open');
  assert.deepEqual(kinds(callback), [restOpen, 'unresolved-call:callback,return,throw']);
  const read = derive('export function f(...args) { return args[0]; }');
  assert.deepEqual(read.ports, []);
  assert.equal(read.completeness.status, 'open');
  assert.deepEqual(kinds(read), [restOpen]);
  // Parameters before the rest parameter keep their exact coordinates.
  const mixed = derive('export function f(a, ...rest) { return a + rest.length; }');
  assert.deepEqual(shape(mixed), [arg(0)]);
  assert.deepEqual(kinds(mixed), [restOpen]);
});

test('external imports are controllable module ports; operation and consumed result select capabilities', () => {
  const imp = (exportPath, operation, capabilities) => ({
    coordinate: { kind: 'import', from: 'src/b.ts', specifier: 'pkg', exportPath, operation },
    injectionSurface: { kind: 'module', specifier: 'pkg', exportPath }, capabilities,
  });
  assert.deepEqual(shape(derive('import { get } from "pkg";\nexport function f() { return get(); }')), [imp(['get'], 'call', ['return', 'throw'])]);
  assert.deepEqual(shape(derive('import { get } from "pkg";\nexport async function f() { await get(); }')), [imp(['get'], 'call', ['throw'])]);
  assert.deepEqual(shape(derive('import Client from "pkg";\nexport function f() { return new Client(); }')), [imp(['default'], 'construct', ['return', 'throw'])]);
  assert.deepEqual(shape(derive('import { flag } from "pkg";\nexport function f() { return flag; }')), [imp(['flag'], 'read', ['value'])]);
  assert.deepEqual(shape(derive('import * as lib from "pkg";\nexport function f() { return lib.a.b(); }')), [imp(['a', 'b'], 'call', ['return', 'throw'])]);
  // Type-only imports carry no runtime binding.
  const typed = derive('import type { T } from "./t";\nimport { type U, v } from "pkg";\nexport function f() { return v(); }');
  assert.deepEqual(shape(typed), [imp(['v'], 'call', ['return', 'throw'])]);
});

test('a local import edge stays real unless its exact edge is cut to the target bytes', () => {
  const helper = 'export function h() { return 1; }';
  const source = 'import { h } from "./h";\nexport function f() { return h(); }';
  const edges = [{ from: 'src/b.ts', specifier: './h', to: 'src/h.ts' }];
  const sources = [{ path: 'src/h.ts', source: helper }];
  const real = derive(source, 'f', { sources, localEdges: edges });
  assert.equal(real.completeness.status, 'open');
  assert.deepEqual(real.ports, []);
  assert.deepEqual(kinds(real), ['real-local-call:callback,return,throw']);
  assert.match(real.openFindings[0].reason, /Local import '\.\/h' remains real/);

  const cut = derive(source, 'f', { sources, localEdges: edges, localCuts: [{ ...edges[0], sha256: sha(helper) }] });
  assert.equal(cut.completeness.status, 'exact');
  assert.deepEqual(shape(cut), [{
    coordinate: { kind: 'import', from: 'src/b.ts', specifier: './h', exportPath: ['h'], operation: 'call', localCutSha256: sha(helper) },
    injectionSurface: { kind: 'module', from: 'src/b.ts', specifier: './h', exportPath: ['h'] }, capabilities: ['return', 'throw'],
  }]);
  assert.deepEqual(cut.localCuts, [{ ...edges[0], sha256: sha(helper) }]);
  assert.notEqual(cut.closureSha256, real.closureSha256);
});

test('model-named files outside the proven edge set never become ports or cuts', () => {
  const helper = 'export function h() { return 1; }';
  const source = 'import { h } from "./h";\nexport function f() { return h(); }';
  // A supplied but unreachable file contributes only to the frozen inventory.
  const extra = derive('export function f(x) { return x; }', 'f', { sources: [{ path: 'src/unrelated.ts', source: 'export const secret = 1;' }] });
  assert.deepEqual(shape(extra), [arg(0)]);
  assert.ok(extra.ports.every(port => port.anchor.path === 'src/b.ts'));
  assert.deepEqual(extra.sourceFiles.map(({ path }) => path), ['src/b.ts', 'src/unrelated.ts']);
  // Edges and cuts must name files in the closure and bind exact bytes.
  assert.throws(() => derive(source, 'f', { localEdges: [{ from: 'src/b.ts', specifier: './h', to: 'src/h.ts' }] }), /escapes the supplied source closure/);
  assert.throws(() => derive(source, 'f', { sources: [{ path: 'src/h.ts', source: helper }], localCuts: [{ from: 'src/b.ts', specifier: './h', to: 'src/h.ts', sha256: sha(helper) }] }), /is not a supplied local edge/);
  assert.throws(() => derive(source, 'f', { sources: [{ path: 'src/h.ts', source: helper }], localEdges: [{ from: 'src/b.ts', specifier: './h', to: 'src/h.ts' }], localCuts: [{ from: 'src/b.ts', specifier: './h', to: 'src/h.ts', sha256: sha('other bytes') }] }), /not bound to the exact target source bytes/);
  assert.throws(() => derive(source, 'f', { sources: [{ path: 'src/h.ts', source: helper }], localEdges: [{ from: 'src/b.ts', specifier: './h', to: 'src/h.ts' }], localCuts: [{ from: 'src/b.ts', specifier: './h', to: 'src/h.ts', sha256: sha(helper).toUpperCase() }] }), /lowercase SHA-256/);
  const edge = { from: 'src/b.ts', specifier: './h', to: 'src/h.ts' };
  assert.throws(() => derive(source, 'f', { sources: [{ path: 'src/h.ts', source: helper }], localEdges: [edge, edge] }), /local edges must be unique/);
});

test('a relative import with no supplied local edge is an open finding, never a controllable module port', () => {
  // Previously pinned as an exact controllable module port, which made
  // soundness depend on every caller supplying closure edges. Without its
  // edge the import's target is unknown, so it cannot be a controlled port.
  const helper = [{ path: 'src/h.ts', source: 'export function h() { return 1; }' }];
  const called = derive('import { h } from "./h";\nexport function f() { return h(); }', 'f', { sources: helper });
  assert.equal(called.completeness.status, 'open');
  assert.deepEqual(called.ports, []);
  assert.deepEqual(kinds(called), ['unresolved-call:callback,return,throw', 'unresolved-import:callback,return,throw,value']);
  assert.match(called.openFindings.find(({ kind }) => kind === 'unresolved-import').reason, /Relative import '\.\/h' has no supplied local edge/);
  for (const source of ['import h from "../h";\nexport function f() { return h; }', 'import * as h from ".";\nexport function f() { return h.x; }']) {
    const contract = derive(source);
    assert.deepEqual(contract.ports, [], source);
    assert.deepEqual(kinds(contract), ['unresolved-import:callback,return,throw,value'], source);
  }
  // An edge from another importer does not cover this file's specifier.
  const foreign = derive('import { h } from "./h";\nexport function f() { return h(); }', 'f', { sources: [...helper, { path: 'src/c.ts', source: '' }], localEdges: [{ from: 'src/c.ts', specifier: './h', to: 'src/h.ts' }] });
  assert.deepEqual(foreign.ports, []);
  assert.ok(kinds(foreign).includes('unresolved-import:callback,return,throw,value'));
  // An unbound local import never falls back to the ambient/scheduler global it shadows.
  const timers = derive('import { setTimeout } from "./timers";\nimport localStorage from "./storage";\nexport function f(cb) { setTimeout(cb, 0); return localStorage.length; }');
  assert.ok(!timers.ports.some(port => port.coordinate.kind === 'schedule' || port.coordinate.kind === 'ambient'));
  assert.deepEqual(kinds(timers).filter(kind => kind.startsWith('unresolved-import')).length, 2);
  // Type-only relative imports carry no runtime binding and stay silent.
  assert.equal(derive('import type { T } from "./t";\nexport function f(x) { return x; }').completeness.status, 'exact');
});

test('input refusals', () => {
  assert.throws(() => deriveBoundaryControlContract({ boundaryPath: 'src/b.ts', exportName: 'f', sources: [] }), /at least one source file/);
  assert.throws(() => deriveBoundaryControlContract({ boundaryPath: 'src/b.ts', exportName: 'f', sources: [{ path: 'src/b.ts', source: '' }, { path: './src/b.ts', source: '' }] }), /paths must be unique/);
  assert.throws(() => deriveBoundaryControlContract({ boundaryPath: 'src/b.ts', exportName: 'f', sources: [{ path: 'src/c.ts', source: '' }] }), /does not contain 'src\/b.ts'/);
  for (const path of ['/abs/b.ts', '../b.ts', 'src/../b.ts', ''])
    assert.throws(() => deriveBoundaryControlContract({ boundaryPath: path, exportName: 'f', sources: [{ path: 'src/b.ts', source: '' }] }), /must be repository-relative/);
  for (const exportName of ['', '1f', 'a-b', 'a..b', 'a.b.c.d.e.f.g.h.i', 'f()'])
    assert.throws(() => derive('export function f() {}', exportName), /Invalid boundary export coordinate/);
});

test('unsupported entrypoints yield no ports and one open finding over value/return/throw/callback', () => {
  for (const [source, exportName] of [
    ['export function g() {}', 'f'],
    ['export const f = 3;', 'f'],
    ['function f(x) { return x; }', 'f'],
    ['export class C extends B { m(x) { return x; } }', 'C.prototype.m'],
    ['export class C { static m(x) { return x; } }', 'C.prototype.m'],
    ['export class C { private m(x) { return x; } }', 'C.prototype.m'],
    ['export class C { m(x) { return x; } }', 'C.m'],
  ]) {
    const contract = derive(source, exportName);
    assert.equal(contract.completeness.status, 'open', source);
    assert.deepEqual(contract.ports, [], source);
    assert.deepEqual(kinds(contract), ['unsupported-entrypoint:callback,return,throw,value'], source);
  }
});

test('supported entrypoint forms: function, arrow, default, object method, and class instance method', () => {
  assert.deepEqual(shape(derive('export const f = (x) => x;')), [arg(0)]);
  assert.deepEqual(shape(derive('export default function (x) { return x; }', 'default')), [arg(0, [], ['default'])]);
  assert.deepEqual(shape(derive('export const api = { run(x) { return x; } };', 'api.run')), [arg(0, [], ['api', 'run'])]);
  assert.deepEqual(shape(derive('export const api = { run: (x) => x };', 'api.run')), [arg(0, [], ['api', 'run'])]);
  const method = derive('export class C { m(x) { return x.y; } }', 'C.prototype.m');
  assert.equal(method.completeness.status, 'exact');
  assert.deepEqual(shape(method), [arg(0, ['y'], ['C', 'prototype', 'm'])]);
  assert.deepEqual(method.invocation, { kind: 'instance-method', classExport: 'C', methodName: 'm', sourceMethod: 'C.prototype.m', schemaVersion: 2 });
});

test('every unsupported or ambiguous construct is retained as an open finding, never an exact port', () => {
  const cases = [
    ['export async function f(n) { return import(n); }', ['dynamic-import:return,throw']],
    ['import "polyfill";\nexport function f(x) { return x; }', ['dynamic-import:return,throw']],
    ['export * from "./other";\nexport function f(x) { return x; }', ['dynamic-import:return,throw']],
    ['import fs = require("fs");\nexport function f(x) { return x; }', ['dynamic-import:return,throw,value']],
    ['export function f(x) { return x.run?.(); }', ['computed-property:callback,return,throw']],
    ['export function f(x) { return x?.y; }', ['computed-property:return,throw,value']],
    ['export function f(x, k) { return x[k]; }', ['computed-property:callback,return,throw,value']],
    // Each branched call and each branched read (here `x`, `x.a`) is its own open finding.
    ['export function f(x, cb) { if (x) { cb(); } }', ['ambiguous-control-flow:callback,return,throw,value', 'ambiguous-control-flow:callback,return,throw,value']],
    ['export function f(x, cb) { for (const y of x) cb(y); }', ['ambiguous-control-flow:callback,return,throw,value', 'ambiguous-control-flow:callback,return,throw,value']],
    ['export function f(x) { if (1) { const y = x.a; return y; } }', ['ambiguous-control-flow:callback,return,throw,value', 'ambiguous-control-flow:callback,return,throw,value']],
    ['export function f(x) { let y = x.a; return y; }', ['mutable-alias:callback,return,throw,value']],
    ['export function f(x) { const g = (x) => x; return g(1); }', ['shadowed-binding:callback,return,throw,value', 'unresolved-call:callback,return,throw']],
    ['function local() { return 1; }\nexport function f() { return local(); }', ['unresolved-call:callback,return,throw']],
    ['const localStorage = { getItem() { return 1; } };\nexport function f() { return localStorage.getItem("a"); }', ['unresolved-call:callback,return,throw']],
    ['export function f(p) { return p.then(v => v); }', ['native-promise-schedule:release-order']],
    ['export function f(p) { return Promise.all([p]); }', ['native-promise-schedule:release-order', 'unresolved-call:callback,return,throw']],
    ['export function f(x) { return tag`a${x}`; }', ['unresolved-call:return,throw,value']],
    ['export function f(cb) { setInterval(cb, 10); }', ['unsupported-schedule:advance-time,release-order']],
    ['export function f(cb, ms) { setTimeout(cb, ms); }', ['unsupported-schedule:advance-time,release-order']],
    ['export function f() { queueMicrotask(); }', ['unsupported-schedule:release-order']],
    ['import { g } from "pkg";\nexport function f() { setImmediate(g); }', ['unsupported-schedule:callback,release-order']],
    ['import { run } from "pkg";\nexport function f(cb) { cb(); run(cb); }', ['callback-escape:callback']],
    ['export function f(k) { return localStorage.getItem(k + "x"); }', ['dynamic-ambient-key:ambient-state']],
    ['export function f() { return localStorage.getItem(); }', ['dynamic-ambient-key:ambient-state']],
    ['export function f() { return new localStorage.getItem("a"); }', ['computed-property:ambient-state']],
  ];
  for (const [source, expected] of cases) {
    const contract = derive(source);
    assert.equal(contract.completeness.status, 'open', source);
    assert.deepEqual(kinds(contract), expected, source);
    assert.deepEqual(contract.completeness.openFindingIds, contract.openFindings.map(({ id }) => id), source);
    assert.ok(contract.openFindings.every(item => /^OPEN-[0-9A-F]{16}$/.test(item.id) && item.anchor.path === 'src/b.ts'), source);
  }
  const jsx = derive('export function f(x) { return <div>{x}</div>; }', 'f', { path: 'src/b.tsx' });
  assert.deepEqual(kinds(jsx), ['unresolved-call:return,throw,value']);
  // A callable argument passed to a dependency without being invoked locally is not an escape.
  assert.equal(derive('import { run } from "pkg";\nexport function f(v) { run(v); }').completeness.status, 'exact');
  // Known pure coercions are not unresolved calls.
  assert.equal(derive('export function f(x) { return String(x) + JSON.stringify(x) + Number(x); }').completeness.status, 'exact');
});

test('reads under branching are open findings, never silently dropped; writes consume no control', () => {
  // Previously pinned as dropped silently with completeness "exact". A read
  // under branching has no single statically complete occurrence, exactly as
  // a call does, so it must surface instead of vanishing from the contract.
  const ternarySource = 'export function f(x) { return x ? x.a : 0; }';
  const ternary = derive(ternarySource);
  assert.equal(ternary.completeness.status, 'open');
  assert.deepEqual(ternary.ports, []);
  assert.deepEqual(kinds(ternary), ['ambiguous-control-flow:callback,return,throw,value', 'ambiguous-control-flow:callback,return,throw,value']);
  assert.deepEqual(ternary.openFindings.map(({ anchor }) => ternarySource.slice(anchor.start, anchor.end)).sort(), ['x', 'x.a']);
  // An import read under branching is open too; an unbranched read stays exact.
  const imported = derive('import { flag } from "pkg";\nexport function f(x) { if (x) { return flag; } return 0; }');
  assert.equal(imported.completeness.status, 'open');
  assert.ok(!imported.ports.some(port => port.coordinate.kind === 'import'));
  assert.equal(derive('export function f(x) { return x.a; }').completeness.status, 'exact');
  const write = derive('export function f(x) { x.a = 1; return 0; }');
  assert.equal(write.completeness.status, 'exact');
  assert.deepEqual(write.ports, []);
});

test('schedulers: finite setTimeout/queueMicrotask occurrences become schedule ports; inline bodies are analysed', () => {
  const timeout = derive('export function f(cb) { setTimeout(cb, 10); }');
  assert.equal(timeout.completeness.status, 'exact');
  const schedule = timeout.ports.find(port => port.coordinate.kind === 'schedule');
  assert.deepEqual(schedule.coordinate, { kind: 'schedule', scheduler: 'setTimeout', occurrence: 0, delayMs: 10, callback: { parameterIndex: 0, propertyPath: [] } });
  assert.deepEqual(schedule.capabilities, ['advance-time', 'release-order']);
  assert.deepEqual(schedule.injectionSurface, { kind: 'schedule', eventAnchorSha256: schedule.anchor.anchorSha256 });
  const callback = timeout.ports.find(port => port.coordinate.kind === 'callback');
  assert.deepEqual(callback.coordinate, { kind: 'callback', exportPath: ['f'], parameterIndex: 0, propertyPath: [], invocationIndex: 0, via: 'schedule' });
  assert.deepEqual(callback.capabilities, ['callback']);

  const noDelay = derive('export function f(cb) { setTimeout(cb); }').ports.find(port => port.coordinate.kind === 'schedule');
  assert.equal(noDelay.coordinate.delayMs, 0);
  const micro = derive('export function f(cb) { queueMicrotask(cb); }').ports.find(port => port.coordinate.kind === 'schedule');
  assert.deepEqual([micro.coordinate.delayMs, micro.capabilities], [null, ['release-order']]);

  const inline = derive('export function f(x) { setTimeout(() => { x.a; }, 0); }');
  assert.equal(inline.completeness.status, 'exact');
  assert.equal(inline.ports.find(port => port.coordinate.kind === 'schedule').coordinate.callback, 'inline');
  assert.ok(inline.ports.some(port => port.coordinate.kind === 'argument' && port.coordinate.propertyPath[0] === 'a'));
});

test('ambient storage: literal, argument-keyed, key(n), length and global-qualified reads', () => {
  const contract = derive('export function f(k) { return [localStorage.getItem("x"), sessionStorage.getItem(k), localStorage.key(0), localStorage.length, window.localStorage.getItem("w")]; }');
  assert.equal(contract.completeness.status, 'exact');
  const ambient = contract.ports.filter(port => port.coordinate.kind === 'ambient').map(port => JSON.stringify([port.coordinate, port.injectionSurface, port.capabilities])).sort();
  assert.deepEqual(ambient, [
    [{ kind: 'ambient', global: 'localStorage', operation: 'getItem', key: { kind: 'literal', value: 'x' } }, { kind: 'ambient', global: 'localStorage', key: 'x' }, ['ambient-state']],
    [{ kind: 'ambient', global: 'sessionStorage', operation: 'getItem', key: { kind: 'argument', parameterIndex: 0, propertyPath: [] } }, { kind: 'ambient', global: 'sessionStorage', key: null }, ['ambient-state']],
    [{ kind: 'ambient', global: 'localStorage', operation: 'key', key: { kind: 'literal', value: '0' } }, { kind: 'ambient', global: 'localStorage', key: null }, ['ambient-state']],
    [{ kind: 'ambient', global: 'localStorage', operation: 'length', key: { kind: 'none' } }, { kind: 'ambient', global: 'localStorage', key: null }, ['ambient-state']],
    [{ kind: 'ambient', global: 'localStorage', operation: 'getItem', key: { kind: 'literal', value: 'w' } }, { kind: 'ambient', global: 'localStorage', key: 'w' }, ['ambient-state']],
  ].map(item => JSON.stringify(item)).sort());
});

test('validation and verification detect tampering, stale source, and non-exact bindings', () => {
  const source = 'export function f(input, cb) { const r = cb(input); return r; }';
  const input = { boundaryPath: 'src/b.ts', exportName: 'f', sources: [{ path: 'src/b.ts', source }] };
  const contract = deriveBoundaryControlContract(input);
  const clone = () => structuredClone(contract);

  const widened = clone(); widened.ports[0].capabilities = ['callback', 'return', 'throw', 'value'];
  assert.throws(() => validateBoundaryControlContract(widened), /digest does not match/);
  const inexact = clone(); inexact.ports[0].completeness = 'inferred';
  const { id: _id, contractSha256: _digest, ...unsigned } = inexact;
  const resigned = createHash('sha256').update(JSON.stringify(canonical(unsigned))).digest('hex');
  assert.throws(() => validateBoundaryControlContract({ ...inexact, contractSha256: resigned, id: `BCON-${resigned.slice(0, 16).toUpperCase()}` }), /Only exact source-derived ports/);
  const reId = clone(); reId.ports[0].id = 'PORT-0000000000000000';
  const { id: _i2, contractSha256: _d2, ...unsigned2 } = reId;
  const resigned2 = createHash('sha256').update(JSON.stringify(canonical(unsigned2))).digest('hex');
  assert.throws(() => validateBoundaryControlContract({ ...reId, contractSha256: resigned2, id: `BCON-${resigned2.slice(0, 16).toUpperCase()}` }), /does not match its source coordinate/);

  assert.throws(() => verifyBoundaryControlContract(contract, { ...input, sources: [{ path: 'src/b.ts', source: `${source}\n` }] }), /does not match the current source closure/);

  const callback = contract.ports.find(port => port.coordinate.kind === 'callback');
  assert.equal(lookupBoundaryControlPort(contract, callback.id), callback);
  assert.equal(lookupBoundaryControlPort(contract, 'PORT-MISSING'), undefined);
  const binding = { boundaryId: 'b1', contractId: contract.id, boundaryPath: './src/b.ts', exportName: 'f', portId: callback.id, capability: 'return' };
  assert.equal(validateBoundaryControlBinding(contract, binding), callback);
  assert.throws(() => validateBoundaryControlBinding(contract, { ...binding, contractId: 'BCON-OTHER' }), /exact frozen contract coordinate/);
  assert.throws(() => validateBoundaryControlBinding(contract, { ...binding, exportName: 'g' }), /exact frozen contract coordinate/);
  assert.throws(() => validateBoundaryControlBinding(contract, { ...binding, portId: 'PORT-MISSING' }), /is not exact or does not exist/);
  assert.throws(() => validateBoundaryControlBinding(contract, { ...binding, capability: 'value' }), /cannot receive 'value'/);
});

const adapter = (overrides = {}) => ({
  schemaVersion: 1, id: 'adapter-1', entrypoint: 'bin/run.py', sourcePaths: ['bin/run.py', 'lib/util.py'],
  controlDomain: { mode: ['fast', 'slow'], retries: ['0', '1'] },
  controlBindings: { mode: { kind: 'argument', index: 0 }, retries: { kind: 'argument', index: 1 } },
  permittedAuthorities: [], resetPolicySha256: 'a'.repeat(64), schedulePolicySha256: 'b'.repeat(64), sealedEgress: true, ...overrides,
});
const processSources = [{ path: 'bin/run.py', source: 'print(1)\n' }, { path: 'lib/util.py', source: 'X = 1\n' }];

test('universal process ABI issues argv-coordinate value ports only, bound to the operator adapter manifest', () => {
  const contract = deriveProcessBoundaryControlContract({ boundaryPath: 'bin/run.py', sources: processSources, adapter: adapter() });
  assert.equal(contract.completeness.status, 'exact');
  assert.deepEqual(contract.exportPath, ['$process']);
  assert.deepEqual(contract.localEdges, []);
  assert.deepEqual(contract.openFindings, []);
  assert.equal(contract.processAdapter.id, 'adapter-1');
  assert.match(contract.processAdapter.manifestSha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(sortShape(contract), [arg(0, [], ['$process']), arg(1, [], ['$process'])].map(item => JSON.stringify(item)).sort());
  assert.ok(contract.ports.every(port => port.anchor.start === 0 && port.anchor.end === processSources[0].source.length && port.anchor.syntaxPath.length === 0));
  validateBoundaryControlContract(contract);
  verifyProcessBoundaryControlContract(contract, { boundaryPath: 'bin/run.py', sources: processSources, adapter: adapter() });
  assert.throws(() => verifyProcessBoundaryControlContract(contract, { boundaryPath: 'bin/run.py', sources: processSources, adapter: adapter({ id: 'adapter-2' }) }), /does not match the current adapter/);
  assert.throws(() => verifyBoundaryControlContract(contract, { boundaryPath: 'bin/run.py', exportName: 'f', sources: processSources }), /must be verified against its operator-owned process adapter/);
  const plain = derive('export function f(x) { return x; }');
  assert.throws(() => verifyProcessBoundaryControlContract(plain, { boundaryPath: 'bin/run.py', sources: processSources, adapter: adapter() }), /not a process adapter contract/);
});

test('process ABI refusals', () => {
  const run = (overrides, sources = processSources, boundaryPath = 'bin/run.py') => () => deriveProcessBoundaryControlContract({ boundaryPath, sources, adapter: adapter(overrides) });
  assert.throws(run({}, processSources, 'lib/util.py'), /exact entrypoint with explicit control bindings/);
  assert.throws(run({ controlBindings: undefined }), /exact entrypoint with explicit control bindings/);
  assert.throws(run({}, []), /empty or duplicated/);
  assert.throws(run({}, [...processSources, { path: './bin/run.py', source: '' }]), /empty or duplicated/);
  assert.throws(run({}, [processSources[0]]), /does not match the adapter manifest/);
  assert.throws(run({ entrypoint: 'bin/main.py' }, processSources, 'bin/main.py'), /does not match the adapter manifest|omits the executable entrypoint/);
  assert.throws(run({ sourcePaths: ['lib/util.py'], entrypoint: 'bin/run.py' }, [processSources[1]]), /omits the executable entrypoint/);
  assert.throws(run({ controlBindings: { mode: { kind: 'argument', index: 0 } } }), /cover the exact finite control domain/);
  assert.throws(run({ controlBindings: { mode: { kind: 'argument', index: 0 }, retries: { kind: 'argument', index: 0 } } }), /unique bounded indices/);
  assert.throws(run({ controlBindings: { mode: { kind: 'argument', index: 0 }, retries: { kind: 'argument', index: 128 } } }), /unique bounded indices/);
  assert.throws(run({ controlBindings: { mode: { kind: 'argument', index: -1 }, retries: { kind: 'argument', index: 1 } } }), /unique bounded indices/);
  assert.throws(run({ controlBindings: { mode: { kind: 'argument', index: 0.5 }, retries: { kind: 'argument', index: 1 } } }), /unique bounded indices/);
});

test('tRPC ingress controls refuse incomplete witnesses and unbound artifacts', () => {
  const witness = {
    query: { entryKind: 'router', exportName: 'appRouter', route: ['users', 'get'], sourcePath: 'src/b.ts' },
    status: 'resolved-source', typeStatus: 'resolved-type', gaps: [], inputGaps: [], vendor: { name: '@trpc/server', version: '11.18.0' },
    operation: 'query', targets: [{ path: 'src/b.ts', sha256: sha('export const appRouter = {};') }],
  };
  const base = { boundaryPath: 'src/b.ts', sources: [{ path: 'src/b.ts', source: 'export const appRouter = {};' }], witness, artifact: 'protocol-contract-1.json', artifactSha256: 'c'.repeat(64) };
  for (const bad of [{ status: 'partial' }, { gaps: ['g'] }, { vendor: { name: '@trpc/server', version: '10.0.0' } }, { operation: 'subscription' }, { targets: [] }, { query: { ...witness.query, route: ['__proto__'] } }])
    assert.throws(() => deriveTrpcBoundaryControlContract({ ...base, witness: { ...witness, ...bad } }), /complete installed-vendor source router witness/);
  assert.throws(() => deriveTrpcBoundaryControlContract({ ...base, artifact: 'other.json' }), /immutable compiler artifact/);
  assert.throws(() => deriveTrpcBoundaryControlContract({ ...base, witness: { ...witness, query: { ...witness.query, sourcePath: 'src/c.ts' } } }), /another source entry/);
  assert.throws(() => deriveTrpcBoundaryControlContract({ ...base, witness: { ...witness, targets: [{ path: 'src/b.ts', sha256: 'd'.repeat(64) }] } }), /outside the unchanged executable source closure/);
  const contract = deriveTrpcBoundaryControlContract(base);
  assert.equal(contract.completeness.status, 'open');
  assert.deepEqual(kinds(contract), ['unresolved-call:callback,return,throw']);
  assert.deepEqual(sortShape(contract), [arg(0, [], ['appRouter', 'users', 'get']), arg(1, [], ['appRouter', 'users', 'get'])].map(item => JSON.stringify(item)).sort());
  assert.equal(contract.invocation.kind, 'trpc-caller');
});

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => [key, canonical(item)]));
  return value;
}
