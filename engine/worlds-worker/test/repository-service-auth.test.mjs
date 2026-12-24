import test from 'node:test';
import assert from 'node:assert/strict';
import {createRepositoryServiceAssuranceAdapter} from '@thewrkr/worlds-worker/assurance/repository-service-assurance-adapter';
import {serviceObservationRequestDigest} from '@thewrkr/worlds-contracts/request-source-execution';

const source={repository:'/nonexistent',revision:'a'.repeat(40)};
const request={revision:source.revision,sourcePath:'main.go',method:'GET',path:'/basic-auth/a:b/c',headers:{}};
const adapter=createRepositoryServiceAssuranceAdapter();

test('a raw Authorization header stays protected even when typed credentials exist', async () => {
  await assert.rejects(adapter.execute({source,input:{...request,headers:{Authorization:'Basic YTpiOmM='}}}),/protected service headers/);
  await assert.rejects(adapter.execute({source,input:{...request,headers:{authorization:'Bearer x'},auth:{scheme:'bearer',token:'x'}}}),/protected service headers/);
});

test('typed credentials must satisfy the bounded contract and stay out of workflows', async () => {
  await assert.rejects(adapter.execute({source,input:{...request,auth:{scheme:'basic',username:'a\r\nx-injected: 1',password:'c'}}}),/credential/);
  await assert.rejects(adapter.execute({source,input:{...request,auth:{scheme:'digest',username:'a',password:'c'}}}),/credential/);
  await assert.rejects(adapter.execute({source,input:{...request,auth:{scheme:'basic',username:'a',password:'b:c'},workflow:[{method:'GET',path:'/',headers:{}}]}}),/per action/);
});

test('the observed request identity binds the credential redaction, not its secret', () => {
  const plain=serviceObservationRequestDigest(request);
  const basic=serviceObservationRequestDigest({...request,auth:{scheme:'basic',username:'a',password:'b:c'}});
  const swapped=serviceObservationRequestDigest({...request,auth:{scheme:'basic',username:'a:b',password:'c'}});
  assert.notEqual(plain,basic);
  assert.notEqual(basic,swapped);
});
