import assert from 'node:assert/strict';
import {mkdir,mkdtemp,readdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {AssuranceSourceCapabilityBroker} from '../src/assurance/assurance-source-capability.mjs';

test('provisioned candidate is denied before source lookup or patch materialization without a separate lease',async()=>{
  const directory=await mkdtemp(join(tmpdir(),'pw-candidate-lease-'));
  const cacheDirectory=join(directory,'cache'),grantStateDirectory=join(directory,'grants');
  try{
    await mkdir(cacheDirectory,{mode:0o700});await mkdir(grantStateDirectory,{mode:0o700});
    const broker=new AssuranceSourceCapabilityBroker({sources:[],cacheDirectory,grantStateDirectory});
    const input={tenantId:'tenant',repositoryId:'repo',sourceAccessRef:'source',baseRevision:'a'.repeat(40),patch:'diff --git a/a b/a\n',patchDigest:`sha256:${'b'.repeat(64)}`};
    await assert.rejects(broker.admitCandidate(input),error=>error.code==='CANDIDATE_LEASE_REQUIRED'&&/separate source- and patch-bound monetary lease/.test(error.message));
    assert.deepEqual(await readdir(cacheDirectory),[]);
  }finally{await rm(directory,{recursive:true,force:true})}
});
