import test from 'node:test';
import assert from 'node:assert/strict';
import {admitProcessBatch, processBatchCaseDigest, processBatchCaseEvidence, processBatchInputs, processBatchOutcome, processBatchWorldDigest, validateProcessBatchEvidence, pairProcessBatchReceipts} from '../src/process-batch.mjs';

const request = {argv: ['hello'], stdin: 'input', env: {NAME: 'Ada'}, files: [{path: 'input.txt', content: 'x'}]};
const batch = value => ({kind: 'WorldsProcessBatch', version: 1, generator: {id: 'thewrkr.generation', version: 1}, cases: [{digest: processBatchCaseDigest(value), request: value}]});
const outcome = (stdout = 'ok') => processBatchOutcome({observation: {exitCode: 0, stdout, stderr: '', writes: []}});
const evidence = (input, left = outcome(), right = left) => validateProcessBatchEvidence({kind: 'WorldsProcessBatchEvidence', version: 1, batchDigest: admitProcessBatch(input).digest, generator: input.generator, storageReset: 'none', cases: [processBatchCaseEvidence(input.cases[0].digest, [left, right])]}, input);

test('process batch identities bind all supplied channels and reject widened cuts', () => {
  const input = batch(request);
  assert.equal(admitProcessBatch(input).cases.length, 1);
  const world = {inputs: {arguments: [], ...request}};
  assert.equal(processBatchInputs(world, {...request, argv: ['']}).argv[0], '');
  for (const value of [{...request, env: {}}, {...request, env: {...request.env, OTHER: 'x'}}, {...request, argv: []}, {...request, stdin: null}, {...request, files: [{path: '../escape', content: ''}]}]) assert.throws(() => processBatchInputs(world, value));
  const changed = {...request, stdin: 'different'};
  assert.notEqual(processBatchCaseDigest(request), processBatchCaseDigest(changed));
  assert.throws(() => admitProcessBatch({...input, cases: [{...input.cases[0], request: changed}]}), /digest/);
});

test('process receipts drop disagreement and refuse forged or conflicting evidence', () => {
  const input = batch(request), verified = evidence(input);
  assert.deepEqual(validateProcessBatchEvidence(verified, input), verified);
  const side = (revision, batch = verified) => ({revision: revision.repeat(40), worldDigest: 'sha256:' + 'f'.repeat(64), batch});
  const pair = pairProcessBatchReceipts([side('a')], side('b', evidence(input, outcome('changed'))));
  assert.equal(pair.pairs[0].head.stdout.body, 'changed');
  assert.equal(pairProcessBatchReceipts([side('a')], side('b', evidence(input, outcome('one'), outcome('two')))).dropped.length, 1);
  const forged = structuredClone(verified); forged.cases[0].outcome.stdout.body = 'forged';
  assert.throws(() => pairProcessBatchReceipts([side('a')], side('b', forged)), /agreement/);
  assert.throws(() => pairProcessBatchReceipts([side('a'), side('a', evidence(input, outcome('other')))], side('b')), /disagree/);
});

test('process world identity excludes source inventory pins but retains input values', () => {
  const input = {scriptPath: 'cli.js', world: {inventoryDigest: 'base', inputs: {arguments: [], ...request}}};
  assert.equal(processBatchWorldDigest(input), processBatchWorldDigest({...input, world: {...input.world, inventoryDigest: 'head'}}));
  assert.notEqual(processBatchWorldDigest(input), processBatchWorldDigest({...input, world: {...input.world, inputs: {...input.world.inputs, env: {NAME: 'Other'}}}}));
});

test('process output refuses excess side effects instead of silently hiding them', () => {
  const writes = Array.from({length: 65}, (_, i) => ({path: `file-${i}`, change: 'added', digest: 'sha256:' + 'a'.repeat(64)}));
  assert.throws(() => processBatchOutcome({observation: {exitCode: 0, stdout: '', stderr: '', writes}}), /write diff/);
});
