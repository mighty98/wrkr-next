import test from 'node:test';
import assert from 'node:assert/strict';
import {admitServiceBatch, serviceBatchCaseDigest} from '@thewrkr/worlds-contracts/service-batch';

const create = {method: 'POST', path: '/bookings', headers: {}, body: {room_id: 'r-harbor', date: '2026-03-02', start: '09:00', end: '09:30'}};
const exercise = {method: 'POST', path: '/bookings', headers: {}, body: {room_id: 'r-harbor', date: '2026-03-02', start: '09:30', end: '10:00'}};
const batchOf = cases => admitServiceBatch({kind: 'WorldsServiceBatch', version: 1, generator: {id: 'thewrkr.generation', version: 1}, cases});

test('a case with no setup keeps the exact digest it had before setup existed', () => {
  // The digest of a single-step case is the digest of its request alone: unchanged by this feature (no regression).
  assert.equal(serviceBatchCaseDigest(exercise, undefined), serviceBatchCaseDigest(exercise));
  assert.equal(serviceBatchCaseDigest(exercise, []), serviceBatchCaseDigest(exercise));
});

test('setup is part of a case identity: same request, different setup, different case', () => {
  const withSetup = serviceBatchCaseDigest(exercise, [create]);
  assert.notEqual(withSetup, serviceBatchCaseDigest(exercise));
  assert.notEqual(withSetup, serviceBatchCaseDigest(exercise, [exercise]));
  // Deterministic in the setup requests.
  assert.equal(withSetup, serviceBatchCaseDigest(exercise, [create]));
});

test('a batch admits a case carrying its setup, under the digest of request and setup', () => {
  const digest = serviceBatchCaseDigest(exercise, [create]);
  const batch = batchOf([{digest, request: exercise, setup: [create]}]);
  assert.equal(batch.cases[0].digest, digest);
  assert.deepEqual(batch.cases[0].setup, [create]);
  // A mis-stated digest is refused; an empty setup array is refused (absence is expressed by omission).
  assert.throws(() => batchOf([{digest: serviceBatchCaseDigest(exercise), request: exercise, setup: [create]}]), /does not carry the digest/u);
  assert.throws(() => batchOf([{digest: serviceBatchCaseDigest(exercise), request: exercise, setup: []}]), /setup has one to/u);
});
