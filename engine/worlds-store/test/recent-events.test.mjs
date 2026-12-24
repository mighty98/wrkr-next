import {fileURLToPath} from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {WorldRuntime} from '@thewrkr/worlds-core/core/runtime';
import {boundRecentEvents,recentEventBytes} from '../src/core/recent-events.mjs';
const WIN_SKIP = process.platform === 'win32' ? 'needs POSIX symlinks, file modes or process groups (Linux or macOS); skipped on Windows' : false;

test('event byte accounting matches actual root JSON indentation and retains the maximal fitting suffix',()=>{
 const events=Array.from({length:30},(_,sequence)=>({sequence,text:'é🙂'.repeat(30)}));
 const serialized=JSON.stringify({events},null,2),value=serialized.slice(serialized.indexOf('['),serialized.lastIndexOf(']')+1);
 assert.equal(recentEventBytes(events),Buffer.byteLength(value));
 const bound=boundRecentEvents(events,{maxBytes:4096});assert.ok(bound.evicted>0);assert.ok(bound.bytes<=4096);assert.ok(recentEventBytes(events.slice(bound.evicted-1))>4096);assert.deepEqual(bound.events,events.slice(bound.evicted));
 assert.equal(boundRecentEvents(events,{maxBytes:100000,maxCount:2}).events.length,2);
});
test('runtime recent event budget persists, expires old cursors and marks omitted large diagnostics', { skip: WIN_SKIP }, t=>{
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'pw-event-budget-'));t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
 const runtime=new WorldRuntime({directory,backend:{},maxRetainedEventBytes:4096});
 for(let i=0;i<30;i++)runtime.emit('diagnostic','owned',{text:'é🙂'.repeat(50)});
 assert.ok(runtime.recordStorageStatus().eventBytes<=4096);assert.throws(()=>runtime.eventLog(1),/cursor expired/);
 const event=runtime.emit('diagnostic','owned',{text:'x'.repeat(10000)});assert.equal(event.detailsOmitted,true);assert.match(event.detailsDigest,/^sha256:/);assert.equal(event.text,undefined);
 const reopened=new WorldRuntime({directory,backend:{}});assert.equal(reopened.recordStorageStatus().maxRetainedEventBytes,4096);assert.deepEqual(reopened.eventLog(),runtime.eventLog());
 assert.throws(()=>new WorldRuntime({directory,backend:{},maxRetainedEventBytes:8192}),/differs/);
 const before=runtime.eventLog();
 const mock=t.mock.method(fs,'renameSync',()=>{throw new Error('injected publication failure');});
 assert.throws(()=>runtime.emit('diagnostic','owned'),/publication failure/);mock.mock.restore();assert.deepEqual(runtime.eventLog(),before);
 assert.deepEqual(new WorldRuntime({directory,backend:{}}).eventLog(),before);
 const sync=fs.fsyncSync;const syncMock=t.mock.method(fs,'fsyncSync',fd=>{if(fs.fstatSync(fd).isDirectory())throw new Error('injected directory sync failure');return sync(fd);});
 assert.throws(()=>runtime.emit('diagnostic','owned'),/directory sync failure/);syncMock.mock.restore();
 assert.equal(runtime.eventLog().lastSequence,before.lastSequence+1);assert.deepEqual(new WorldRuntime({directory,backend:{}}).eventLog(),runtime.eventLog());
});

test('authenticated daemon and public record status CLI expose persisted event byte budget', { skip: WIN_SKIP }, async t=>{
 const {startDaemon}=await import('@thewrkr/worlds-core/core/daemon');const {execFile}=await import('node:child_process');const {promisify}=await import('node:util');
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'pw-event-daemon-'));let daemon;
 t.after(async()=>{try{await daemon?.close();}finally{fs.rmSync(directory,{recursive:true,force:true});}});
 const backend={available:async()=>({}),capabilities:()=>({isolationClasses:['trusted-product'],features:[]})};
 daemon=await startDaemon({directory,backend,maxRetainedEventBytes:4096});
 assert.equal((await fetch(daemon.info.url+'/v1/record-storage')).status,401);
 for(let i=0;i<30;i++)daemon.runtime.emit('diagnostic','owned',{text:'x'.repeat(400)});
 const cli=async()=>JSON.parse((await promisify(execFile)(process.execPath,[fileURLToPath(new URL('../../../apps/cli/src/cli.mjs',import.meta.url)),'record-storage-status','--state',directory])).stdout);
 const status=await cli();assert.equal(status.maxRetainedEventBytes,4096);assert.ok(status.eventBytes<=4096);assert.ok(status.events<30);
 await daemon.close();daemon=undefined;daemon=await startDaemon({directory,backend});assert.equal((await cli()).maxRetainedEventBytes,4096);
});
