import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {readFile,realpath,lstat,stat,statfs,mkdir,readdir,rm} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {candidateOperation,candidateOperationDigest,type CandidateOperation} from '@thewrkr/worlds-contracts/candidate-lease';
import {findSourceCandidate,retireSourceCandidate,retireAbandonedSourceCandidateStaging} from '@thewrkr/worlds/source-candidates';

export type CandidateProjectionReservation={kind:'ResolveCandidateProjectionReservation';version:1;
  operationId:string;operationDigest:string;volumeId:string;capacityBytes:number;
  maxProjectedBytes:number;maxEntries:number;expiresAt:string;digest:string};
export type CandidateProjectionReserve={reserve:(operation:CandidateOperation)=>Promise<CandidateProjectionReservation>;
  preflight:(operation:CandidateOperation)=>Promise<void>;
  assertReceiverRoot:(directory:string)=>Promise<void>;
  assert:(operation:CandidateOperation)=>Promise<CandidateProjectionReservation>;
  markProjected:(operation:CandidateOperation,revision:string,tree:string)=>Promise<{revision:string;tree:string;allocatedBytes:number}>;
  hasRetainedScope:(scope:{tenantId:string;repositoryId:string})=>Promise<boolean>;
  retireGrant:(scope:{tenantId:string;repositoryId:string;sourceAccessRef:string;generation:number},
    drain:{status:string;scanComplete:boolean;uncertain:number})=>Promise<{retired:number}>};
const sha=(value:unknown)=>`sha256:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`;
const fail=(message:string):never=>{throw Error(`Candidate projection reservation: ${message}`)};
const fields=(value:object)=>Object.keys(value).sort().join(',');

export function requireCandidateProjectionReservation(value:unknown,operation:CandidateOperation):CandidateProjectionReservation{
  const expected=candidateOperation(operation);
  if(!value||typeof value!=='object'||Array.isArray(value)
    ||fields(value)!=='capacityBytes,digest,expiresAt,kind,maxEntries,maxProjectedBytes,operationDigest,operationId,version,volumeId')
    fail('receipt shape differs');
  const receipt=value as CandidateProjectionReservation,{digest,...body}=receipt;
  if(receipt.kind!=='ResolveCandidateProjectionReservation'||receipt.version!==1
    ||receipt.operationId!==expected.operationId||receipt.operationDigest!==candidateOperationDigest(expected)
    ||typeof receipt.volumeId!=='string'||!/^sha256:[a-f0-9]{64}$/u.test(receipt.volumeId)
    ||!Number.isSafeInteger(receipt.capacityBytes)||receipt.capacityBytes<8*1024**3||receipt.capacityBytes>128*1024**3
    ||!Number.isSafeInteger(receipt.maxProjectedBytes)||receipt.maxProjectedBytes<expected.retainedBytes
    ||receipt.maxProjectedBytes>8*1024**3||!Number.isSafeInteger(receipt.maxEntries)
    ||receipt.maxEntries<expected.quotaEntries||receipt.maxEntries>100_000
    ||receipt.expiresAt!==expected.expiresAt||digest!==sha(body))fail('receipt differs from the exact candidate operation');
  return receipt;
}

/** Admission journal for a dedicated, fixed-size Linux ext4 projection volume.
 * The dedicated mount gives a physical host disk ceiling; the journal holds
 * each operation's full projected allowance across crashes. It never releases
 * a hold merely because a lease expired or an HTTP response was lost. */
