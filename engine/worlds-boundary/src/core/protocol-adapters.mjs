import { canonicalJson } from '@thewrkr/worlds-core/core/kernel'
import { jsonValue } from '@thewrkr/worlds-core/state/state'

const operations = ['inspect', 'apply', 'read', 'compensate', 'verifyRestored']
function resolveReference(reference, context) {
  if (typeof reference !== 'string' || !/^(input|dependencies|idempotencyKey|before|receipt|worldId|leaseId|recipe)(\.[A-Za-z0-9_-]+)*$/.test(reference)) throw new Error('Invalid context reference')
  let value = context
  for (const part of reference.split('.')) {
    if (!value || !Object.hasOwn(value, part)) throw new Error(`Missing context reference ${reference}`)
    value = value[part]
  }
  return jsonValue(value)
}
function resolveValue(value, context) {
  if (value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 1 && Object.hasOwn(value, 'ref')) return resolveReference(value.ref, context)
  if (Array.isArray(value)) return value.map(item => resolveValue(item, context))
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, resolveValue(item, context)]))
  return jsonValue(value)
}
function pointer(value, path = '') {
  if (path === '') return value
  if (typeof path !== 'string' || !path.startsWith('/')) throw new Error('Predicate path must be a JSON pointer')
  let result = value
  for (const part of path.slice(1).split('/').map(part => part.replaceAll('~1', '/').replaceAll('~0', '~'))) {
    if (!result || !Object.hasOwn(result, part)) return undefined
    result = result[part]
  }
  return result
}
function matches(value, predicate, context) {
  if (!predicate || !Object.hasOwn(predicate, 'equals') || Object.keys(predicate).some(key => !['path', 'equals'].includes(key))) throw new Error('Predicate requires equals and optional JSON pointer path')
  const actual = pointer(value, predicate.path)
  return actual !== undefined && canonicalJson(actual) === canonicalJson(resolveValue(predicate.equals, context))
}
function makeAdapter(invoke, { exists, postcondition, restored }) {
  for (const predicate of [exists, postcondition, restored]) {
    if (!predicate || !Object.hasOwn(predicate, 'equals') || Object.keys(predicate).some(key => !['path', 'equals'].includes(key))) throw new Error('Every recipe adapter requires explicit equality predicates')
  }
  return {
    async inspect(context) { const value = await invoke('inspect', context); return { exists: matches(value, exists, context), value } },
    async apply(context) { return invoke('apply', context) },
    async read(context) { return invoke('read', context) },
    async verify(value, context) { return matches(value, postcondition, context) },
    async compensate(context) { await invoke('compensate', context) },
    async verifyRestored(context) { return matches(await invoke('verifyRestored', context), restored, context) },
  }
}
function validateCommands(commands, validate) {
  jsonValue(commands)
  for (const operation of operations) {
    if (!commands?.[operation]) throw new Error(`Recipe protocol requires ${operation} declaration`)
    validate(commands[operation])
  }
}

