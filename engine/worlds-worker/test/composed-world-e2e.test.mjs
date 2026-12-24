import {fileURLToPath} from 'node:url';
// End-to-end composed worlds on a real Docker engine: a committed CLI entry
// runs in its process world (argv and env cut from source) while a network
// world answers the outside service it calls and refuses the one it does not
// model. One admission covers both tiers, one receipt set carries both
// receipts, and the refused call is a gap.
//
// Opt-in: WORLDS_COMPOSED_WORLD_E2E=1 (optionally
// WORLDS_COMPOSED_WORLD_LANGUAGES=go,python). Needs Docker and network
// access to pull base images and build toolchains.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {validateComposedWorldEvidence} from '@thewrkr/worlds-contracts/composed-world';
import {networkCutOutcomes} from '@thewrkr/worlds-contracts/network-world';
import {cutFidelity} from '@thewrkr/worlds-contracts/world-fidelity';
import {createRepositoryRuntimeAssuranceAdapter} from '@thewrkr/worlds-intake/repository/repository-assurance-adapter';
import {processWorldDiscovery} from '@thewrkr/worlds-intake/core/process-boundary-discovery';
import {discoverNetworkBoundaryInventory} from '@thewrkr/worlds-intake/network/network-boundary-discovery';
import {DockerBackend} from '@thewrkr/worlds-worker/container/oci';
import {networkWorldDiscovery} from '@thewrkr/worlds-worker/network/network-world';
import {ratesContract} from '../../worlds-boundary/test/fixtures/network-world.mjs';

const enabled = process.env.WORLDS_COMPOSED_WORLD_E2E === '1';
const selected = new Set((process.env.WORLDS_COMPOSED_WORLD_LANGUAGES ?? 'go,python').split(',').filter(Boolean));
const fixtures = fileURLToPath(new URL('./fixtures/composed-world/', import.meta.url));
const entries = {go: 'main.go', python: 'rates/__main__.py'};
const KEYS = {'grpc-replay-checkpoint': randomBytes(32), 'opaque-tls-replay-checkpoint': randomBytes(32), 'domain-simulator-gateway': randomBytes(32)};
const secretStore = {admissionKey: purpose => Buffer.from(KEYS[purpose])};

function repository(language) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), `pw-composed-${language}-`));
  fs.cpSync(path.join(fixtures, language), directory, {recursive: true});
  const git = (...args) => execFileSync('git', ['-C', directory, ...args], {encoding: 'utf8'});
  git('init', '-q'); git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'rates');
  const cacheDirectory = fs.mkdtempSync(path.join(process.env.WORLDS_PROCESS_WORLD_CACHE ?? os.tmpdir(), 'pw-composed-cache-'));
  return {repository: directory, revision: git('rev-parse', 'HEAD').trim(), repositoryId: `composed-${language}`, cacheDirectory};
}

// A stepping clock, one day per read, starts a year ahead (so the real time does not widen the window) and declares its range.
const stepping = {start: `${new Date().getUTCFullYear() + 1}-06-01T00:00:00.000Z`, stepMs: 86_400_000, reads: 1000};
// Python only: Go's http.Client measures its deadline on the wall clock, which a day-per-read clock expires at once.
const scenarios = [...Object.entries(entries).flatMap(([language, entry]) => [{language, entry, clock: null}, {language, entry, clock: {start: '2024-01-01T00:00:00.000Z', stepMs: 0}}]), {language: 'python', entry: entries.python, clock: stepping}];
const described = clock => clock === null ? '' : clock.reads ? ' while its clock steps a day per read past a month' : ' while its clock is cut to 2024';
for (const {language, entry, clock} of scenarios) {
  test(`a ${language} CLI runs in a process world composed with a network world${described(clock)}`, {skip: !enabled || !selected.has(language), timeout: 1_800_000}, async () => {
    const {result, composed, process} = await runComposed({language, entry, clock});
    assert.equal(result.output.exitCode, 0, result.output.stdout + result.output.stderr);
    const year = clock ? clock.start.slice(0, 4) : String(new Date().getUTCFullYear());
    assert.equal(result.output.stdout, `quote=GBP:1.1\nyear=${year}\ntelemetry=refused\n`);
    assert.equal(result.evidence.network, 'owned-network-world');
    assert.equal(result.evidence.determinismRuns, 2, 'both runs agreed, outside calls included');
    assert.deepEqual(composed.receipts.map(receipt => receipt.tier), ['process', 'network']);
    const outcomes = networkCutOutcomes(composed.network, Date.now());
    assert.deepEqual(outcomes.cuts.map(cut => [cut.authority, cut.model, cut.satisfied, cut.calls, cut.fidelity.label]), [['api.rates.example.com:443', 'state-machine', true, 1, 'simulated']]);
    assert.ok(composed.gaps.some(gap => gap.tier === 'network' && gap.coordinate.authority === 'telemetry.vendor.example.io:443'), 'the refused call is a gap');
    for (const cut of composed.process.receipt.cuts) assert.equal(cut.installed, true);
    const fidelity = Object.fromEntries(composed.process.receipt.cuts.map(cut => [JSON.stringify(process.inventory.candidates.find(candidate => candidate.id === cut.candidateId).coordinate), cutFidelity(cut, Date.now()).label]));
    assert.equal(fidelity['{"kind":"process","channel":"env","name":"PW_LABEL"}'], 'simulated');
    assert.equal(fidelity['{"kind":"process","channel":"stdout","name":null}'], 'live');
    if (clock?.reads) {
      const trust = result.evidence.networkWorld.trust, answers = result.evidence.processWorld.control.wallAnswers;
      assert.ok(answers > 31, `the clock answered ${answers} reads, past a month`);
      assert.ok(Date.parse(trust.certificateWindow.notAfter) >= Date.parse(clock.start) + (answers - 1) * clock.stepMs, 'the certificates cover the last answered read');
      assert.ok(!trust.findings.some(finding => finding.code === 'clock-outside-certificate-window'));
    }
  });
}

