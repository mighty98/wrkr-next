import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {canonicalJson} from '@thewrkr/worlds-core/core/kernel';
import {createHash} from 'node:crypto';
import {CallbackDispatcher,compileCallbackContract} from '../src/core/callbacks.mjs';
import {restoreCallbackOwnedVolume,MAX_CALLBACK_CHECKPOINT_BYTES} from '../src/core/callback-checkpoint.mjs';
const WIN_SKIP = process.platform === 'win32' ? 'needs POSIX symlinks, file modes or process groups (Linux or macOS); skipped on Windows' : false;
const hash = value => 'sha256:'+createHash('sha256').update(value).digest('hex');
const file = (directory,id) => path.join(directory,'callbacks-'+createHash('sha256').update(id).digest('hex')+'.json');
const plan = destination => compileCallbackContract({apiVersion:'worlds.dev/v1alpha1',kind:'CallbackContract',metadata:{name:'restore'},destination,retry:{maxAttempts:3,delaysMs:[100]},maxEvents:10,maxBodyBytes:1000},{allowedOrigins:[new URL(destination).origin]});
const directories=[];after(()=>{for(const directory of directories)fs.rmSync(directory,{recursive:true,force:true});});
function fixture(t) { const directory=fs.mkdtempSync(path.join(os.tmpdir(),'pw-callback-restore-'));directories.push(directory);return directory; }
const input = id => ({id,body:'{ "id": "'+id+'", "unicode": "λ" }\n',caseId:'case',claimIds:['claim']});

test('actual HTTP callback fork preserves pending/retry/delivered state, scopes fresh receipts, and isolates mutation',async t=>{
 const root=fixture(t),sourceDir=path.join(root,'source'),copyDir=path.join(root,'copy');
 let scope='source',status=503,now=1000;
 const received=[],effects=new Set();let duplicateAcceptances=0;
 const receiver=http.createServer(async(req,res)=>{let body='';for await(const bytes of req)body+=bytes;received.push({scope,body});if(status===200){const id=JSON.parse(body).id;if(effects.has(id))duplicateAcceptances++;else effects.add(id);}res.writeHead(status);res.end('ack');});
 await new Promise(resolve=>receiver.listen(0,'127.0.0.1',resolve));
 t.after(()=>new Promise(resolve=>receiver.close(resolve)));
 const contract=plan(`http://127.0.0.1:${receiver.address().port}/callback`);
 let source=new CallbackDispatcher({directory:sourceDir,worldId:'source',contract,now:()=>now});
 for(const id of ['pending','retry','done','ambiguous'])source.enqueue(input(id));
 await source.deliver('retry');status=200;await source.deliver('done');
 const ambiguous=source.store.state.events.find(e=>e.id==='ambiguous');ambiguous.status='sending';ambiguous.attempts=1;ambiguous.nextAttemptAt=1500;source.store.save();
 const before=source.inspect();await source.close();fs.cpSync(sourceDir,copyDir,{recursive:true});
 const copiedBytes=fs.readFileSync(file(copyDir,'source'));
 const result=restoreCallbackOwnedVolume({directory:copyDir,fromWorldId:'source',worldId:'fork',contract});
 assert.equal(result.restoredFrom.snapshotDigest,hash(copiedBytes));assert.equal(result.restoredFrom.receiptsDigest,hash(canonicalJson(before.receipts)));
 assert.equal(result.restoredFrom.receiptCount,2);assert(!fs.existsSync(file(copyDir,'source')));
 const fork=new CallbackDispatcher({directory:copyDir,worldId:'fork',contract,now:()=>now});t.after(()=>fork.close());
 source=new CallbackDispatcher({directory:sourceDir,worldId:'source',contract,now:()=>now});t.after(()=>source.close());
 const restored=fork.inspect();assert.deepEqual(restored.receipts,[]);
 assert.deepEqual(restored.events,before.events.map(e=>({...e,status:e.status==='sending'?'uncertain':e.status})));
 assert.equal(fork.enqueue(input('pending')).attempts,0);assert.throws(()=>fork.enqueue({...input('pending'),body:'changed'}),/identity conflict/);
 await assert.rejects(fork.deliver('retry'),/not due/);await assert.rejects(fork.deliver('ambiguous'),/not due/);
 await assert.rejects(fork.deliver('done'),/explicit duplicate/);assert.equal(received.length,2);
 scope='fork';await fork.deliver('pending');now=1100;assert.equal((await fork.deliver('retry')).attempt,2);
 assert.equal((await fork.deliver('done',{duplicate:true})).attempt,2);
 now=1500;assert.equal((await fork.deliver('ambiguous')).attempt,2);
 assert(fork.inspect().receipts.every(r=>r.worldId==='fork'&&r.contractDigest===contract.digest));
 assert.deepEqual(source.inspect().receipts,before.receipts);assert.equal(source.inspect().events.find(e=>e.id==='pending').attempts,0);
 assert.equal(received.filter(r=>r.scope==='fork').length,4);assert.equal(received.filter(r=>r.body===input('done').body).length,2);
 assert(received.every(r=>r.body===input(JSON.parse(r.body).id).body));assert.equal(effects.size,4);assert.equal(duplicateAcceptances,1);
 await fork.close();const saved=fs.readFileSync(file(copyDir,'fork'));
 restoreCallbackOwnedVolume({directory:copyDir,fromWorldId:'source',worldId:'fork',contract});
 assert.deepEqual(fs.readFileSync(file(copyDir,'fork')),saved);
 // The same logical URL is intentional. Scope above is test orchestration, not a wire identity or network-isolation claim.
});