/** Execute only declared argv inside one leased cell. Never runs a host shell. */
export function createExecRecipeAdapter({ runtime, worldId, component, commands, exists, postcondition, restored, maxOutputBytes = 1024 * 1024, onReceipt = () => {} }) {
  if (typeof runtime?.exec !== 'function' || typeof worldId !== 'string' || typeof component !== 'string') throw new Error('Exec adapter requires runtime, world and component')
  if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 1 || maxOutputBytes > 8 * 1024 * 1024) throw new Error('Invalid exec output budget')
  validateCommands(commands, command => {
    if (!Array.isArray(command.argv) || !command.argv.length || typeof command.argv[0] !== 'string' || !command.argv[0] || command.argv[0].includes('\0') || command.argv.some(value => !(typeof value === 'string' || (value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 1 && typeof value.ref === 'string')))) throw new Error('Exec declaration requires literal executable and string/reference argv')
    if (command.output !== undefined && !['json', 'text', 'exit-code'].includes(command.output)) throw new Error('Unknown command output encoding')
  })
  const declarations = jsonValue(commands)
  return makeAdapter(async (operation, context) => {
    if (context.worldId !== worldId) throw new Error('Recipe context belongs to another world')
    const command = declarations[operation]
    const argv = command.argv.map(value => {
      const resolved = typeof value === 'string' ? value : resolveReference(value.ref, context)
      const argument = typeof resolved === 'string' ? resolved : canonicalJson(resolved)
      if (argument.includes('\0')) throw new Error('NUL in command argument')
      return argument
    })
    const result = await runtime.exec(worldId, component, argv)
    if (!Number.isInteger(result?.exitCode) || typeof result.stdout !== 'string' || typeof result.stderr !== 'string') throw new Error('Runtime returned an invalid execution receipt')
    if (Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr) > maxOutputBytes) throw new Error('Execution receipt exceeds output budget')
    const receipt = { transport: 'oci-exec', operation, worldId, component, exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr, durationMs: result.durationMs ?? null }
    await onReceipt(jsonValue(receipt))
    if (command.output === 'exit-code') return result.exitCode
    if (result.exitCode !== 0) throw new Error(`Recipe ${operation} command failed with exit ${result.exitCode}`)
    if (command.output === 'text') return result.stdout.trimEnd()
    try { return jsonValue(JSON.parse(result.stdout)) } catch { throw new Error(`Recipe ${operation} did not return JSON`) }
  }, { exists, postcondition, restored })
}

/** Loopback-scoped HTTP fixture seams; destination cannot be supplied by recipe inputs. */
export function createHttpRecipeAdapter({ origin, commands, exists, postcondition, restored, timeoutMs = 5000, maxOutputBytes = 1024 * 1024, onReceipt = () => {} }) {
  const base = new URL(origin)
  if (base.origin !== origin || base.protocol !== 'http:' || base.username || base.password || !['127.0.0.1', '[::1]'].includes(base.hostname)) throw new Error('HTTP recipe adapter requires an exact numeric loopback HTTP origin')
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000 || !Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 1 || maxOutputBytes > 8 * 1024 * 1024) throw new Error('Invalid HTTP bounds')
  validateCommands(commands, command => {
    if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(command.method) || typeof command.path !== 'string' || !command.path.startsWith('/') || command.path.startsWith('//') || command.path.includes('\\') || new URL(command.path, base).origin !== origin) throw new Error('HTTP declaration requires a relative path at the scoped origin')
    if (!Array.isArray(command.statuses) || !command.statuses.length || command.statuses.some(value => !Number.isInteger(value) || value < 200 || value > 299)) throw new Error('HTTP declaration must list successful expected statuses')
  })
  const declarations = jsonValue(commands)
  return makeAdapter(async (operation, context) => {
    const command = declarations[operation]
    const body = command.body === undefined ? undefined : canonicalJson(resolveValue(command.body, context))
    if (body !== undefined && Buffer.byteLength(body) > maxOutputBytes) throw new Error('HTTP recipe input exceeds byte budget')
    const response = await fetch(new URL(command.path, base), { method: command.method, headers: { 'content-type': 'application/json', 'x-worlds-world': context.worldId, 'x-worlds-lease': context.leaseId, 'idempotency-key': context.idempotencyKey }, body, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) })
    if (!command.statuses.includes(response.status)) { await response.body?.cancel(); throw new Error(`Recipe ${operation} returned HTTP ${response.status}`) }
    let bytes = 0; const chunks = []
    for await (const chunk of response.body ?? []) {
      bytes += chunk.length
      if (bytes > maxOutputBytes) throw new Error('HTTP recipe response exceeds byte budget')
      chunks.push(chunk)
    }
    const text = Buffer.concat(chunks).toString('utf8')
    const receipt = { transport: 'http-json', operation, origin, path: command.path, status: response.status, body: text, worldId: context.worldId, leaseId: context.leaseId }
    await onReceipt(jsonValue(receipt))
    try { return text.length ? jsonValue(JSON.parse(text)) : null } catch { throw new Error(`Recipe ${operation} did not return JSON`) }
  }, { exists, postcondition, restored })
}
