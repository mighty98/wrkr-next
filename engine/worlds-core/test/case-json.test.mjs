import test from 'node:test';import assert from 'node:assert/strict';import {mkdtemp,rm} from 'node:fs/promises';import {join} from 'node:path';import {tmpdir} from 'node:os';import {WorldServices} from '../src/core/world-services.mjs';
test('structured case expectations ignore object key order but reject wrong values, array order and non-JSON output',async()=>{
 const directory=await mkdtemp(join(tmpdir(),'pw-json-case-'));let stdout;
 const world={id:'json-world',status:'ready',expiresAt:Date.now()+60000,plan:{digest:'sha256:'+'a'.repeat(64),components:[{id:'app',provides:['app']}],claims:[{id:'read',requiresCapabilities:['app']}]}};
 const services=new WorldServices({directory,runtime:{get:()=>world,exec:async()=>({exitCode:0,stdout,stderr:''})}});
 try{const run=async(caseId,expected)=>services.executeCase(world.id,{caseId,claimIds:['read'],component:'app',argv:['read'],expect:{exitCode:0,stdoutJson:expected}});
  stdout=' {"control":17,"one":{"count":31}}\n';assert.equal((await run('same',{one:{count:31},control:17})).status,'passed');assert.equal((await run('wrong',{one:{count:32},control:17})).status,'failed');
  stdout='[2,1]';assert.equal((await run('array',[1,2])).status,'failed');stdout='ok';assert.equal((await run('not-json',{ok:true})).status,'failed');stdout='null';assert.equal((await run('null',null)).status,'passed');
  const artifact=services.store(world.id).artifacts.find(a=>a.kind==='assertion'&&a.metadata.caseId==='wrong');assert.equal(JSON.parse(services.store(world.id).readArtifact(artifact.id)).stdoutJsonMatches,false);
 }finally{await services.close();await rm(directory,{recursive:true,force:true});}
});