// Negative control: the same stepping clock without a declared range gets
// certificates that end a month after its start, so TLS to the world fails
// and the trust profile names the gap.
test('a stepping clock without a declared range runs past the certificates and TLS fails', {skip: !enabled || !selected.has('python'), timeout: 1_800_000}, async () => {
  const {reads: _reads, ...undeclared} = stepping;
  const {result} = await runComposed({language: 'python', entry: entries.python, clock: undeclared, verify: false});
  assert.notEqual(result.output.exitCode, 0, result.output.stdout + result.output.stderr);
  assert.match(result.output.stderr, /certificate verify failed: certificate has expired/i);
  const trust = result.evidence.networkWorld.trust;
  assert.ok(trust.findings.some(finding => finding.code === 'clock-outside-certificate-window'), JSON.stringify(trust.findings));
});

async function runComposed({language, entry, clock, verify = true}) {
    const source = repository(language);
    const backend = new DockerBackend({timeoutMs: 900_000});
    const networkWorld = {checkpointDirectory: fs.mkdtempSync(path.join(os.tmpdir(), 'pw-composed-checkpoints-')), secretStore};
    const adapter = createRepositoryRuntimeAssuranceAdapter({backend, allowBuildNetwork: true, timeoutMs: 120_000, memoryMiB: 1024, cpus: 2, networkWorld});
    // Both tiers are discovered from the pinned source, as /boundaries/discover serves them.
    const process = processWorldDiscovery(source, {entryPath: entry});
    const network = networkWorldDiscovery({capabilities: networkWorld, inventory: discoverNetworkBoundaryInventory({repository: source.repository, revision: source.revision, entry: {path: entry, symbol: null}, repositoryName: source.repositoryId})});
    const exact = process.inventory.candidates.filter(candidate => candidate.completeness === 'exact' && Object.hasOwn(process.mechanisms, candidate.coordinate.kind));
    // With a clock cut the program verifies the world's TLS at the instants the clock answers; the world's certificates must be valid then.
    const processCuts = exact.filter(candidate => candidate.coordinate.kind === 'process' || (clock && candidate.coordinate.kind === 'clock' && candidate.coordinate.source === 'wall')).map(candidate => ({candidateId: candidate.id, operations: candidate.operations, capabilities: candidate.capabilities, controlId: null}));
    assert.ok(exact.some(candidate => candidate.coordinate.channel === 'env' && candidate.coordinate.name === 'PW_LABEL'), 'the env read is a process boundary');
    const processPlan = {kind: 'WorldsWorldPlan', version: 1, inventoryDigest: process.inventory.digest, inputs: {arguments: [], argv: ['GBP'], env: {PW_LABEL: 'quote'}, stdin: null, files: []},
      cuts: processCuts, controls: null, networkModels: [], clock, randomSeed: null};
    if (clock) assert.ok(processCuts.length > exact.filter(candidate => candidate.coordinate.kind === 'process').length, 'the wall clock read is cut');
    const rates = network.standIns.find(offer => offer.authority === 'api.rates.example.com:443');
    assert.ok(rates?.stateMachine, 'the rates service can be answered by a state machine');
    assert.ok(network.inventory.candidates.some(candidate => candidate.coordinate.authority === 'telemetry.vendor.example.io:443'), 'the telemetry service is proven too, and left uncut');
    const contract = ratesContract({name: `rates-${language}`});
    const networkPlan = {kind: 'WorldsWorldPlan', version: 1, inventoryDigest: network.inventory.digest, inputs: {arguments: [], argv: [], env: {}, stdin: null, files: []},
      cuts: [{candidateId: rates.candidateId, operations: ['/v1/rates'], capabilities: ['observe', 'respond'], controlId: 'rates'}], controls: null,
      networkModels: [{id: 'rates', kind: 'state-machine', reference: contract.digest}], clock: null, randomSeed: null};
    const networkInput = {inventory: network.inventory, plan: networkPlan, stateMachines: {[contract.digest]: contract}};
    const result = await adapter.execute({source, node: {id: 'execute', role: 'trigger', code: 'executed', fidelity: 'real'}, signal: AbortSignal.timeout(1_700_000),
      input: {scriptPath: entry, world: processPlan, networkWorld: networkInput}});
    const composed = verify ? validateComposedWorldEvidence(result.evidence, {networkPlan, networkInventory: network.inventory}) : null;
    return {result, composed, process, network};
}
