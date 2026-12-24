import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, copyFile, stat, rm, readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes, createDecipheriv } from 'node:crypto'
import { createServer } from 'node:http'
import { BrowserPlane } from '../src/core/browser.mjs'
import { SecretStore } from '../src/core/secrets.mjs'
const WIN_SKIP = process.platform === 'win32' ? 'needs POSIX symlinks, file modes or process groups (Linux or macOS); skipped on Windows' : false;

function decryptTrace(bytes, key, aad) {
  const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12))
  decipher.setAuthTag(bytes.subarray(12, 28)); decipher.setAAD(Buffer.from(aad))
  return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()])
}

async function fixture(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'worlds-browser-'))
  const plane = new BrowserPlane({ directory, encryptionKey: randomBytes(32), ...options })
  t.after(async () => { await plane.close(); await rm(directory, { recursive: true, force: true }) })
  return plane
}
function fakeLauncher() {
  const contexts = []; let launches = 0
  const launcher = async () => { launches++; return { newContext: async options => {
    let state = options.storageState ?? { cookies: [{ name: 'test', value: 'secret-session-value' }], origins: [] }
    const page = { screenshot: async () => Buffer.alloc(1100, 7), goto: async () => ({ status: () => 200 }), url: () => 'http://app.test/',
      locator: () => ({ innerText: async () => 'hello', click: async () => {}, fill: async () => {} }) }
    const context = { options, setDefaultTimeout() {}, route: async (_, route) => { context.routeHandler = route },
      routeWebSocket: async (_, route) => { context.socketHandler = route },
      tracing: { start: async () => {}, startChunk: async () => {}, stopChunk: async ({ path }) => { const { writeFile } = await import('node:fs/promises'); await writeFile(path, 'fake trace chunk') }, stop: async ({ path }) => { const { writeFile } = await import('node:fs/promises'); await writeFile(path, 'fake trace') } },
      newPage: async () => page, on() {}, close: async () => { context.closed = true }, storageState: async () => state }
    contexts.push(context); return context
  }, close: async () => {} } }
  return { launcher, contexts, launches: () => launches }
}
test('browser actor sessions share one process, bound frames, isolate and encrypt checkpoints', { skip: WIN_SKIP }, async t => {
  const fake = fakeLauncher(); const plane = await fixture(t, { launcher: fake.launcher, maxFrames: 2, maxFrameBytes: 2200 })
  await Promise.all(['alice', 'bob'].map(actorId => plane.createActor({ worldId: 'world', actorId, allowedOrigins: ['http://app.test'] })))
  assert.equal(fake.launches(), 1); assert.equal(fake.contexts.length, 2)
  await assert.rejects(plane.createActor({ worldId: 'world', actorId: 'alice', allowedOrigins: [] }), /already exists/)
  await assert.rejects(plane.action('world', 'alice', { type: 'goto', url: 'https://outside.test' }), /denied/)
  for (let i = 0; i < 8; i++) await plane.action('world', 'alice', { type: 'frame' })
  const frames = plane.frames('world', 'alice'); assert.equal(frames.frames.length, 2); assert.equal(frames.bufferedBytes, 2200)
  assert.equal(plane.frames('world', 'bob').frames.length, 0)
  const checkpoint = await plane.checkpoint('world', 'alice')
  assert.equal((await readFile(checkpoint.path)).includes(Buffer.from('secret-session-value')), false)
  assert.equal((await stat(checkpoint.path)).mode & 0o777, 0o600)
  await copyFile(checkpoint.path, plane._statePath('world', 'bob'))
  await assert.rejects(plane._loadState('world', 'bob'))
  assert.notEqual(plane._statePath('a.b', 'c'), plane._statePath('a', 'b.c'))
  const receipt = await plane.destroyActor('world', 'alice', { preserveCheckpoint: true }); assert.equal(receipt.destroyed, true)
  await plane.createActor({ worldId: 'world', actorId: 'alice', allowedOrigins: ['http://app.test'], restore: true })
  assert.equal(fake.contexts[2].options.storageState.cookies[0].value, 'secret-session-value')
  const destroyed = await plane.destroyWorld('world'); assert.equal(destroyed.destroyed, true); assert.equal(destroyed.actors.length, 2)
  await assert.rejects(readFile(checkpoint.path), /ENOENT/)
})
test('browser policy intercepts subresources and sockets with exact origins; rejects invalid scopes and budgets', async t => {
  const fake = fakeLauncher(); const plane = await fixture(t, { launcher: fake.launcher, maxActors: 1 })
  await assert.rejects(plane.createActor({ actorId: 'actor', allowedOrigins: [] }), /identifier/)
  await assert.rejects(plane.createActor({ worldId: '../bad', actorId: 'actor', allowedOrigins: [] }), /identifier/)
  await assert.rejects(plane.createActor({ worldId: 'world', actorId: 'actor', allowedOrigins: ['http://app.test/path'] }), /exact origins/)
  await plane.createActor({ worldId: 'world', actorId: 'actor', allowedOrigins: ['http://app.test'] })
  await assert.rejects(plane.createActor({ worldId: 'other', actorId: 'actor', allowedOrigins: [] }), /limit/)
  let result
  for (const [url, expected] of [['http://app.test/a', 'continued'], ['http://app.test:8080/a', 'aborted'], ['http://other.test', 'aborted']]) {
    await fake.contexts[0].routeHandler({ request: () => ({ url: () => url }), continue: async () => { result = 'continued' }, abort: async () => { result = 'aborted' } })
    assert.equal(result, expected)
  }
  fake.contexts[0].socketHandler({ url: () => 'ws://app.test/socket', connectToServer: () => { result = 'connected' }, close: () => { result = 'closed' } }); assert.equal(result, 'connected')
  fake.contexts[0].socketHandler({ url: () => 'wss://other.test/socket?secret=hidden', close: () => { result = 'closed' } }); assert.equal(result, 'closed')
  assert.equal(JSON.stringify(plane.events('world', 'actor')).includes('secret'), false)
  assert.throws(() => plane.startFrames('world', 'actor', { intervalMs: 1 }), /interval/)
  assert.throws(() => plane.frames('world', 'actor', { after: -1 }), /cursor/)
})
test('failed browser launch releases reservation and permits a retry', async t => {
  const fake = fakeLauncher(); let attempts = 0
  const plane = await fixture(t, { launcher: async () => { if (!attempts++) throw new Error('unavailable'); return fake.launcher() } })
  const spec = { worldId: 'world', actorId: 'actor', allowedOrigins: [] }
  await assert.rejects(plane.createActor(spec), /unavailable/)
  await plane.createActor(spec)
  assert.equal(plane.actors.size, 1)
})

