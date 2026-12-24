import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const inFlight = new WeakMap()
/** Build only the small standalone Node/GNU-tar helper if its source-bound tag is absent. */
export function ensureHelperImage(backend) {
  if (!inFlight.has(backend)) inFlight.set(backend, ensure(backend).finally(() => inFlight.delete(backend)))
  return inFlight.get(backend)
}
async function ensure(backend) {
  const dockerfile = await readFile(join(root, 'Dockerfile.helper'))
  const sourceDigest = `sha256:${createHash('sha256').update(dockerfile).digest('hex')}`
  const tag = `worlds-helper:${sourceDigest.slice(7, 31)}`
  try {
    const info = JSON.parse(await backend.run(['image', 'inspect', tag]))[0]
    if (!/^sha256:[a-f0-9]{64}$/.test(info.Id) || info.Config.Labels?.['dev.worlds.helper-source'] !== sourceDigest) throw new Error('Existing helper source identity mismatch')
    return info.Id
  } catch (error) {
    if (!/No such image|not found/i.test(error.message)) throw error
  }
  const directory = await mkdtemp(join(tmpdir(), 'worlds-public-helper-'))
  try {
    await writeFile(join(directory, 'Dockerfile'), dockerfile)
    await backend.run(['build', '--label', `dev.worlds.helper-source=${sourceDigest}`, '-t', tag, directory], { timeout: 240000 })
    const info = JSON.parse(await backend.run(['image', 'inspect', tag]))[0]
    if (!/^sha256:[a-f0-9]{64}$/.test(info.Id) || info.Config.Labels?.['dev.worlds.helper-source'] !== sourceDigest) throw new Error('Built helper identity mismatch')
    return info.Id
  } finally { await rm(directory, { recursive: true, force: true }) }
}
