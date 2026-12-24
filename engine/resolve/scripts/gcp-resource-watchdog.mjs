#!/usr/bin/env node
// Run under an operator-owned service manager, away from the jailed VM.
// Requires an explicit absolute registry directory; it creates no resources.
import { createGcloudResourceControl, GcpResourceFence, runGcpResourceWatchdog } from '../dist/service/gcp-resource-fence.js';

const directory=process.argv[2];
if(!directory?.startsWith('/') || process.argv.length!==3) {
  process.stderr.write('usage: node scripts/gcp-resource-watchdog.mjs /absolute/operator/fence-state\n');
  process.exit(2);
}
const controller=new AbortController();
process.on('SIGTERM',()=>controller.abort());
process.on('SIGINT',()=>controller.abort());
const fence=await GcpResourceFence.open(directory,createGcloudResourceControl());
try {
  await runGcpResourceWatchdog({fence,signal:controller.signal,intervalMs:5000,onSweep:results=>{
    for(const result of results) process.stdout.write(JSON.stringify({at:new Date().toISOString(),...result})+'\n');
  }});
} finally { fence.close(); }
