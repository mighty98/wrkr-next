import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startAssuranceSpineServer } from '../dist/service/assurance-spine-server.js';

const token='runtime-token-'.repeat(3), provisioningToken='provision-token-'.repeat(3);

test('repository assessment requires Resolve auth and the exact grant epoch, forwards to Worlds, and rejects unbound results',async()=>{
  const state=await mkdtemp(join(tmpdir(),'resolve-assessment-state-')), root=await mkdtemp(join(tmpdir(),'resolve-assessment-source-'));
  const git=(...args)=>execFileSync('git',['-C',root,...args],{encoding:'utf8'}).trim();
  git('init','-q');await writeFile(join(root,'README.md'),'fixture\n');git('add','README.md');
  git('-c','user.name=fixture','-c','user.email=fixture@example.invalid','commit','-qm','fixture');
  const revision=git('rev-parse','HEAD');
  const scope={tenantId:'tenant',repositoryId:'repo',sourceAccessRef:'source',revision,grantGeneration:1};
  const assessment={kind:'RepositorySupportAssessment',version:1,revision,status:'preflight-admitted',applicationSupport:'unverified',verified:false,
    readiness:['source-inspected','build-unverified','runtime-unverified','behavior-unverified'],reasonCode:null,route:'node-http',nextAction:'materialize-and-verify',
    targets:[{targetId:`sha256:${'a'.repeat(64)}`,runtime:'node',preflight:'admitted',reasonCodes:[]}],uncertaintyCodes:['DYNAMIC_IMPORT']};
  let remoteGeneration=1,reply=()=>new Response(JSON.stringify({...assessment,privateDetail:'dropped'}),{status:200});
  const forwarded=[];
  const fetcher=async(url,init)=>{
    const path=new URL(url).pathname,body=JSON.parse(init.body);
    assert.equal(init.headers.authorization,`Bearer ${'worlds-token-'.repeat(3)}`);
    if(path==='/v1/assurance/source-capability/check')return new Response(JSON.stringify({status:'active',grantGeneration:remoteGeneration,tenantId:body.tenantId,repositoryId:body.repositoryId,sourceAccessRef:body.sourceAccessRef,revision:body.revision}),{status:200});
    if(path==='/v1/assurance/repository-assessment'){forwarded.push(body);return reply();}
    throw Error(`unexpected Worlds request ${path}`);
  };
  const server=await startAssuranceSpineServer({host:'127.0.0.1',port:0,token,provisioningToken,receiptKey:Buffer.alloc(32,4),stateDirectory:state,capabilities:[],
    worlds:{origin:'http://127.0.0.1:9',token:'worlds-token-'.repeat(3),fetcher}});
  try{
    const address=server.address();assert.ok(address&&typeof address==='object');
    const origin=`http://127.0.0.1:${address.port}`;
    const grant=await fetch(`${origin}/v1/assurance/source-grants`,{method:'POST',headers:{authorization:`Bearer ${provisioningToken}`,'content-type':'application/json'},
      body:JSON.stringify({generation:1,tenantId:scope.tenantId,repositoryId:scope.repositoryId,sourceAccessRef:scope.sourceAccessRef,revision,root})});
    assert.equal(grant.status,200);
    const send=(body,bearer=token)=>fetch(`${origin}/v1/assurance/repository-assessment`,{method:'POST',headers:{authorization:`Bearer ${bearer}`,'content-type':'application/json'},body:JSON.stringify(body)});

    assert.equal((await send(scope,'wrong-token')).status,401);
    assert.equal((await send(scope,provisioningToken)).status,401);
    for(const malformed of [{...scope,grantGeneration:undefined},{...scope,grantGeneration:0},{...scope,revision:'HEAD'},{...scope,entrypointPath:'x'},{...scope,tenantId:'../tenant'}])
      assert.equal((await send(malformed)).status,400);
    const staleEpoch=await send({...scope,grantGeneration:2});
    assert.equal(staleEpoch.status,400);
    assert.match((await staleEpoch.json()).error,/source-grant epoch is not active/);
    remoteGeneration=2;
    const remoteEpoch=await send(scope);
    assert.equal(remoteEpoch.status,400);
    assert.match((await remoteEpoch.json()).error,/Source-grant epoch differs between Resolve and Worlds/);
    remoteGeneration=1;
    assert.equal(forwarded.length,0);

    const accepted=await send(scope);
    assert.equal(accepted.status,200);
    assert.deepEqual(await accepted.json(),assessment);
    assert.deepEqual(forwarded,[scope]);

    for(const invalid of [{...assessment,verified:true},{...assessment,applicationSupport:'supported'},{...assessment,revision:'b'.repeat(40)},
      {...assessment,targets:[{...assessment.targets[0],targetId:'not-a-digest'}]},{...assessment,uncertaintyCodes:['lowercase']},{kind:'Other'}]){
      reply=()=>new Response(JSON.stringify(invalid),{status:200});
      const rejected=await send(scope);
      assert.equal(rejected.status,400);
      assert.match((await rejected.json()).error,/repository assessment is invalid/);
    }
    reply=()=>new Response(JSON.stringify({error:'Repository assessment capacity is busy',code:'ASSESSMENT_BUSY'}),{status:503});
    assert.equal((await send(scope)).status,503);
  }finally{await new Promise(resolve=>server.close(resolve));await rm(state,{recursive:true,force:true});await rm(root,{recursive:true,force:true})}
});
