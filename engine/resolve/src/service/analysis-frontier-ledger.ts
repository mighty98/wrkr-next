import {DatabaseSync} from 'node:sqlite';
import {createHash,createHmac,randomUUID,timingSafeEqual} from 'node:crypto';
import {mkdirSync,chmodSync} from 'node:fs';
import {join} from 'node:path';
type Scope={tenantId:string;repositoryId:string;revision:string};
type Head={version:1;scope:Scope;root:string;count:number;sequence:number;pending:number;bootstrapped:boolean};
const canonical=(v:unknown):string=>JSON.stringify(v,(_,x)=>x&&typeof x==='object'&&!Array.isArray(x)?Object.fromEntries(Object.entries(x).sort(([a],[b])=>a<b?-1:a>b?1:0)):x);
const digest=(v:unknown)=>'sha256:'+createHash('sha256').update(canonical(v)).digest('hex');
const pattern=/^sha256:[a-f0-9]{64}$/u;
/** Authenticated invalidation metadata only. This ledger never replaces typed,
 * physical-source or sealed-payload admission performed by an analysis quantum. */
export class AnalysisFrontierLedger {
 readonly #db:DatabaseSync;readonly #key:Uint8Array;readonly #active=new Map<string,string>();
 constructor(directory:string,key:Uint8Array){if(key.byteLength<32)throw Error('Frontier ledger requires signing key.');this.#key=key;mkdirSync(directory,{recursive:true,mode:0o700});this.#db=new DatabaseSync(join(directory,'frontier.sqlite'));chmodSync(join(directory,'frontier.sqlite'),0o600);this.#db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA cache_size=-1024; CREATE TABLE IF NOT EXISTS heads(scope TEXT PRIMARY KEY,payload TEXT NOT NULL,mac TEXT NOT NULL); CREATE TABLE IF NOT EXISTS knowledge(scope TEXT NOT NULL,id TEXT NOT NULL,mac TEXT NOT NULL,PRIMARY KEY(scope,id)); CREATE TABLE IF NOT EXISTS pending(scope TEXT NOT NULL,id TEXT NOT NULL,mac TEXT NOT NULL,PRIMARY KEY(scope,id));');}
 #mac(bytes:string){return createHmac('sha256',this.#key).update(bytes).digest('hex');}
 #verify(bytes:string,mac:unknown){if(typeof mac!=='string'||!/^[a-f0-9]{64}$/u.test(mac)||!timingSafeEqual(Buffer.from(mac),Buffer.from(this.#mac(bytes))))throw Error('Frontier ledger authentication failed.');}
 #scope(scope:Scope):Scope{return {tenantId:scope.tenantId,repositoryId:scope.repositoryId,revision:scope.revision};}
 #head(input:Scope):Head{const scope=this.#scope(input),id=digest(scope),row=this.#db.prepare('SELECT payload,mac FROM heads WHERE scope=?').get(id);if(!row)return {version:1,scope,root:'0'.repeat(64),count:0,sequence:0,pending:0,bootstrapped:false};this.#verify(String(row.payload),row.mac);const head=JSON.parse(String(row.payload)) as Head;if(head.version!==1||canonical(head.scope)!==canonical(scope)||!/^[a-f0-9]{64}$/u.test(head.root)||![head.count,head.sequence,head.pending].every(n=>Number.isSafeInteger(n)&&n>=0)||typeof head.bootstrapped!=='boolean')throw Error('Invalid frontier ledger head.');return head;}
 #save(head:Head){const bytes=canonical(head);this.#db.prepare('INSERT OR REPLACE INTO heads VALUES(?,?,?)').run(digest(head.scope),bytes,this.#mac(bytes));}
 #transaction<T>(action:()=>T):T{this.#db.exec('BEGIN IMMEDIATE');try{const value=action();this.#db.exec('COMMIT');return value;}catch(error){this.#db.exec('ROLLBACK');throw error;}}
 #add(head:Head,ids:readonly string[]){const scope=digest(head.scope),root=Buffer.from(head.root,'hex');for(const id of new Set(ids)){if(!pattern.test(id))throw Error('Invalid admitted knowledge identity.');const body=canonical({scope,id}),old=this.#db.prepare('SELECT mac FROM knowledge WHERE scope=? AND id=?').get(scope,id);if(old){this.#verify(body,old.mac);continue;}this.#db.prepare('INSERT INTO knowledge VALUES(?,?,?)').run(scope,id,this.#mac(body));const leaf=Buffer.from(id.slice(7),'hex');for(let i=0;i<32;i++)root[i]=root[i]!^leaf[i]!;head.count++;}head.root=root.toString('hex');}
 read(scope:Scope):{frontierDigest:string;clean:boolean;sequence:number}{const head=this.#head(scope);return {frontierDigest:digest({scope:head.scope,root:head.root,count:head.count,dirty:head.pending>0||!head.bootstrapped}),clean:head.pending===0&&head.bootstrapped,sequence:head.sequence};}
 async retain<T>(scope:Scope,knowledge:readonly string[],operation:()=>Promise<T>):Promise<T>{
  const id=randomUUID(),scopeId=digest(this.#scope(scope));this.#transaction(()=>{const head=this.#head(scope),body=canonical({scope:scopeId,id});this.#db.prepare('INSERT INTO pending VALUES(?,?,?)').run(scopeId,id,this.#mac(body));head.pending++;head.sequence++;this.#save(head);});this.#active.set(id,scopeId);
  try{const value=await operation();this.#transaction(()=>{const head=this.#head(scope),pending=this.#db.prepare('SELECT mac FROM pending WHERE scope=? AND id=?').get(scopeId,id);if(!pending)throw Error('Missing frontier retention ownership.');this.#verify(canonical({scope:scopeId,id}),pending.mac);this.#add(head,knowledge);this.#db.prepare('DELETE FROM pending WHERE scope=? AND id=?').run(scopeId,id);head.pending--;head.sequence++;this.#save(head);});return value;}
  finally{this.#active.delete(id);}
 }
 /** Reconcile historical admitted knowledge only when no retention overlapped
  * the scan. A crash after store success leaves pending durable until this pass. */
 reconcile(scope:Scope,knowledge:readonly string[],expectedSequence:number):boolean{return this.#transaction(()=>{const head=this.#head(scope),id=digest(head.scope);if(head.sequence!==expectedSequence||[...this.#active.values()].includes(id))return false;
  for(const row of this.#db.prepare('SELECT id,mac FROM pending WHERE scope=?').all(id))this.#verify(canonical({scope:id,id:row.id}),row.mac);
  this.#add(head,knowledge);this.#db.prepare('DELETE FROM pending WHERE scope=?').run(id);head.pending=0;head.bootstrapped=true;head.sequence++;this.#save(head);return true;});}
 close(){if(this.#active.size)throw Error('Frontier retention is still active.');this.#db.close();}
}

/** Hash the deployed Resolve modules and its shared source classifier once,
 * independent of checkout location or wall-clock time. Worker capability
 * generation is composed separately. */
export async function resolveAnalysisImplementationDigest(root:string):Promise<string>{
 const {opendir,readFile}=await import('node:fs/promises');const {relative}=await import('node:path');const files:string[]=[];
 const walk=async(directory:string):Promise<void>=>{for await(const entry of await opendir(directory)){if(entry.name==='node_modules'||entry.name==='.git')continue;const path=join(directory,entry.name);if(entry.isSymbolicLink())throw Error('Resolve implementation inventory cannot contain symlinks.');if(entry.isDirectory())await walk(path);else if(entry.isFile()&&/\.(?:js|mjs|cjs|ts)$/u.test(entry.name)&&!entry.name.endsWith('.d.ts'))files.push(path);}};
 await walk(root);const hash=createHash('sha256');for(const file of files.sort()){hash.update(relative(root,file).replace(/\\/gu,'/'));hash.update('\0');hash.update(createHash('sha256').update(await readFile(file)).digest());}
 hash.update('worlds/ruby-file-loads\0');hash.update(createHash('sha256').update(await readFile(new URL(import.meta.resolve('@thewrkr/worlds/ruby-file-loads')))).digest());
 return 'sha256:'+hash.digest('hex');
}
