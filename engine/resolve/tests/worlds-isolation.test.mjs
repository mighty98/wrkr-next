import assert from 'node:assert/strict';
import test from 'node:test';
import { parseWorldsIsolation, requireDedicatedTenantHost } from '../dist/service/worlds-isolation.js';

const now=Date.parse('2026-09-30T12:00:00.000Z');
const dedicated=(overrides={})=>({class:'dedicated-tenant-vm',tenantId:'tenant-a',hostExpiresAt:'2026-09-30T13:00:00.000Z',egress:{runtime:'denied',build:'dependency-install'},...overrides});

test('isolation contract accepts only the two declared classes with exact fields',()=>{
  assert.equal(parseWorldsIsolation(undefined),undefined);
  assert.deepEqual(parseWorldsIsolation({class:'trusted-product'}),{class:'trusted-product'});
  assert.deepEqual(parseWorldsIsolation(dedicated()),dedicated());
  assert.deepEqual(parseWorldsIsolation(dedicated({egress:{runtime:'denied',build:'denied'}})).egress,{runtime:'denied',build:'denied'});
  for(const invalid of [null,'trusted-product',[],{},{class:'hostile-certified'},{class:'trusted-product',tenantId:'tenant-a'},
    dedicated({extra:true}),dedicated({tenantId:'../tenant'}),dedicated({tenantId:''}),dedicated({hostExpiresAt:'2026-09-30T13:00:00Z'}),
    dedicated({hostExpiresAt:'tomorrow'}),dedicated({egress:{runtime:'allowed',build:'denied'}}),dedicated({egress:{runtime:'denied',build:'any'}}),
    dedicated({egress:{runtime:'denied'}}),dedicated({egress:{runtime:'denied',build:'denied',other:'denied'}}),(({egress:_e,...rest})=>rest)(dedicated())])
    assert.throws(()=>parseWorldsIsolation(invalid),/Worlds isolation/);
});

test('a dedicated tenant host admits only its tenant before expiry and within its lifetime',()=>{
  assert.equal(requireDedicatedTenantHost(dedicated(),'tenant-a',now),Date.parse('2026-09-30T13:00:00.000Z'));
  assert.equal(requireDedicatedTenantHost(dedicated(),'tenant-a',now,Date.parse('2026-09-30T13:00:00.000Z')),Date.parse('2026-09-30T13:00:00.000Z'));
  assert.throws(()=>requireDedicatedTenantHost(dedicated(),'tenant-b',now),/pinned to a different tenant/);
  assert.throws(()=>requireDedicatedTenantHost(dedicated({hostExpiresAt:'2026-09-30T12:00:00.000Z'}),'tenant-a',now),/host has expired/);
  assert.throws(()=>requireDedicatedTenantHost(dedicated(),'tenant-a',now,Date.parse('2026-09-30T13:00:00.001Z')),/deadline exceeds the dedicated host expiry/);
  assert.throws(()=>requireDedicatedTenantHost({class:'trusted-product'},'tenant-a',now),/not a dedicated tenant VM/);
  assert.throws(()=>requireDedicatedTenantHost(undefined,'tenant-a',now),/not a dedicated tenant VM/);
});
