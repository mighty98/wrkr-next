import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { physicalCostAxes } from '../dist/service/physical-cost-lease.js';

export async function fundingFiles(dir,now=Date.now(),fundedMicros=100_000_000,poolId='pool',contingencyPerHostMicros=100_000) {
  const fundingFile=join(dir,'host-funding.json'),tariffsFile=join(dir,'tariffs.json');
  const effectiveAt=new Date(now-3*60*60_000).toISOString();
  const expiresAt=new Date(now+3*24*60*60_000).toISOString();
  const tariffs=Object.fromEntries(physicalCostAxes.map(axis=>[axis,{id:`tariff-${axis}`,source:'operator-reviewed-gcp-billing-account',effectiveAt,expiresAt,microsPerMillionUnits:1_000_000}]));
  await writeFile(fundingFile,JSON.stringify({version:1,poolId,budgetId:'budget-subscription-1',source:'subscription',fundedMicros,contingencyPerHostMicros}),{mode:0o600});
  await writeFile(tariffsFile,JSON.stringify({version:1,tariffs}),{mode:0o600});
  return {fundingFile,tariffsFile};
}
