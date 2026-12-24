import {fileURLToPath} from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {validateModuleTierWorldEvidence} from '@thewrkr/worlds-contracts/module-tier';
import {cutFidelity} from '@thewrkr/worlds-contracts/world-fidelity';
import {DockerBackend} from '@thewrkr/worlds-worker/container/oci';
import {createRepositoryRuntimeAssuranceAdapter} from '@thewrkr/worlds-intake/repository/repository-assurance-adapter';
import {processWorldDiscovery} from '@thewrkr/worlds-intake/core/process-boundary-discovery';
import {discoverRepositoryModuleTierBoundaries} from '@thewrkr/worlds-intake/module/module-tier-discovery';
import {moduleAdapterRegistry} from '@thewrkr/worlds-intake/module/module-world-discovery';

/**
 * Real module worlds for Go, in Docker: the materializer compiles the program
 * with the admitted cuts through the build overlay, the process world runs it
 * twice, and the receipt comes from the guest's audit. A plain CLI and a gin
 * application (one request served in process, through gin's router, binding
 * and rendering). Opt in with WORLDS_MODULE_WORLD_E2E=1 (and optionally
 * WORLDS_MODULE_WORLD_LANGUAGES=go); it needs Docker and network access
 * for base images and the gin module.
 */
const enabled = process.env.WORLDS_MODULE_WORLD_E2E === '1' && (process.env.WORLDS_MODULE_WORLD_LANGUAGES ?? 'go').split(',').includes('go');
const fixtures = fileURLToPath(new URL('../../worlds-intake/test/fixtures/module-world/go/', import.meta.url));

function repository(name) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), `pw-module-go-${name}-`));
  fs.cpSync(path.join(fixtures, name), directory, {recursive: true});
  const git = (...args) => execFileSync('git', ['-C', directory, ...args], {encoding: 'utf8'});
  git('init', '-q'); git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'fixture');
  const cacheDirectory = fs.mkdtempSync(path.join(process.env.WORLDS_MODULE_WORLD_CACHE ?? os.tmpdir(), 'pw-module-cache-'));
  return {repository: directory, revision: git('rev-parse', 'HEAD').trim(), repositoryId: `fixture-go-${name}`, cacheDirectory};
}
function world(name) {
  const source = repository(name);
  const adapter = createRepositoryRuntimeAssuranceAdapter({backend: new DockerBackend({timeoutMs: 900_000}), allowBuildNetwork: true, timeoutMs: 120_000, memoryMiB: 1024, cpus: 2});
  const process = processWorldDiscovery(source, {entryPath: 'main.go'});
  const module = discoverRepositoryModuleTierBoundaries({source, entryPath: 'main.go'});
  const run = (processPlan, modulePlan) => adapter.execute({source, node: {id: 'execute', role: 'trigger', code: 'executed', fidelity: 'real'}, input: {scriptPath: 'main.go', world: processPlan, moduleTier: modulePlan}, signal: AbortSignal.timeout(1_700_000)});
  return {process, module, run};
}
/** The process tier: argv supplied, every observable channel observed. */
function processPlan({inventory, mechanisms}, argv) {
  const cuts = inventory.candidates.filter(candidate => candidate.completeness === 'exact' && Object.hasOwn(mechanisms, candidate.coordinate.kind)
    && (candidate.coordinate.kind === 'process' && (candidate.coordinate.channel !== 'env' && candidate.coordinate.channel !== 'stdin')))
    .map(candidate => ({candidateId: candidate.id, operations: candidate.operations, capabilities: candidate.capabilities, controlId: null}));
  return {kind: 'WorldsWorldPlan', version: 1, inventoryDigest: inventory.digest, inputs: {arguments: [], argv, env: {}, stdin: null, files: []}, cuts, controls: null, networkModels: [], clock: null, randomSeed: null};
}
function modulePlan({inventory}, cuts) {
  const id = (exportName, specifier) => inventory.candidates.find(candidate => candidate.coordinate.exportName === exportName && (!specifier || candidate.coordinate.specifier === specifier) && candidate.completeness === 'exact').id;
  return {kind: 'WorldsWorldPlan', version: 1, inventoryDigest: inventory.digest, inputs: {arguments: [], argv: [], env: {}, stdin: null, files: []},
    cuts: cuts.map((cut, index) => ({candidateId: id(cut.exportName, cut.specifier), operations: [cut.operation], capabilities: ['respond'], controlId: `cut-${index + 1}`})),
    controls: {schemaVersion: 1, ports: cuts.map((cut, index) => ({id: `cut-${index + 1}`, kind: 'boundary', operations: {[cut.operation]: {mode: 'sync', outcomes: cut.outcomes}}}))}, networkModels: [], clock: null, randomSeed: null};
}
const answer = value => ({kind: 'return', value, committed: true, ticks: 0});
function verify(result) {
  const verified = validateModuleTierWorldEvidence(result.evidence, moduleAdapterRegistry());
  assert.equal(result.evidence.determinismRuns, 2, 'two identical runs agreed');
  for (const cut of verified.module.receipt.cuts) {
    assert.equal(cut.mechanism, 'build-overlay');
    assert.equal(cut.installed, true, `${cut.candidateId} installed`);
    assert.deepEqual([cut.unused, cut.unexpected], [[], []]);
    assert.equal(cutFidelity(cut, Date.now()).label, 'simulated');
  }
  return verified;
}

