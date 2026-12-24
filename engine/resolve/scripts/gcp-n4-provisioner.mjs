#!/usr/bin/env node
// Operator control-host command. Never run this inside the billed guest VM.
import { open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { GcpSharedHostBudget } from '../dist/service/gcp-shared-host-budget.js';
import { createGcloudResourceControl } from '../dist/service/gcp-resource-fence.js';
import { createGcloudN4Control, ensureGcpN4Host, inspectGcpN4Host, requireGcpN4Config } from '../dist/service/gcp-n4-provisioner.js';
import { WorldsDaemonClient } from '../dist/service/worlds-daemon.js';

const [action,configFile,scopeFile]=process.argv.slice(2);
if(!['ensure','status'].includes(action)||!configFile?.startsWith('/')||scopeFile!==undefined&&!scopeFile.startsWith('/')||process.argv.length>5){
  process.stderr.write('usage: node scripts/gcp-n4-provisioner.mjs ensure|status /absolute/private/provisioner.json [EXACT_SCOPE.json]\n');
  process.exit(2);
}
async function privateJson(path){
  const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
  try{
    const stat=await file.stat();
    if(!stat.isFile()||stat.size>1024*1024||(stat.mode&0o077)!==0||typeof process.getuid==='function'&&stat.uid!==process.getuid())throw Error('Operator input must be a private regular file');
    return JSON.parse(await file.readFile({encoding:'utf8'}));
  }finally{await file.close()}
}
const raw=await privateJson(configFile),config=requireGcpN4Config(raw);
if(typeof raw.fenceDirectory!=='string'||!raw.fenceDirectory.startsWith('/')||typeof raw.fundingFile!=='string'||!raw.fundingFile.startsWith('/')||typeof raw.tariffsFile!=='string'||!raw.tariffsFile.startsWith('/'))throw Error('Operator provisioner requires absolute shared fence, funding, and tariff paths');
const scope=scopeFile?await privateJson(scopeFile):undefined;
const readHostCap=scope?async requested=>{
  if(!raw.worlds||typeof raw.worlds.origin!=='string'||typeof raw.worlds.token!=='string')throw Error('Authenticated Worlds daemon is required for placement readiness');
  const client=new WorldsDaemonClient({origin:raw.worlds.origin,token:raw.worlds.token});
  return client.request('POST','/v1/assurance/physical-host-cap-readiness',{
    tenantId:requested.tenantId,repositoryId:requested.repositoryId,sourceAccessRef:requested.sourceAccessRef,grantGeneration:requested.grantGeneration,
    attemptId:requested.attemptId,leaseId:requested.leaseId,expiresAt:requested.expiresAt,
  });
}:undefined;
const budget=await GcpSharedHostBudget.open(raw.fenceDirectory,createGcloudResourceControl(),{fundingFile:raw.fundingFile,tariffsFile:raw.tariffsFile});
try{
  const operation={config,budget,cloud:createGcloudN4Control(),...(scope?{scope,readHostCap}:{})};
  const result=action==='ensure'?await ensureGcpN4Host(operation):await inspectGcpN4Host(operation);
  const host=budget.hostStatus(result.hostId);
  if(!host)throw Error('Operator host has no durable funding receipt');
  const pool=budget.poolStatus(host.funding.poolId);
  if(!pool)throw Error('Operator host has no funded pool status');
  process.stdout.write(JSON.stringify({kind:'GcpN4OperatorHostStatus',hostId:result.hostId,instanceId:result.instanceId,
    watchdogHeartbeatAtMs:result.watchdogHeartbeatAtMs,placementReady:!!result.placement,
    operatorFunding:{poolId:pool.pool.poolId,fundedMicros:pool.pool.fundedMicros,heldMicros:pool.heldMicros,
      remainingMicros:pool.remainingMicros,hostHoldMicros:host.funding.maximumMicros,
      hostContingencyMicros:host.funding.contingencyMicros,
      attemptRiskHeldMicros:host.usedRiskCollateralMicros,
      attemptRiskRemainingMicros:host.remainingRiskCollateralMicros,providerHardCap:false},
    ...(result.placement?{placement:result.placement}:{})})+'\n');
}finally{budget.close()}