test('checkpoint fork binds source digest and scope, enforces target origins and refuses replacement', { skip: WIN_SKIP }, async t => {
  const fake = fakeLauncher(), plane = await fixture(t, { launcher: fake.launcher, encryptTraces: true })
  const secrets = new SecretStore({ directory: join(plane.directory, 'secrets'), key: randomBytes(32) }); t.after(() => secrets.close()); plane.secretStore = secrets
  const state = { cookies: [{ name: 'session', value: 'fork-owned-secret', domain: 'app.test', path: '/', expires: -1, httpOnly: true, secure: false, sameSite: 'Lax' }], origins: [] }
  const ref = secrets.put({ name: 'source-session', value: JSON.stringify(state), scope: { namespace: 'browser-storage', worldId: 'source', actor: 'alice' } })
  await plane.createActor({ worldId: 'source', actorId: 'alice', allowedOrigins: ['http://app.test'], initialStateRef: ref })
  const source = await plane.checkpoint('source', 'alice'), original = await readFile(source.path)
  const spec = { source, worldId: 'fork', actorId: 'alice', allowedOrigins: ['http://app.test'] }
  await assert.rejects(plane.forkCheckpoint({ ...spec, source: { ...source, actorId: 'wrong' } }), /Source browser checkpoint/)
  await assert.rejects(plane.forkCheckpoint({ ...spec, source: { ...source, digest: 'sha256:' + '0'.repeat(64) } }), /Source browser checkpoint/)
  await assert.rejects(plane.forkCheckpoint({ ...spec, allowedOrigins: ['http://other.test'] }), /target actor policy/)
  await assert.rejects(readFile(plane._statePath('fork', 'alice')), /ENOENT/)
  const results = await Promise.allSettled([plane.forkCheckpoint(spec), plane.forkCheckpoint(spec)])
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1)
  assert.equal(results.filter(result => result.status === 'rejected').length, 1)
  const copied = results.find(result => result.status === 'fulfilled').value
  assert.equal(copied.source.digest, source.digest)
  assert.notEqual(copied.digest, source.digest)
  assert.deepEqual(await readFile(source.path), original)
  const bytes = await readFile(copied.path)
  assert.equal(bytes.includes(Buffer.from('fork-owned-secret')), false)
  assert.equal((await stat(copied.path)).mode & 0o777, 0o600)
  assert.throws(() => decryptTrace(bytes, plane.key, 'source/alice'))
  assert.deepEqual(JSON.parse(decryptTrace(bytes, plane.key, 'fork/alice')), state)
  await assert.rejects(plane.forkCheckpoint(spec), /EEXIST/)
  assert.deepEqual(await readFile(copied.path), bytes)
  assert.equal((await readdir(plane.directory)).some(name => name.endsWith('.tmp')), false)
  await plane.createActor({ worldId: 'fork', actorId: 'alice', allowedOrigins: ['http://app.test'], restore: true })
  assert.deepEqual(fake.contexts.at(-1).options.storageState, state)
  await plane.destroyWorld('fork')
  assert.deepEqual(await readFile(source.path), original)
  await plane.destroyWorld('source')
})

