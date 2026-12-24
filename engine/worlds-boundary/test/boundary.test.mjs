import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile, cp, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connect } from 'node:net'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { BoundaryLab, parseMime, smsSegments } from '../src/core/boundary.mjs'
const directories = []
after(async () => { for (const directory of directories) await rm(directory, { recursive: true, force: true }) })

async function fixture(t, worldId = 'world-a') {
  const directory = await mkdtemp(join(tmpdir(), 'worlds-boundary-'))
  directories.push(directory)
  const lab = new BoundaryLab({ directory, worldId })
  t.after(() => lab.stop())
  return { lab, directory }
}
async function post(url, value, token) {
  return fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(value) })
}
async function smtpClient(port) {
  const socket = connect({ host: '127.0.0.1', port }); socket.setEncoding('utf8')
  const lines = [], waiting = []; let buffer = ''
  socket.on('data', chunk => { buffer += chunk; let end; while ((end = buffer.indexOf('\r\n')) >= 0) { const line = buffer.slice(0, end); buffer = buffer.slice(end + 2); if (waiting.length) waiting.shift()(line); else lines.push(line) } })
  socket.on('error', () => {})
  const receive = () => lines.length ? Promise.resolve(lines.shift()) : new Promise(resolve => waiting.push(resolve))
  await once(socket, 'connect')
  return { socket, receive, send: text => socket.write(`${text}\r\n`) }
}

test('HTTP boundary stores delivered messages, isolates controls/worlds, and survives restart', async t => {
  const { lab, directory } = await fixture(t)
  const endpoints = await lab.start(); const to = lab.mailbox('alice')
  assert.equal((await post(`${endpoints.http}/email`, { from: 'sender@pw.invalid', to, text: 'OTP 123456' })).status, 202)
  assert.equal(lab.extractOtp({ channel: 'email', recipient: to }), '123456')
  assert.equal((await fetch(`${endpoints.http}/state`)).status, 404)
  assert.equal((await fetch(`${endpoints.admin}/state`)).status, 401)
  assert.equal((await fetch(`${endpoints.admin}/state`, { headers: { authorization: `Bearer ${endpoints.adminToken}` } })).status, 200)
  const other = new BoundaryLab({ directory, worldId: 'world-b' }); t.after(() => other.stop())
  assert.equal(other.messages().length, 0); assert.notEqual(other.mailbox('alice'), to); assert.notEqual(other.phone('alice'), lab.phone('alice'))
  assert.throws(() => new BoundaryLab({ directory, worldId: 'world-a' }), /already open/)
  await lab.stop()
  const recovered = new BoundaryLab({ directory, worldId: 'world-a' }); t.after(() => recovered.stop())
  assert.equal(recovered.extractOtp({ channel: 'email', recipient: to }), '123456')
})

test('virtual delays hide OTPs until delivery; fault and opt-out survive restart', async t => {
  const { lab, directory } = await fixture(t)
  const to = lab.phone('alice')
  lab.setFault({ channel: 'sms', recipient: to, delayMs: 5000, outcome: 'delivered' })
  assert.equal(lab.sendSms({ from: 'test', to, text: 'Code 123456' }).status, 'pending')
  assert.throws(() => lab.extractOtp({ channel: 'sms', recipient: to }), /No delivered/)
  lab.advance(4999); assert.equal(lab.messages()[0].status, 'pending')
  lab.advance(1); assert.equal(lab.extractOtp({ channel: 'sms', recipient: to }), '123456')
  lab.setOptOut(to); await lab.stop()
  const recovered = new BoundaryLab({ directory, worldId: 'world-a' }); t.after(() => recovered.stop())
  recovered.sendSms({ from: 'test', to, text: 'Blocked code 999999' }); recovered.advance(5000)
  assert.equal(recovered.messages()[1].status, 'rejected')
  assert.equal(recovered.extractOtp({ channel: 'sms', recipient: to }), '123456')
})

