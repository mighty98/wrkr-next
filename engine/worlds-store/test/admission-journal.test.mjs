import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {AdmissionJournal} from '../src/core/admission-journal.mjs';
function file(t){const directory=fs.mkdtempSync(path.join(os.tmpdir(),'pw-journal-budget-'));t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));return path.join(directory,'events.jsonl');}
test('quota refusal preserves ordinary journal chain and persisted policy survives reopen',t=>{
 const p=file(t),j=new AdmissionJournal(p,{maxBytes:4096});j.append('open',{id:'one'});const before=fs.readFileSync(p),head=j.head;
 assert.throws(()=>j.append('large',{data:'x'.repeat(4096)}),e=>e.code==='JOURNAL_STORAGE_FULL');assert.equal(j.head,head);assert.deepEqual(fs.readFileSync(p),before);j.close();
 const reopened=new AdmissionJournal(p);assert.equal(reopened.status().maxBytes,4096);assert.equal(reopened.entries.length,1);reopened.close();assert.throws(()=>new AdmissionJournal(p,{maxBytes:8192}),/differs/);
});
test('reserved exhaustion marker is durable and excludes subsequent proof writes after reopen',t=>{
 const p=file(t),j=new AdmissionJournal(p,{maxBytes:4096,exhaustOnFull:true});j.append('proof',{claim:'one'});assert.throws(()=>j.append('edge',{data:'x'.repeat(4096)}),e=>e.code==='JOURNAL_STORAGE_FULL');assert.equal(j.exhausted,true);assert.ok(fs.statSync(p).size<=4096);j.close();
 const reopened=new AdmissionJournal(p);assert.equal(reopened.exhausted,true);assert.equal(reopened.entries.length,1);assert.throws(()=>reopened.append('proof',{}),e=>e.code==='JOURNAL_INCOMPLETE');reopened.close();
});
test('actual writer exit after quota exhaustion preserves the terminal marker for a fresh process',t=>{
 const p=file(t),module=new URL('../src/core/admission-journal.mjs',import.meta.url).href;
 const code=`import {AdmissionJournal} from ${JSON.stringify(module)};const j=new AdmissionJournal(${JSON.stringify(p)},{maxBytes:4096,exhaustOnFull:true});j.append('proof',{id:'one'});try{j.append('edge',{data:'x'.repeat(4096)});}catch(e){if(e.code!=='JOURNAL_STORAGE_FULL')throw e;}process.exit(0);`;
 assert.equal(spawnSync(process.execPath,['--input-type=module','-e',code]).status,0);const reopened=new AdmissionJournal(p);assert.equal(reopened.exhausted,true);reopened.close();
});
