import { syncDirectory } from '@thewrkr/worlds-core/core/host-platform'
import { createServer as createTcpServer } from 'node:net'
import { createHash } from 'node:crypto'
import { readFileSync, existsSync, unlinkSync, openSync, fsyncSync, closeSync } from 'node:fs'
import { join } from 'node:path'
import { DurableWorldStore, secret, authorized, json, body, server, listen, closeServer, integer } from '@thewrkr/worlds-boundary/core/boundary-store'

const clone = value => structuredClone(value)
const outcomes = ['delivered', 'rejected', 'bounced', 'expired', 'complained']
const channelCheck = channel => { if (!['email', 'sms'].includes(channel)) throw new Error('Unsupported channel') }

/** Stateful protocol simulator, never a real email/SMS delivery service. */
export class BoundaryLab {
  constructor({ directory, worldId, now = 0, maxRecords = 10000, maxStateBytes = 8388608, callbackHosts = ['127.0.0.1'] }) {
    integer(now, 'now'); integer(maxRecords, 'maxRecords', 100000)
    if (!Array.isArray(callbackHosts) || callbackHosts.some(host => typeof host !== 'string' || !/^[a-z0-9.-]+$/i.test(host))) throw new Error('Invalid callback host allowlist')
    this.callbackHosts = new Set(callbackHosts)
    this.store = new DurableWorldStore({ directory, worldId, kind: 'boundary', maxBytes:maxStateBytes, initial: {
      now, sequence: 0, messages: [], events: [], faults: {}, callbacks: {}, consumers: [], providers: {}, optOut: [],
    } })
    for (const destination of Object.values(this.store.state.callbacks)) {
      const url = new URL(destination)
      if (url.protocol !== 'http:' || !this.callbackHosts.has(url.hostname) || url.username || url.password || url.hash) { this.store.close(); throw new Error('Persisted callback violates current host policy') }
    }
    // Boundary operations update the in-memory document before publication.
    // Restore the last published snapshot when the configured byte ceiling
    // refuses publication so live behavior and a subsequent reopen agree.
    const save = this.store.save.bind(this.store); let committed = structuredClone(this.store.state)
    this.store.save = () => { try { save(); committed = structuredClone(this.store.state) } catch (error) { this.store.state = structuredClone(committed); throw error } }
    this.worldId = worldId; this.maxRecords = maxRecords; this.adminToken = secret(); this.sockets = new Set()
  }
  /** Explicit restore seam for a cold snapshot copied into a new, exclusively owned volume. */
  static restoreOwnedVolume({ directory, fromWorldId, worldId }) {
    if (!fromWorldId || !worldId || fromWorldId === worldId) throw new Error('Distinct source/destination world identities required')
    const filename = id => join(directory, `boundary-${createHash('sha256').update(id).digest('hex')}.json`)
    const sourcePath = filename(fromWorldId), destinationPath = filename(worldId)
    if (existsSync(destinationPath)) {
      const existing = JSON.parse(readFileSync(destinationPath, 'utf8'))
      if (existing.worldId !== worldId || existing.restoredFrom?.worldId !== fromWorldId) throw new Error('Existing destination is not this checkpoint restore')
      if (existsSync(sourcePath)) unlinkSync(sourcePath)
      if (existsSync(`${sourcePath}.lock`)) unlinkSync(`${sourcePath}.lock`)
      return { worldId, fromWorldId, restored: false, alreadyRestored: true }
    }
    const bytes = readFileSync(sourcePath)
    const source = JSON.parse(bytes)
    if (source.version !== 1 || source.worldId !== fromWorldId) throw new Error('Boundary checkpoint identity/version mismatch')
    const restored = structuredClone(source)
    const rebindId = id => typeof id === 'string' && id.startsWith(`${fromWorldId}:`) ? `${worldId}:${id.slice(fromWorldId.length + 1)}` : id
    restored.worldId = worldId
    restored.restoredFrom = { worldId: fromWorldId, digest: `sha256:${createHash('sha256').update(bytes).digest('hex')}` }
    for (const message of restored.messages) { message.id = rebindId(message.id); message.worldId = worldId }
    for (const event of restored.events) { event.id = rebindId(event.id); event.messageId = rebindId(event.messageId) }
    for (const receipt of restored.consumers) { receipt.id = rebindId(receipt.id); receipt.worldId = worldId }
    const destination = new DurableWorldStore({ directory, worldId, kind: 'boundary', initial: restored })
    destination.close()
    unlinkSync(sourcePath)
    if (existsSync(`${sourcePath}.lock`)) unlinkSync(`${sourcePath}.lock`)
    // Admin bearer tokens are session credentials, never inherited across worlds.
    if (existsSync(join(directory, 'admin-token'))) unlinkSync(join(directory, 'admin-token'))
    syncDirectory(directory)
    return { worldId, fromWorldId, restored: true, sourceDigest: restored.restoredFrom.digest }
  }
  get state() { return this.store.state }
  mailbox(alias) {
    const name = String(alias).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
    if (!name) throw new Error('Alias required')
    return `${name}.${createHash('sha256').update(this.worldId).digest('hex').slice(0, 16)}@pw.invalid`
  }
  phone(alias) {
    // Simulator namespace deliberately cannot route to a real telephone number.
    return `sms:${createHash('sha256').update(this.worldId + ':' + alias).digest('hex').slice(0, 24)}`
  }
  setFault({ channel, recipient, outcome = 'delivered', delayMs = 0, callbacks = 1, callbackSpacingMs = 0 }) {
    channelCheck(channel); if (!recipient || !outcomes.includes(outcome)) throw new Error('Invalid communication fault')
    integer(delayMs, 'delayMs'); integer(callbacks, 'callbacks', 20); integer(callbackSpacingMs, 'callbackSpacingMs')
    this.state.faults[JSON.stringify([channel, recipient])] = { outcome, delayMs, callbacks, callbackSpacingMs }; this.store.save()
  }
  setOptOut(recipient, enabled = true) {
    this.state.optOut = this.state.optOut.filter(value => value !== recipient)
    if (enabled) this.state.optOut.push(recipient)
    this.store.save()
  }
  registerCallback(id, destination) {
    if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(id)) throw new Error('Invalid callback id')
    const url = new URL(destination)
    if (url.protocol !== 'http:' || !this.callbackHosts.has(url.hostname) || url.username || url.password || url.hash) throw new Error('Callbacks require an explicit allowed HTTP endpoint (loopback by default)')
    this.state.callbacks[id] = url.href; this.store.save()
  }
  sendEmail(payload) { return this.send('email', payload) }
  sendSms(payload) { return this.send('sms', payload) }
  send(channel, payload) {
    channelCheck(channel)
    if (typeof payload.from !== 'string' || !payload.from || typeof payload.to !== 'string' || !payload.to) throw new Error('from and to are required')
    if (payload.callbackId && !Object.hasOwn(this.state.callbacks, payload.callbackId)) throw new Error('Unknown callback id')
    this.capacity(this.state.messages)
    const fault = this.state.faults[JSON.stringify([channel, payload.to])] ?? { outcome: 'delivered', delayMs: 0, callbacks: 1, callbackSpacingMs: 0 }
    const outcome = channel === 'sms' && this.state.optOut.includes(payload.to) ? 'rejected' : fault.outcome
    if (payload.callbackId) this.capacity(this.state.events, fault.callbacks)
    integer(this.state.now + fault.delayMs + Math.max(0, fault.callbacks - 1) * fault.callbackSpacingMs, 'delivery time')
    const id = `${this.worldId}:${++this.state.sequence}`
    const message = { id, worldId: this.worldId, channel, direction: 'outbound', from: payload.from, to: payload.to,
      text: String(payload.text ?? ''), ...(channel === 'email' ? { subject: String(payload.subject ?? ''), html: String(payload.html ?? ''), headers: clone(payload.headers ?? {}), attachments: clone(payload.attachments ?? []), ...(payload.raw ? { raw: payload.raw } : {}) } : { segments: smsSegments(String(payload.text ?? '')) }),
      createdAt: this.state.now, availableAt: this.state.now + fault.delayMs, scheduledOutcome: outcome,
      status: fault.delayMs ? 'pending' : outcome }
    this.state.messages.push(message)
    if (payload.callbackId) {
      for (let index = 0; index < fault.callbacks; index++) this.state.events.push({ id: `${id}:callback:${index}`, messageId: id,
        callbackId: payload.callbackId, due: message.availableAt + index * fault.callbackSpacingMs, outcome, status: 'pending', attempts: 0 })
    }
    this.store.save(); return clone(message)
  }
  injectInbound({ channel, from, to, text, subject = '' }) {
    channelCheck(channel); if (!from || !to) throw new Error('from and to are required'); this.capacity(this.state.messages)
    const message = { id: `${this.worldId}:${++this.state.sequence}`, worldId: this.worldId, channel, direction: 'inbound', from, to, text, subject, status: 'received', createdAt: this.state.now, availableAt: this.state.now }
    this.state.messages.push(message); this.store.save(); return clone(message)
  }
  advance(milliseconds) {
    integer(milliseconds, 'milliseconds'); integer(this.state.now + milliseconds, 'clock')
    this.state.now += milliseconds
    for (const message of this.state.messages) if (message.status === 'pending' && message.availableAt <= this.state.now) message.status = message.scheduledOutcome
    this.store.save(); return this.state.now
  }
  messages({ channel, recipient, direction } = {}) {
    return clone(this.state.messages.filter(message => (!channel || channel === message.channel) && (!recipient || recipient === message.to) && (!direction || direction === message.direction)))
  }
  extractOtp({ channel, recipient, pattern = /\b(\d{6})\b/u }) {
    for (const message of this.messages({ channel, recipient }).reverse()) {
      if (!['delivered', 'received'].includes(message.status)) continue
      pattern.lastIndex = 0; const match = pattern.exec(message.text ?? '')
      if (match) return match[1] ?? match[0]
    }
    throw new Error('No delivered OTP matched')
  }
  async dispatchCallbacks() {
    if (this.dispatching) throw new Error('Callback dispatch already active')
    this.dispatching = true
    try {
      for (const event of this.state.events) {
        if (!['pending', 'retry', 'sending'].includes(event.status) || event.due > this.state.now) continue
        const destination = this.state.callbacks[event.callbackId]
        event.status = 'sending'; event.attempts++; this.store.save()
        try {
          const response = await fetch(destination, { method: 'POST', headers: { 'content-type': 'application/json', 'x-worlds-world': this.worldId, 'idempotency-key': event.id },
            body: JSON.stringify({ id: event.id, messageId: event.messageId, status: event.outcome, worldId: this.worldId, timestamp: this.state.now }), redirect: 'error', signal: AbortSignal.timeout(3000) })
          await response.body?.cancel()
          event.status = response.ok ? 'delivered' : 'retry'; event.httpStatus = response.status
        } catch (error) { event.status = 'retry'; event.error = error.name }
        if (event.status === 'retry') event.due = this.state.now + Math.min(60000, 1000 * 2 ** Math.min(event.attempts - 1, 6))
        this.store.save()
      }
      return clone(this.state.events)
    } finally { this.dispatching = false }
  }
  defineProvider({ id, routes, initialState = 'default' }) {
    if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(id) || !Array.isArray(routes) || routes.length > 100) throw new Error('Invalid provider contract')
    for (const route of routes) {
      if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(route.method) || !/^\/[a-zA-Z0-9/_-]*$/.test(route.path)) throw new Error('Invalid provider route')
      integer(route.status ?? 200, 'status', 599); if ((route.status ?? 200) < 200) throw new Error('Invalid provider status')
    }
    if (typeof initialState !== 'string') throw new Error('initialState must be a string')
    this.state.providers[id] = { routes: clone(routes), calls: [], currentState: initialState }; this.store.save()
  }
  capacity(records, amount = 1) { if (records.length + amount > this.maxRecords) throw new Error('Boundary record limit reached') }
  async start({ dataHost = '127.0.0.1', httpPort = 0, smtpPort = 0, adminPort = 0 } = {}) {
    if (!['127.0.0.1', '0.0.0.0'].includes(dataHost)) throw new Error('Unsupported bind host')
    for (const port of [httpPort, smtpPort, adminPort]) integer(port, 'port', 65535)
    if (this.http) throw new Error('Boundary already started')
    this.http = server(async (request, response) => {
      const path = new URL(request.url, 'http://localhost').pathname
      if (request.method === 'GET' && path === '/health') return json(response, 200, { worldId: this.worldId, fidelity: 'stateful-simulator' })
      if (request.method === 'POST' && ['/email', '/sms'].includes(path)) {
        const message = this.send(path.slice(1), JSON.parse(await body(request)))
        return json(response, message.status === 'rejected' ? 422 : 202, message)
      }
      if (request.method === 'POST' && /^\/consume\/[a-zA-Z0-9_-]+$/.test(path)) {
        this.capacity(this.state.consumers)
        const event = { id: `${this.worldId}:consumer:${++this.state.sequence}`, worldId: this.worldId, consumer: path.slice(9), body: await body(request), createdAt: this.state.now,
          headers: Object.fromEntries(Object.entries(request.headers).filter(([key]) => ['content-type', 'traceparent', 'idempotency-key'].includes(key))) }
        this.state.consumers.push(event); this.store.save(); return json(response, 202, { id: event.id })
      }
      const match = /^\/provider\/([a-zA-Z0-9_-]+)(\/.*)$/.exec(path)
      const provider = match && Object.hasOwn(this.state.providers, match[1]) && this.state.providers[match[1]]
      if (provider) {
        const route = provider.routes.find(item => item.path === match[2] && item.method === request.method && (item.whenState === undefined || item.whenState === provider.currentState))
        if (route) {
          this.capacity(provider.calls); provider.calls.push({ method: request.method, path: match[2], body: await body(request), at: this.state.now, stateBefore: provider.currentState });
          if (route.nextState !== undefined) provider.currentState = route.nextState
          this.store.save()
          return json(response, route.status ?? 200, route.body ?? {})
        }
      }
      return json(response, 404, { error: 'Unknown data-plane endpoint' })
    })
    this.admin = server(async (request, response) => {
      if (!authorized(request, this.adminToken)) return json(response, 401, { error: 'Unauthorized' })
      const path = new URL(request.url, 'http://localhost').pathname
      if (request.method === 'GET' && path === '/state') return json(response, 200, { ...clone(this.state), callbacks: Object.keys(this.state.callbacks) })
      if (request.method !== 'POST') return json(response, 404, { error: 'Unknown control endpoint' })
      const input = JSON.parse(await body(request))
      const methods = { '/fault': () => this.setFault(input), '/advance': () => this.advance(input.milliseconds), '/inbound': () => this.injectInbound(input), '/callback': () => this.registerCallback(input.id, input.url), '/dispatch': () => this.dispatchCallbacks(), '/provider': () => this.defineProvider(input), '/opt-out': () => this.setOptOut(input.recipient, input.enabled), '/otp': () => this.extractOtp(input) }
      if (!Object.hasOwn(methods, path)) return json(response, 404, { error: 'Unknown control endpoint' })
      return json(response, 200, { result: await methods[path]() ?? null })
    })
    this.smtp = createTcpServer(socket => this.smtpSession(socket))
    try {
      const http = await listen(this.http, dataHost, httpPort); const admin = await listen(this.admin, '127.0.0.1', adminPort); await listen(this.smtp, dataHost, smtpPort)
      this.endpoints = { http, admin, smtp: { host: dataHost, port: this.smtp.address().port }, adminToken: this.adminToken }
      return clone(this.endpoints)
    } catch (error) { await this.stop(); throw error }
  }
  smtpSession(socket) {
    this.sockets.add(socket); socket.once('close', () => this.sockets.delete(socket)); socket.on('error', () => {})
    socket.setTimeout(10000, () => socket.destroy()); socket.setEncoding('utf8')
    let buffer = '', from = null, recipients = [], data = false, lines = [], bytes = 0, greeted = false
    const reply = line => socket.write(`${line}\r\n`)
    reply('220 worlds.invalid ESMTP capture')
    socket.on('data', chunk => {
      buffer += chunk
      if (Buffer.byteLength(buffer) + bytes > 1048576) { reply('552 Message size exceeds limit'); socket.end(); return }
      let end
      while ((end = buffer.indexOf('\r\n')) >= 0) {
        const line = buffer.slice(0, end); buffer = buffer.slice(end + 2)
        if (data) {
          if (line !== '.') { const decoded = line.startsWith('..') ? line.slice(1) : line; lines.push(decoded); bytes += Buffer.byteLength(decoded) + 2; continue }
          try {
            const parsed = parseMime(lines.join('\r\n'))
            this.capacity(this.state.messages, recipients.length)
            const results = recipients.map(to => this.sendEmail({ ...parsed, from, to }))
            reply(results.some(item => item.status === 'rejected') ? '550 Message rejected by configured fault' : '250 Message captured')
          } catch { reply('554 Invalid or oversized message') }
          data = false; from = null; recipients = []; lines = []; bytes = 0; continue
        }
        const verb = line.split(' ')[0].toUpperCase()
        if (['EHLO', 'HELO'].includes(verb)) { greeted = true; reply('250 worlds.invalid') }
        else if (verb === 'QUIT') { reply('221 Bye'); socket.end(); return }
        else if (verb === 'NOOP') reply('250 OK')
        else if (verb === 'RSET') { from = null; recipients = []; reply('250 Reset') }
        else if (verb === 'MAIL') {
          const match = /^MAIL FROM:\s*<([^<>\r\n]*)>$/i.exec(line)
          if (!greeted || !match) reply('503 EHLO and valid MAIL FROM required')
          else { from = match[1] || '<>'; recipients = []; reply('250 OK') }
        } else if (verb === 'RCPT') {
          const match = /^RCPT TO:\s*<([^<>\r\n]+)>$/i.exec(line)
          if (!from || !match) reply('503 MAIL FROM and valid RCPT TO required')
          else if (recipients.length >= 100) reply('452 Too many recipients')
          else { recipients.push(match[1]); reply('250 OK') }
        } else if (verb === 'DATA') {
          if (!recipients.length) reply('503 RCPT TO required')
          else { data = true; reply('354 End with <CRLF>.<CRLF>') }
        } else reply('502 Command not supported')
      }
    })
  }
  async stop() {
    for (const socket of this.sockets) socket.destroy()
    await Promise.all([closeServer(this.http), closeServer(this.admin), closeServer(this.smtp)])
    this.http = undefined; this.admin = undefined; this.smtp = undefined; this.store.close()
  }
}

