import { JournalPool } from '@thewrkr/worlds-store/core/journal-pool'
import { PhysicalDirectoryFence } from '@thewrkr/worlds-store/physical/physical-directory-fence'
const [mode,directory]=process.argv.slice(2);if(!directory)throw new Error('Directory required')
const digest='sha256:'+'c'.repeat(64),pool=new JournalPool({directory,maxBytes:2*1024*1024,journalMaxBytes:4096,physicalFence:new PhysicalDirectoryFence({directory,minFreeBytes:4096})})
if(mode==='initial'){for(let index=0;index<300;index++)pool.reserve(`store-${index}/claims.jsonl`,digest);console.log(JSON.stringify(pool.status()))}
else{let error;try{pool.reserve('overflow/claims.jsonl',digest)}catch(caught){error={code:caught.code??null,message:caught.message}}console.log(JSON.stringify({error,status:pool.status()}))}
