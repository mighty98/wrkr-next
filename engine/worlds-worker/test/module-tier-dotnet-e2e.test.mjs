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
 * Real module tiers for .NET, in Docker: the materializer publishes the
 * program with the adapter's build stages (anchored calls redirected in the
 * IL, the startup hook added), the process world runs it twice, and the
 * receipt comes from the guest's audit. A generic-host CLI and an ASP.NET
 * Core minimal API (one request served in process, on loopback, through
 * Kestrel, routing, parameter binding and the container). Opt in with
 * WORLDS_MODULE_WORLD_E2E=1 (and optionally WORLDS_MODULE_WORLD_LANGUAGES=dotnet);
 * it needs Docker and the .NET SDK and aspnet images.
 */
const enabled = process.env.WORLDS_MODULE_WORLD_E2E === '1' && (process.env.WORLDS_MODULE_WORLD_LANGUAGES ?? 'dotnet').split(',').includes('dotnet');
const fixtures = fileURLToPath(new URL('../../worlds-intake/test/fixtures/module-world/dotnet/', import.meta.url));

function repository(name) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), `pw-module-dotnet-${name}-`));
  fs.cpSync(path.join(fixtures, name), directory, {recursive: true});
  const git = (...args) => execFileSync('git', ['-C', directory, ...args], {encoding: 'utf8'});
  git('init', '-q'); git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'fixture');
  const cacheDirectory = fs.mkdtempSync(path.join(process.env.WORLDS_MODULE_WORLD_CACHE ?? os.tmpdir(), 'pw-module-cache-'));
  return {repository: directory, revision: git('rev-parse', 'HEAD').trim(), repositoryId: `fixture-dotnet-${name}`, cacheDirectory};
}
function world(name) {
  const source = repository(name);
  const adapter = createRepositoryRuntimeAssuranceAdapter({backend: new DockerBackend({timeoutMs: 5_400_000}), allowBuildNetwork: true, timeoutMs: 180_000, memoryMiB: 1024, cpus: 2});
  const process = processWorldDiscovery(source, {entryPath: 'Program.cs'});
  const module = discoverRepositoryModuleTierBoundaries({source, entryPath: 'Program.cs'});
  const run = (processPlan, modulePlan) => adapter.execute({source, node: {id: 'execute', role: 'trigger', code: 'executed', fidelity: 'real'}, input: {scriptPath: 'Program.cs', world: processPlan, moduleTier: modulePlan}, signal: AbortSignal.timeout(6_900_000)});
  return {process, module, run};
}
/** The process tier: argv supplied, the output channels observed. */
function processPlan({inventory, mechanisms}, argv) {
  const cuts = inventory.candidates.filter(candidate => candidate.completeness === 'exact' && Object.hasOwn(mechanisms, candidate.coordinate.kind) && candidate.coordinate.kind === 'process' && !['env', 'stdin'].includes(candidate.coordinate.channel))
    .map(candidate => ({candidateId: candidate.id, operations: candidate.operations, capabilities: candidate.capabilities, controlId: null}));
  return {kind: 'WorldsWorldPlan', version: 1, inventoryDigest: inventory.digest, inputs: {arguments: [], argv, env: {}, stdin: null, files: []}, cuts, controls: null, networkModels: [], clock: null, randomSeed: null};
}
function modulePlan({inventory}, cuts) {
  const id = exportName => inventory.candidates.find(candidate => candidate.coordinate.exportName === exportName && candidate.completeness === 'exact').id;
  return {kind: 'WorldsWorldPlan', version: 1, inventoryDigest: inventory.digest, inputs: {arguments: [], argv: [], env: {}, stdin: null, files: []},
    cuts: cuts.map((cut, index) => ({candidateId: id(cut.exportName), operations: [cut.operation], capabilities: ['respond'], controlId: `cut-${index + 1}`})),
    controls: {schemaVersion: 1, ports: cuts.map((cut, index) => ({id: `cut-${index + 1}`, kind: 'boundary', operations: {[cut.operation]: {mode: cut.mode, outcomes: cut.outcomes}}}))}, networkModels: [], clock: null, randomSeed: null};
}
const answer = (value, ticks = 0) => ({kind: 'return', value, committed: true, ticks});
function verify(result) {
  const verified = validateModuleTierWorldEvidence(result.evidence, moduleAdapterRegistry());
  assert.equal(result.evidence.determinismRuns, 2, 'two identical runs agreed');
  for (const cut of verified.module.receipt.cuts) {
    assert.equal(cut.mechanism, 'startup-hook');
    assert.equal(cut.installed, true, `${cut.candidateId} installed`);
    assert.deepEqual([cut.unused, cut.unexpected], [[], []]);
    assert.equal(cutFidelity(cut, Date.now()).label, 'simulated');
  }
  return verified;
}
const methods = result => Object.fromEntries(result.evidence.moduleTier.guestAudit.installed.map(item => [item.candidateId, item.method]));