export function smsSegments(text) {
  const basic = /^[@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&'()*+,\-./0-9:;<=>?¡A-ZÄÖÑÜ§¿a-zäöñüà^{}\\\[~\]|€]*$/u.test(text)
  const units = basic ? [...text].reduce((sum, char) => sum + ('^{}\\[~]|€'.includes(char) ? 2 : 1), 0) : text.length
  return { encoding: basic ? 'GSM-7' : 'UTF-16', count: Math.max(1, Math.ceil(units / (units > (basic ? 160 : 70) ? (basic ? 153 : 67) : (basic ? 160 : 70)))), units }
}

/** Bounded MIME subset: folded headers, multipart nesting, base64 and quoted-printable bodies. */
export function parseMime(raw, depth = 0) {
  if (depth > 8 || Buffer.byteLength(raw) > 1048576) throw new Error('MIME limits exceeded')
  const split = raw.indexOf('\r\n\r\n'); const headerText = split < 0 ? raw : raw.slice(0, split); const content = split < 0 ? '' : raw.slice(split + 4)
  const headers = {}
  for (const line of headerText.replace(/\r\n[ \t]+/g, ' ').split('\r\n')) {
    const colon = line.indexOf(':'); if (colon > 0) headers[line.slice(0, colon).toLowerCase()] = line.slice(colon + 1).trim()
  }
  const type = headers['content-type'] ?? 'text/plain; charset=utf-8'
  const boundary = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(type)
  let text = '', html = '', attachments = []
  if (/^multipart\//i.test(type) && boundary) {
    const marker = `--${boundary[1] ?? boundary[2]}`
    const parts = content.split(marker).slice(1)
    if (parts.length > 101) throw new Error('Too many MIME parts')
    for (const part of parts) {
      if (part.startsWith('--')) break
      const decoded = parseMime(part.replace(/^\r\n/, '').replace(/\r\n$/, ''), depth + 1)
      text += decoded.text; html += decoded.html; attachments.push(...decoded.attachments)
    }
  } else {
    const encoding = (headers['content-transfer-encoding'] ?? '').toLowerCase()
    const decoded = encoding === 'base64' ? Buffer.from(content.replace(/\s/g, ''), 'base64') : encoding === 'quoted-printable'
      ? Buffer.from(content.replace(/=\r\n/g, '').replace(/=([A-Fa-f0-9]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16))), 'latin1') : Buffer.from(content)
    const filename = /filename=(?:"([^"]+)"|([^;\s]+))/i.exec(headers['content-disposition'] ?? '')
    if (filename || /^attachment/i.test(headers['content-disposition'] ?? '') || !/^text\//i.test(type)) attachments.push({ filename: filename?.[1] ?? filename?.[2] ?? null, contentType: type.split(';')[0], base64: decoded.toString('base64'), bytes: decoded.length })
    else if (/^text\/html/i.test(type)) html = decoded.toString('utf8')
    else text = decoded.toString('utf8')
  }
  return { subject: headers.subject ?? '', headers, text, html, attachments, raw }
}
