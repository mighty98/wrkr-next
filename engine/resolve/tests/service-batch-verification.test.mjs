import assert from 'node:assert/strict';
import test from 'node:test';
import { serviceBatchCaseDigest, serviceBatchCaseEvidence, admitServiceBatch } from '@thewrkr/worlds/service-batch';
import { admitServiceWorldIntent, pairServiceBatches, verifyServiceBatchExecution } from '../dist/service/service-world-verification.js';
import { serviceRun } from './service-world-verification.test.mjs';

const revision = 'a'.repeat(40), head = 'b'.repeat(40);
const requests = [{ method: 'GET', path: '/greet?name=', headers: {} }, { method: 'POST', path: '/greet', headers: {}, body: { name: "' OR 1=1 --" } }];
const batchOf = items => ({ kind: 'WorldsServiceBatch', version: 1, generator: { id: 'thewrkr.generation', version: 1 }, cases: items.map(request => ({ digest: serviceBatchCaseDigest(request), request })) });
const batch = batchOf(requests);
const outcome = status => ({ kind: 'response', status, headers: {}, body: null, bodyDigest: null, truncated: false, writes: [], storage: null, reset: null, calls: [], escapes: [] });
const evidenceFor = (input, statuses) => {
  const admitted = admitServiceBatch(input);
  return { kind: 'WorldsServiceBatchEvidence', version: 1, batchDigest: admitted.digest, generator: admitted.generator, storageReset: 'none',
    cases: admitted.cases.map((item, index) => serviceBatchCaseEvidence(item.digest, statuses[index].map(outcome))) };
};
/** A plain http-service node (no service world) that ran a batch at a revision. */
const plain = (statuses, at = revision, input = batch) => ({ input: { revision: at, sourcePath: 'server.py', method: 'GET', path: '/greet', headers: {}, body: null, batch: input }, evidence: { source: at, serviceBatch: evidenceFor(input, statuses) } });
const verify = (run, at = revision) => verifyServiceBatchExecution({ input: run.input, evidence: run.evidence, revision: at });

test('a batch is admitted only on an http-service node, in a service world or a plain session, by its digests and generator', () => {
  const run = serviceRun();
  const intent = (input, driverId = 'http-service') => ({ nodes: [{ id: 'request', driverId, input }] });
  assert.deepEqual([...admitServiceWorldIntent(intent({ ...run.input, batch }))], ['request']);
  assert.doesNotThrow(() => admitServiceWorldIntent(intent({ ...run.input, processWorld: undefined, batch })));
  assert.throws(() => admitServiceWorldIntent(intent({ scriptPath: 'x.py', batch }, 'repository-runtime')), /Process batch kind or version/);
  const forged = structuredClone(batch);
  forged.cases[0].request.path = '/other';
  assert.throws(() => admitServiceWorldIntent(intent({ ...run.input, batch: forged })), /digest of its request/);
});

test('Resolve verifies each generated case against the admitted batch, names the world it ran in, and binds the revision', () => {
  const run = plain([[401, 401], [500, 200]]);
  const verified = verify(run);
  assert.equal(verified.evidence.cases[0].agreed, true);
  assert.equal(verified.evidence.cases[1].agreed, false, 'a case the instances disagree on is named, not admitted as evidence');
  assert.match(verified.worldDigest, /^sha256:[a-f0-9]{64}$/u);
  assert.equal(verified.revision, revision);
  assert.equal(verify({ input: { ...run.input, batch: undefined }, evidence: { source: revision } }), undefined);
  assert.throws(() => verify({ input: run.input, evidence: { source: revision } }), /both asked for and run/);
  assert.throws(() => verify(run, head), /another revision/);
  const lying = structuredClone(run.evidence);
  lying.serviceBatch.cases[1].agreed = true;
  assert.throws(() => verify({ input: run.input, evidence: lying }), /misstates its agreement/);
});

test('a head batch pairs case by case with base batches that cover it, on two revisions of one world', () => {
  const base = verify(plain([[401, 401], [400, 400]]));
  const changed = verify(plain([[200, 200], [400, 400]], head), head);
  const pair = pairServiceBatches([base], changed);
  assert.deepEqual(pair.pairs.map(item => [item.base.status, item.head.status]), [[401, 200], [400, 400]]);
  // A cached base case from an earlier proof pairs with a fresh run of the rest.
  const first = verify(plain([[401, 401]], revision, batchOf(requests.slice(0, 1))));
  const rest = verify(plain([[400, 400]], revision, batchOf(requests.slice(1))));
  assert.equal(pairServiceBatches([first, rest], changed).pairs.length, 2);
  assert.throws(() => pairServiceBatches([base], verify(plain([[200, 200], [400, 400]]))), /two revisions/);
  assert.throws(() => pairServiceBatches([undefined], changed), /verified service batch/);
});

test('the pair route pairs completed proofs of one tenant and repository, and refuses anything else', async () => {
  const { createAssuranceSpineHttpHandler } = await import('../dist/service/assurance-spine.js');
  const job = (id, at, serviceBatch, overrides = {}) => ({ id, status: 'completed', request: { tenantId: 't', repositoryId: 'r', revision: at }, result: { nodes: [{ nodeId: 'request', serviceBatch }] }, ...overrides });
  const jobs = new Map([
    ['1'.repeat(64), job('1'.repeat(64), revision, verify(plain([[401, 401], [400, 400]])))],
    ['2'.repeat(64), job('2'.repeat(64), head, verify(plain([[200, 200], [400, 400]], head), head))],
    ['3'.repeat(64), job('3'.repeat(64), head, verify(plain([[200, 200], [400, 400]], head), head), { request: { tenantId: 'other', repositoryId: 'r', revision: head } })],
  ]);
  const handler = createAssuranceSpineHttpHandler({ spine: {}, authenticate: async value => value === 'Bearer t', jobs: { get: async id => { if (!jobs.has(id)) throw new Error('Unknown job.'); return jobs.get(id); } } });
  const post = body => handler(new Request('http://localhost/v1/assurance/batches/pair', { method: 'POST', headers: { authorization: 'Bearer t', 'content-type': 'application/json' }, body: JSON.stringify(body) }));
  const response = await post({ tenantId: 't', base: [{ proofJobId: '1'.repeat(64), nodeId: 'request' }], head: { proofJobId: '2'.repeat(64), nodeId: 'request' } });
  assert.equal(response.status, 200);
  const pair = await response.json();
  assert.equal(pair.kind, 'WorldsServiceBatchPair');
  assert.equal(pair.pairs[0].head.status, 200);
  assert.equal((await post({ tenantId: 't', base: [{ proofJobId: '1'.repeat(64), nodeId: 'request' }], head: { proofJobId: '3'.repeat(64), nodeId: 'request' } })).status, 400);
  assert.equal((await post({ tenantId: 't', base: [{ proofJobId: 'x', nodeId: 'request' }], head: { proofJobId: '2'.repeat(64), nodeId: 'request' } })).status, 400);
  assert.equal((await post({ tenantId: 't', base: [], head: { proofJobId: '2'.repeat(64), nodeId: 'request' } })).status, 400);
});
