import {fileURLToPath} from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {validateModuleTierWorldEvidence} from '@thewrkr/worlds-contracts/module-tier';
import {DockerBackend} from '@thewrkr/worlds-worker/container/oci';
import {createRepositoryRuntimeAssuranceAdapter} from '@thewrkr/worlds-intake/repository/repository-assurance-adapter';
import {processWorldDiscovery} from '@thewrkr/worlds-intake/core/process-boundary-discovery';
import {discoverRepositoryModuleTierBoundaries} from '@thewrkr/worlds-intake/module/module-tier-discovery';
import {moduleAdapterRegistry} from '@thewrkr/worlds-intake/module/module-world-discovery';

/**
 * Real Rust module worlds in Docker: the materializer builds each fixture
 * with its admitted cuts installed by the cargo patch (registry crates fetched
 * at build time only), the process world runs it, and the guest's audit seals
 * the module receipt. A CLI (a free function, an inherent constructor and
 * method, a trait method through `dyn`, a user error type) and an axum app run
 * once in process (`--once`: a handler calling an async function and its
 * state's trait object). Opt in with WORLDS_MODULE_TIER_E2E=1 (and
 * WORLDS_MODULE_TIER_LANGUAGES including rust).
 */
const enabled = process.env.WORLDS_MODULE_TIER_E2E === '1' && (process.env.WORLDS_MODULE_TIER_LANGUAGES ?? 'rust').split(',').includes('rust');
const fixtures = fileURLToPath(new URL('../../worlds-intake/test/fixtures/module-world/rust/', import.meta.url));
const entry = 'src/main.rs';

function repository(name) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), `pw-module-rust-${name}-`));
  fs.cpSync(path.join(fixtures, name), directory, {recursive: true});
  const git = (...args) => execFileSync('git', ['-C', directory, ...args], {encoding: 'utf8'});
  git('init', '-q'); git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'fixture');
  const cacheDirectory = fs.mkdtempSync(path.join(process.env.WORLDS_PROCESS_WORLD_CACHE ?? os.tmpdir(), 'pw-module-cache-'));
  return {repository: directory, revision: git('rev-parse', 'HEAD').trim(), repositoryId: `fixture-rust-${name}`, cacheDirectory};
}
function processPlan(source, argv, env) {
  const {inventory, mechanisms} = processWorldDiscovery(source, {entryPath: entry});
  const cuts = inventory.candidates.filter(candidate => candidate.completeness === 'exact' && Object.hasOwn(mechanisms, candidate.coordinate.kind) && !['clock', 'random'].includes(candidate.coordinate.kind))
    .map(candidate => ({candidateId: candidate.id, operations: candidate.operations, capabilities: candidate.capabilities, controlId: null}));
  return {kind: 'WorldsWorldPlan', version: 1, inventoryDigest: inventory.digest, inputs: {arguments: [], argv, env, stdin: null, files: []}, cuts, controls: null, networkModels: [], clock: null, randomSeed: null};
}
function modulePlan(source, cuts) {
  const {inventory} = discoverRepositoryModuleTierBoundaries({source, entryPath: entry});
  const id = name => inventory.candidates.find(candidate => candidate.coordinate.importer === entry && candidate.coordinate.exportName === name && candidate.completeness === 'exact').id;
  return {kind: 'WorldsWorldPlan', version: 1, inventoryDigest: inventory.digest, inputs: {arguments: [], argv: [], env: {}, stdin: null, files: []},
    cuts: cuts.map(cut => ({candidateId: id(cut.name), operations: Object.keys(cut.operations), capabilities: ['respond'], controlId: cut.port})),
    controls: {schemaVersion: 1, ports: cuts.map(cut => ({id: cut.port, kind: 'boundary', operations: cut.operations}))}, networkModels: [], clock: null, randomSeed: null};
}
/** Every run of the process world (determinism runs included) is a fresh process with the whole plan. */
const outcomes = outcome => [outcome];
async function execute(name, argv, cuts, env = {}) {
  const source = repository(name);
  const backend = new DockerBackend({timeoutMs: 3_000_000});
  const adapter = createRepositoryRuntimeAssuranceAdapter({backend, allowBuildNetwork: true, timeoutMs: 120_000, memoryMiB: 1024, cpus: 2});
  return adapter.execute({source, node: {id: 'execute', role: 'trigger', code: 'executed', fidelity: 'real'}, input: {scriptPath: entry, world: processPlan(source, argv, env), moduleTier: modulePlan(source, cuts)}, signal: AbortSignal.timeout(3_500_000)});
}
function verified(result) {
  const world = validateModuleTierWorldEvidence(result.evidence, moduleAdapterRegistry());
  for (const cut of world.module.receipt.cuts) {
    assert.equal(cut.installed, true, cut.candidateId);
    assert.equal(cut.mechanism, 'cargo-patch');
    assert.deepEqual([cut.unused, cut.unexpected], [[], []], cut.candidateId);
  }
  // The module tier has no gaps; the process tier may name escapes it owns (std's HashMap seeds itself from getrandom).
  assert.deepEqual(world.gaps.filter(gap => gap.tier === 'module'), []);
  return world;
}

