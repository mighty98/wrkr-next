import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, mkdir, readFile, writeFile, rm, cp } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { request } from 'node:http'
import { GitBoundary } from '../src/core/git-boundary.mjs'
const WIN_SKIP = process.platform === 'win32' ? 'needs POSIX symlinks, file modes or process groups (Linux or macOS); skipped on Windows' : false;
const execute = promisify(execFile)
const repositories = [{ id: 'fixture', allowPush: true }, { id: 'readonly' }]
async function fixture() { const directory = await mkdtemp(join(tmpdir(), 'worlds-git-')); return { directory, git: (args, cwd = directory) => execute('git', ['-c', 'credential.helper=', '-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', ...args], { cwd, env: { PATH: process.env.PATH, HOME: directory, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' }, timeout: 10000, maxBuffer: 1048576 }) } }
test('real Git smart HTTP supports clone, push, fetch and independent readback with explicit repository access', async () => {
  const f = await fixture(); let boundary
  try {
    boundary = new GitBoundary({ directory: join(f.directory, 'state'), worldId: 'world', repositories })
    const url = await boundary.start(), first = join(f.directory, 'first'), second = join(f.directory, 'second')
    await f.git(['clone', `${url}/fixture.git`, first]); await writeFile(join(first, 'README.txt'), 'first\n'); await f.git(['add', 'README.txt'], first); await f.git(['commit', '-m', 'first'], first); await f.git(['push', 'origin', 'HEAD:main'], first)
    await f.git(['clone', `${url}/fixture.git`, second]); assert.equal(await readFile(join(second, 'README.txt'), 'utf8'), 'first\n')
    await writeFile(join(first, 'README.txt'), 'second\n'); await f.git(['commit', '-am', 'second'], first); await f.git(['push', 'origin', 'HEAD:main'], first)
    await f.git(['fetch', 'origin'], second); await f.git(['reset', '--hard', 'origin/main'], second); assert.equal(await readFile(join(second, 'README.txt'), 'utf8'), 'second\n')
    await assert.rejects(f.git(['push', `${url}/readonly.git`, 'HEAD:main'], first), /403/)
    for (const path of ['/missing.git/info/refs?service=git-upload-pack', '/fixture.git/HEAD', '/fixture.git/config', '/fixture.git/info/refs?service=git-upload-archive']) assert.equal((await fetch(url + path)).status, 404)
    const state = await boundary.quiesce(); assert.equal(state.quiescent, true); assert.equal(state.ambiguousCount, 0)
    assert.ok(state.operations.some(operation => operation.service === 'git-receive-pack' && !operation.discovery && operation.status === 'completed'))
    assert.equal(state.repositories[0].refs[0].split(' ')[1], (await f.git(['rev-parse', 'HEAD'], first)).stdout.trim())
    assert.equal((await fetch(`${url}/fixture.git/info/refs?service=git-upload-pack`)).status, 503)
  } finally { await boundary?.close(); await rm(f.directory, { recursive: true, force: true }) }
})

test('cold copied Git state requires explicit rebind and retains object/ref independence', async () => {
  const f = await fixture(), original = join(f.directory, 'state'), copied = join(f.directory, 'copy'); let source, fork
  try {
    source = new GitBoundary({ directory: original, worldId: 'source', repositories }); const url = await source.start(), checkout = join(f.directory, 'checkout')
    await f.git(['clone', `${url}/fixture.git`, checkout]); await writeFile(join(checkout, 'value'), 'checkpoint'); await f.git(['add', 'value'], checkout); await f.git(['commit', '-m', 'checkpoint'], checkout); await f.git(['push', 'origin', 'HEAD:main'], checkout)
    const expected = (await source.quiesce()).repositories[0].refs; await source.close(); source = null
    await cp(original, copied, { recursive: true })
    assert.throws(() => new GitBoundary({ directory: copied, worldId: 'fork', repositories }), /explicit world scope restore/)
    assert.throws(() => GitBoundary.restoreOwnedVolume({ directory: copied, fromWorldId: 'source', worldId: 'fork', repositories: [{ id: 'fixture', allowPush: false }] }), /policy mismatch/)
    GitBoundary.restoreOwnedVolume({ directory: copied, fromWorldId: 'source', worldId: 'fork', repositories })
    assert.equal(GitBoundary.restoreOwnedVolume({ directory: copied, fromWorldId: 'source', worldId: 'fork', repositories }).alreadyRestored, true)
    fork = new GitBoundary({ directory: copied, worldId: 'fork', repositories }); const forkUrl = await fork.start()
    assert.deepEqual((await fork.inspect()).repositories[0].refs, expected); assert.equal((await fork.inspect()).operations.length, 0)
    await writeFile(join(checkout, 'value'), 'fork'); await f.git(['commit', '-am', 'fork'], checkout); await f.git(['push', `${forkUrl}/fixture.git`, 'HEAD:main'], checkout)
    source = new GitBoundary({ directory: original, worldId: 'source', repositories }); await source.initialize()
    assert.deepEqual((await source.inspect()).repositories[0].refs, expected); assert.notDeepEqual((await fork.inspect()).repositories[0].refs, expected)
  } finally { await Promise.all([source?.close(), fork?.close()]); await rm(f.directory, { recursive: true, force: true }) }
})

test('process timeout/output/concurrency bounds terminate only owned CGI process groups', { skip: WIN_SKIP }, async t => {
  const f = await fixture(), fake = join(f.directory, 'fake-git'); let boundary, stage='setup'
  try {
    await writeFile(fake, `#!${process.execPath}\nif(process.argv.includes('output'))process.stdout.write(Buffer.alloc(4096));setTimeout(()=>{},30000);\n`, { mode: 0o700 })
    boundary = new GitBoundary({ directory: join(f.directory, 'state'), worldId: 'world', repositories, gitBinary: fake, maxProcesses: 1, timeoutMs: 150, maxResponseBytes: 1024 })
    stage='timeout'; const timed = assert.rejects(boundary.run(['wait']), /timed out/)
    await assert.rejects(boundary.run(['second']), /capacity/); await timed
    assert.equal(boundary.jobs.size, 0)
    stage='output'; await assert.rejects(boundary.run(['output'], { timeoutMs: 3000 }), /response exceeded/); assert.equal(boundary.jobs.size, 0)
    stage='close'; const pending = assert.rejects(boundary.run(['wait']), /failed/); await boundary.close(); await pending; assert.equal(boundary.jobs.size, 0)
  } catch(error) { t.diagnostic(JSON.stringify({stage,error:error.message,jobs:[...(boundary?.jobs??[])].map(job=>({pid:job.child.pid,exitCode:job.child.exitCode,signalCode:job.child.signalCode,closed:job.closed,terminationError:job.terminationError?{code:job.terminationError.code,message:job.terminationError.message}:null}))}));throw error; } finally { await boundary?.close(); await rm(f.directory, { recursive: true, force: true }) }
})

test('HTTP admission bounds pending bodies and rejects overflow before invoking Git', async () => {
  const f = await fixture(); let boundary, pending
  try {
    boundary = new GitBoundary({ directory: join(f.directory, 'state'), worldId: 'world', repositories, maxProcesses: 1, maxRequestBytes: 4, timeoutMs: 5000 })
    const url = await boundary.start()
    pending = request(`${url}/fixture.git/git-upload-pack`, { method: 'POST', headers: { 'content-type': 'application/x-git-upload-pack-request' } }); pending.on('error', () => {}); pending.flushHeaders(); pending.write('x')
    while (!boundary.admitted) await new Promise(resolve => setTimeout(resolve, 5))
    assert.equal((await fetch(`${url}/fixture.git/info/refs?service=git-upload-pack`)).status, 503)
    pending.destroy(); while (boundary.admitted) await new Promise(resolve => setTimeout(resolve, 5))
    const response = await fetch(`${url}/fixture.git/git-upload-pack`, { method: 'POST', headers: { 'content-type': 'application/x-git-upload-pack-request' }, body: 'oversized' }).catch(() => null)
    if (response) assert.equal(response.status, 413)
    assert.equal(boundary.store.state.operations.length, 0)
  } finally { pending?.destroy(); await boundary?.close(); await rm(f.directory, { recursive: true, force: true }) }
})

test('denied process-group termination rejects safely and retains ownership until a verified close retry', { skip: WIN_SKIP }, async t => {
  const f = await fixture(), fake = join(f.directory, 'denied-git'); let boundary, restore
  try {
    await writeFile(fake, `#!${process.execPath}\nprocess.stdout.write(Buffer.alloc(4096));setInterval(()=>{},1000);\n`, { mode: 0o700 })
    boundary = new GitBoundary({ directory: join(f.directory, 'state'), worldId: 'world', repositories, gitBinary: fake, timeoutMs: 3000, maxResponseBytes: 1024 })
    const operation = boundary.run(['output']), job = [...boundary.jobs][0], original = process.kill.bind(process)
    const mock = t.mock.method(process, 'kill', (pid, signal) => { if (pid === -job.child.pid) throw Object.assign(new Error('denied fixture'), { code: 'EPERM' }); return original(pid, signal) })
    restore = () => mock.mock.restore()
    await assert.rejects(operation, /termination failed; cleanup unverified/)
    assert.equal(boundary.jobs.size, 1); assert.equal(boundary.poisoned, true)
    await assert.rejects(boundary.close(), /cleanup unverified/); assert.equal(boundary.closed, false)
    restore(); restore = null; await boundary.close()
    assert.equal(boundary.jobs.size, 0); assert.equal(boundary.closed, true)
  } finally { restore?.(); await boundary?.close(); await rm(f.directory, { recursive: true, force: true }) }
})


test('cleanup terminates descendants holding pipes after their process-group leader exits', { skip: WIN_SKIP,  timeout: 10000 }, async () => {
  const f = await fixture(), fake = join(f.directory, 'descendant-git'); let boundary, job
  try {
    await writeFile(fake, `#!${process.execPath}\nconst {spawn}=require('node:child_process');spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:['ignore',1,2]}).unref();process.exit(0);\n`, { mode: 0o700 })
    boundary = new GitBoundary({ directory: join(f.directory, 'state'), worldId: 'world', repositories, gitBinary: fake, timeoutMs: 5000 })
    const pending = assert.rejects(boundary.run(['wait']), /failed: process stopped during cleanup/)
    job = [...boundary.jobs][0]
    await new Promise(resolve => job.child.once('exit', resolve))
    assert.equal(job.child.exitCode, 0); assert.equal(job.closed, false); assert.equal(boundary.jobs.size, 1)
    await boundary.close(); await pending
    assert.equal(job.closed, true); assert.equal(boundary.jobs.size, 0); assert.equal(boundary.closed, true)
  } finally { await boundary?.close(); await rm(f.directory, { recursive: true, force: true }) }
})