test('initial actor storage is secret-scoped and origin-bounded; authenticated trace artifacts are encrypted', { skip: WIN_SKIP }, async t => {
  const fake = fakeLauncher(); const events = []
  const plane = await fixture(t, { launcher: fake.launcher, encryptTraces: true, onEvidence: value => events.push(value) })
  const secrets = new SecretStore({ directory: join(plane.directory, 'secrets'), key: randomBytes(32) }); t.after(() => secrets.close()); plane.secretStore = secrets
  const put = (value, actor = 'alice') => secrets.put({ name: 'initial-storage', value: JSON.stringify(value), scope: { namespace: 'browser-storage', worldId: 'world', actor } })
  const state = { cookies: [{ name: 'session', value: 'owned-cookie-sentinel', domain: 'app.test', path: '/', expires: -1, httpOnly: true, secure: false, sameSite: 'Lax' }], origins: [] }
  const ref = put(state)
  const spec = { worldId: 'world', actorId: 'alice', allowedOrigins: ['http://app.test'] }
  await assert.rejects(plane.createActor({ ...spec, actorId: 'bob', initialStateRef: ref }), /actor scope/)
  await assert.rejects(plane.createActor({ ...spec, initialStateRef: put({ ...state, cookies: [{ ...state.cookies[0], domain: '.app.test' }] }) }), /actor scope/)
  await assert.rejects(plane.createActor({ ...spec, initialStateRef: put({ cookies: [], origins: [{ origin: 'http://outside.test', localStorage: [] }] }) }), /actor scope/)
  assert.equal(fake.launches(), 0)
  await plane.createActor({ ...spec, initialStateRef: ref })
  assert.equal(fake.contexts[0].options.storageState.cookies[0].value, 'owned-cookie-sentinel')
  const trace = await plane.traceSegment('world', 'alice'), bytes = await readFile(trace.path)
  assert.equal(bytes.includes(Buffer.from('fake trace chunk')), false)
  assert.equal(decryptTrace(bytes, plane.key, trace.encryption.aad).toString(), 'fake trace chunk')
  assert.throws(() => decryptTrace(bytes, plane.key, 'worlds:browser-trace:v1:world/bob'))
  assert.equal((await stat(trace.path)).mode & 0o777, 0o600)
  assert.equal(JSON.stringify(events).includes('owned-cookie-sentinel'), false)
  await plane.destroyWorld('world')
  assert.equal((await readdir(plane.directory)).some(name => name.endsWith('.trace.zip')), false)
})

