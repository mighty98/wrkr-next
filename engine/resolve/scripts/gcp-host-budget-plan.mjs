#!/usr/bin/env node
// Operator funding gate. Invoke 'plan' before any VM/disk create; 'release'
// applies only before a create attempt. 'reconcile' retains an attempted hold.
import { open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { GcpSharedHostBudget } from '../dist/service/gcp-shared-host-budget.js';
import { createGcloudResourceControl } from '../dist/service/gcp-resource-fence.js';

const [action,configFile,projectId,zone,name,diskName=name]=process.argv.slice(2);
if(![7,8].includes(process.argv.length)||!['plan','attempt','release','reconcile'].includes(action)||!configFile?.startsWith('/')||![projectId,zone,name,diskName].every(value=>typeof value==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.-]{0,255}$/.test(value))){
  process.stderr.write('usage: node scripts/gcp-host-budget-plan.mjs plan|attempt|release|reconcile /absolute/private/resolve-config.json PROJECT ZONE VM_NAME [DISK_NAME]\n');
  process.exit(2);
}
const file=await open(configFile,constants.O_RDONLY|constants.O_NOFOLLOW);
let config;
try{
  const stat=await file.stat();
  if(!stat.isFile()||stat.size>1024*1024||(stat.mode&0o077)!==0||typeof process.getuid==='function'&&stat.uid!==process.getuid())throw Error('Operator configuration must be a private regular file');
  config=JSON.parse(await file.readFile({encoding:'utf8'}));
}finally{await file.close()}
const monetary=config?.physicalCost,gcp=monetary?.gcp,pinned=gcp?.pinned;
if(!pinned||pinned.projectId!==projectId||pinned.zone!==zone||typeof gcp.fenceDirectory!=='string'||!gcp.fenceDirectory.startsWith('/')||typeof gcp.hostFundingFile!=='string'||!gcp.hostFundingFile.startsWith('/')||typeof monetary.tariffsFile!=='string')throw Error('Configured GCP shape, tariff, funding pool, and fence state are unavailable');
const shape={projectId,zone,name,diskName,machineType:pinned.machineType,vcpuCount:pinned.vcpuCount,diskType:pinned.diskType,diskSizeGiB:pinned.diskSizeGiB,provisionedIops:pinned.provisionedIops,provisionedThroughputMb:pinned.provisionedThroughputMb,maxRunDurationSeconds:pinned.maxRunDurationSeconds};
const budget=await GcpSharedHostBudget.open(gcp.fenceDirectory,createGcloudResourceControl(),{fundingFile:gcp.hostFundingFile,tariffsFile:monetary.tariffsFile});
try{
  if(action==='plan'){
    const receipt=await budget.planPinnedHost(shape);
    process.stdout.write(JSON.stringify({kind:'GcpPlannedHostFunding',nameKey:receipt.nameKey,poolId:receipt.poolId,maximumMicros:receipt.maximumMicros,reservedAtMs:receipt.reservedAtMs,digest:receipt.digest})+'\n');
  }else if(action==='attempt'){
    const receipt=budget.markCreationAttempt(shape);
    process.stdout.write(JSON.stringify({kind:'GcpHostCreationAttemptFunded',nameKey:receipt.nameKey,digest:receipt.digest})+'\n');
  }else if(action==='release'){
    await budget.releaseUncreatedPlan(shape);
    process.stdout.write(JSON.stringify({kind:'GcpUncreatedHostFundingReleased',nameKey:GcpSharedHostBudget.nameKey(shape)})+'\n');
  }else{
    const receipt=await budget.reconcileAmbiguousCreation(shape);
    process.stdout.write(JSON.stringify({kind:'GcpAmbiguousHostCreationReconciled',nameKey:receipt.nameKey,
      operationId:receipt.operationId,receiptDigest:receipt.digest,operatorFundingRetained:true})+'\n');
  }
}finally{budget.close()}