test('callback duplication, retry backoff and restart use durable event IDs', async t => {
  const { lab, directory } = await fixture(t)
  const calls = []
  const receiver = createServer(async (req, res) => { const chunks = []; for await (const chunk of req) chunks.push(chunk); calls.push({ id: req.headers['idempotency-key'], body: JSON.parse(Buffer.concat(chunks)) }); res.writeHead(calls.length === 1 ? 503 : 204); res.end() })
  receiver.listen(0, '127.0.0.1'); await once(receiver, 'listening'); t.after(() => new Promise(resolve => receiver.close(resolve)))
  assert.throws(() => lab.registerCallback('external', 'https://example.com/event'), /loopback/)
  lab.registerCallback('receipt', `http://127.0.0.1:${receiver.address().port}/delivery`)
  lab.setFault({ channel: 'sms', recipient: 'sms:alice', delayMs: 100, callbacks: 2, callbackSpacingMs: 200 })
  lab.sendSms({ from: 'app', to: 'sms:alice', text: 'hello', callbackId: 'receipt' })
  await lab.dispatchCallbacks(); assert.equal(calls.length, 0)
  lab.advance(100); await lab.dispatchCallbacks(); assert.equal(calls.length, 1)
  await lab.stop()
  const recovered = new BoundaryLab({ directory, worldId: 'world-a' }); t.after(() => recovered.stop())
  recovered.advance(200); await recovered.dispatchCallbacks(); assert.equal(calls.length, 2)
  recovered.advance(800); await recovered.dispatchCallbacks(); assert.equal(calls.length, 3)
  assert.equal(calls[0].id, calls[2].id); assert.notEqual(calls[0].id, calls[1].id)
  assert.equal(calls[2].body.worldId, 'world-a'); assert.ok(recovered.state.events.every(event => event.status === 'delivered'))
})

test('SMTP wire transaction captures folded MIME, attachments and dot unstuffing', async t => {
  const { lab } = await fixture(t); const endpoints = await lab.start()
  const client = await smtpClient(endpoints.smtp.port); t.after(() => client.socket.destroy())
  assert.match(await client.receive(), /^220 /)
  client.send('DATA'); assert.match(await client.receive(), /^503 /)
  for (const command of ['EHLO test.invalid', 'MAIL FROM:<app@pw.invalid>', 'RCPT TO:<user@pw.invalid>']) { client.send(command); assert.match(await client.receive(), /^250 /) }
  client.send('DATA'); assert.match(await client.receive(), /^354 /)
  client.send('Subject: Your\r\n code\r\nContent-Type: multipart/mixed; boundary="pw"\r\n\r\n--pw\r\nContent-Type: text/plain\r\n\r\nCode 654321\r\n..dot\r\n--pw\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename="a.txt"\r\nContent-Transfer-Encoding: base64\r\n\r\naGVsbG8=\r\n--pw--\r\n.')
  assert.match(await client.receive(), /^250 /)
  const [message] = lab.messages(); assert.equal(message.subject, 'Your code'); assert.match(message.text, /\r\n\.dot/)
  assert.equal(message.attachments[0].filename, 'a.txt'); assert.equal(Buffer.from(message.attachments[0].base64, 'base64').toString(), 'hello')
  assert.equal(lab.extractOtp({ channel: 'email', recipient: 'user@pw.invalid' }), '654321')
  client.send('QUIT'); assert.match(await client.receive(), /^221 /)
})

test('generic provider contract and consumer receiver run over HTTP and persist observations', async t => {
  const { lab } = await fixture(t); const endpoints = await lab.start()
  const configured = await post(`${endpoints.admin}/provider`, { id: 'directory', routes: [{ method: 'GET', path: '/members', body: { members: [{ id: 'one' }] } }] }, endpoints.adminToken)
  assert.equal(configured.status, 200)
  assert.deepEqual(await (await fetch(`${endpoints.http}/provider/directory/members`)).json(), { members: [{ id: 'one' }] })
  assert.equal((await post(`${endpoints.http}/consume/customer`, { event: 'created' })).status, 202)
  assert.equal(lab.state.providers.directory.calls.length, 1); assert.equal(JSON.parse(lab.state.consumers[0].body).event, 'created')
})

test('SMTP and HTTP bind configurable ports while admin remains loopback', async t => {
  const { lab } = await fixture(t); const endpoints = await lab.start({ dataHost: '0.0.0.0' })
  assert.equal(lab.http.address().address, '0.0.0.0'); assert.equal(lab.smtp.address().address, '0.0.0.0')
  assert.equal(lab.admin.address().address, '127.0.0.1'); assert.match(endpoints.admin, /^http:\/\/127\.0\.0\.1:/)
})

test('bounded MIME and SMS segmentation report modeled encoding limits', () => {
  assert.deepEqual(smsSegments('a'.repeat(161)), { encoding: 'GSM-7', count: 2, units: 161 })
  assert.equal(smsSegments('€'.repeat(81)).count, 2); assert.equal(smsSegments('😊'.repeat(36)).count, 2)
  assert.equal(parseMime('Content-Transfer-Encoding: quoted-printable\r\n\r\nCode=20123456').text, 'Code 123456')
  assert.throws(() => parseMime('x'.repeat(1048577)), /limits/)
})

