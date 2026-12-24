import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export async function quiesceProviderCoverage({ directory = process.env.WORLDS_PROVIDER_RUNTIME_DIRECTORY ?? '/tmp/worlds-provider' } = {}) {
  const state = JSON.parse(await readFile(join(directory, 'status.json'), 'utf8'))
  const address = new URL(state.admin)
  if (address.protocol !== 'http:' || address.hostname !== '127.0.0.1' || !address.port || address.username || address.password || address.pathname !== '/' || address.search || address.hash) throw new Error('Provider admin must be the owned loopback listener')
  const token = await readFile(join(directory, 'admin-token'), 'utf8')
  const response = await fetch(new URL('/quiesce-coverage', address), { method: 'POST', headers: { authorization: `Bearer ${token}` }, redirect: 'error', signal: AbortSignal.timeout(5000) })
  if (!response.ok) throw new Error(`Provider coverage probe returned ${response.status}`)
  const result = await response.json()
  if (result.worldId !== state.worldId || result.contractDigest !== state.contractDigest || result.quiescent !== true) throw new Error('Provider coverage scope mismatch')
  return result
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 3 || process.argv[2] !== 'quiesce-coverage') throw new Error('Usage: provider-cell-client.mjs quiesce-coverage')
  console.log(JSON.stringify(await quiesceProviderCoverage()))
}
