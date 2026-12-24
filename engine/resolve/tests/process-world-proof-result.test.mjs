import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { assuranceDigest } from '@thewrkr/worlds';
import { sealBoundaryInventory } from '@thewrkr/worlds/boundary-inventory';
import { admitProcessWorldPlan } from '@thewrkr/worlds/process-world';
import { sealWorldExecutionReceipt } from '@thewrkr/worlds/world-receipt';
import { WorldsDaemonExecutionPort } from '../dist/service/resolve-worlds-executor.js';
import { trustedProcessWorldAdapter } from '../dist/service/process-world-verification.js';

const revision = 'd'.repeat(40);
const source = 'import os\nprint(os.environ.get("PW_NAME"))\n';
const anchor = line => ({ path: 'cli.py', startLine: line, endLine: line, sourceDigest: `sha256:${createHash('sha256').update(source).digest('hex')}` });
const adapter = trustedProcessWorldAdapter();
const inventory = sealBoundaryInventory({ source: { repository: 'repo-a', revision }, entry: { path: 'cli.py', symbol: null }, adapter, gaps: [], candidates: [
  { tier: 'process', coordinate: { kind: 'process', channel: 'env', name: 'PW_NAME' }, anchors: [anchor(2)], operations: ['read'], capabilities: ['supply'], completeness: 'exact', openFindings: [] },
  { tier: 'process', coordinate: { kind: 'process', channel: 'stdout', name: null }, anchors: [anchor(2)], operations: ['write'], capabilities: ['observe'], completeness: 'exact', openFindings: [] },
] });
const mechanisms = { process: 'process-input', filesystem: 'filesystem-overlay' };
const plan = { kind: 'WorldsWorldPlan', version: 1, inventoryDigest: inventory.digest, inputs: { arguments: [], argv: [], env: { PW_NAME: 'Ada' }, stdin: null, files: [] },
  cuts: inventory.candidates.map(candidate => ({ candidateId: candidate.id, operations: candidate.operations, capabilities: candidate.capabilities, controlId: null })), controls: null, networkModels: [], clock: null, randomSeed: null };
const admission = admitProcessWorldPlan(plan, inventory, mechanisms);
const observation = { exitCode: 0, stdout: 'Ada\n', stderr: '', writes: [] };
const receiptOf = installed => sealWorldExecutionReceipt({ planDigest: admission.planDigest, inventoryDigest: inventory.digest, adapter, escapes: [],
  cuts: admission.plan.cuts.map(cut => ({ candidateId: cut.candidateId, mechanism: 'process-input', basis: 'synthetic', calibration: null, installed, calls: installed ? 1 : 0, unused: [], unexpected: [], evidenceDigest: null })) }, admission);
const output = { exitCode: 0, stdout: 'Ada\n', stderr: '', writes: [] };

function proof({ processWorld = true, installed = true, runtimeInput = { scriptPath: 'cli.py', world: admission.plan } } = {}) {
  const objects = new Map();
  const put = value => { const digest = assuranceDigest(value); objects.set(digest, structuredClone(value)); return digest; };
  const body = { schemaVersion: 1, kind: 'qa-proof-intent', graphDigest: `sha256:${'e'.repeat(64)}`, revision,
    nodes: [{ id: 'execute', role: 'trigger', driverId: 'repository-runtime', component: 'repository-cli', fidelity: 'real', code: 'executed', dependsOn: [], input: runtimeInput },
      { id: 'oracle', role: 'oracle', driverId: 'value', component: 'accepted-requirement', fidelity: 'simulated', code: 'none', dependsOn: [], input: { value: output } },
      { id: 'compare', role: 'assertion', driverId: 'equal', component: 'comparison', fidelity: 'simulated', code: 'none', dependsOn: ['execute', 'oracle'], input: { actual: 'execute', expected: 'oracle' } }] };
  const intent = { ...body, digest: assuranceDigest(body) };
  const request = { schemaVersion: 1, requestId: 'request-1', tenantId: 't', repositoryId: 'repo-a', revision, analysisDigest: `sha256:${'a'.repeat(64)}`, obligationIds: [], proofNodeIds: ['compare', 'execute', 'oracle'], proofIntent: intent };
  const evidence = { kind: 'WorldsRepositoryExecutionEvidence', version: 1, source: { repositoryId: 'repo-a', revision }, outputDigest: assuranceDigest(output), determinismRuns: 2,
    ...(processWorld ? { processWorld: { kind: 'WorldsProcessWorldEvidence', version: 1, inventory, plan: admission.plan, mechanisms, receipt: receiptOf(installed), observation, observationDigest: assuranceDigest(observation), control: null } } : {}) };
  const adapterEvidenceDigest = put(evidence), outputDigest = put(output);
  const nodeDigest = put({ source: { repositoryId: 'repo-a', revision }, nodeId: 'execute', status: 'passed', outputDigest, adapterEvidenceDigest, adapterEvidenceStored: true });
  const plain = (nodeId, value) => { const digest = put(value); return { nodeId, status: 'passed', durationMs: 1, evidenceDigest: put({ source: { repositoryId: 'repo-a', revision }, nodeId, status: 'passed', outputDigest: digest }), outputDigest: digest }; };
  const nodes = [{ nodeId: 'execute', driverId: 'repository-runtime', status: 'passed', durationMs: 5, evidenceDigest: nodeDigest, outputDigest }, { ...plain('oracle', output), driverId: 'value' }, { ...plain('compare', { actual: output, expected: output }), driverId: 'equal' }];
  const receipt = { kind: 'WorldsAssuranceExecutionReceipt', version: 1, status: 'passed', startedAt: '2026-01-01T00:00:00.000Z', finishedAt: '2026-01-01T00:00:01.000Z', source: { repositoryId: 'repo-a', revision },
    analysisDigest: request.analysisDigest, proofIntentDigest: intent.digest, obligations: [], nodes };
  const evidenceDigest = put(receipt);
  const port = new WorldsDaemonExecutionPort({ assuranceProof: async () => ({}), assuranceEvidence: async digest => structuredClone(objects.get(digest)) });
  return { port, request, value: { evidenceDigest, status: 'passed', proofNodeIds: ['compare', 'execute', 'oracle'], nodes, startedAt: receipt.startedAt, finishedAt: receipt.finishedAt } };
}

