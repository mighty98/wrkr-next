import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {atomicWrite,readJson} from '../src/core/persistence.mjs';
const WIN_SKIP = process.platform === 'win32' ? 'needs POSIX symlinks, file modes or process groups (Linux or macOS); skipped on Windows' : false;

test('failed serialization preserves durable record and creates no temporary files',t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'pw-atomic-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const file=path.join(root,'state.json');atomicWrite(file,{generation:1});
 const cycle={};cycle.self=cycle;
 for(const value of [cycle,{value:1n},undefined])assert.throws(()=>atomicWrite(file,value));
 assert.deepEqual(readJson(file),{generation:1});assert.deepEqual(fs.readdirSync(root),['state.json']);
 const absent=path.join(root,'absent','state.json');assert.throws(()=>atomicWrite(absent,cycle));assert.equal(fs.existsSync(path.dirname(absent)),false);
});

test('failed rename removes only owned temporary record and leaves destination contents intact', { skip: WIN_SKIP }, t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'pw-atomic-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const destination=path.join(root,'occupied');fs.mkdirSync(destination);fs.writeFileSync(path.join(destination,'retained'),'original');
 for(let i=0;i<10;i++)assert.throws(()=>atomicWrite(destination,{payload:'x'.repeat(65536)}));
 assert.deepEqual(fs.readdirSync(root),['occupied']);assert.equal(fs.readFileSync(path.join(destination,'retained'),'utf8'),'original');
 const file=path.join(root,'state.json');atomicWrite(file,{generation:1});atomicWrite(file,{generation:2});assert.deepEqual(readJson(file),{generation:2});assert.equal(fs.statSync(file).mode&0o777,0o600);
});

test('partial write failure removes the owned partial and preserves the earlier record',t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'pw-atomic-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const file=path.join(root,'state.json');atomicWrite(file,{generation:1});
 const write=fs.writeFileSync;
 const mock=t.mock.method(fs,'writeFileSync',(fd,data,...options)=>{
  if(typeof fd==='number'){write(fd,String(data).slice(0,5),...options);throw Object.assign(new Error('Injected disk full after partial write'),{code:'ENOSPC'});}
  return write(fd,data,...options);
 });
 assert.throws(()=>atomicWrite(file,{generation:2}),error=>error.code==='ENOSPC');mock.mock.restore();
 assert.deepEqual(readJson(file),{generation:1});assert.deepEqual(fs.readdirSync(root),['state.json']);
});

test('failed publication preserves a substituted temporary path and reports uncertain cleanup',t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'pw-atomic-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const file=path.join(root,'state.json');atomicWrite(file,{generation:1});
 const rename=fs.renameSync;let replaced;
 const mock=t.mock.method(fs,'renameSync',(source,destination)=>{
  replaced=source;rename(source,source+'.owned');fs.writeFileSync(source,'replacement');
  throw Object.assign(new Error('Injected publication failure'),{code:'EIO'});
 });
 assert.throws(()=>atomicWrite(file,{generation:2}),error=>error.code==='EIO'&&/identity changed/.test(error.cleanupError));mock.mock.restore();
 assert.equal(fs.readFileSync(replaced,'utf8'),'replacement');assert.deepEqual(readJson(file),{generation:1});
});

test('directory sync failure after publication reports failure without reverting the new record', { skip: WIN_SKIP }, t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'pw-atomic-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const file=path.join(root,'state.json');atomicWrite(file,{generation:1});
 const sync=fs.fsyncSync;
 const mock=t.mock.method(fs,'fsyncSync',fd=>{
  if(fs.fstatSync(fd).isDirectory())throw Object.assign(new Error('Injected directory sync failure'),{code:'EIO'});
  return sync(fd);
 });
 assert.throws(()=>atomicWrite(file,{generation:2}),error=>error.code==='EIO');mock.mock.restore();
 assert.deepEqual(readJson(file),{generation:2});assert.deepEqual(fs.readdirSync(root),['state.json']);
});

test('exact UTF-8 byte admission refuses before filesystem mutation and preserves prior bytes',t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'pw-atomic-budget-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const value={text:'é🙂\n"'},bytes=Buffer.byteLength(JSON.stringify(value,null,2),'utf8');
 const file=path.join(root,'new','state.json');
 assert.throws(()=>atomicWrite(file,value,{maxBytes:bytes-1}),error=>error.code==='RECORD_BYTES_FULL'&&error.details.bytes===bytes);
 assert.deepEqual(fs.readdirSync(root),[]);
 atomicWrite(file,value,{maxBytes:bytes});assert.equal(fs.statSync(file).size,bytes);
 const original=fs.readFileSync(file);
 for(let i=0;i<20;i++)assert.throws(()=>atomicWrite(file,{text:'x'.repeat(1000)},{maxBytes:bytes}),error=>error.code==='RECORD_BYTES_FULL');
 assert.deepEqual(fs.readFileSync(file),original);assert.deepEqual(fs.readdirSync(path.dirname(file)),['state.json']);
 for(const maxBytes of [-1,1.5,NaN,Infinity,'100',Number.MAX_SAFE_INTEGER+1])assert.throws(()=>atomicWrite(file,value,{maxBytes}),/Invalid atomic record byte ceiling/);
 assert.throws(()=>atomicWrite(file,null,{maxBytes:0}),error=>error.code==='RECORD_BYTES_FULL');
});
