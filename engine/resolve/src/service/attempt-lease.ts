import { DatabaseSync } from 'node:sqlite';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

/** A bounded execution admission, not a price quote or a physical-cost cap. */
export interface AttemptLease {
  version: 1;
  leaseId: string;
  attemptId: string;
  tenantId: string;
  repositoryId: string;
  revision: string;
  sourceAuthority: {sourceAccessRef: string; grantGeneration: number};
  quoteDigest: string;
  expiresAt: string;
  maxQuanta: number;
}

const id = (value:unknown):value is string => typeof value==='string' && /^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,255}$/u.test(value);
const digest = (value:unknown):value is string => typeof value==='string' && /^sha256:[a-f0-9]{64}$/u.test(value);
const canonical = (value:AttemptLease):string => JSON.stringify({version:value.version,leaseId:value.leaseId,attemptId:value.attemptId,tenantId:value.tenantId,repositoryId:value.repositoryId,revision:value.revision,sourceAuthority:{sourceAccessRef:value.sourceAuthority.sourceAccessRef,grantGeneration:value.sourceAuthority.grantGeneration},quoteDigest:value.quoteDigest,expiresAt:value.expiresAt,maxQuanta:value.maxQuanta});

export function validateAttemptLease(value:unknown, scope:{tenantId:string;repositoryId:string;revision:string;sourceAccessRef:string;grantGeneration:number}, now=Date.now()):AttemptLease {
  if(!value||typeof value!=='object'||Array.isArray(value))throw Error('Attempt lease is required.');
  const lease=value as AttemptLease;
  if(Object.keys(lease).sort().join(',')!=='attemptId,expiresAt,leaseId,maxQuanta,quoteDigest,repositoryId,revision,sourceAuthority,tenantId,version'||lease.version!==1||![lease.leaseId,lease.attemptId,lease.tenantId,lease.repositoryId,lease.revision].every(id)||!digest(lease.quoteDigest)||!Number.isSafeInteger(lease.maxQuanta)||lease.maxQuanta<1||lease.maxQuanta>64)throw Error('Attempt lease is invalid.');
  if(!lease.sourceAuthority||typeof lease.sourceAuthority!=='object'||Array.isArray(lease.sourceAuthority)||Object.keys(lease.sourceAuthority).sort().join(',')!=='grantGeneration,sourceAccessRef'||!id(lease.sourceAuthority.sourceAccessRef)||!Number.isSafeInteger(lease.sourceAuthority.grantGeneration)||lease.sourceAuthority.grantGeneration<1)throw Error('Attempt lease source authority is invalid.');
  const expiry=Date.parse(lease.expiresAt);
  if(typeof lease.expiresAt!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(lease.expiresAt)||!Number.isFinite(expiry)||new Date(expiry).toISOString()!==lease.expiresAt||expiry<=now||expiry>now+24*60*60_000)throw Error('Attempt lease has expired or exceeds its duration bound.');
  if(lease.tenantId!==scope.tenantId||lease.repositoryId!==scope.repositoryId||lease.revision!==scope.revision||lease.sourceAuthority.sourceAccessRef!==scope.sourceAccessRef||lease.sourceAuthority.grantGeneration!==scope.grantGeneration)throw Error('Attempt lease source identity differs.');
  return structuredClone(lease);
}

/** Single-writer, crash-durable aggregate quantum ledger. A reservation is
 * idempotent for one exact operation; changing request/work IDs never resets
 * the aggregate for the lease. Reconciliation of an already dispatched world
 * must not reserve a new quantum. */
export class AttemptLeaseLedger {
  readonly #db:DatabaseSync;
  private constructor(db:DatabaseSync){this.#db=db;}
  static async open(directory:string):Promise<AttemptLeaseLedger>{
    await mkdir(directory,{recursive:true,mode:0o700});
    const db=new DatabaseSync(join(directory,'attempt-leases.sqlite'));
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=0; CREATE TABLE IF NOT EXISTS leases (id TEXT PRIMARY KEY, body TEXT NOT NULL, used INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS operations (id TEXT PRIMARY KEY, lease_id TEXT NOT NULL);');
    return new AttemptLeaseLedger(db);
  }
  reserve(value:AttemptLease,operationId:string,scope:{tenantId:string;repositoryId:string;revision:string;sourceAccessRef:string;grantGeneration:number}):void{
    const lease=validateAttemptLease(value,scope);
    if(!id(operationId))throw Error('Attempt lease operation identity is invalid.');
    this.#db.exec('BEGIN IMMEDIATE');
    try{
      const body=canonical(lease),previous=this.#db.prepare('SELECT body,used FROM leases WHERE id=?').get(lease.leaseId) as {body:string;used:number}|undefined;
      if(previous&&previous.body!==body)throw Error('Attempt lease identity was reissued with different terms.');
      const operation=this.#db.prepare('SELECT lease_id FROM operations WHERE id=?').get(operationId) as {lease_id:string}|undefined;
      if(operation){if(operation.lease_id!==lease.leaseId)throw Error('Attempt lease operation was rebound.');this.#db.exec('COMMIT');return;}
      const used=previous?.used??0;
      if(used>=lease.maxQuanta)throw Error('Attempt lease quantum allowance is exhausted.');
      if(previous)this.#db.prepare('UPDATE leases SET used=? WHERE id=? AND used=?').run(used+1,lease.leaseId,used);
      else this.#db.prepare('INSERT INTO leases(id,body,used) VALUES(?,?,1)').run(lease.leaseId,body);
      this.#db.prepare('INSERT INTO operations(id,lease_id) VALUES(?,?)').run(operationId,lease.leaseId);
      this.#db.exec('COMMIT');
    }catch(error){this.#db.exec('ROLLBACK');throw error;}
  }
  close():void{this.#db.close();}
}