test('a Rust CLI runs in a module world whose cuts the cargo patch installed', {skip: !enabled, timeout: 3_600_000}, async () => {
  const ok = value => ({kind: 'return', value, committed: true, ticks: 0});
  const result = await execute('cli', ['tok_world'], [
    {name: 'charge', port: 'payments', operations: {charge: {mode: 'sync', outcomes: outcomes(ok({id: 'ch_world', cents: 500, card: 'tok_world'}))}}},
    {name: 'Gateway', port: 'gateway', operations: {authorize: {mode: 'sync', outcomes: outcomes({kind: 'throw', error: 'gateway timeout', ambiguity: 'clear-failure', ticks: 0})}}},
    {name: 'Stripe', port: 'stripe', operations: {new: {mode: 'sync', outcomes: outcomes(ok({key: 'sk_world'}))}, fee: {mode: 'sync', outcomes: outcomes(ok(42))}}},
    {name: 'refund', port: 'refunds', operations: {refund: {mode: 'sync', outcomes: outcomes({kind: 'throw', error: 'refund window closed', ambiguity: 'clear-failure', ticks: 0})}}},
  ]);
  assert.equal(result.output.exitCode, 0, result.output.stderr);
  assert.deepEqual(result.output.stdout.split('\n').slice(0, 4), ['charged ch_world 500 Some("tok_world")', 'authorize failed: gateway timeout', 'fee 42', 'refund failed: billing error: refund window closed']);
  const world = verified(result);
  assert.deepEqual(world.module.receipt.cuts.map(cut => cut.calls).sort(), [1, 1, 1, 2]);
  assert.deepEqual(world.module.guestAudit.installed.map(item => item.method).sort(), ['cargo-patch-function', 'cargo-patch-function', 'cargo-patch-method', 'cargo-patch-trait-impl']);
});

test('an axum handler runs once in a module world: an async function and its state\'s trait object are cut', {skip: !enabled, timeout: 3_600_000}, async () => {
  const result = await execute('axum', ['--once', '{"cents":500,"token":"tok_visa"}'], [
    {name: 'quote', port: 'tax', operations: {quote: {mode: 'async', outcomes: outcomes({kind: 'return', value: 1234, committed: false, ticks: 2})}}},
    {name: 'PaymentGateway', port: 'gateway', operations: {charge: {mode: 'sync', outcomes: outcomes({kind: 'return', value: {id: 'ch_world', cents: 1234}, committed: true, ticks: 0})}}},
  ], {PORT: '8080'});
  assert.equal(result.output.exitCode, 0, result.output.stderr);
  assert.equal(result.output.stdout.trim(), '200 {"total":1234,"charge":{"id":"ch_world","cents":1234,"captured":false},"error":null}');
  const world = verified(result);
  assert.deepEqual(world.module.guestAudit.installed.map(item => item.method).sort(), ['cargo-patch-async-function', 'cargo-patch-trait-impl']);
  assert.deepEqual(world.module.receipt.cuts.map(cut => cut.calls), [1, 1]);
});
