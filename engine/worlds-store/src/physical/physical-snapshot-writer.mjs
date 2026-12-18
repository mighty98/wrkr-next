import fs from 'node:fs'
import path from 'node:path'
import { SnapshotStorage } from '@thewrkr/worlds-store/core/snapshot-storage'
import { PhysicalDirectoryFence } from '@thewrkr/worlds-store/physical/physical-directory-fence'
const [mode,directory]=process.argv.slice(2);if(!directory)throw new Error('Directory required')
const id='s-00000000-0000-4000-8000-000000000000',storage=new SnapshotStorage({directory,maxBytes:1024*1024,physicalFence:new PhysicalDirectoryFence({directory,minFreeBytes:4096})}),file=path.join(directory,'snapshots',id,'manifest.json')
if(mode==='initial'){storage.reserve(id,{worldId:'world',allowanceBytes:131072});fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});storage.publishManifest(id,file,{id,generation:1},{maxBytes:131072});console.log(JSON.stringify({status:storage.status(),manifest:JSON.parse(fs.readFileSync(file,'utf8'))}))}
else{let error;try{storage.publishManifest(id,file,{id,generation:2,payload:'x'.repeat(60000)},{maxBytes:131072})}catch(caught){error={code:caught.code??null,message:caught.message}}console.log(JSON.stringify({error,status:storage.status(),manifest:JSON.parse(fs.readFileSync(file,'utf8'))}))}