test('a .NET generic-host CLI runs with its container service, static and instance calls answered by the module tier', {skip: !enabled, timeout: 7_200_000}, async () => {
  const {process, module, run} = world('cli');
  // Every run cuts the same three boundaries, so the program is built once; only the answers differ.
  const cuts = (gateway, tax = [answer(0.09)]) => modulePlan(module, [
    {exportName: 'IPaymentGateway', operation: 'ChargeAsync', mode: 'async', outcomes: gateway},
    {exportName: 'TaxTable', operation: 'RateFor', mode: 'sync', outcomes: tax},
    {exportName: 'AuditLog', operation: 'Write', mode: 'sync', outcomes: [answer(null)]},
  ]);
  const result = await run(processPlan(process, ['order-9']), cuts([answer({id: 'ch_e2e', status: 'succeeded'}, 1)]));
  assert.equal(result.output.exitCode, 0, result.output.stderr);
  assert.equal(result.output.stdout, 'receipt=ch_e2e status=succeeded\ntax=0.09\n');
  assert.equal(result.output.stderr, '', 'the audit log was answered, not written');
  const verified = verify(result);
  assert.deepEqual(verified.module.receipt.cuts.map(cut => cut.calls), [1, 1, 1]);
  assert.deepEqual(Object.values(methods(result)).sort(), ['call-site-redirect', 'call-site-redirect', 'di-override']);
  // A throw outcome is the program's own failure path, with exactly its message; the log it then never writes is an unused answer.
  const declined = await run(processPlan(process, ['order-9']), cuts([{kind: 'throw', error: 'card declined', ambiguity: 'clear-failure', ticks: 0}]));
  assert.equal(declined.output.stdout, 'declined=card declined\ntax=0.09\n');
  const declinedReceipt = validateModuleTierWorldEvidence(declined.evidence, moduleAdapterRegistry()).module.receipt;
  const cutOf = (receipt, exportName) => receipt.cuts.find(cut => cut.candidateId === module.inventory.candidates.find(candidate => candidate.coordinate.exportName === exportName && candidate.completeness === 'exact').id);
  assert.deepEqual(['IPaymentGateway', 'TaxTable', 'AuditLog'].map(name => [cutOf(declinedReceipt, name).installed, cutOf(declinedReceipt, name).calls, cutOf(declinedReceipt, name).unused]), [[true, 1, []], [true, 1, []], [true, 0, [{operation: 'Write', remaining: 1}]]]);
  // An answer the run never uses fails the cut; it is never a silent pass.
  const unused = await run(processPlan(process, ['order-9']), cuts([answer({id: 'ch_e2e', status: 'succeeded'})], [answer(0.1), answer(0.2)]));
  assert.deepEqual(cutOf(validateModuleTierWorldEvidence(unused.evidence, moduleAdapterRegistry()).module.receipt, 'TaxTable').unused, [{operation: 'RateFor', remaining: 1}]);
});

test('an ASP.NET Core minimal API serves one request with its injected gateway and fee calculation replaced', {skip: !enabled, timeout: 7_200_000}, async () => {
  const {process, module, run} = world('web');
  const result = await run(processPlan(process, ['--once']), modulePlan(module, [
    {exportName: 'IPaymentGateway', operation: 'ChargeAsync', mode: 'async', outcomes: [answer({id: 'ch_web_1', status: 'succeeded', cents: 1250}, 1)]},
    {exportName: 'Fees', operation: 'For', mode: 'sync', outcomes: [answer(7)]},
  ]));
  assert.equal(result.output.exitCode, 0, result.output.stderr);
  assert.equal(result.output.stdout, 'status=200\nbody={"order":"order-7","receipt":"ch_web_1","status":"succeeded","fee":7}\n');
  const verified = verify(result);
  assert.deepEqual(verified.module.receipt.cuts.map(cut => cut.calls), [1, 1]);
  assert.deepEqual(Object.values(methods(result)).sort(), ['call-site-redirect', 'di-override']);
});
