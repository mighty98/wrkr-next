import {privateMode,ownedByCurrentUser} from '@thewrkr/worlds-core/core/host-platform';
import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomBytes,timingSafeEqual} from 'node:crypto';
import {atomicWrite} from '@thewrkr/worlds-store/core/persistence';

const id=/^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,255}$/u;
const digest=/^sha256:[a-f0-9]{64}$/u;
const revision=/^[a-f0-9]{40,64}$/u;
const hash=value=>`sha256:${createHash('sha256').update(value).digest('hex')}`;
const equal=(left,right)=>Buffer.byteLength(left)===Buffer.byteLength(right)&&timingSafeEqual(Buffer.from(left),Buffer.from(right));
const manifestDigest=manifest=>hash(JSON.stringify(Object.keys(manifest).sort().map(key=>[key,manifest[key]])));

/** A scoped bearer grants transfer of exactly one operator-authorized Git bundle. */
export class SourceBundlePermits {
  #directory;#maxBundleBytes;
  constructor(directory,{maxBundleBytes=4*1024**3}={}){
    if(typeof directory!=='string'||!path.isAbsolute(directory))throw Error('Source permit directory must be absolute');
    if(!Number.isSafeInteger(maxBundleBytes)||maxBundleBytes<8*1024**2||maxBundleBytes>64*1024**3)throw Error('Source permit cumulative quota is invalid');
    fs.mkdirSync(directory,{recursive:true,mode:0o700});
    const stat=fs.lstatSync(directory);
    if(!stat.isDirectory()||stat.isSymbolicLink()||!privateMode(stat)||!ownedByCurrentUser(stat))throw Error('Source permit directory must be private');
    this.#directory=directory;
    this.#maxBundleBytes=maxBundleBytes;
  }
  validate(manifest){
    if(!manifest||typeof manifest!=='object'||Array.isArray(manifest)||Object.keys(manifest).sort().join(',')!=='bundleBytes,bundleSha256,chunkBytes,chunkSha256,grantGeneration,kind,repositoryId,revision,sourceAccessRef,tenantId,version'||manifest.kind!=='WorldsSourceBundleAdmission'||manifest.version!==1||![manifest.tenantId,manifest.repositoryId,manifest.sourceAccessRef].every(value=>typeof value==='string'&&id.test(value))||!revision.test(manifest.revision??'')||!Number.isSafeInteger(manifest.grantGeneration)||manifest.grantGeneration<1||!digest.test(manifest.bundleSha256??'')||!Number.isSafeInteger(manifest.bundleBytes)||manifest.bundleBytes<1||manifest.bundleBytes>this.#maxBundleBytes||!Array.isArray(manifest.chunkBytes)||!Array.isArray(manifest.chunkSha256)||manifest.chunkBytes.length<1||manifest.chunkBytes.length>8192||manifest.chunkBytes.length!==manifest.chunkSha256.length||manifest.chunkBytes.some(n=>!Number.isSafeInteger(n)||n<1||n>8*1024**2)||manifest.chunkSha256.some(value=>!digest.test(value))||manifest.chunkBytes.reduce((sum,n)=>sum+n,0)!==manifest.bundleBytes)throw Error('Source bundle permit manifest is invalid or exceeds quota');
    return manifest;
  }
  #file(token){return path.join(this.#directory,`${createHash('sha256').update(token).digest('hex')}.json`)}
  #pruneExpired(){
    let active=0;
    for(const name of fs.readdirSync(this.#directory)){
      if(/^[a-f0-9]{64}\.json\.[a-f0-9-]{36}\.tmp$/u.test(name)){
        const temporary=path.join(this.#directory,name),stat=fs.lstatSync(temporary);
        if(!stat.isFile()||stat.isSymbolicLink()||!privateMode(stat)||stat.size>1024*1024)throw Error('Interrupted source permit record is unsafe');
        fs.unlinkSync(temporary);
        continue;
      }
      if(!/^[a-f0-9]{64}\.json$/u.test(name))throw Error('Source permit directory contains an unexpected entry');
      const file=path.join(this.#directory,name),stat=fs.lstatSync(file);
      if(!stat.isFile()||stat.isSymbolicLink()||!privateMode(stat)||stat.size>1024*1024)throw Error('Source permit record is unsafe');
      const record=JSON.parse(fs.readFileSync(file,'utf8'));
      if(record.version!==1||typeof record.expiresAt!=='string'||!Number.isFinite(Date.parse(record.expiresAt)))throw Error('Source permit record is invalid');
      if(Date.parse(record.expiresAt)<=Date.now())fs.unlinkSync(file);else active++;
    }
    if(active>=4096)throw Error('Source bundle permit capacity exhausted');
  }
  issue(manifest){
    this.validate(manifest);
    this.#pruneExpired();
    const token=randomBytes(32).toString('hex'),expiresAt=new Date(Date.now()+60*60*1000).toISOString();
    const record={version:1,manifestDigest:manifestDigest(manifest),manifest,expiresAt,maxBytes:manifest.bundleBytes};
    atomicWrite(this.#file(token),record,{maxBytes:1024*1024});
    return {permit:token,expiresAt,manifestDigest:record.manifestDigest,maxBytes:record.maxBytes};
  }
  authorize(token,manifest){
    if(typeof token!=='string'||!/^[a-f0-9]{64}$/u.test(token))throw Error('Source bundle permit is invalid');
    this.validate(manifest);
    const file=this.#file(token),stat=fs.lstatSync(file);
    if(!stat.isFile()||stat.isSymbolicLink()||!privateMode(stat)||stat.size>1024*1024)throw Error('Source bundle permit record is unsafe');
    const record=JSON.parse(fs.readFileSync(file,'utf8'));
    if(record.version!==1||!equal(record.manifestDigest,manifestDigest(manifest))||record.maxBytes!==manifest.bundleBytes||typeof record.expiresAt!=='string'||!Number.isFinite(Date.parse(record.expiresAt))||Date.parse(record.expiresAt)<=Date.now())throw Error('Source bundle permit differs or expired');
    return record;
  }
  admitTransfer(token,manifest,action,index,bytes){
    const record=this.authorize(token,manifest);
    if(!['begin','chunk','activate'].includes(action))throw Error('Source bundle transfer action is invalid');
    if(action==='chunk'){
      if(!Number.isSafeInteger(index)||index<0||index>=manifest.chunkBytes.length||!Buffer.isBuffer(bytes)||bytes.length!==manifest.chunkBytes[index]||hash(bytes)!==manifest.chunkSha256[index])throw Error('Source bundle chunk differs from its content address');
    }
    const key=action==='chunk'?`chunk:${index}`:action;
    const attempts=record.attempts??{},used=attempts[key]??0;
    if(!Number.isSafeInteger(used)||used<0||used>8||used>=(action==='chunk'?4:8))throw Error('Source bundle transfer retry allowance exhausted');
    attempts[key]=used+1;
    atomicWrite(this.#file(token),{...record,attempts},{maxBytes:1024*1024});
    return record;
  }
}
