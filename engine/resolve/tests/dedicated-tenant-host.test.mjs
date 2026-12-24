import assert from 'node:assert/strict';
import test from 'node:test';
import { dedicatedFixture, dedicatedIsolation } from './dedicated-host-fixture.mjs';

test('capabilities pass a valid Worlds isolation report through and refuse an unknown class',async t=>{
  const {remote,call}=await dedicatedFixture(t);
  const capabilities=async()=>{const response=await call('GET','/v1/assurance/capabilities');return {status:response.status,body:await response.json()};};
  let reply=await capabilities();
  assert.equal(reply.status,200);assert.equal('isolation' in reply.body,false);
  remote.isolation={class:'trusted-product'};
  assert.deepEqual((await capabilities()).body.isolation,{class:'trusted-product'});
  remote.isolation=dedicatedIsolation();
  reply=await capabilities();
  assert.equal(reply.status,200);assert.deepEqual(reply.body.isolation,remote.isolation);
  for(const invalid of [{class:'hostile-certified'},dedicatedIsolation({egress:{runtime:'allowed',build:'denied'}}),dedicatedIsolation({note:'extra'})]){
    remote.isolation=invalid;
    reply=await capabilities();
    assert.equal(reply.status,400);assert.match(reply.body.error,/Worlds isolation report is invalid/);
  }
});

test('base readiness accepts a live dedicated VM for the requesting tenant and keeps the certified path',async t=>{
  const {remote,call}=await dedicatedFixture(t);
  const scope={tenantId:'tenant',repositoryId:'repo',sourceAccessRef:'source',grantGeneration:1};
  const readiness=async()=>{const response=await call('POST','/v1/assurance/base-artifact-readiness',scope);return {status:response.status,body:await response.json()};};

  let reply=await readiness();
  assert.equal(reply.status,400);assert.match(reply.body.error,/physical base readiness differs/);
  remote.readiness={isolation:{class:'trusted-product'}};
  assert.equal((await readiness()).status,400);

  remote.readiness={hostileCodeCertified:true};
  assert.equal((await readiness()).status,200);

  remote.readiness={isolation:dedicatedIsolation()};
  reply=await readiness();
  assert.equal(reply.status,200);
  assert.deepEqual(reply.body.isolation,remote.readiness.isolation);
  assert.equal(reply.body.hostileCodeCertified,false);

  remote.readiness={isolation:dedicatedIsolation({tenantId:'other-tenant'})};
  reply=await readiness();
  assert.equal(reply.status,400);assert.match(reply.body.error,/pinned to a different tenant/);

  remote.readiness={isolation:dedicatedIsolation({hostExpiresAt:new Date(Date.now()-1000).toISOString()})};
  reply=await readiness();
  assert.equal(reply.status,400);assert.match(reply.body.error,/host has expired/);

  remote.readiness={hostileCodeCertified:true,isolation:{class:'hostile-certified'}};
  reply=await readiness();
  assert.equal(reply.status,400);assert.match(reply.body.error,/Worlds isolation report is invalid/);
});
