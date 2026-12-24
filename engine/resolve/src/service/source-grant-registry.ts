import { assuranceDigest } from '@thewrkr/worlds';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { replaceFile } from "../host-platform.js";
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import type { LocalSpineCapability } from './assurance-spine-server.js';

const exec = promisify(execFile);
const identity = /^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,255}$/u;
const commit = /^[a-f0-9]{40,64}$/u;
export type SourceGrantRequest = LocalSpineCapability & { generation: number };
type Record = { generation: number; status: 'active' | 'revoked'; capability: LocalSpineCapability; grantReceiptDigest: string };
type Snapshot = { version: 1; grants: Record[] };

function key(value: Pick<LocalSpineCapability,'tenantId'|'repositoryId'|'sourceAccessRef'>): string {
  return JSON.stringify([value.tenantId,value.repositoryId,value.sourceAccessRef]);
}
function within(parent:string,child:string):boolean { const path=relative(parent,child);return !path||path!=='..'&&!path.startsWith(`..${sep}`)&&!isAbsolute(path); }
function validIdentity(value:unknown):value is string { return typeof value==='string'&&identity.test(value); }
function validateIdentity(value:unknown): asserts value is Pick<SourceGrantRequest,'tenantId'|'repositoryId'|'sourceAccessRef'|'generation'> {
  if(!value||typeof value!=='object'||Array.isArray(value))throw Error('Source grant identity is invalid.');
  const input=value as Partial<SourceGrantRequest>;
  if(![input.tenantId,input.repositoryId,input.sourceAccessRef].every(validIdentity)||!Number.isSafeInteger(input.generation)||input.generation!<1||input.generation!>1_000_000_000)throw Error('Source grant identity is invalid.');
}
function publicRecord(record:Record) { return {status:record.status,generation:record.generation,tenantId:record.capability.tenantId,repositoryId:record.capability.repositoryId,sourceAccessRef:record.capability.sourceAccessRef,revision:record.capability.revision,grantReceiptDigest:record.grantReceiptDigest}; }

/** Single-writer, operator-owned source authority. A revoked grant stays as a
 * tombstone so an old provisioning generation cannot be replayed after restart. */
