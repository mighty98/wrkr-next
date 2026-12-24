import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { candidateMaterializationLimits, materializeSourceCandidate } from '../src/core/source-candidates.mjs';
const WIN_SKIP = process.platform === 'win32' ? 'needs POSIX symlinks, file modes or process groups (Linux or macOS); skipped on Windows' : false;

const execute=promisify(execFile);
const git=async(root,...args)=>(await execute('git',['-C',root,...args],{env:{...process.env,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null'}})).stdout.trim();

test('local candidate materialization records bounded work and temporary cleanup', { skip: WIN_SKIP }, async()=>{
  const root=await mkdtemp(join(tmpdir(),'pw-bounded-candidate-'));
  try{
    const source=join(root,'source'),directory=join(root,'candidates');
    await execute('git',['init','-q',source]);
    await writeFile(join(source,'hello.txt'),'before\n');
    await git(source,'add','hello.txt');
    await execute('git',['-C',source,'-c','user.name=Test','-c','user.email=test@example.invalid','commit','-qm','base']);
    const baseRevision=await git(source,'rev-parse','HEAD');
    await writeFile(join(source,'hello.txt'),'after\n');
    const patch=(await execute('git',['-C',source,'diff','--','hello.txt'])).stdout;
    await git(source,'checkout','--','hello.txt');
    const patchDigest=`sha256:${createHash('sha256').update(patch).digest('hex')}`;
    const result=await materializeSourceCandidate({tenantId:'tenant-a',repositoryId:'repo-a',baseRevision,patch,patchDigest,repository:source,directory});
    assert.equal(await readFile(join(result.repository,'hello.txt'),'utf8'),'after\n');
    assert.equal(result.cleanupReceipt.kind,'WorldsCandidateCleanup');
    assert.equal(result.cleanupReceipt.temporaryRemoved,true);
    assert.equal(result.cleanupReceipt.committed,true);
    assert.deepEqual(result.cleanupReceipt.limits,candidateMaterializationLimits);
    const candidateRoot=join(directory,createHash('sha256').update(JSON.stringify(['tenant-a','repo-a'])).digest('hex'));
    const persisted=JSON.parse(await readFile(join(candidateRoot,'cleanup-receipts',`${result.cleanupReceipt.receiptId}.json`),'utf8'));
    assert.deepEqual(persisted,result.cleanupReceipt);
    assert.equal((await readdir(candidateRoot)).some(name=>name.startsWith('.pending-')),false);
    const invalidPatch='not a patch\n';
    await assert.rejects(materializeSourceCandidate({tenantId:'tenant-a',repositoryId:'repo-a',baseRevision,patch:invalidPatch,patchDigest:`sha256:${createHash('sha256').update(invalidPatch).digest('hex')}`,repository:source,directory}),error=>{
      assert.equal(error.cleanupReceipt?.kind,'WorldsCandidateCleanup');
      assert.equal(error.cleanupReceipt?.committed,false);
      assert.equal(error.cleanupReceipt?.temporaryRemoved,true);
      return true;
    });
    assert.equal((await readdir(candidateRoot)).some(name=>name.startsWith('.pending-')),false);
  }finally{await rm(root,{recursive:true,force:true});}
});
