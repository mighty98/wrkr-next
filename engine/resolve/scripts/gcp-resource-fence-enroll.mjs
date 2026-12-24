#!/usr/bin/env node
// Operator pre-quote step. Reads exact live GCP state and registers a cleanup
// deadline; this command performs no cloud create or delete operation.
import { open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { createGcloudResourceControl } from '../dist/service/gcp-resource-fence.js';
import { GcpSharedHostBudget } from '../dist/service/gcp-shared-host-budget.js';

const [configFile,projectId,zone,name,instanceId]=process.argv.slice(2);
if(![3,7].includes(process.argv.length) || !configFile?.startsWith('/') || process.argv.length===7&&![projectId,zone,name,instanceId].every(value=>typeof value==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.-]{0,255}$/.test(value))){
  process.stderr.write('usage: node scripts/gcp-resource-fence-enroll.mjs /absolute/private/resolve-config.json [PROJECT ZONE VM_NAME NUMERIC_INSTANCE_ID]\n');
  process.exit(2);
}
const file=await open(configFile,constants.O_RDONLY|constants.O_NOFOLLOW);
let config;
try {
  const stat=await file.stat();
  if(!stat.isFile()||stat.size>1024*1024||(stat.mode&0o077)!==0||typeof process.getuid==='function'&&stat.uid!==process.getuid())throw Error('Operator configuration must be a private regular file');
  config=JSON.parse(await file.readFile({encoding:'utf8'}));
} finally {await file.close()}
const gcp=config?.physicalCost?.gcp;
if(!gcp?.pinned||typeof gcp.fenceDirectory!=='string'||!gcp.fenceDirectory.startsWith('/')||typeof gcp.hostFundingFile!=='string'||!gcp.hostFundingFile.startsWith('/')||typeof config?.physicalCost?.tariffsFile!=='string')throw Error('Configured GCP resource pin, tariff, funding pool, and fence state are unavailable');
if(process.argv.length===7&&(projectId!==gcp.pinned.projectId||zone!==gcp.pinned.zone||!/^[0-9]+$/.test(instanceId)))throw Error('Live VM identity differs from configured project and zone');
const pinned=process.argv.length===7?{...gcp.pinned,name,instanceId}:gcp.pinned;
const budget=await GcpSharedHostBudget.open(gcp.fenceDirectory,createGcloudResourceControl(),{fundingFile:gcp.hostFundingFile,tariffsFile:config.physicalCost.tariffsFile});
try {
  const receipt=await budget.enrollPinnedHost({pinned});
  const funded=budget.hostStatus(receipt.hostId);
  process.stdout.write(JSON.stringify({hostId:receipt.hostId,identity:receipt.identity,vmDeletionAt:new Date(receipt.vmDeletionAtMs).toISOString(),diskReclaimAt:new Date(receipt.diskReclaimAtMs).toISOString(),computeBudgetUnits:receipt.computeBudgetUnits,storageBudgetMs:receipt.storageBudgetMs,digest:receipt.digest,funding:funded?.funding,pool:funded?budget.poolStatus(funded.funding.poolId):null})+'\n');
} finally {budget.close()}
