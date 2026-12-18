import test from 'node:test';
import assert from 'node:assert/strict';
import {distribution,dockerBytes,parseDockerStats,ResourceObserver} from '../src/telemetry/resource-observation.mjs';
test('measurement distributions retain sample count and unavailable empty values',()=>{
  assert.deepEqual(distribution([]),{count:0,min:null,max:null,p50:null,p95:null,mean:null});
  assert.deepEqual(distribution([3,1,2]),{count:3,min:1,max:3,p50:2,p95:3,mean:2});
  assert.throws(()=>distribution([NaN]));assert.equal(dockerBytes('1.5MiB'),1572864);assert.equal(dockerBytes('2MB'),2000000);
  for(const invalid of ['N/A','--','0','-1B','InfinityGiB'])assert.throws(()=>dockerBytes(invalid));
  assert.equal(parseDockerStats({MemUsage:'1MiB / 64MiB',BlockIO:'0B / 1kB',NetIO:'2kB / 3kB',CPUPerc:'150.2%',PIDs:'3'}).cpuPercent,150.2);
});
test('observer never invokes unscoped stats and refuses another engine',async()=>{
  let calls=0;const backend={identity:async()=>({id:'engine'}),inventory:async()=>({containers:[],networks:[],volumes:[]}),run:async()=>{calls++;}};
  const sample=await new ResourceObserver({backend,engineId:'engine'}).sample('w-empty');assert.equal(sample.complete,true);assert.deepEqual(sample.containers,[]);assert.equal(calls,0);
  await assert.rejects(new ResourceObserver({backend,engineId:'other'}).sample('w-empty'),/engine mismatch/);
});
test('unavailable statistics and changing containers stay explicit gaps, never zero measurements',async()=>{
  let inspections=0;const backend={identity:async()=>({id:'engine'}),inventory:async()=>({containers:['abc']}),inspect:async()=>({Id:'abc',Name:'/cell',Config:{Labels:{'dev.worlds.world':'w-test'}},HostConfig:{},State:{Running:true,StartedAt:++inspections===1?'one':'two'},RestartCount:0}),run:async()=>JSON.stringify({ID:'abc',MemUsage:'1MiB / 64MiB',BlockIO:'0B / 0B',NetIO:'0B / 0B',CPUPerc:'0%',PIDs:'1'})};
  const result=await new ResourceObserver({backend,engineId:'engine'}).sample('w-test');assert.equal(result.complete,false);assert.equal(result.containers.length,0);assert.equal(result.gaps.length,1);
});
test('one statistics request covers exact owned identities; duplicate or missing rows invalidate the sample',async()=>{
  const calls=[];let bad=false;
  const backend={identity:async()=>({id:'engine'}),inventory:async()=>({containers:['one','two']}),inspect:async id=>({Id:id,Name:id,Config:{Labels:{'dev.worlds.world':'w-test'}},HostConfig:{Memory:67108864},State:{Running:true,StartedAt:'same',OOMKilled:false},RestartCount:0}),run:async args=>{calls.push(args);return (bad?['one','one']:['two','one']).map(ID=>JSON.stringify({ID,MemUsage:'1MiB / 64MiB',BlockIO:'0B / 0B',NetIO:'0B / 0B',CPUPerc:'0%',PIDs:'1'})).join('\n');}};
  const observer=new ResourceObserver({backend,engineId:'engine'}),result=await observer.sample('w-test');
  assert.equal(result.complete,true);assert.equal(result.containers.length,2);assert.equal(calls.length,1);assert.deepEqual(calls[0].slice(-2),['one','two']);
  bad=true;const failed=await observer.sample('w-test');assert.equal(failed.complete,false);assert.equal(failed.containers.length,0);
});
