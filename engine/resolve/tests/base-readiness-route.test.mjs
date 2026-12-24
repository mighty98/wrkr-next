import assert from 'node:assert/strict';
import test from 'node:test';
import { createAssuranceSpineHttpHandler } from '../dist/service/assurance-spine.js';

test('base readiness requires Resolve authentication and an exact grant scope before host observation', async () => {
  const scope={tenantId:'tenant-test',repositoryId:'repo-test',sourceAccessRef:'source-test',grantGeneration:3};
  let observations=0;
  const handler=createAssuranceSpineHttpHandler({spine:{},authenticate:async authorization=>authorization==='Bearer qa-private-test',
    baseReadiness:async input=>{observations++;assert.deepEqual(input,scope);return {kind:'WorldsReusableBaseReadiness',version:1,ready:true};}});
  const send=(body,token='Bearer qa-private-test')=>handler(new Request('http://127.0.0.1/v1/assurance/base-artifact-readiness',{
    method:'POST',headers:{authorization:token,'content-type':'application/json'},body:JSON.stringify(body),
  }));
  assert.equal((await send(scope,'Bearer wrong')).status,401);
  assert.equal((await send({...scope,revision:'a'.repeat(40)})).status,400);
  assert.equal((await send({...scope,grantGeneration:0})).status,400);
  assert.equal(observations,0);
  assert.equal((await send(scope)).status,200);
  assert.equal(observations,1);
});
