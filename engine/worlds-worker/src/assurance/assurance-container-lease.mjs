import {registerAssuranceResource} from '@thewrkr/worlds-worker/assurance/assurance-request-scope';
import {assertDockerEngineId} from '@thewrkr/worlds-worker/container/docker-engine-identity';
import {removeOwnedContainer} from '@thewrkr/worlds-worker/container/owned-container-engine';
import fs from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';

const active = new Set();
const label = 'dev.worlds.assurance-lease';

/** Persist ownership before container creation so a worker crash cannot erase
 * cleanup authority. Recovery removes only the exact retained, labelled cell. */
export async function createAssuranceContainerLease({backend, source, name, ttlMs = 180000, engineId}) {
  if (!backend?.run || !source?.cacheDirectory || !/^pw-assurance-[a-z0-9-]+$/.test(name) || !Number.isSafeInteger(ttlMs) || ttlMs < 1000 || ttlMs > 86400000) throw new Error('Invalid assurance container lease');
  if (engineId !== undefined && (typeof engineId !== 'string' || !engineId || engineId.length > 256 || /[\s\0]/.test(engineId))) throw new Error('Invalid assurance engine identity');
  const directory = path.join(source.cacheDirectory, 'assurance-container-leases');
  await fs.mkdir(directory, {recursive:true, mode:0o700});
  await recoverAssuranceContainerLeases({backend, cacheDirectory:source.cacheDirectory});
  const id = randomUUID(), file = path.join(directory, `${id}.json`);
  let record = {kind:'WorldsAssuranceContainerLease', version:1, id, name, ownerPid:process.pid, expiresAt:Date.now()+ttlMs, status:'active', repositoryId:source.repositoryId ?? null, revision:source.revision};
  if (engineId !== undefined) record.engineId = engineId;
  active.add(id);
  try { await save(file, record); registerAssuranceResource({kind:"container",recordFile:file,id}); } catch (error) { active.delete(id); throw error; }
  let closing;
  return Object.freeze({id, createArguments:['--label',`${label}=${id}`], close() {
    return closing ??= (async () => {
      try { await removeOwned(backend, record); record = {...record,status:'closed'}; }
      catch (error) { record = {...record,status:'cleanup-failed'}; throw Object.assign(new Error('Assurance container cleanup could not be confirmed',{cause:error}),{code:'CLEANUP_UNCONFIRMED'}); }
      finally { active.delete(id); await save(file, record); }
    })();
  }});
}

export async function recoverAssuranceContainerLeases({backend, cacheDirectory}) {
  const directory = path.join(cacheDirectory, 'assurance-container-leases');
  let files;
  try { files = await fs.readdir(directory); } catch(error) { if(error.code === 'ENOENT') return; throw error; }
  for (const name of files.filter(name => /^[a-f0-9-]{36}\.json$/.test(name))) {
    const file = path.join(directory,name), record = JSON.parse(await fs.readFile(file,'utf8'));
    if (record.kind !== 'WorldsAssuranceContainerLease' || record.version !== 1 || `${record.id}.json` !== name || !/^pw-assurance-[a-z0-9-]+$/.test(record.name ?? '') || !Number.isSafeInteger(record.ownerPid) || record.ownerPid < 1 || !Number.isSafeInteger(record.expiresAt) || !['active','closed','cleanup-failed'].includes(record.status)) throw new Error('Invalid retained assurance container ownership');
    if (record.status === 'closed' || active.has(record.id)) continue;
    let alive = true;
    try { process.kill(record.ownerPid,0); } catch(error) { if(error.code === 'ESRCH') alive = false; else if(error.code !== 'EPERM') throw error; }
    if (alive && record.expiresAt > Date.now() && record.status !== 'cleanup-failed') continue;
    await removeOwned(backend,record);
    await save(file,{...record,status:'closed',recovered:true});
  }
}
async function removeOwned(backend,record) {
  if (record.engineId !== undefined) {
    if (typeof record.engineId !== 'string' || !record.engineId) throw new Error('Assurance container belongs to another engine');
    // A busy engine can answer `info` empty; only a definite other ID refuses.
    await assertDockerEngineId(backend, record.engineId, 'Assurance container belongs to another engine');
  }
  // One removal per owned cell even when its close, a request-scope recovery
  // and another lease's recovery sweep reach it together. The labelled cell is
  // removed by its immutable ID (a concurrent name replacement cannot change
  // which cell goes); a transient engine failure is retried, bounded, and only
  // that ID's absence confirms the removal.
  await removeOwnedContainer(backend, {key:record.name, name:record.name, owns:container => container?.Config?.Labels?.[label] === record.id,
    beforeRemove:record.engineId === undefined ? undefined : () => assertDockerEngineId(backend, record.engineId, 'Assurance engine changed before container removal')});
}
async function save(file,record) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try { await fs.writeFile(temporary,JSON.stringify(record),{mode:0o600,flag:'wx'}); await fs.rename(temporary,file); }
  finally { await fs.rm(temporary,{force:true}); }
}

export async function recoverAssuranceContainerLeaseFile({backend,file,id}) {
 const record=JSON.parse(await fs.readFile(file,'utf8'));
 if(record.kind!=='WorldsAssuranceContainerLease'||record.id!==id||!/^pw-assurance-[a-z0-9-]+$/.test(record.name??''))throw new Error('Container scope identity mismatch');
 if(record.status!=='closed'){await removeOwned(backend,record);await save(file,{...record,status:'closed',recovered:true});}
 return {verified:true,id};
}