export class SourceGrantRegistry {
  readonly #file:string;
  readonly #stateDirectory:string;
  #records=new Map<string,Record>();
  #serial:Promise<unknown>=Promise.resolve();
  private constructor(file:string,stateDirectory:string){this.#file=file;this.#stateDirectory=stateDirectory;}
  static async open(stateDirectory:string):Promise<SourceGrantRegistry>{
    const directory=resolve(stateDirectory,'source-grants');await mkdir(directory,{recursive:true,mode:0o700});
    const registry=new SourceGrantRegistry(resolve(directory,'registry.json'),await realpath(stateDirectory));
    try {
      const raw=await readFile(registry.#file,'utf8');if(Buffer.byteLength(raw)>8*1024*1024)throw Error('Source grant registry exceeds bound.');
      const saved=JSON.parse(raw) as Snapshot;
      if(saved.version!==1||!Array.isArray(saved.grants)||saved.grants.length>10000)throw Error('Source grant registry is invalid.');
      for(const record of saved.grants){validateIdentity({...record.capability,generation:record.generation});if(!['active','revoked'].includes(record.status)||!commit.test(record.capability.revision)||typeof record.grantReceiptDigest!=='string'||!/^sha256:[a-f0-9]{64}$/u.test(record.grantReceiptDigest))throw Error('Source grant registry is invalid.');const id=key(record.capability);if(registry.#records.has(id))throw Error('Duplicate retained source grant.');registry.#records.set(id,record);}
    }catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
    return registry;
  }
  get(input:Pick<LocalSpineCapability,'tenantId'|'repositoryId'|'sourceAccessRef'>):LocalSpineCapability|undefined {const record=this.#records.get(key(input));return record?.status==='active'?structuredClone(record.capability):undefined;}
  current(input:Pick<LocalSpineCapability,'tenantId'|'repositoryId'|'sourceAccessRef'>):{generation:number;status:'active'|'revoked'}|null{const record=this.#records.get(key(input));return record?{generation:record.generation,status:record.status}:null;}
  contains(input:Pick<LocalSpineCapability,'tenantId'|'repositoryId'|'sourceAccessRef'>):boolean{return this.#records.has(key(input));}
  observe(input:Pick<SourceGrantRequest,'tenantId'|'repositoryId'|'sourceAccessRef'|'generation'>){validateIdentity(input);const record=this.#records.get(key(input));if(!record||record.generation!==input.generation)throw Error('Source grant generation is unavailable.');return publicRecord(record);}
  async issue(value:unknown){
    return this.serial(async()=>{
      validateIdentity(value);const input=value as SourceGrantRequest;
      if(Object.keys(input).some(field=>!['generation','tenantId','repositoryId','sourceAccessRef','revision','root','cacheDirectory','revisionPolicy','packageManifestPaths'].includes(field))||typeof input.root!=='string'||!isAbsolute(input.root)||!commit.test(input.revision)||input.revisionPolicy!==undefined&&!['exact','reachable-history'].includes(input.revisionPolicy)||input.cacheDirectory!==undefined&&(typeof input.cacheDirectory!=='string'||!isAbsolute(input.cacheDirectory))||input.packageManifestPaths!==undefined&&(!Array.isArray(input.packageManifestPaths)||input.packageManifestPaths.some(path=>typeof path!=='string'||path.includes('..')||isAbsolute(path))))throw Error('Source grant payload is invalid.');
      const prior=this.#records.get(key(input));
      const {generation,...capability}=input;
      if(prior&&generation===prior.generation){if(prior.status==='active'&&assuranceDigest(capability)===assuranceDigest(prior.capability))return publicRecord(prior);throw Error('Source grant generation conflicts with retained authority.');}
      if(prior&&generation<prior.generation)throw Error('Stale source grant generation.');
      const root=await realpath(capability.root),metadata=await stat(root);if(!metadata.isDirectory())throw Error('Source grant root is not a directory.');
      if(within(this.#stateDirectory,root)||within(root,this.#stateDirectory))throw Error('Source grant checkout overlaps Resolve state.');
      if(capability.cacheDirectory){await mkdir(capability.cacheDirectory,{recursive:true,mode:0o700});const cache=await realpath(capability.cacheDirectory);if(within(root,cache)||within(cache,root))throw Error('Source grant cache overlaps checkout.');}
      const {stdout}=await exec('git',['-C',root,'rev-parse','HEAD'],{timeout:15000});if(stdout.trim()!==capability.revision)throw Error('Source grant checkout differs from pinned revision.');
      const {stdout:dirty}=await exec('git',['-C',root,'status','--porcelain','--untracked-files=normal'],{timeout:15000,maxBuffer:1024*1024});if(dirty.trim())throw Error('Source grant checkout has uncommitted or untracked files.');
      const retained:Record={generation,status:'active',capability:{...capability,root},grantReceiptDigest:assuranceDigest({version:1,generation,capability:{...capability,root}})};
      const previous=this.#records;this.#records=new Map(previous);this.#records.set(key(input),retained);
      try{await this.persist();}catch(error){this.#records=previous;throw error;}
      return publicRecord(retained);
    });
  }
  async revoke(value:unknown){
    return this.serial(async()=>{
      validateIdentity(value);if(Object.keys(value as object).some(field=>!['generation','tenantId','repositoryId','sourceAccessRef'].includes(field)))throw Error('Source grant revocation payload is invalid.');
      const input=value as Pick<SourceGrantRequest,'tenantId'|'repositoryId'|'sourceAccessRef'|'generation'>;
      const prior=this.#records.get(key(input));if(!prior||prior.generation!==input.generation)throw Error('Source grant generation is unavailable.');if(prior.status==='revoked')return publicRecord(prior);
      const previous=this.#records;this.#records=new Map(previous);const next:Record={...prior,status:'revoked'};this.#records.set(key(input),next);
      try{await this.persist();}catch(error){this.#records=previous;throw error;}
      return publicRecord(next);
    });
  }
  private async serial<T>(action:()=>Promise<T>):Promise<T>{const next=this.#serial.catch(()=>{}).then(action);this.#serial=next;return next;}
  private async persist(){const temporary=resolve(dirname(this.#file),`registry.${randomUUID()}.tmp`);await writeFile(temporary,JSON.stringify({version:1,grants:[...this.#records.values()]}),{flag:'wx',mode:0o600});await replaceFile(temporary,this.#file);}
}