test('checkpoint rejects corrupt payloads, budgets, bindings, receipts, plans and changed destination without removing source',async t=>{
 const root=fixture(t),contract=plan('http://127.0.0.1:12345/callback');
 const dispatcher=new CallbackDispatcher({directory:root,worldId:'source',contract,now:()=>1000,fetchImpl:async()=>new Response('ok')});
 dispatcher.enqueue(input('event'));await dispatcher.deliver('event');await dispatcher.close();
 const original=JSON.parse(fs.readFileSync(file(root,'source')));
 const mutations=[s=>s.events[0].body+='x',s=>s.events[0].attempts=4,s=>s.events[0].nextAttemptAt=-1,s=>s.events[0].status='invented',s=>s.events[0].status='retryable',s=>s.events.push(s.events[0]),s=>s.events[0].claimIds=[],s=>s.receipts[0].worldId='other',s=>s.receipts[0].bodyDigest=hash('other'),s=>s.receipts[0].accepted=false,s=>s.receipts[0].attempt=0,s=>s.receipts[0].responseBytes=contract.maxResponseBytes+1,s=>s.receipts.push(s.receipts[0]),s=>s.secret='should not survive',s=>s.events[0].status='pending',s=>s.contractDigest=hash('different')];
 for(const mutate of mutations){const state=structuredClone(original);mutate(state);fs.writeFileSync(file(root,'source'),JSON.stringify(state));assert.throws(()=>restoreCallbackOwnedVolume({directory:root,fromWorldId:'source',worldId:'fork',contract}),/Invalid callback checkpoint/);assert(fs.existsSync(file(root,'source')));assert(!fs.existsSync(file(root,'fork')));}
 fs.writeFileSync(file(root,'source'),JSON.stringify(original));
 assert.throws(()=>restoreCallbackOwnedVolume({directory:root,fromWorldId:'source',worldId:'source',contract}),/distinct/);
 assert.throws(()=>restoreCallbackOwnedVolume({directory:root,fromWorldId:'source',worldId:'fork',contract:{...contract,maxEvents:100}}),/plan digest/);
 assert.throws(()=>restoreCallbackOwnedVolume({directory:root,fromWorldId:'source',worldId:'fork',contract:plan('http://127.0.0.1:12346/callback')}),/contract mismatch/);
 restoreCallbackOwnedVolume({directory:root,fromWorldId:'source',worldId:'fork',contract});
 fs.writeFileSync(file(root,'source'),JSON.stringify({...original,events:[]}));
 assert.throws(()=>restoreCallbackOwnedVolume({directory:root,fromWorldId:'source',worldId:'fork',contract}),/checkpoint/);
 assert(fs.existsSync(file(root,'source')));
});

test('sending at exhausted budget stays uncertain, due time survives and receipt lineage cannot be reused as proof',async t=>{
 const root=fixture(t),contract=plan('http://127.0.0.1:12345/callback');
 const dispatcher=new CallbackDispatcher({directory:root,worldId:'source',contract,now:()=>1000});dispatcher.enqueue(input('event'));
 Object.assign(dispatcher.store.state.events[0],{status:'sending',attempts:3,nextAttemptAt:9999});dispatcher.store.save();await dispatcher.close();
 restoreCallbackOwnedVolume({directory:root,fromWorldId:'source',worldId:'fork',contract});
 const fork=new CallbackDispatcher({directory:root,worldId:'fork',contract,now:()=>10000});
 try {assert.equal(fork.inspect().events[0].status,'uncertain');assert.equal(fork.inspect().events[0].nextAttemptAt,9999);assert.deepEqual(fork.inspect().receipts,[]);await assert.rejects(fork.deliver('event'),/attempt limit/);}finally{await fork.close();}
 restoreCallbackOwnedVolume({directory:root,fromWorldId:'fork',worldId:'next',contract});
 const next=JSON.parse(fs.readFileSync(file(root,'next')));assert(next.restoredFrom.priorLineageDigest);assert(!JSON.stringify(next.restoredFrom).includes('case'));
});

test('restore holds source until destination can be locked; oversized and symlink state rejected', { skip: WIN_SKIP }, async t=>{
 const root=fixture(t),contract=plan('http://127.0.0.1:12345/callback');
 const source=new CallbackDispatcher({directory:root,worldId:'source',contract});source.enqueue(input('event'));await source.close();
 const original=fs.readFileSync(file(root,'source'));
 restoreCallbackOwnedVolume({directory:root,fromWorldId:'source',worldId:'fork',contract});
 fs.writeFileSync(file(root,'source'),original);
 const fork=new CallbackDispatcher({directory:root,worldId:'fork',contract});
 assert.throws(()=>restoreCallbackOwnedVolume({directory:root,fromWorldId:'source',worldId:'fork',contract}),/already open/);assert(fs.existsSync(file(root,'source')));await fork.close();
 restoreCallbackOwnedVolume({directory:root,fromWorldId:'source',worldId:'fork',contract});assert(!fs.existsSync(file(root,'source')));
 fs.writeFileSync(file(root,'source'),'');fs.truncateSync(file(root,'source'),MAX_CALLBACK_CHECKPOINT_BYTES+1);
 assert.throws(()=>restoreCallbackOwnedVolume({directory:root,fromWorldId:'source',worldId:'other',contract}),/size/);
 fs.unlinkSync(file(root,'source'));fs.symlinkSync(file(root,'fork'),file(root,'source'));
 assert.throws(()=>restoreCallbackOwnedVolume({directory:root,fromWorldId:'source',worldId:'other',contract}),/ELOOP|symbolic/i);
});
