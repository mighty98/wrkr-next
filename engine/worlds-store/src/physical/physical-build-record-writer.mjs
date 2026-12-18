import fs from 'node:fs'
import { BuildRecordStore } from '@thewrkr/worlds-store/build/build-record-store'
import { PhysicalDirectoryFence } from '@thewrkr/worlds-store/physical/physical-directory-fence'

const [mode, directory] = process.argv.slice(2)
if (!directory) throw new Error('Directory required')
fs.mkdirSync(directory, { recursive:true, mode:0o700 })
const id = 'a'.repeat(64), digest = 'sha256:' + 'b'.repeat(64)
const fence = new PhysicalDirectoryFence({ directory, minFreeBytes:4096 })
const store = new BuildRecordStore({ directory, maxBytes:3 * 1024 * 1024, physicalFence:fence })
if (mode === 'initial') {
  store.reserve(id,digest)
  store.write(id,'job',{ id, inputDigest:digest, status:'completed', generation:1, payload:'initial' })
  console.log(JSON.stringify({ status:store.status(), record:JSON.parse(fs.readFileSync(store.file.replace('.build-record-budget.json',id+'.json'),'utf8')) }))
} else {
  let error
  try { store.write(id,'job',{ id, inputDigest:digest, status:'completed', generation:2, payload:'x'.repeat(60000) }) } catch (caught) { error={ code:caught.code??null, message:caught.message } }
  console.log(JSON.stringify({ error, status:store.status(), record:JSON.parse(fs.readFileSync(store.file.replace('.build-record-budget.json',id+'.json'),'utf8')) }))
}