test('failed authenticated trace export removes partial plaintext', async t => {
  const fake = fakeLauncher(), plane = await fixture(t, { launcher: fake.launcher, encryptTraces: true })
  await plane.createActor({ worldId: 'world', actorId: 'alice', allowedOrigins: [] })
  fake.contexts[0].tracing.stopChunk = async ({ path }) => { await writeFile(path, 'partial-sensitive-trace'); throw new Error('transport interrupted') }
  await assert.rejects(plane.traceSegment('world', 'alice'), /transport interrupted/)
  assert.equal((await readdir(plane.directory)).some(name => name.endsWith('.trace.zip')), false)
})

const real = process.env.WORLDS_REAL_BROWSER === '1'
test('real Chromium: interactive DOM, actor cookie isolation, encrypted restore, screenshots, trace, and bounded live frames', { skip: !real && 'Set WORLDS_REAL_BROWSER=1 with an installed Chromium', timeout: 60_000 }, async t => {
  const started = performance.now()
  const mark = phase => t.diagnostic(`browser phase ${phase}: ${(performance.now() - started).toFixed(1)} ms`)
  mark("start")
  let plane, authenticated
  let forbiddenRequests = 0
  const forbidden = createServer((req, res) => { forbiddenRequests++; res.end('unexpected') })
  await new Promise(resolve => forbidden.listen(0, '127.0.0.1', resolve))
  const forbiddenOrigin = `http://127.0.0.1:${forbidden.address().port}`
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'text/html')
    res.end(`<input id="name"><button id="save" onclick="document.cookie='actor='+document.querySelector('#name').value; localStorage.setItem('actor',document.querySelector('#name').value);document.querySelector('#value').textContent=document.cookie">Save</button><div id="value">${req.headers.cookie ?? 'none'}</div><img src="${forbiddenOrigin}/blocked"><div id="local"></div><script>document.querySelector('#local').textContent=localStorage.getItem('actor')||'none'</script>`)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    // Close clients before listeners; timeout recovery must not wait on browser-held sockets.
    try { await authenticated?.close(); await plane?.close() }
    finally {
      server.closeAllConnections(); forbidden.closeAllConnections()
      await Promise.all([new Promise(resolve => server.close(resolve)), new Promise(resolve => forbidden.close(resolve))])
    }
  })
  const allowed = `http://127.0.0.1:${server.address().port}`
  plane = await fixture(t, { launchOptions: process.env.WORLDS_CHROMIUM_PATH ? { executablePath: process.env.WORLDS_CHROMIUM_PATH } : { channel: 'chrome' }, maxFrames: 2 })
  await plane.createActor({ worldId: 'real', actorId: 'alice', allowedOrigins: [allowed] })
  await plane.createActor({ worldId: 'real', actorId: 'bob', allowedOrigins: [allowed] })
  mark("actors-created")
  await plane.action('real', 'alice', { type: 'goto', url: allowed })
  await plane.action('real', 'alice', { type: 'fill', selector: '#name', value: 'alice' })
  await plane.action('real', 'alice', { type: 'click', selector: '#save' })
  assert.equal((await plane.action('real', 'alice', { type: 'text', selector: '#value' })).text, 'actor=alice')
  await plane.action('real', 'bob', { type: 'goto', url: allowed })
  assert.equal((await plane.action('real', 'bob', { type: 'text', selector: '#value' })).text, 'none')
  mark("cookie-isolation")
  const screenshot = await plane.action('real', 'alice', { type: 'screenshot' })
  assert.equal((await readFile(screenshot.path)).subarray(1, 4).toString(), 'PNG')
  const frameStarted=performance.now();plane.startFrames('real', 'alice', { intervalMs: 250, durationMs: 10000 })
  let frames;const frameDeadline=Date.now()+10000;
  try{do{frames=plane.frames('real','alice');assert.equal(frames.error,null);if((frames.frames.at(-1)?.sequence??0)>=3)break;await new Promise(resolve=>setTimeout(resolve,50));}while(Date.now()<frameDeadline);}finally{plane.stopFrames('real','alice');}
  t.diagnostic(`three live frame captures observed in ${(performance.now()-frameStarted).toFixed(1)} ms`)
  assert.ok((frames.frames.at(-1)?.sequence??0)>=3,'Three captures required to exercise two-frame eviction');assert.equal(frames.frames.length,2);assert.equal(frames.frames[1].sequence-frames.frames[0].sequence,1);assert.ok(frames.bufferedBytes<=plane.maxFrameBytes)
  const checkpoint = await plane.checkpoint('real', 'alice')
  mark("frames-and-checkpoint")
  assert.equal((await readFile(checkpoint.path)).includes(Buffer.from('alice')), false)
  const destroyed = await plane.destroyActor('real', 'alice', { preserveCheckpoint: true })
  assert.equal((await readFile(destroyed.tracePath)).subarray(0, 2).toString(), 'PK')
  await plane.createActor({ worldId: 'real', actorId: 'alice', allowedOrigins: [allowed], restore: true })
  await plane.action('real', 'alice', { type: 'goto', url: allowed })
  assert.equal((await plane.action('real', 'alice', { type: 'text', selector: '#value' })).text, 'actor=alice')
  assert.equal((await plane.action('real', 'alice', { type: 'text', selector: '#local' })).text, 'alice')
  mark("restored-state")
  const firstSegment = await plane.traceSegment('real', 'alice')
  assert.equal((await readFile(firstSegment.path)).subarray(0, 2).toString(), 'PK')
  assert.equal((await stat(firstSegment.path)).size, firstSegment.bytes)
  assert.match(firstSegment.digest, /^sha256:[a-f0-9]{64}$/)
  await plane.action('real', 'alice', { type: 'fill', selector: '#name', value: 'alice-again' })
  await plane.action('real', 'alice', { type: 'click', selector: '#save' })
  const secondSegment = await plane.traceSegment('real', 'alice')
  assert.equal((await readFile(secondSegment.path)).subarray(0, 2).toString(), 'PK')
  assert.notEqual(firstSegment.path, secondSegment.path)
  assert.notEqual(firstSegment.digest, secondSegment.digest)
  assert.equal((await plane.action('real', 'alice', { type: 'text', selector: '#value' })).text, 'actor=alice-again')
  assert.equal(forbiddenRequests, 0)
  mark("plain-assertions")
  assert.ok(plane.events('real', 'alice').some(event => event.type === 'network-denied'))
  // Time actual protocol cleanup stages without changing their deadlines or results.
  for(const actor of plane.actors.values()){
    for(const [owner,method]of [[actor.context.tracing,'stop'],[actor.context,'close']]){
      const original=owner[method].bind(owner);
      owner[method]=async(...args)=>{const start=performance.now();mark(`cleanup-${actor.actorId}-${method}-start`);try{return await original(...args);}finally{t.diagnostic(`cleanup ${actor.actorId} ${method}: ${(performance.now()-start).toFixed(1)} ms`);}};
    }
  }
  mark('world-cleanup-start')
  assert.equal((await plane.destroyWorld('real')).destroyed, true)
  mark('world-cleanup-finished')
  await plane.close()
  mark("first-browser-closed")
  authenticated = await fixture(t, { launchOptions: process.env.WORLDS_CHROMIUM_PATH ? { executablePath: process.env.WORLDS_CHROMIUM_PATH } : { channel: 'chrome' }, encryptTraces: true })
  const secrets = new SecretStore({ directory: join(authenticated.directory, 'secrets'), key: randomBytes(32) }); t.after(() => secrets.close()); authenticated.secretStore = secrets
  const initialStateRef = secrets.put({ name: 'actor-storage', value: JSON.stringify({ cookies: [{ name: 'actor', value: 'issued-session-sentinel', domain: '127.0.0.1', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' }], origins: [{ origin: allowed, localStorage: [{ name: 'actor', value: 'initial-local-state' }] }] }), scope: { namespace: 'browser-storage', worldId: 'authenticated', actor: 'alice' } })
  await authenticated.createActor({ worldId: 'authenticated', actorId: 'alice', allowedOrigins: [allowed], initialStateRef })
  await authenticated.createActor({ worldId: 'authenticated', actorId: 'bob', allowedOrigins: [allowed] })
  mark("authenticated-actors-created")
  for (const actor of ['alice', 'bob']) await authenticated.action('authenticated', actor, { type: 'goto', url: allowed })
  assert.equal((await authenticated.action('authenticated', 'alice', { type: 'text', selector: '#value' })).text, 'actor=issued-session-sentinel')
  assert.equal((await authenticated.action('authenticated', 'alice', { type: 'text', selector: '#local' })).text, 'initial-local-state')
  mark("authenticated-readback")
  assert.equal((await authenticated.action('authenticated', 'bob', { type: 'text', selector: '#value' })).text, 'none')
  const encryptedTrace = await authenticated.traceSegment('authenticated', 'alice')
  assert.equal(decryptTrace(await readFile(encryptedTrace.path), authenticated.key, encryptedTrace.encryption.aad).subarray(0, 2).toString(), 'PK')
  const authenticatedCheckpoint = await authenticated.checkpoint('authenticated', 'alice')
  mark("authenticated-trace-checkpoint")
  const fork = await authenticated.forkCheckpoint({ source: authenticatedCheckpoint, worldId: 'forked', actorId: 'alice', allowedOrigins: [allowed] })
  assert.equal(fork.source.digest, authenticatedCheckpoint.digest)
  await authenticated.createActor({ worldId: 'forked', actorId: 'alice', allowedOrigins: [allowed], restore: true })
  await authenticated.action('forked', 'alice', { type: 'goto', url: allowed })
  assert.equal((await authenticated.action('forked', 'alice', { type: 'text', selector: '#value' })).text, 'actor=issued-session-sentinel')
  assert.equal((await authenticated.action('forked', 'alice', { type: 'text', selector: '#local' })).text, 'initial-local-state')
  await authenticated.action('forked', 'alice', { type: 'fill', selector: '#name', value: 'fork-local-state' })
  await authenticated.action('forked', 'alice', { type: 'click', selector: '#save' })
  await authenticated.action('forked', 'alice', { type: 'goto', url: allowed })
  assert.equal((await authenticated.action('forked', 'alice', { type: 'text', selector: '#local' })).text, 'fork-local-state')
  await authenticated.action('authenticated', 'alice', { type: 'goto', url: allowed })
  assert.equal((await authenticated.action('authenticated', 'alice', { type: 'text', selector: '#local' })).text, 'initial-local-state')
  mark("authenticated-readback")
  assert.equal((await authenticated.destroyWorld('forked')).destroyed, true)
  assert.equal((await authenticated.destroyWorld('authenticated')).destroyed, true)
  assert.equal((await readdir(authenticated.directory)).some(name => name.endsWith('.trace.zip')), false)
  mark("authenticated-worlds-destroyed")
})
test('world destruction erases retained actor checkpoints and concurrent teardown closes once', async t => {
  const fake = fakeLauncher(); const plane = await fixture(t, { launcher: fake.launcher })
  await plane.createActor({ worldId: 'world', actorId: 'actor', allowedOrigins: [] })
  const checkpoint = await plane.checkpoint('world', 'actor')
  const receipts = await Promise.all([plane.destroyActor('world', 'actor', { preserveCheckpoint: true }), plane.destroyActor('world', 'actor', { preserveCheckpoint: true })])
  assert.equal(receipts[0].tracePath, receipts[1].tracePath)
  assert.ok((await stat(checkpoint.path)).isFile())
  await plane.destroyWorld('world')
  await assert.rejects(readFile(checkpoint.path), /ENOENT/)
  await assert.rejects(plane.createActor({ worldId: 'world', actorId: 'actor', allowedOrigins: [] }), /destroyed/)
})
test('remote endpoints do not mint OS isolation claims and JSON cannot forge runtime bindings', async t => {
  const plane = await fixture(t, { remoteEndpoint: 'ws://127.0.0.1:12345/random-token' })
  assert.equal(plane.capabilities().osEgressIsolation, false)
  assert.equal(plane.capabilities().placement, 'unattested-remote-server')
  assert.throws(() => new BrowserPlane({ directory: '/tmp/unused-browser', encryptionKey: randomBytes(32), runtimeBinding: { worldId: 'fake', remoteEndpoint: 'ws://127.0.0.1:1' } }), /Untrusted/)
})

test('plane close rejects new reservations while draining pending creation and closes once', async t => {
  const fake = fakeLauncher(); let release; let processCloses = 0
  const gate = new Promise(resolve => { release = resolve })
  const plane = await fixture(t, { launcher: async () => { await gate; const browser = await fake.launcher(); browser.close = async () => { processCloses++ }; return browser } })
  const actor = plane.createActor({ worldId: 'world', actorId: 'pending', allowedOrigins: [] })
  const closing = plane.close(); const duplicate = plane.close()
  await assert.rejects(plane.createActor({ worldId: 'world', actorId: 'late', allowedOrigins: [] }), /closed/)
  release(); await actor; await Promise.all([closing, duplicate])
  assert.equal(processCloses, 1); assert.equal(fake.contexts[0].closed, true)
  assert.equal(plane.actors.size, 0); assert.ok(plane.key.every(byte => byte === 0))
})

test('world cleanup continues when an in-flight actor creation fails', async t => {
  const fake = fakeLauncher(); let release; let fail = false
  const gate = new Promise(resolve => { release = resolve })
  const plane = await fixture(t, { launcher: async () => {
    const browser = await fake.launcher(); const create = browser.newContext
    browser.newContext = async options => { if (fail) { await gate; throw new Error('context unavailable') }; return create(options) }
    return browser
  } })
  await plane.createActor({ worldId: 'world', actorId: 'existing', allowedOrigins: [] })
  fail = true
  const rejected = assert.rejects(plane.createActor({ worldId: 'world', actorId: 'pending', allowedOrigins: [] }), /context unavailable/)
  const destroying = plane.destroyWorld('world'); release(); await rejected
  const receipt = await destroying
  assert.equal(receipt.destroyed, true); assert.equal(receipt.actors.length, 1)
  assert.equal(plane.actors.size, 0); assert.equal(fake.contexts[0].closed, true)
})

test('trace segments keep context live and reject oversized exported traces after restarting recording', async t => {
  const fake = fakeLauncher(); const plane = await fixture(t, { launcher: fake.launcher, maxTraceBytes: 1024 })
  await plane.createActor({ worldId: 'world', actorId: 'actor', allowedOrigins: [] })
  const first = await plane.traceSegment('world', 'actor')
  assert.equal(first.bytes, 16); assert.equal(fake.contexts[0].closed, undefined)
  let restarts = 0; let oversizedPath
  fake.contexts[0].tracing.startChunk = async () => { restarts++ }
  fake.contexts[0].tracing.stopChunk = async ({ path }) => { oversizedPath = path; const { writeFile } = await import('node:fs/promises'); await writeFile(path, Buffer.alloc(1025)) }
  await assert.rejects(plane.traceSegment('world', 'actor'), /byte budget/)
  assert.equal(restarts, 1); await assert.rejects(stat(oversizedPath), /ENOENT/)
  assert.equal((await plane.action('world', 'actor', { type: 'text', selector: '#still-alive' })).text, 'hello')
})

test('transient context and browser close failures remain retryable while new actors stay forbidden', async t => {
  const fake = fakeLauncher(); let processCloses = 0
  const plane = await fixture(t, { launcher: async () => {
    const browser = await fake.launcher()
    browser.close = async () => { if (++processCloses === 1) throw new Error('transient browser close') }
    return browser
  } })
  await plane.createActor({ worldId: 'world', actorId: 'actor', allowedOrigins: [] })
  let contextCloses = 0
  fake.contexts[0].close = async () => { if (++contextCloses === 1) throw new Error('transient context close'); fake.contexts[0].closed = true }
  await assert.rejects(plane.close(), /transient context close; transient browser close/)
  assert.equal(plane.actors.size, 1); assert.ok(plane.key.every(byte => byte === 0))
  await assert.rejects(plane.createActor({ worldId: 'world', actorId: 'late', allowedOrigins: [] }), /closed/)
  const receipts = await plane.close()
  assert.equal(receipts[0].value.destroyed, true); assert.equal(plane.actors.size, 0)
  assert.equal(contextCloses, 2); assert.equal(processCloses, 2)
  await plane.close(); assert.equal(processCloses, 2)
})


test('shutdown deadline retains pending creation, attempts transport close and only completes after settlement', async t => {
  const fake = fakeLauncher(); let release, closes = 0
  const gate = new Promise(resolve => { release = resolve })
  const plane = await fixture(t, { cleanupTimeoutMs: 25, launcher: async () => {
    const browser = await fake.launcher(), create = browser.newContext
    browser.newContext = async options => { await gate; return create(options) }
    browser.close = async () => { closes++ }
    return browser
  } })
  const creation = plane.createActor({ worldId: 'world', actorId: 'actor', allowedOrigins: [] })
  await assert.rejects(plane.close(), /timed out; cleanup unverified/)
  assert.equal(plane.pending.size, 1); assert.equal(plane.closed, false)
  assert.ok(plane.key.some(byte => byte !== 0)); assert.equal(closes, 1)
  await assert.rejects(plane.createActor({ worldId: 'world', actorId: 'late', allowedOrigins: [] }), /closed/)
  // The short deadline tests the stalled gate, not filesystem cleanup throughput.
  const originalClose = plane.closePromise
  release(); await creation; await originalClose; await plane.close()
  assert.equal(plane.pending.size, 0); assert.equal(plane.actors.size, 0)
  assert.ok(plane.key.every(byte => byte === 0))
})

test('world cleanup timeout retains original trace work and retry does not duplicate destruction', async t => {
  const fake = fakeLauncher(), plane = await fixture(t, { launcher: fake.launcher, cleanupTimeoutMs: 25 })
  await plane.createActor({ worldId: 'world', actorId: 'actor', allowedOrigins: [] })
  let release, calls = 0
  const gate = new Promise(resolve => { release = resolve }), stop = fake.contexts[0].tracing.stop
  fake.contexts[0].tracing.stop = async options => { calls++; await gate; await stop(options) }
  await assert.rejects(plane.destroyWorld('world'), /cleanup unverified/)
  assert.equal(plane.actors.size, 1); assert.equal(calls, 1)
  await assert.rejects(plane.destroyWorld('world'), /cleanup unverified/)
  assert.equal(calls, 1)
  // Observe the original cleanup settling before checking idempotent public retry.
  const originalDestruction = plane.worldDestructions.get('world')
  release(); await originalDestruction
  assert.equal((await plane.destroyWorld('world')).destroyed, true)
  assert.equal(plane.actors.size, 0); assert.equal(calls, 1)
})
