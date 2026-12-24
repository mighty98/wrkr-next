import { mkdir, readFile, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { GitBoundary } from '@thewrkr/worlds-boundary/core/git-boundary'
import { server, listen, closeServer, secret, authorized, json } from '@thewrkr/worlds-boundary/core/boundary-store'

const directory = process.env.WORLDS_STATE_DIRECTORY ?? '/data', worldId = process.env.WORLDS_WORLD_ID
const repositories = JSON.parse(process.env.WORLDS_GIT_REPOSITORIES ?? 'null')
if (process.env.WORLDS_PARENT_WORLD_ID) {
  if (process.env.WORLDS_GIT_RESTORE !== 'owned-volume') throw new Error('Git fork requires explicit owned-volume restore')
  GitBoundary.restoreOwnedVolume({ directory, fromWorldId: process.env.WORLDS_PARENT_WORLD_ID, worldId, repositories })
}
const boundary = new GitBoundary({ directory, worldId, repositories })
const runtimeDirectory = '/tmp/worlds-git', token = secret()
await mkdir(runtimeDirectory, { recursive: true, mode: 0o700 })
let admin, closed = false
const close = async () => {
  if (closed) return; closed = true
  const outcomes = await Promise.allSettled([boundary.close(), admin && closeServer(admin)])
  await rm(join(runtimeDirectory, 'admin-token'), { force: true }); await rm(join(runtimeDirectory, 'status.json'), { force: true })
  if (outcomes.some(outcome => outcome.status === 'rejected')) throw new Error('Git cell cleanup incomplete')
}
try {
  const data = await boundary.start({ host: '0.0.0.0', port: Number(process.env.WORLDS_GIT_PORT ?? 8080) })
  admin = server(async (request, response) => {
    if (request.headers.origin || !authorized(request, token)) return json(response, 401, { error: 'Unauthorized' })
    if (request.method === 'GET' && request.url === '/status') return json(response, 200, await boundary.inspect())
    if (request.method === 'POST' && request.url === '/quiesce') return json(response, 200, await boundary.quiesce())
    if (request.method === 'POST' && request.url === '/resume') { boundary.resume(); return json(response, 200, { resumed: true }) }
    return json(response, 404, { error: 'Unknown Git control route' })
  })
  const control = await listen(admin, '127.0.0.1', Number(process.env.WORLDS_GIT_ADMIN_PORT ?? 9093))
  await writeFile(join(runtimeDirectory, 'admin-token'), token, { mode: 0o600 })
  await writeFile(join(runtimeDirectory, 'status.json'), JSON.stringify({ worldId, contractDigest: boundary.contractDigest, data, admin: control }), { mode: 0o600 })
  console.log(JSON.stringify({ event: 'git.ready', worldId, contractDigest: boundary.contractDigest }))
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => close().then(() => process.exit(0), () => process.exit(1)))
} catch (error) { await close(); throw error }
