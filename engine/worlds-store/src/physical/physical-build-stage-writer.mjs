import { BuildStagePool } from '@thewrkr/worlds-store/build/build-stage-pool'
import { PhysicalDirectoryFence } from '@thewrkr/worlds-store/physical/physical-directory-fence'
const [mode,directory]=process.argv.slice(2);if(!directory)throw new Error('Directory required')
const pool=new BuildStagePool({directory,maxBytes:1024*1024,physicalFence:new PhysicalDirectoryFence({directory,minFreeBytes:4096})}),digest='sha256:'+'d'.repeat(64)
if(mode==='initial'){for(let index=0;index<300;index++)await pool.reserve(index.toString(16).padStart(64,'0'),{allowanceBytes:1024,inputDigest:digest});console.log(JSON.stringify(await pool.status()))}
else{let error;try{await pool.reserve('f'.repeat(64),{allowanceBytes:1024,inputDigest:digest})}catch(caught){error={code:caught.code??null,message:caught.message}}console.log(JSON.stringify({error,status:await pool.status()}))}
