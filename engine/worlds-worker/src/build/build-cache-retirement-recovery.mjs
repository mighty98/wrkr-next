import fs from 'node:fs';
import path from 'node:path';
import {atomicWrite,readJson,exclusiveLock,digest} from '@thewrkr/worlds-store/core/persistence';
import {assertDockerEngineId} from '@thewrkr/worlds-worker/container/docker-engine-identity';

/** Reconcile the exact journaled retirement attempt without any Docker mutation.
 * The writer locks exclude a still-running attempt; absence of the pre-mutation
 * receipt proves this attempt never reached the volume deletion boundary. */
export async function reconcileOwnedBuildCacheRetirement({backend,cacheDirectory,cacheKey,retirementId,expectedEngineId}) {
 if(!backend?.run||!path.isAbsolute(cacheDirectory??'')||!/^[a-f0-9]{64}$/.test(cacheKey??'')||!/^[a-f0-9-]{36}$/.test(retirementId??'')||typeof expectedEngineId!=='string'||!expectedEngineId)throw Error('Exact retirement reconciliation identity required');
 const root=fs.lstatSync(cacheDirectory);if(!root.isDirectory()||root.isSymbolicLink()||fs.realpathSync(cacheDirectory)!==cacheDirectory)throw Error('Retirement reconciliation root changed');
 const releaseCache=exclusiveLock(path.join(cacheDirectory,'.writer'));let releaseReceipt;
 try{
  await assertDockerEngineId(backend,expectedEngineId,'Retirement reconciliation engine changed');
  const file=path.join(cacheDirectory,cacheKey+'.retirement-'+retirementId+'.json');
  const regular=file=>{const s=fs.lstatSync(file);if(!s.isFile()||s.isSymbolicLink()||s.size>1024*1024)throw Error('Retirement reconciliation receipt changed');return readJson(file);};
  if(!fs.existsSync(file))return {cleanupVerified:true,outcome:'not-started',retirementId,receiptFile:file};
  const receipt=regular(file),cacheFile=path.join(cacheDirectory,cacheKey+'.json'),cache=regular(cacheFile);
  const id='worlds-build-'+[cacheKey.slice(0,8),cacheKey.slice(8,12),cacheKey.slice(12,16),cacheKey.slice(16,20),cacheKey.slice(20,32)].join('-'),volume='buildx_buildkit_'+id+'-node_state';
  if(receipt.kind!=='OwnedBuildCacheRetirement'||receipt.version!==1||receipt.id!==retirementId||receipt.cacheKey!==cacheKey||receipt.engineId!==expectedEngineId||receipt.volume!==volume||cache.kind!=='OwnedBuildCache'||cache.key!==cacheKey||cache.engineId!==expectedEngineId||digest({directory:cacheDirectory,engineId:expectedEngineId,buildkitImage:cache.buildkitImage}).slice(7)!==cacheKey||!path.isAbsolute(receipt.buildReceiptFile??''))throw Error('Retirement reconciliation ownership differs');
  if(receipt.cleanupVerified===true&&['retired','retained'].includes(receipt.status))return {cleanupVerified:true,outcome:receipt.status,retirementId,receiptFile:file};
  releaseReceipt=exclusiveLock(receipt.buildReceiptFile+'.writer');
  if(digest(regular(receipt.buildReceiptFile))!==receipt.buildReceiptDigest||!(digest(cache)===receipt.cacheRecordDigest||cache.retirementReceipt===file))throw Error('Retirement reconciliation now belongs to another cache attempt');
  const exists=(await backend.run(['volume','ls','-q','--filter',`name=^${volume}$`])).trim();
  let outcome;
  if(!exists){
   if((await backend.run(['ps','-aq','--filter',`name=^/buildx_buildkit_${id}-node$`])).trim())throw Error('Retirement reconciliation has a remaining builder');
   outcome='retired';
  }else{
   if(exists!==volume)throw Error('Retirement reconciliation volume identity differs');
   const entries=JSON.parse(await backend.run(['volume','inspect',volume])),v=entries.length===1?entries[0]:null;
   if(!v||v.Name!==volume||v.Driver!=='local'||v.Scope!=='local'||Object.keys(v.Options??{}).length||Object.keys(v.Labels??{}).length!==1||v.Labels['dev.worlds.build-cache']!==cacheKey||v.CreatedAt!==receipt.volumeCreatedAt)throw Error('Retirement reconciliation volume was replaced');
   outcome='retained';
  }
  await assertDockerEngineId(backend,expectedEngineId,'Retirement reconciliation engine changed during observation');
  if(outcome==='retired')atomicWrite(cacheFile,{...cache,retiredAt:new Date().toISOString(),retirementReceipt:file});
  atomicWrite(file,{...receipt,status:outcome,cleanupVerified:true,reconciledAt:new Date().toISOString(),rebuildable:true});
  return {cleanupVerified:true,outcome,retirementId,receiptFile:file};
 }finally{releaseReceipt?.();releaseCache();}
}
