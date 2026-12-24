import assert from 'node:assert/strict';
import test from 'node:test';
import { LocalAssuranceSpineSourceBroker } from '../dist/service/assurance-spine-server.js';

test('provisioned Resolve denies candidate materialization before local source or patch work', async () => {
  const broker = new LocalAssuranceSpineSourceBroker([], undefined, {});
  await assert.rejects(broker.admitCandidate({
    tenantId: 'tenant-1', repositoryId: 'repo-1', sourceAccessRef: 'source-1',
    baseRevision: 'a'.repeat(40), patch: 'not an authorized patch', patchDigest: 'sha256:' + 'b'.repeat(64),
  }), error => error.code === 'CANDIDATE_LEASE_REQUIRED');
});
