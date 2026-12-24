import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {test} from 'node:test';
import {randomUUID} from 'node:crypto';
import {GUEST_SQLITE_OBSERVER_SCRIPT,parseGuestSqliteSnapshot} from '../dist/runtime/guest-sqlite-observer.js';

const enabled=process.env.RESOLVE_DOCKER_SQLITE_TEST==='1';
const target=`import sqlite3,sys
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
function docker(args){
  const run=spawnSync('docker',args,{encoding:'utf8',timeout:60000,maxBuffer:1024*1024});
  assert.equal(run.status,0,`docker ${args[0]}: ${run.stderr}`);
  return run.stdout.trim();
}

test('root-owned observer reads the exact jailed guest path around descriptor execution',{skip:!enabled},()=>{
  const results=[];
  for(const candidate of ['safe','active']){
    const name=`resolve-sqlite-control-${randomUUID().slice(0,12)}`;
    const id=docker(['run','--detach','--name',name,'--read-only','--network','none','--tmpfs','/tmp:rw,noexec,nosuid,nodev','python:3.13-slim','python3','-c','import time; time.sleep(90)']);
    try{
      assert.match(id,/^[a-f0-9]{64}$/);
      assert.equal(docker(['inspect','--format','{{.Id}}',name]),id);
      const mounts=JSON.parse(docker(['inspect','--format','{{json .HostConfig.Tmpfs}}',id]));
      assert.deepEqual(new Set(mounts['/tmp'].split(',')),new Set(['rw','noexec','nosuid','nodev']));
      const before=parseGuestSqliteSnapshot(docker(['exec','--user','root',id,'python3','-I','-S','-c',GUEST_SQLITE_OBSERVER_SCRIPT,'/tmp/state.db']));
      const stdout=docker(['exec','--user','10001:10001',id,'python3','-I','-S','-c',target,'/tmp/state.db',candidate]);
      const after=parseGuestSqliteSnapshot(docker(['exec','--user','root',id,'python3','-I','-S','-c',GUEST_SQLITE_OBSERVER_SCRIPT,'/tmp/state.db']));
      assert.equal(before.status,'absent');
      assert.equal(after.status,'present');
      results.push({stdout,after});
    }finally{docker(['rm','--force',id]);}
  }
  assert.equal(results[0].stdout,results[1].stdout);
  assert.equal(results[0].after.rowCount,0);
  assert.equal(results[1].after.rowCount,1);
  assert.notEqual(results[0].after.contentSha256,results[1].after.contentSha256);
});