test('a passed repository script result carries Resolve’s verified process world', async () => {
  const { port, request, value } = proof();
  const result = await port.verifyResult(value, request, AbortSignal.timeout(10_000));
  const world = result.nodes.find(node => node.nodeId === 'execute').processWorld;
  assert.equal(result.nodes.find(node => node.nodeId === 'oracle').processWorld, undefined);
  assert.equal(world.kind, 'ResolveVerifiedProcessWorld');
  assert.deepEqual(world.cuts.map(cut => [cut.coordinate.channel, cut.fidelity.label]).sort(), [['env', 'simulated'], ['stdout', 'simulated']]);
  assert.equal(world.receiptDigest, receiptOf(true).digest);
});

test('a repository script cannot pass without an admitted, installed process world', async () => {
  const missing = proof({ processWorld: false });
  await assert.rejects(missing.port.verifyResult(missing.value, missing.request, AbortSignal.timeout(10_000)), /lacks its process world receipt/);
  const uninstalled = proof({ installed: false });
  await assert.rejects(uninstalled.port.verifyResult(uninstalled.value, uninstalled.request, AbortSignal.timeout(10_000)), /was not installed/);
});

test('a repository command in a process world is verified like a script, with its entry path as the entry', async () => {
  const command = proof({ runtimeInput: { argv: ['python', 'cli.py'], entryPath: 'cli.py', world: admission.plan } });
  const world = (await command.port.verifyResult(command.value, command.request, AbortSignal.timeout(10_000))).nodes.find(node => node.nodeId === 'execute').processWorld;
  assert.equal(world.kind, 'ResolveVerifiedProcessWorld');
  assert.equal(world.entryPath, 'cli.py');
  const elsewhere = proof({ runtimeInput: { argv: ['python', 'other.py'], entryPath: 'other.py', world: admission.plan } });
  await assert.rejects(elsewhere.port.verifyResult(elsewhere.value, elsewhere.request, AbortSignal.timeout(10_000)), /different entry/);
  const unnamed = proof({ runtimeInput: { argv: ['python', 'cli.py'], world: admission.plan } });
  await assert.rejects(unnamed.port.verifyResult(unnamed.value, unnamed.request, AbortSignal.timeout(10_000)), /names no entry/);
  const missing = proof({ processWorld: false, runtimeInput: { argv: ['python', 'cli.py'], entryPath: 'cli.py', world: admission.plan } });
  await assert.rejects(missing.port.verifyResult(missing.value, missing.request, AbortSignal.timeout(10_000)), /lacks its process world receipt/);
});

test('a process world must be the plan the proof asked for', async () => {
  const swapped = proof({ runtimeInput: { scriptPath: 'cli.py', world: { ...plan, inputs: { ...plan.inputs, env: { PW_NAME: 'Bob' } } } } });
  await assert.rejects(swapped.port.verifyResult(swapped.value, swapped.request, AbortSignal.timeout(10_000)), /different world than the proof asked for/);
});