export class CandidateProjectionReservationLedger implements CandidateProjectionReserve{
  readonly #db:DatabaseSync;readonly #root:string;readonly #volumeId:string;readonly #capacityBytes:number;
  #retireSerial:Promise<unknown>=Promise.resolve();
  private constructor(db:DatabaseSync,root:string,volumeId:string,capacityBytes:number){
    this.#db=db;this.#root=root;this.#volumeId=volumeId;this.#capacityBytes=capacityBytes;
  }
  static async open(directory:string):Promise<CandidateProjectionReservationLedger>{
    if(process.platform!=='linux'||typeof directory!=='string'||!directory.startsWith('/'))fail('dedicated Linux projection volume is required');
    const root=await realpath(directory),info=await lstat(root);
    if(root!==resolve(directory)||!info.isDirectory()||info.isSymbolicLink()||(info.mode&0o077)!==0
      ||typeof process.getuid==='function'&&info.uid!==process.getuid())fail('volume path is not canonical, private, and operator-owned');
    const mountinfo=await readFile('/proc/self/mountinfo','utf8');
    const mounted=mountinfo.split('\n').some(line=>{const parts=line.split(' '),separator=parts.indexOf('-');
      return separator>5&&parts[4]?.replace(/\\([0-7]{3})/gu,(_,code:string)=>String.fromCharCode(parseInt(code,8)))===root
        &&parts[separator+1]==='ext4';});
    if(!mounted)fail('projection state is not a dedicated ext4 mountpoint');
    const filesystem=await statfs(root),capacityBytes=filesystem.blocks*filesystem.bsize;
    if(filesystem.type!==0xef53||!Number.isSafeInteger(capacityBytes)
      ||capacityBytes<8*1024**3||capacityBytes>128*1024**3)fail('projection volume capacity is not fixed and bounded');
    const volumeId=sha([root,(await stat(root)).dev,capacityBytes]);
    const db=new DatabaseSync(join(root,'candidate-projection-reservations.sqlite'));
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=0; CREATE TABLE IF NOT EXISTS reservations (id TEXT PRIMARY KEY, operation_digest TEXT NOT NULL, receipt TEXT NOT NULL, phase TEXT NOT NULL); CREATE TABLE IF NOT EXISTS projection_sources (id TEXT PRIMARY KEY, operation_json TEXT NOT NULL, revision TEXT, tree TEXT);');
    return new CandidateProjectionReservationLedger(db,root,volumeId,capacityBytes);
  }
  async #filesystem(){const info=await statfs(this.#root),capacityBytes=info.blocks*info.bsize;
    if(info.type!==0xef53||capacityBytes!==this.#capacityBytes
      ||sha([this.#root,(await stat(this.#root)).dev,capacityBytes])!==this.#volumeId)
      fail('dedicated projection volume identity or capacity changed');
    const device=(await stat(this.#root)).dev;
    for(const name of ['source-candidates','candidate-delta-staging']){
      const directory=join(this.#root,name);await mkdir(directory,{mode:0o700});
      const item=await lstat(directory);
      if(!item.isDirectory()||item.isSymbolicLink()||(item.mode&0o077)!==0
        ||await realpath(directory)!==directory||item.dev!==device)fail('candidate projection escaped the fixed receiver volume');
    }
    return info;
  }
  async assertReceiverRoot(directory:string):Promise<void>{
    if(typeof directory!=='string'||!directory.startsWith('/')||resolve(directory)!==this.#root
      ||await realpath(directory)!==this.#root)
      fail('candidate broker is not rooted on the reserved receiver volume');
    await this.#filesystem();
  }
  /** Read-only capacity check before an issuer consumes a shared-host slice.
   * reserve() repeats this check under the write transaction, because other
   * admissions or filesystem users may change the answer meanwhile. */
  async preflight(value:CandidateOperation):Promise<void>{
    const operation=candidateOperation(value),operationDigest=candidateOperationDigest(operation);
    if(Date.parse(operation.expiresAt)<=Date.now())fail('candidate operation expired before receiver storage admission');
    const filesystem=await this.#filesystem(),availableBytes=filesystem.bavail*filesystem.bsize;
    if(!Number.isSafeInteger(availableBytes))fail('projection free-space observation is invalid');
    this.#db.exec('BEGIN');
    try{
      const prior=this.#db.prepare('SELECT operation_digest,receipt FROM reservations WHERE id=?').get(operation.operationId) as {operation_digest:string;receipt:string}|undefined;
      if(prior){
        if(prior.operation_digest!==operationDigest)fail('candidate operation ID was rebound');
        const source=this.#db.prepare('SELECT operation_json FROM projection_sources WHERE id=?').get(operation.operationId) as {operation_json:string}|undefined;
        if(!source||source.operation_json!==JSON.stringify(operation))fail('candidate projection source identity is missing or changed');
        requireCandidateProjectionReservation(JSON.parse(prior.receipt),operation);
      }else{
        const rows=this.#db.prepare('SELECT receipt FROM reservations').all() as {receipt:string}[];
        const held=rows.reduce((sum,row)=>sum+(JSON.parse(row.receipt) as CandidateProjectionReservation).maxProjectedBytes,0);
        if(!Number.isSafeInteger(held)||availableBytes<held+operation.retainedBytes+1024*1024*1024)
          fail('fixed receiver volume lacks held projection headroom');
      }
      this.#db.exec('COMMIT');
    }catch(error){this.#db.exec('ROLLBACK');throw error;}
  }
  async reserve(value:CandidateOperation):Promise<CandidateProjectionReservation>{
    const operation=candidateOperation(value),operationDigest=candidateOperationDigest(operation);
    if(Date.parse(operation.expiresAt)<=Date.now())fail('candidate operation expired before receiver storage admission');
    const filesystem=await this.#filesystem(),availableBytes=filesystem.bavail*filesystem.bsize;
    if(!Number.isSafeInteger(availableBytes))fail('projection free-space observation is invalid');
    this.#db.exec('BEGIN IMMEDIATE');
    try{
      const prior=this.#db.prepare('SELECT operation_digest,receipt FROM reservations WHERE id=?').get(operation.operationId) as {operation_digest:string;receipt:string}|undefined;
      if(prior){if(prior.operation_digest!==operationDigest)fail('candidate operation ID was rebound');
        const source=this.#db.prepare('SELECT operation_json FROM projection_sources WHERE id=?').get(operation.operationId) as {operation_json:string}|undefined;
        if(!source||source.operation_json!==JSON.stringify(operation))fail('candidate projection source identity is missing or changed');
        const receipt=requireCandidateProjectionReservation(JSON.parse(prior.receipt),operation);this.#db.exec('COMMIT');return receipt;}
      const rows=this.#db.prepare('SELECT receipt FROM reservations').all() as {receipt:string}[];
      const held=rows.reduce((sum,row)=>sum+(JSON.parse(row.receipt) as CandidateProjectionReservation).maxProjectedBytes,0);
      if(!Number.isSafeInteger(held)||availableBytes<held+operation.retainedBytes+1024*1024*1024)
        fail('fixed receiver volume lacks held projection headroom');
      const body={kind:'ResolveCandidateProjectionReservation' as const,version:1 as const,
        operationId:operation.operationId,operationDigest,volumeId:this.#volumeId,
        capacityBytes:this.#capacityBytes,maxProjectedBytes:operation.retainedBytes,
        maxEntries:operation.quotaEntries,expiresAt:operation.expiresAt};
      const receipt={...body,digest:sha(body)};
      this.#db.prepare('INSERT INTO reservations(id,operation_digest,receipt,phase) VALUES(?,?,?,?)')
        .run(operation.operationId,operationDigest,JSON.stringify(receipt),'reserved');
      this.#db.prepare('INSERT INTO projection_sources(id,operation_json,revision,tree) VALUES(?,?,NULL,NULL)')
        .run(operation.operationId,JSON.stringify(operation));
      this.#db.exec('COMMIT');return receipt;
    }catch(error){this.#db.exec('ROLLBACK');throw error;}
  }
  async assert(value:CandidateOperation):Promise<CandidateProjectionReservation>{
    const operation=candidateOperation(value);await this.#filesystem();
    const row=this.#db.prepare('SELECT operation_digest,receipt FROM reservations WHERE id=?').get(operation.operationId) as {operation_digest:string;receipt:string}|undefined;
    if(!row||row.operation_digest!==candidateOperationDigest(operation))throw Error('Candidate projection reservation: candidate has no durable receiver hold');
    const source=this.#db.prepare('SELECT operation_json FROM projection_sources WHERE id=?').get(operation.operationId) as {operation_json:string}|undefined;
    if(!source||source.operation_json!==JSON.stringify(operation))fail('candidate projection source identity differs');
    const receipt=requireCandidateProjectionReservation(JSON.parse(row.receipt),operation);
    if(receipt.volumeId!==this.#volumeId||receipt.capacityBytes!==this.#capacityBytes)fail('receiver hold belongs to another volume');
    return receipt;
  }
  async hasRetainedScope(scope:{tenantId:string;repositoryId:string}):Promise<boolean>{
    if(!scope||typeof scope.tenantId!=='string'||typeof scope.repositoryId!=='string'
      ||!scope.tenantId||!scope.repositoryId)fail('retained scope identity is invalid');
    await this.#filesystem();
    const rows=this.#db.prepare('SELECT operation_json FROM projection_sources').all() as {operation_json:string}[];
    return rows.some(row=>{const operation=candidateOperation(JSON.parse(row.operation_json));
      return operation.tenantId===scope.tenantId&&operation.repositoryId===scope.repositoryId});
  }
  async markProjected(value:CandidateOperation,revision:string,tree:string):Promise<{revision:string;tree:string;allocatedBytes:number}>{
    const operation=candidateOperation(value),hold=await this.assert(operation);
    if(!/^[a-f0-9]{40,64}$/u.test(revision)||tree!==operation.expectedTree)fail('projected revision or tree differs from the reserved operation');
    const directory=join(this.#root,'source-candidates',`grant-${operation.grantGeneration}`);
    const candidate=await findSourceCandidate({tenantId:operation.tenantId,repositoryId:operation.repositoryId,revision,directory});
    if(!candidate||candidate.baseRevision!==operation.baseRevision||candidate.patchDigest!==operation.patchDigest
      ||candidate.tree!==tree||candidate.sourceAuthority?.sourceAccessRef!==operation.sourceAccessRef
      ||candidate.sourceAuthority?.grantGeneration!==operation.grantGeneration)
      throw Error('Candidate projection reservation: projected source is missing or belongs to another signed operation');
    const pending=[join(candidate.repository,'..')];let allocatedBytes=0,entries=0;
    while(pending.length){const current=pending.pop()!,info=await lstat(current);entries++;
      if(entries>hold.maxEntries+128)fail('candidate projection entry allocation exceeds its hold');
      allocatedBytes+=info.blocks*512;
      if(!Number.isSafeInteger(allocatedBytes)||allocatedBytes>hold.maxProjectedBytes)
        fail('candidate projection physical allocation exceeds its hold');
      if(info.isDirectory())for(const name of await readdir(current))pending.push(join(current,name));
    }
    this.#db.exec('BEGIN IMMEDIATE');
    try{
      const current=this.#db.prepare('SELECT operation_digest,phase FROM reservations WHERE id=?').get(operation.operationId) as {operation_digest:string;phase:string}|undefined;
      if(!current||current.operation_digest!==candidateOperationDigest(operation)||!['reserved','projected'].includes(current.phase))
        fail('candidate projection hold changed during settlement');
      const prior=this.#db.prepare('SELECT revision,tree FROM projection_sources WHERE id=?').get(operation.operationId) as {revision:string|null;tree:string|null}|undefined;
      if(!prior||prior.revision!==null&&(prior.revision!==revision||prior.tree!==tree))fail('candidate projection revision was rebound');
      this.#db.prepare('UPDATE projection_sources SET revision=?,tree=? WHERE id=?').run(revision,tree,operation.operationId);
      this.#db.prepare('UPDATE reservations SET phase=? WHERE id=?').run('projected',operation.operationId);
      this.#db.exec('COMMIT');
    }catch(error){this.#db.exec('ROLLBACK');throw error;}
    return {revision,tree,allocatedBytes};
  }
  async retireGrant(scope:{tenantId:string;repositoryId:string;sourceAccessRef:string;generation:number},
    drain:{status:string;scanComplete:boolean;uncertain:number}):Promise<{retired:number}>{
    const run=this.#retireSerial.catch(()=>undefined).then(()=>this.#retireGrant(scope,drain));
    this.#retireSerial=run;return run;
  }
  async #retireGrant(scope:{tenantId:string;repositoryId:string;sourceAccessRef:string;generation:number},
    drain:{status:string;scanComplete:boolean;uncertain:number}):Promise<{retired:number}>{
    if(drain?.status!=='settled'||drain.scanComplete!==true||drain.uncertain!==0)
      fail('source grant readers are not drained');
    await this.#filesystem();
    const rows=this.#db.prepare('SELECT id,operation_json FROM projection_sources').all() as {id:string;operation_json:string}[];
    let retired=0;
    for(const row of rows){
      const operation=candidateOperation(JSON.parse(row.operation_json));
      if(operation.tenantId!==scope.tenantId||operation.repositoryId!==scope.repositoryId
        ||operation.sourceAccessRef!==scope.sourceAccessRef||operation.grantGeneration!==scope.generation)continue;
      await this.assert(operation);
      await retireSourceCandidate({tenantId:operation.tenantId,repositoryId:operation.repositoryId,
        baseRevision:operation.baseRevision,patchDigest:operation.patchDigest,
        sourceAuthority:{sourceAccessRef:operation.sourceAccessRef,grantGeneration:operation.grantGeneration},
        directory:join(this.#root,'source-candidates',`grant-${operation.grantGeneration}`)});
      await retireAbandonedSourceCandidateStaging({tenantId:operation.tenantId,
        repositoryId:operation.repositoryId,
        directory:join(this.#root,'source-candidates',`grant-${operation.grantGeneration}`)});
      const stageRoot=join(this.#root,'candidate-delta-staging');
      const prefix=`candidate-${createHash('sha256').update(operation.operationId).digest('hex')}-`;
      for(const name of await readdir(stageRoot))if(name.startsWith(prefix)){
        const item=join(stageRoot,name),info=await lstat(item);
        if(!info.isDirectory()||info.isSymbolicLink())fail('candidate transfer staging identity changed');
        await rm(item,{recursive:true,force:true});
      }
      this.#db.exec('BEGIN IMMEDIATE');
      try{
        const current=this.#db.prepare('SELECT operation_digest FROM reservations WHERE id=?').get(operation.operationId) as {operation_digest:string}|undefined;
        if(!current||current.operation_digest!==candidateOperationDigest(operation))fail('candidate hold changed during retirement');
        this.#db.prepare('DELETE FROM projection_sources WHERE id=?').run(operation.operationId);
        this.#db.prepare('DELETE FROM reservations WHERE id=?').run(operation.operationId);
        this.#db.exec('COMMIT');retired++;
      }catch(error){this.#db.exec('ROLLBACK');throw error;}
    }
    return {retired};
  }
  close(){this.#db.close()}
}
