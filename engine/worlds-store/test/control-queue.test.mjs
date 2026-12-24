import test from 'node:test';
import assert from 'node:assert/strict';
import { ControlQueue } from '../src/core/control-queue.mjs';

test('bounded admission preserves ordering, prioritizes coalesced maintenance and drains after failure', async () => {
  const queue = new ControlQueue({maxPending:2}), seen=[];
  let unblock;
  const first=queue.run(async()=>{seen.push('active');await new Promise(r=>{unblock=r;});throw new Error('injected');});
  const rejected=assert.rejects(first,/injected/);
  const second=queue.run(()=>seen.push('second')),third=queue.run(()=>seen.push('third'));
  await assert.rejects(queue.run(()=>seen.push('overflow')),e=>e.code==='BUSY');
  const maintenance=queue.maintain(()=>seen.push('maintenance'));
  for(let i=0;i<1000;i++)assert.equal(queue.maintain(()=>seen.push('duplicate')),maintenance);
  assert.deepEqual(queue.status(),{active:true,pending:2,maxPending:2,maintenancePending:true});
  unblock();await Promise.all([rejected,second,third,maintenance,queue.idle()]);
  assert.deepEqual(seen,['active','maintenance','second','third']);
  await assert.rejects(queue.maintain(()=>{throw new Error('maintenance failure');}),/maintenance failure/);
  await queue.run(()=>seen.push('survivor'));await queue.idle();
  assert.equal(queue.status().active,false);assert.equal(queue.status().pending,0);
});