test('durable world state recovers after owner process dies', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'worlds-crash-')); directories.push(directory)
  const source = `import { BoundaryLab } from ${JSON.stringify(new URL('../src/core/boundary.mjs',import.meta.url).href)}; const lab = new BoundaryLab({directory:process.argv[1],worldId:'crash'}); lab.sendSms({from:'app',to:'sms:alice',text:'Code 123456'}); console.log('ready'); setInterval(()=>{},1000)`
  const child = spawn(process.execPath, ['--input-type=module', '-e', source, directory], { stdio: ['ignore', 'pipe', 'pipe'] })
  t.after(() => child.kill('SIGKILL'))
  await once(child.stdout, 'data'); child.kill('SIGKILL'); await once(child, 'exit')
  const recovered = new BoundaryLab({ directory, worldId: 'crash' }); t.after(() => recovered.stop())
  assert.equal(recovered.extractOtp({ channel: 'sms', recipient: 'sms:alice' }), '123456')
})


test('provider state transitions are durable and record limits fail before mutation', async t => {
  const { lab, directory } = await fixture(t)
  lab.defineProvider({ id: 'directory', routes: [
    { method: 'GET', path: '/members', whenState: 'default', nextState: 'ready', status: 503, body: { retry: true } },
    { method: 'GET', path: '/members', whenState: 'ready', body: { members: ['alice'] } },
  ] })
  const endpoints = await lab.start()
  assert.equal((await fetch(`${endpoints.http}/provider/directory/members`)).status, 503)
  await lab.stop()
  const recovered = new BoundaryLab({ directory, worldId: 'world-a', maxRecords: 1 }); t.after(() => recovered.stop())
  const next = await recovered.start()
  assert.equal(recovered.state.providers.directory.currentState, 'ready')
  assert.equal((await fetch(`${next.http}/provider/directory/members`)).status, 400)
  recovered.registerCallback('receipt', 'http://127.0.0.1:1/receipt')
  recovered.setFault({ channel: 'sms', recipient: 'sms:alice', callbacks: 2 })
  assert.throws(() => recovered.sendSms({ from: 'app', to: 'sms:alice', text: 'hello', callbackId: 'receipt' }), /record limit/)
  assert.equal(recovered.messages().length, 0); assert.equal(recovered.state.events.length, 0)
})


test('durable owner identity distinguishes a reused PID on cell restart', async t => {
  const { lab, directory } = await fixture(t)
  lab.sendSms({ from: 'app', to: 'sms:alice', text: 'Code 123456' })
  const lockPath = lab.store.lockPath
  await lab.stop()
  await writeFile(lockPath, JSON.stringify({ pid: process.pid, identity: 'previous-container-start' }))
  const recovered = new BoundaryLab({ directory, worldId: 'world-a' }); t.after(() => recovered.stop())
  assert.equal(recovered.extractOtp({ channel: 'sms', recipient: 'sms:alice' }), '123456')
})


test('explicit owned-volume restore rebinds record identities and rotates control state', async t => {
  const { lab, directory } = await fixture(t)
  lab.registerCallback('receipt', 'http://127.0.0.1:1/receipt')
  const original = lab.sendSms({ from: 'app', to: 'sms:alice', text: 'Code 123456', callbackId: 'receipt' })
  await lab.stop()
  const forkDirectory = await mkdtemp(join(tmpdir(), 'worlds-boundary-fork-')); directories.push(forkDirectory)
  await cp(directory, forkDirectory, { recursive: true })
  await writeFile(join(forkDirectory, 'admin-token'), 'must-not-be-inherited')
  const receipt = BoundaryLab.restoreOwnedVolume({ directory: forkDirectory, fromWorldId: 'world-a', worldId: 'world-b' })
  assert.equal(receipt.restored, true)
  assert.equal((await readdir(forkDirectory)).includes('admin-token'), false)
  assert.equal(BoundaryLab.restoreOwnedVolume({ directory: forkDirectory, fromWorldId: 'world-a', worldId: 'world-b' }).alreadyRestored, true)
  const fork = new BoundaryLab({ directory: forkDirectory, worldId: 'world-b' }); t.after(() => fork.stop())
  assert.equal(fork.extractOtp({ channel: 'sms', recipient: 'sms:alice' }), '123456')
  assert.equal(fork.messages()[0].worldId, 'world-b'); assert.notEqual(fork.messages()[0].id, original.id)
  assert.equal(fork.state.events[0].messageId, fork.messages()[0].id)
  const parent = new BoundaryLab({ directory, worldId: 'world-a' }); t.after(() => parent.stop())
  fork.sendSms({ from: 'app', to: 'sms:alice', text: 'Code 654321' })
  assert.equal(parent.messages().length, 1); assert.equal(parent.messages()[0].id, original.id)
})
