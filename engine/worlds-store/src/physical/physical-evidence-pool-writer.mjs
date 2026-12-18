import { EvidencePool } from '@thewrkr/worlds-store/evidence/evidence-pool'
import { PhysicalDirectoryFence } from '@thewrkr/worlds-store/physical/physical-directory-fence'
const [mode,directory]=process.argv.slice(2);if(!directory)throw new Error('Directory required')
const pool=new EvidencePool({directory,maxBytes:1024*1024,storeMaxBytes:1024,sealMetadataMaxBytes:128,physicalFence:new PhysicalDirectoryFence({directory,minFreeBytes:4096})})
if(mode==='initial'){for(let index=0;index<300;index++)pool.reserve('store-'+index);console.log(JSON.stringify(pool.status()))}
else{let error;try{pool.reserve('overflow')}catch(caught){error={code:caught.code??null,message:caught.message}}console.log(JSON.stringify({error,status:pool.status()}))}
