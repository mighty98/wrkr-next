import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startAssuranceSpineServer } from '../dist/service/assurance-spine-server.js';

test('provisioned candidate materialization is denied before local or Worlds work',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'resolve-candidate-guard-'));
  let remoteCalls=0;
  const server=await startAssuranceSpineServer({host:'127.0.0.1',port:0,token:'runtime-token-'.repeat(3),provisioningToken:'provision-token-'.repeat(3),receiptKey:Buffer.alloc(32,4),stateDirectory:dir,capabilities:[],worlds:{origin:'http://127.0.0.1:9',token:'worlds-token-'.repeat(3),fetcher:async()=>{remoteCalls++;throw Error('unexpected Worlds request')}}});
  try {
    const address=server.address();assert.ok(address&&typeof address==='object');
    const response=await fetch(`http://127.0.0.1:${address.port}/v1/assurance/candidates`,{method:'POST',headers:{authorization:`Bearer ${'runtime-token-'.repeat(3)}`,'content-type':'application/json'},body:JSON.stringify({tenantId:'tenant',repositoryId:'repo',sourceAccessRef:'source',baseRevision:'a'.repeat(40),patch:'irrelevant',patchDigest:'sha256:'+'b'.repeat(64)})});
    assert.equal(response.status,400);
    assert.match((await response.json()).error,/CANDIDATE_LEASE_REQUIRED/);
    assert.equal(remoteCalls,0);
    await assert.rejects(stat(join(dir,'source-candidates')),{code:'ENOENT'});
  } finally {await new Promise(resolve=>server.close(resolve));await rm(dir,{recursive:true,force:true})}
});
