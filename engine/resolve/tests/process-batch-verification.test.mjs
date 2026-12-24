import assert from 'node:assert/strict';
import test from 'node:test';
import {admitProcessBatch, processBatchCaseDigest, processBatchCaseEvidence, processBatchOutcome} from '@thewrkr/worlds/process-batch';
import {admitServiceWorldIntent} from '../dist/service/service-world-verification.js';
import {verifyProcessBatchExecution, pairProcessBatches} from '../dist/service/process-batch-verification.js';
import {processRun} from './process-world-verification.test.mjs';

const revision = 'a'.repeat(40);
const fixture = () => {
  const run = processRun();
  const request = {argv: [], stdin: null, env: {PW_NAME: 'Changed'}, files: []};
  const batch = {kind: 'WorldsProcessBatch', version: 1, generator: {id: 'test.generator', version: 1}, cases: [{digest: processBatchCaseDigest(request), request}]};
  const input = {scriptPath: 'cli.py', world: run.evidence.processWorld.plan, batch};
  const admitted = admitProcessBatch(batch), outcome = processBatchOutcome({observation: {exitCode: 0, stdout: 'Changed', stderr: '', writes: []}});
  run.evidence.processBatch = {kind: 'WorldsProcessBatchEvidence', version: 1, batchDigest: admitted.digest, generator: batch.generator, storageReset: 'none', cases: [processBatchCaseEvidence(batch.cases[0].digest, [outcome, outcome])]};
  return {input, evidence: run.evidence, revision};
};

test('Resolve admits only existing CLI channels and binds process batches to the executed main world', () => {
  const f = fixture();
  assert.doesNotThrow(() => admitServiceWorldIntent({nodes: [{id: 'execute', driverId: 'repository-runtime', input: f.input}]}));
  const verified = verifyProcessBatchExecution(f);
  assert.equal(verified.evidence.cases[0].outcome.stdout.body, 'Changed');
  assert.throws(() => verifyProcessBatchExecution({...f, revision: 'b'.repeat(40)}), /another revision/);
  const wider = structuredClone(f); wider.input.batch.cases[0].request.env.OTHER = 'bad'; wider.input.batch.cases[0].digest = processBatchCaseDigest(wider.input.batch.cases[0].request);
  assert.throws(() => verifyProcessBatchExecution(wider), /reviewed input channels/);
  const forged = structuredClone(f); forged.evidence.processBatch.cases[0].outcome.stdout.body = 'forged';
  assert.throws(() => verifyProcessBatchExecution(forged), /agreement/);
  const altered = structuredClone(f); altered.input.world.inputs.env.PW_NAME = 'unreviewed';
  assert.throws(() => verifyProcessBatchExecution(altered), /different admitted plan|main world/);
  assert.equal(pairProcessBatches([verified], {...verified, revision: 'b'.repeat(40)}).pairs.length, 1);
  assert.throws(() => pairProcessBatches([undefined], verified), /verified process batch/);
});
