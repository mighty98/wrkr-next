import {DatabaseSync} from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {atomicWrite} from '@thewrkr/worlds-store/core/persistence';
/** Kernel locks are released on process death, including PID1 replacement.
 * The persisted inode binding prevents a copied journal from authorizing takeover. */
export function acquireDaemonWriter(directory){
 fs.mkdirSync(directory,{recursive:true,mode:0o700});const stat=fs.lstatSync(directory);if(!stat.isDirectory()||stat.isSymbolicLink())throw new Error('Daemon state must be an owned real directory');
 const file=path.join(directory,'daemon-writer.sqlite'),legacy=path.join(directory,'daemon.lock');
 try{const info=fs.lstatSync(file);if(!info.isFile()||info.isSymbolicLink())throw new Error('Invalid daemon writer database');}catch(error){if(error.code!=='ENOENT')throw error;}
 const database=new DatabaseSync(path.toNamespacedPath(path.resolve(file)));let token;
 try{
  database.exec('PRAGMA busy_timeout=0; CREATE TABLE IF NOT EXISTS authority (id TEXT NOT NULL); BEGIN EXCLUSIVE');
  let row=database.prepare('SELECT id FROM authority LIMIT 1').get();
  if(!row){const id=randomUUID();database.prepare('INSERT INTO authority VALUES (?)').run(id);database.exec('COMMIT; BEGIN EXCLUSIVE');row={id};}
  if(fs.existsSync(legacy)){const prior=JSON.parse(fs.readFileSync(legacy,'utf8'));if(!prior.kernelWriter){if(!Number.isSafeInteger(prior.pid))throw new Error('Legacy daemon owner requires manual recovery');let alive=true;try{process.kill(prior.pid,0);}catch(error){if(error.code==='ESRCH')alive=false;else throw error;}if(alive)throw new Error('Legacy daemon writer remains live');}}
  token=randomUUID();atomicWrite(legacy,{pid:process.pid,kernelWriter:true,token});
  const identity=fs.lstatSync(file);const authority=Object.freeze({id:row.id,device:identity.dev,inode:identity.ino});let released=false;
  return {authority,release(){if(released)return;const record=JSON.parse(fs.readFileSync(legacy,'utf8'));if(record.token!==token)throw new Error('Daemon writer token changed');fs.unlinkSync(legacy);database.close();released=true;}};
 }catch(error){database.close();throw new Error('Daemon state already has a writer or cannot establish ownership',{cause:error});}
}
