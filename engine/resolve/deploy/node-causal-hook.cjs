'use strict';
// Host-installed, read-only Node runtime lens. It records digests only and
// never receives Resolve's signing key. Host code later reconciles every event
// with the independent syscall trace and frozen source inventory.
const crypto = require('node:crypto');
const fs = require('node:fs');
const childProcess = require('node:child_process');
const prefix = '@@RESOLVE_CAUSAL_V1@@ ';
const runtimeEntrypoint = String(process.argv[1] || '').startsWith('/work/') ? String(process.argv[1]).slice('/work/'.length) : null;
const entrypoint = runtimeEntrypoint || process.env.RESOLVE_CAUSAL_ENTRYPOINT;
const operationId = process.env.RESOLVE_CAUSAL_OPERATION;
const causalFd = Number(process.env.RESOLVE_CAUSAL_FD || '2');
const deterministic = process.env.RESOLVE_RUNTIME_API_VIRTUALIZATION === '1';
let controls;
try { controls = JSON.parse(process.env.RESOLVE_CAUSAL_CONTROLS || '{}'); } catch { controls = null; }
if (!entrypoint || !operationId || !controls || typeof controls !== 'object' || Array.isArray(controls)) throw new Error('Resolve Node causal hook lacks its host-owned coordinate.');
let sequence = 0, previous = null, output = Buffer.alloc(0);
let stdoutIsIpc = false;
try { stdoutIsIpc = /^(?:pipe|socket):/u.test(fs.readlinkSync('/proc/self/fd/1')); } catch {}
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
if (deterministic) {
  const seed = Buffer.from(process.env.RESOLVE_RUNTIME_API_SEED || '', 'hex');
  const epoch = Number(process.env.RESOLVE_RUNTIME_API_EPOCH_MS || '');
  if (seed.length !== 32 || !Number.isSafeInteger(epoch)) throw new Error('Resolve runtime API virtualization hook lacks its host coordinate.');
  let counter = 0n;
  const bytes = size => {
    const chunks = [];
    while (Buffer.concat(chunks).length < size) { const block = Buffer.alloc(8); block.writeBigUInt64BE(counter++); chunks.push(crypto.createHmac('sha256', seed).update(block).digest()); }
    return Buffer.concat(chunks).subarray(0, size);
  };
  Date.now = () => epoch;
  process.hrtime = Object.assign(() => [Math.floor(epoch / 1000), (epoch % 1000) * 1000000], { bigint: () => BigInt(epoch) * 1000000n });
  Math.random = () => bytes(7).readUIntBE(0, 6) / 2 ** 48;
  crypto.randomBytes = (size, callback) => { const value = bytes(Number(size)); if (typeof callback === 'function') { queueMicrotask(() => callback(null, value)); return; } return value; };
  crypto.randomFillSync = (buffer, offset = 0, size = buffer.length - offset) => { bytes(size).copy(buffer, offset); return buffer; };
  crypto.randomUUID = () => { const value = bytes(16); value[6] = (value[6] & 0x0f) | 0x40; value[8] = (value[8] & 0x3f) | 0x80; const h = value.toString('hex'); return `${h.slice(0,8)}-${h.slice(8,12)}-${h.slice(12,16)}-${h.slice(16,20)}-${h.slice(20)}`; };
  for (const name of ['setTimeout', 'setInterval', 'setImmediate']) globalThis[name] = () => { throw new Error(`Resolve runtime API virtualization rejects ${name}; select a scheduler-capable backend.`); };
  fs.writeSync(causalFd, '@@RESOLVE_RUNTIME_V1@@ '+JSON.stringify({runtime:'node',mode:'runtime-api-virtualization-v1',entrypoint})+'\n');
}
const emit = (kind, fields = {}) => {
  const id = `node-hook:${process.pid}:${sequence}`;
  const parents = previous ? [previous] : [];
  const event = { id, sequence, causalParentIds: parents, causalParentBasis: Object.fromEntries(parents.map(parent => [parent, 'program-order'])), processId: String(process.pid), threadOrTaskId: null, operationId, transactionId: null, kind, objectIdentity: null, authority: null, source: { path: entrypoint, line: 1 }, sourceMapping: 'host-runtime-hook', inputSha256: null, outputSha256: null, stateBeforeSha256: null, stateAfterSha256: null, stateObservation: 'none', controlValues: controls, ...fields };
  fs.writeSync(causalFd, prefix + JSON.stringify(event) + '\n');
  previous = id; sequence += 1;
};
emit('entry', { inputSha256: sha(JSON.stringify(process.argv.slice(1))) });
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = function resolveObservedWrite(chunk, encoding, callback) {
  const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), typeof encoding === 'string' ? encoding : undefined);
  output = Buffer.concat([output, bytes]);
  if (stdoutIsIpc && bytes.length) emit('ipc-send', { objectIdentity: `process-stdout:${process.pid}`, authority: 'resolve-process-ipc@1', outputSha256: sha(bytes) });
  emit('observable', { outputSha256: sha(output) });
  return write(chunk, encoding, callback);
};
process.on('exit', () => {
  if (!output.length) emit('observable', { outputSha256: sha(output) });
  emit('exit');
});
const inheritedStdio = value => {
  const base = Array.isArray(value) ? [...value] : value === 'inherit' ? [0, 1, 2] : value === 'ignore' ? ['ignore', 'ignore', 'ignore'] : ['pipe', 'pipe', 'pipe'];
  if (base.length < 4) base[3] = causalFd;
  return base;
};
for (const name of ['spawn', 'spawnSync']) {
  const original = childProcess[name];
  childProcess[name] = function resolveInheritedCausalFd(command, args, options) {
    if (deterministic) throw new Error(`Resolve runtime API virtualization rejects child_process.${name}; select a record/replay backend.`);
    if (!Array.isArray(args)) { options = args; args = []; }
    const result = original.call(this, command, args, { ...(options || {}), stdio: inheritedStdio(options && options.stdio) });
    if (name === 'spawnSync' && result && result.pid && result.stdout != null) {
      const bytes = Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(String(result.stdout), (options && options.encoding) || 'utf8');
      emit('ipc-receive', { objectIdentity: `process-stdout:${result.pid}`, authority: 'resolve-process-ipc@1', inputSha256: sha(bytes) });
    } else if (name === 'spawn' && result && result.pid && result.stdout) {
      result.stdout.on('data', bytes => emit('ipc-receive', { objectIdentity: `process-stdout:${result.pid}`, authority: 'resolve-process-ipc@1', inputSha256: sha(bytes) }));
    }
    return result;
  };
}
