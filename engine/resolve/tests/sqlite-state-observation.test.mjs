import assert from 'node:assert/strict';
import {createHash,createHmac} from 'node:crypto';
import {mkdtempSync,rmSync,chmodSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {test} from 'node:test';
import {captureHostSqliteStateObservation,issueOwnedGuestSqliteStateObservation,verifyHostSqliteStateObservation,readHostSqliteSnapshot} from '../dist/runtime/sqlite-state-observation.js';
import {issueHostCausalProbeIdentity} from '../dist/runtime/host-causal-probe.js';
import {GUEST_SQLITE_OBSERVER_IMPLEMENTATION_SHA256} from '../dist/runtime/guest-sqlite-observer.js';

const sha=value=>createHash('sha256').update(value).digest('hex');
const stable=value=>Array.isArray(value)?value.map(stable):value&&typeof value==='object'?Object.fromEntries(Object.entries(value).filter(([,item])=>item!==undefined).sort(([a],[b])=>a.localeCompare(b)).map(([key,item])=>[key,stable(item)])):value;
const canonical=value=>JSON.stringify(stable(value));
const key=Buffer.alloc(32,7);
const source={revision:sha('synthetic-python-source-v1'),inventorySha256:sha('inventory'),analyzerSetSha256:sha('analyzers')};
const grant={tenantId:'test',repositoryId:'python-control',sourceAccessRef:'pinned',generation:1,revision:source.revision,grantReceiptDigest:`sha256:${sha('grant')}`};
const sourceGrants={observe:identity=>{assert.equal(identity.tenantId,grant.tenantId);return {...grant,status:'active'};}};
const python=`import sqlite3,sys
db=sqlite3.connect(sys.argv[1])
db.execute('create table effects (value text)')
class Client:
    def safe(self): return 'same-output'
    @property
    def active(self):
        db.execute('insert into effects values (?)', ('descriptor-fired',))
        db.commit()
        return lambda: 'same-output'
print(getattr(Client(),sys.argv[2])())
db.close()
`;

// The process is real; this test's signed world is a synthetic fixture for
// receipt binding only. Production callers must use the Linux host collector.
function syntheticWorld(candidate,stdout,write=true){
  const guestPath='/tmp/state.db';
  const observation={collector:{id:'synthetic-host',implementationSha256:sha('collector'),conformanceSha256:sha('conformance')},rawSha256:sha(`raw-${candidate}`),attachedBeforeExec:true,stoppedAfterTreeQuiescence:true,lostEvents:0,unsupportedEvents:[],accesses:[...(write?[{sequence:0,processId:'p1',parentProcessId:null,timestamp:'1.0',kind:'write',object:{namespace:'world',name:guestPath,authority:'ephemeral-namespace',sha256:null},result:'success'}]:[]),{sequence:write?1:0,processId:'p1',parentProcessId:null,timestamp:'1.1',kind:'ipc',object:{namespace:'world',name:'stdout',authority:'supervisor-output',sha256:null},result:'success'},{sequence:write?2:1,processId:'p1',parentProcessId:null,timestamp:'1.2',kind:'state',object:{namespace:'world',name:'virtual-memory:unmap',authority:'kernel-memory',sha256:null},result:'success'}]};
  const unsigned={schemaVersion:1,attemptId:`attempt-${candidate}`,fixtureSha256:sha(candidate),scheduleSha256:sha('schedule'),selection:{observation:'complete',selection:{selected:{id:'synthetic-host'}}},reset:{},execution:{exitCode:0,signal:null,stdout,stderr:'',processIdentity:`process-${candidate}`},accessObservation:observation,boundaryFabric:null,boundaryAdapter:null,causalClosure:null,cleanup:{namespaceId:'synthetic',removed:true,liveResourcesAfter:[],sha256:sha('cleanup')},claims:{universal:false,freshProcess:true,deterministicState:true,egress:'sealed-and-observed',deterministicTime:false,deterministicRandomness:false,deterministicScheduling:false,limitations:[]}};
  return {...unsigned,issuer:'resolve-execution-world@1',issuedAt:'2026-09-28T00:00:00.000Z',hmacSha256:createHmac('sha256',key).update('resolve:execution-world:v1\0').update(canonical(unsigned)).digest('hex')};
}

test('same-output Python descriptor changes host-read SQLite state and remains run-scoped',async()=>{
  const results=[];
  for(const candidate of ['safe','active']){
    const directory=mkdtempSync(join(tmpdir(),'resolve-sqlite-state-'));chmodSync(directory,0o700);
    try{
      const dbPath=join(directory,'state.db');
      let world,probe;
      const receipt=await captureHostSqliteStateObservation({privateDirectory:directory,databaseName:'state.db',guestPath:'/tmp/state.db',sourceCoordinate:source,sourceGrantIdentity:grant,sourceGrants,key,execute:async()=>{
        const run=spawnSync('python3',['-c',python,dbPath,candidate],{encoding:'utf8'});
        assert.equal(run.status,0,run.stderr);
        world=syntheticWorld(candidate,run.stdout);
        probe=issueHostCausalProbeIdentity(world,key,source);
        return {world,probe};
      }});
      assert.match(verifyHostSqliteStateObservation(receipt,world,probe,key,source,sourceGrants),/^[a-f0-9]{64}$/);
      assert.equal(receipt.before.status,'absent');
      assert.equal(receipt.after.status,'present');
      assert.equal(receipt.causalCompleteness,false);
      assert.deepEqual(receipt.openEffectSequences,[1,2]);
      assert.equal(readHostSqliteSnapshot(directory,'state.db').contentSha256,receipt.after.contentSha256);
      assert.throws(()=>verifyHostSqliteStateObservation(receipt,world,probe,key,{...source,revision:sha('different-source')},sourceGrants));
      assert.throws(()=>verifyHostSqliteStateObservation(receipt,world,probe,key,source,{observe:()=>({...grant,status:'revoked'})}));
      const placement={kind:'resolve-owned-linux-guest-sqlite@1',containerName:world.execution.processIdentity,containerId:sha('immutable-container-id'),imageDigest:`sha256:${sha('pinned-image')}`,guestPath:'/tmp/state.db',tmpfsMount:'/tmp',tmpfsOptionsSha256:sha('rw,noexec,nosuid,nodev'),observerImplementationSha256:GUEST_SQLITE_OBSERVER_IMPLEMENTATION_SHA256};
      const owned=issueOwnedGuestSqliteStateObservation({before:{...placement,phase:'before-exec',snapshot:receipt.before},after:{...placement,phase:'after-quiescence',snapshot:receipt.after},world,probe,sourceCoordinate:source,sourceGrantIdentity:grant,sourceGrants,key});
      assert.equal(owned.placement.kind,'owned-linux-guest');
      assert.match(verifyHostSqliteStateObservation(owned,world,probe,key,source,sourceGrants),/^[a-f0-9]{64}$/);
      assert.throws(()=>issueOwnedGuestSqliteStateObservation({before:{...placement,phase:'before-exec',snapshot:receipt.before},after:{...placement,containerId:sha('different-container'),phase:'after-quiescence',snapshot:receipt.after},world,probe,sourceCoordinate:source,sourceGrantIdentity:grant,sourceGrants,key}),/same measured held\/quiescent container/);
      results.push({stdout:world.execution.stdout,rows:receipt.after.rowCount,digest:receipt.after.contentSha256});
    }finally{rmSync(directory,{recursive:true,force:true});}
  }
  assert.equal(results[0].stdout,results[1].stdout);
  assert.equal(results[0].rows,0);
  assert.equal(results[1].rows,1);
  assert.notEqual(results[0].digest,results[1].digest);
});

test('state changes without a host-observed database write cannot be receipted',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'resolve-sqlite-state-'));chmodSync(directory,0o700);
  try{
    await assert.rejects(captureHostSqliteStateObservation({privateDirectory:directory,databaseName:'state.db',guestPath:'/tmp/state.db',sourceCoordinate:source,sourceGrantIdentity:grant,sourceGrants,key,execute:async()=>{
      const run=spawnSync('python3',['-c',python,join(directory,'state.db'),'active'],{encoding:'utf8'});
      assert.equal(run.status,0,run.stderr);
      const world=syntheticWorld('unobserved',run.stdout,false);
      return {world,probe:issueHostCausalProbeIdentity(world,key,source)};
    }}),/without a matching host-observed database write/);
  }finally{rmSync(directory,{recursive:true,force:true});}
});

test('unsupported SQLite schema stays open',()=>{
  const directory=mkdtempSync(join(tmpdir(),'resolve-sqlite-state-'));chmodSync(directory,0o700);
  try{
    const run=spawnSync('python3',['-c',"import sqlite3,sys; db=sqlite3.connect(sys.argv[1]); db.execute('create table base (id integer)'); db.execute('create view derived as select * from base'); db.close()",join(directory,'state.db')],{encoding:'utf8'});
    assert.equal(run.status,0,run.stderr);
    assert.throws(()=>readHostSqliteSnapshot(directory,'state.db'),/ordinary-table domain/);
  }finally{rmSync(directory,{recursive:true,force:true});}
});
