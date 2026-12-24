import test from 'node:test';
import assert from 'node:assert/strict';
import { compileProviderContract, providerPlanUnansweredOperations } from '@thewrkr/worlds-contracts/provider-contract';

const plan = compileProviderContract({ apiVersion: 'worlds.dev/v1alpha1', kind: 'ProviderContract', metadata: { name: 'rates' }, fidelity: 'contract-mock', entities: [],
  providers: [{ id: 'rates', operations: [{ id: 'quote', method: 'GET', path: '/v1/rates/:base', response: { status: 200, body: { $literal: { rate: 1 } } } }] }], claims: [{ id: 'quote', requiresOperations: ['rates.quote'] }], seed: {} });

test('a provider plan answers the request paths its routes match, and the wildcard of an origin-only cut', () => {
  assert.deepEqual(providerPlanUnansweredOperations(plan, ['/v1/rates/EUR', '/*']), []);
  assert.deepEqual(providerPlanUnansweredOperations(plan, ['/v1/rates', '/v1/rates/EUR/extra', '/v2/rates/EUR']), ['/v1/rates', '/v1/rates/EUR/extra', '/v2/rates/EUR']);
});