test('a Go CLI runs with its proven payment calls answered by the module tier', {skip: !enabled, timeout: 1_800_000}, async () => {
  const {process, module, run} = world('cli');
  const charge = answer({id: 'ch_e2e', amount: 250});
  const result = await run(processPlan(process, ['250']), modulePlan(module, [
    {exportName: 'Charge', operation: 'Charge', outcomes: [charge]},
    {exportName: 'Gateway', operation: 'Refund', outcomes: [{kind: 'throw', error: 'refund window closed', ambiguity: 'clear-failure', ticks: 0}]},
  ]));
  assert.equal(result.output.stdout, 'charged ch_e2e for 250\nrefund failed: refund window closed\n');
  assert.equal(result.output.exitCode, 3);
  const verified = verify(result);
  assert.deepEqual(verified.module.receipt.cuts.map(cut => cut.calls), [1, 1]);
  assert.deepEqual(verified.gaps, []);
  assert.ok(verified.module.inventory.candidates.some(candidate => candidate.completeness === 'open' && candidate.openFindings.some(finding => finding.code === 'go-function-value')), 'the function value stays an open boundary');
  // An answer the run never uses fails the cut; it is never a silent pass.
  const unused = await run(processPlan(process, ['50']), modulePlan(module, [{exportName: 'Charge', operation: 'Charge', outcomes: [charge, charge]}]));
  const receipt = validateModuleTierWorldEvidence(unused.evidence, moduleAdapterRegistry()).module.receipt;
  assert.deepEqual(receipt.cuts[0].unused, [{operation: 'Charge', remaining: 1}]);
});

test('a gin application serves one request with its pricing and payment boundaries replaced', {skip: !enabled, timeout: 1_800_000}, async () => {
  const {process, module, run} = world('gin');
  const result = await run(processPlan(process, ['once', 'sku-1', '3']), modulePlan(module, [
    {exportName: 'Price', operation: 'Price', outcomes: [answer({total: 4500, currency: 'EUR'})]},
    {exportName: 'Processor', operation: 'Charge', outcomes: [answer('ch_gin_1')]},
  ]));
  assert.equal(result.output.exitCode, 2, result.output.stderr);
  assert.deepEqual(JSON.parse(result.output.stdout), {charge: 'ch_gin_1', currency: 'EUR', total: 4500});
  const verified = verify(result);
  assert.deepEqual(verified.module.receipt.cuts.map(cut => cut.calls), [1, 1]);
});
