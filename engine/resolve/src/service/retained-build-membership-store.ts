import {DatabaseSync} from 'node:sqlite';
import {mkdir,open,opendir,unlink} from 'node:fs/promises';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {assuranceDigest,canonicalAssuranceJson} from '@thewrkr/worlds';
import type {AdapterEvidenceReference} from '@thewrkr/worlds/adapter-evidence';
import {AssuranceEvidenceStore,type RetainedEvidenceObject} from './assurance-evidence-store.js';
import {syncDirectory,replaceFile} from '../host-platform.js';
export type BuildMembershipScope={tenantId:string;repositoryId:string;revision:string};
type Node={source:{repositoryId:string;revision:string};adapterRetention:{adapterId:string;scope:{tenantId:string;repositoryId:string;sourceAccessRef:string}};adapterEvidenceDigest:string;adapterEvidenceStored:true;adapterEvidenceTransport?:{kind:'chunked-json-v1';manifestDigest:string};status:string};
export interface BuildMembershipDescriptor {nodeReceiptDigest:string;adapterId:string;scope:{tenantId:string;repositoryId:string;sourceAccessRef:string};adapterReference:AdapterEvidenceReference}
export interface BuildMembershipReadContext extends BuildMembershipScope {sourceAccessRef:string;tree:string;source:(path:string,maxBytes:number)=>Promise<Buffer>;signal:AbortSignal;read:(digest:string,signal:AbortSignal)=>Promise<unknown>}
export interface BuildMembershipCodec<T> {
 readonly adapterId?:string;
 describe(value:unknown):{revision:string;modelDigest:string}|null;
 read(descriptor:BuildMembershipDescriptor,context:BuildMembershipReadContext):Promise<T>;
 modelDigest(value:T):string;
}
/** Shared scoped locator storage; codecs independently admit each build model. */
export class RetainedBuildMembershipStore<T> {
 constructor(readonly directory:string,readonly evidence:AssuranceEvidenceStore,readonly codec:BuildMembershipCodec<T>){}
 private bucket(scope:BuildMembershipScope){return join(this.directory,assuranceDigest(scope).slice(7));}
 async has(scope:BuildMembershipScope):Promise<boolean>{let directory;try{directory=await opendir(this.bucket(scope));}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return false;throw error;}for await(const entry of directory)if(entry.isFile()&&entry.name.endsWith('.json'))return true;return false;}
 async put(scope:BuildMembershipScope,value:unknown,evidenceDigest:string,baseline?:{nodeReceiptDigest:string;nodeReceipt:unknown;objects:RetainedEvidenceObject[]}):Promise<void>{
  const model=this.codec.describe(value);if(!model)return;
  const node=baseline?.nodeReceipt as Node|undefined;
  if(!baseline||!node||assuranceDigest(value)!==evidenceDigest||assuranceDigest(node)!==baseline.nodeReceiptDigest||node.status!=='passed'||node.adapterRetention.adapterId!==(this.codec.adapterId??'repository-runtime')||node.source.repositoryId!==scope.repositoryId||node.source.revision!==scope.revision||model.revision!==scope.revision||node.adapterEvidenceDigest!==evidenceDigest||node.adapterEvidenceStored!==true||node.adapterRetention.scope.tenantId!==scope.tenantId||node.adapterRetention.scope.repositoryId!==scope.repositoryId)throw Error('Build membership retention scope differs.');
  const nodeReference=await this.evidence.retain(node,baseline.nodeReceiptDigest,1024*1024);
  const descriptor={nodeReceiptDigest:baseline.nodeReceiptDigest,adapterId:node.adapterRetention.adapterId,scope:node.adapterRetention.scope,adapterReference:{adapterEvidenceDigest:evidenceDigest,adapterEvidenceStored:true,...(node.adapterEvidenceTransport?{adapterEvidenceTransport:node.adapterEvidenceTransport}:{})}};
  const locator={version:1,scope,descriptor,objects:[nodeReference,...baseline.objects]},body=canonicalAssuranceJson(locator);if(Buffer.byteLength(body)>1024*1024)throw Error('Build membership locator exceeds bound.');
  const bucket=this.bucket(scope);await mkdir(bucket,{recursive:true,mode:0o700});const path=join(bucket,assuranceDigest({model:model.modelDigest,grant:node.adapterRetention.scope}).slice(7)+'.json'),temporary=path+'.'+randomUUID()+'.tmp';const file=await open(temporary,'wx',0o600);try{await file.writeFile(body);await file.sync();}catch(error){await file.close();await unlink(temporary).catch(()=>{});throw error;}finally{await file.close().catch(()=>{});}try{await replaceFile(temporary,path);}catch(error){await unlink(temporary).catch(()=>{});throw error;}await syncDirectory(bucket);
 }
 async *get(scope:BuildMembershipScope,sourceAccessRef:string,tree:string,source:(path:string,maxBytes:number)=>Promise<Buffer>,signal:AbortSignal,onProgress?:(value:{complete:boolean;scanned:number;nextCursor:string|null})=>void):AsyncGenerator<T>{
  const bucket=this.bucket(scope);
  let directory;try{directory=await opendir(bucket);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT'){onProgress?.({complete:true,scanned:0,nextCursor:null});return;}throw error;}
  let index:DatabaseSync|undefined;
  try{index=new DatabaseSync('');index.exec('PRAGMA cache_size=-512; CREATE TABLE names(name TEXT PRIMARY KEY); BEGIN');const insert=index.prepare('INSERT INTO names VALUES(?)');
  for await(const entry of directory){signal.throwIfAborted();if(!entry.isFile()||!entry.name.endsWith('.json'))continue;if(!/^[a-f0-9]{64}\.json$/u.test(entry.name))throw Error('Invalid Build membership locator name.');insert.run(entry.name);}
  index.exec('COMMIT');let scanned=0,cursor='';for(;;){const page=index.prepare('SELECT name FROM names WHERE name>? ORDER BY name LIMIT 32').all(cursor) as {name:string}[];if(!page.length)break;
  for(const {name} of page){cursor=name;signal.throwIfAborted();const locator=JSON.parse(await boundedRead(join(bucket,name),1024*1024,signal));if(locator.version!==1||canonicalAssuranceJson(locator.scope)!==canonicalAssuranceJson(scope)||!Array.isArray(locator.objects)||locator.objects.length>4096)throw Error('Build membership locator differs.');scanned++;
   const objects=new Map<string,RetainedEvidenceObject>();for(const object of locator.objects){const prior=objects.get(object.digest);if(prior&&canonicalAssuranceJson(prior)!==canonicalAssuranceJson(object))throw Error('Build retained member conflict.');objects.set(object.digest,object);}
   if(locator.descriptor.scope.sourceAccessRef!==sourceAccessRef)continue;
   const membership=await this.codec.read(locator.descriptor,{...scope,sourceAccessRef,tree,source,signal,read:async(digest,active)=>{active.throwIfAborted();const object=objects.get(digest);if(!object)throw Error('Build evidence outside retained node membership.');return this.evidence.read(object,1024*1024);}});
   if(name!==assuranceDigest({model:this.codec.modelDigest(membership),grant:locator.descriptor.scope}).slice(7)+'.json')throw Error('Build locator name does not bind model and source grant.');yield membership;
  }
  }onProgress?.({complete:true,scanned,nextCursor:null});
  }finally{await directory.close().catch(()=>{});index?.close();}
 }
}
async function boundedRead(path:string,maxBytes:number,signal:AbortSignal):Promise<string>{
 const handle=await open(path,'r');try{const before=await handle.stat();if(!before.isFile()||before.size>maxBytes)throw Error('Build metadata exceeds bound.');const bytes=Buffer.alloc(before.size+1);let offset=0;while(offset<bytes.length){signal.throwIfAborted();const part=await handle.read(bytes,offset,bytes.length-offset,offset);if(!part.bytesRead)break;offset+=part.bytesRead;}const after=await handle.stat();if(offset!==before.size||after.size!==before.size||after.mtimeMs!==before.mtimeMs)throw Error('Build metadata changed during read.');return bytes.subarray(0,offset).toString('utf8');}finally{await handle.close();}
}
