import {privateMode,ownedByCurrentUser,syncDirectory} from '@thewrkr/worlds-core/core/host-platform';
import fs from 'node:fs';
import path from 'node:path';
import {randomBytes} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {SecretStore} from '@thewrkr/worlds-core/core/secrets';
import {atomicWrite} from '@thewrkr/worlds-store/core/persistence';
import {assuranceDigest,canonicalAssuranceJson} from '@thewrkr/worlds-contracts/assurance-json';
const fail=()=>{throw Error('Owned startup context key unavailable');};
const privateDirectory=directory=>{fs.mkdirSync(directory,{recursive:true,mode:0o700});const s=fs.lstatSync(directory);if(!s.isDirectory()||s.isSymbolicLink()||!privateMode(s)||!ownedByCurrentUser(s)||fs.realpathSync(directory)!==directory)fail();};
function readPrivate(file,maxBytes){const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);try{const s=fs.fstatSync(fd);if(!s.isFile()||!ownedByCurrentUser(s)||!privateMode(s)||s.size>maxBytes)fail();return fs.readFileSync(fd);}finally{fs.closeSync(fd);}}
/** One local master key and one encrypted key per source authority. No session
 * values are stored. Loss/replacement refuses existing references; never rotate
 * a missing key behind an existing authority record. */
export function openStartupContextKey({cacheDirectory,tenantId,repositoryId,sourceAccessRef,grantGeneration}){
 if(!path.isAbsolute(cacheDirectory??'')||[tenantId,repositoryId,sourceAccessRef].some(v=>typeof v!=='string'||!v||Buffer.byteLength(v)>1024||v.includes('\0'))||grantGeneration!==undefined&&(!Number.isSafeInteger(grantGeneration)||grantGeneration<1))fail();
 // The broker grants a directory identity, including valid trailing separators.
 // Remove only those separators; retain refusal of traversal and symlink aliases.
 const grantedStat=fs.lstatSync(cacheDirectory);
 cacheDirectory=cacheDirectory.replace(/\/+$/, '')||'/';
 const rootStat=fs.lstatSync(cacheDirectory);if(!rootStat.isDirectory()||rootStat.isSymbolicLink()||!grantedStat.isDirectory()||rootStat.dev!==grantedStat.dev||rootStat.ino!==grantedStat.ino||fs.realpathSync(cacheDirectory)!==cacheDirectory)fail();
 const root=path.join(cacheDirectory,'startup-authority');privateDirectory(root);
 const lockFile=path.join(root,'writer.sqlite');try{const fd=fs.openSync(lockFile,'wx',0o600);fs.closeSync(fd);}catch(e){if(e.code!=='EEXIST')throw e;}
 readPrivate(lockFile,1048576);const lockIdentity=fs.lstatSync(lockFile),db=new DatabaseSync(path.toNamespacedPath(path.resolve(lockFile)));let store,master,key;
 try{
  const after=fs.lstatSync(lockFile);if(after.dev!==lockIdentity.dev||after.ino!==lockIdentity.ino||after.isSymbolicLink())fail();db.exec('PRAGMA busy_timeout=5000; BEGIN EXCLUSIVE');
  const masterFile=path.join(root,'master.key'),keys=path.join(root,'keys'),records=path.join(root,'authorities');privateDirectory(keys);privateDirectory(records);
  if(!fs.existsSync(masterFile)){
   if(fs.readdirSync(keys).length||fs.readdirSync(records).length)fail();
   const bytes=randomBytes(32),fd=fs.openSync(masterFile,'wx',0o600);try{fs.writeFileSync(fd,bytes);fs.fsyncSync(fd);}finally{bytes.fill(0);fs.closeSync(fd);}syncDirectory(root);
  }
  master=readPrivate(masterFile,32);if(master.length!==32)fail();store=new SecretStore({directory:keys,key:master});
  // SecretStore admits a fixed string-only scope schema. Its revision field
  // records the source-grant epoch so a reissued grant cannot open an old
  // runtime/session key; the legacy static scope remains byte-for-byte stable.
  const scope={namespace:'startup-context-v1',tenant:tenantId,actor:repositoryId,target:sourceAccessRef,...(grantGeneration===undefined?{}:{revision:`source-grant:${grantGeneration}`})},scopeDigest=assuranceDigest(scope),recordFile=path.join(records,scopeDigest.slice(7)+'.json');let record;
  if(fs.existsSync(recordFile)){record=JSON.parse(readPrivate(recordFile,4096));if(record.kind!=='WorldsStartupContextKey'||record.version!==1||record.scopeDigest!==scopeDigest||Object.keys(record).sort().join(',')!=='kind,reference,scopeDigest,version')fail();}
  else{
   if(fs.readdirSync(records).length>=1024)fail();
   // A crash after encrypted key publication but before its small reference
   // record is recoverable by exact logical name+scope, never by raw key bytes.
   const existing=store.list({scope}).filter(row=>row.name==='startup-context');if(existing.length>1)fail();
   let reference=existing[0]?.ref;
   if(!reference){const value=randomBytes(32);try{reference=store.put({name:'startup-context',value,scope});}finally{value.fill(0);}}
   record={kind:'WorldsStartupContextKey',version:1,scopeDigest,reference};atomicWrite(recordFile,record,{maxBytes:4096});
  }
  const metadata=store.metadata(record.reference,{scope});if(metadata.name!=='startup-context'||canonicalAssuranceJson(metadata.scope)!==canonicalAssuranceJson(scope))fail();key=store.get(record.reference,{scope});if(!(key instanceof Uint8Array)||key.length!==32)fail();
  const ownedKey=key;let closed=false;const result={key:ownedKey,reference:record.reference,scopeDigest,close(){if(!closed){closed=true;ownedKey.fill(0);}}};key=undefined;return result;
 }catch{key?.fill(0);fail();}finally{store?.close();master?.fill(0);try{db.exec('ROLLBACK');}catch{}db.close();}
}
