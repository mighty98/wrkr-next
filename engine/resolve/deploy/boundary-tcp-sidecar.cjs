#!/usr/bin/env node
'use strict';

// Root-owned opaque TCP Boundary Fabric frontend. Product code receives only
// its loopback endpoint; the plan, state, key and receipt stay under the
// supervisor's 0700 /resolve-private directory.
const { createHash, createHmac, randomUUID } = require('node:crypto');
const { closeSync, openSync, readFileSync, writeFileSync } = require('node:fs');
const net = require('node:net');

const [planPath, controlsPath, keyPath, outputPath, readyPath, runId = `TCP-${randomUUID()}`, connectionId = `connection:${runId}`] = process.argv.slice(2);
if (!planPath || !controlsPath || !keyPath || !outputPath || !readyPath || process.getuid?.() !== 0) process.exit(125);
const planBytes = readFileSync(planPath), controlsBytes = readFileSync(controlsPath), key = readFileSync(keyPath);
if (planBytes.length > 16_000_000 || controlsBytes.length > 1_000_000 || key.length < 32) throw new Error('TCP Boundary private input exceeds its bound or has no key.');
const plan = JSON.parse(planBytes), controls = JSON.parse(controlsBytes);
const outputFd = openSync(outputPath, 'w', 0o600), failureFd = openSync(`${outputPath}.failure`, 'w', 0o600), readyFd = openSync(readyPath, 'w', 0o600);
process.setgroups?.([]); process.setgid?.(10002); process.setuid?.(10002);
if (process.getuid?.() !== 10002 || process.getgid?.() !== 10002) process.exit(125);

const canonical = value => JSON.stringify(stable(value));
function stable(value) { if (Array.isArray(value)) return value.map(stable); if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([name, item]) => [name, stable(item)])); return value; }
const sha = value => createHash('sha256').update(value).digest('hex');
const hex = value => /^[a-f0-9]{64}$/iu.test(value);
const payloadCommitment = (sequence, direction, bytes) => createHmac('sha256', key).update('resolve:boundary-semantic-payload:v1\0').update(runId).update('\0').update(String(sequence)).update('\0').update(direction).update('\0').update(bytes).digest('hex');
const stateCommitment = value => createHmac('sha256', key).update('resolve:boundary-semantic-state:v1\0').update(runId).update('\0').update(canonical(value)).digest('hex');
const lifecycleCommitment = (sequence, kind, bytes) => createHmac('sha256', key).update('resolve:boundary-adapter-lifecycle:v1\0').update(runId).update('\0').update(connectionId).update('\0').update(String(sequence)).update('\0').update(kind).update('\0').update(bytes).digest('hex');
const semanticSign = value => createHmac('sha256', key).update('resolve:boundary-semantic-receipt:v1\0').update(canonical(value)).digest('hex');
const adapterSign = value => createHmac('sha256', key).update('resolve:boundary-adapter-run:v1\0').update(canonical(value)).digest('hex');
const fail = message => { if (!failure) { failure = message; writeFileSync(failureFd, `${message}\n`); } };

function validBase64(value) { try { return Buffer.from(value, 'base64').toString('base64') === value; } catch { return false; } }
function validate() {
  if (plan?.schemaVersion !== 1 || plan?.adapter?.protocol !== 'opaque-byte-stream/tcp' || plan?.transport?.kind !== 'byte-stream' || plan?.transport?.framing !== 'uint32be-length-prefix' || !plan?.stateOwnerId || !Array.isArray(plan.exchanges) || plan.exchanges.length < 1 || plan.exchanges.length > 10000 || !hex(plan.adapter.implementationSha256) || !hex(plan.adapter.conformanceSha256)) throw new Error('TCP Boundary semantic plan identity is invalid.');
  if (!Array.isArray(controls?.schedule?.exchangeIds) || canonical(controls.schedule.exchangeIds) !== canonical(plan.exchanges.map(item => item.id)) || !Array.isArray(controls.faults) || (controls.schedule.egressChunkBytes !== null && (!Number.isInteger(controls.schedule.egressChunkBytes) || controls.schedule.egressChunkBytes < 1 || controls.schedule.egressChunkBytes > 4_000_004))) throw new Error('TCP Boundary controls exceed conformance.');
  let stateSha = sha(canonical(plan.initialState));
  for (const exchange of plan.exchanges) {
    if (!exchange?.id || !exchange?.operationId || !exchange?.ingress?.channel || !exchange?.ingress?.frameType || !exchange?.egress?.channel || !exchange?.egress?.frameType || !hex(exchange.ingress.payloadSha256) || !Number.isInteger(exchange.ingress.payloadBytes) || exchange.ingress.payloadBytes < 0 || exchange.ingress.payloadBytes > 4_000_000 || !validBase64(exchange.egress.payloadBase64) || Buffer.from(exchange.egress.payloadBase64, 'base64').length > 4_000_000 || sha(canonical(exchange.stateBefore)) !== stateSha) throw new Error(`TCP Boundary exchange '${exchange?.id}' is invalid or state-discontinuous.`);
    stateSha = sha(canonical(exchange.stateAfter));
  }
  const ids = new Set(plan.exchanges.map(item => item.id)), seen = new Set();
  for (const fault of controls.faults) { const identity = `${fault.exchangeId}\0${fault.phase}`; if (!ids.has(fault.exchangeId) || !['before-ingress', 'before-egress'].includes(fault.phase) || fault.action !== 'disconnect' || seen.has(identity)) throw new Error('TCP Boundary fault control is invalid.'); seen.add(identity); }
}
validate();

let state = structuredClone(plan.initialState), events = [], lifecycle = [], buffer = Buffer.alloc(0), socketSeen = false, complete = false, failure = null;
function record(kind, exchangeId, bytes) { const sequence = lifecycle.length; lifecycle.push({ sequence, kind, exchangeId, bytes: bytes.length, commitment: lifecycleCommitment(sequence, kind, bytes) }); }
function controlledFault(exchangeId, phase) { return controls.faults.some(item => item.exchangeId === exchangeId && item.phase === phase && item.action === 'disconnect'); }
function encoded(payload) { const result = Buffer.allocUnsafe(payload.length + 4); result.writeUInt32BE(payload.length, 0); payload.copy(result, 4); return result; }
function writeFragmented(socket, bytes) { const size = controls.schedule.egressChunkBytes; if (size === null) { socket.write(bytes); return; } for (let offset = 0; offset < bytes.length; offset += size) socket.write(bytes.subarray(offset, Math.min(bytes.length, offset + size))); }

function finalize() {
  if (complete || failure || events.length !== plan.exchanges.length || buffer.length) return;
  complete = true; const issuedAt = new Date().toISOString();
  const semanticUnsigned = { schemaVersion: 1, issuer: 'resolve-boundary-semantic-kernel@1', runId, planSha256: sha(canonical(plan)), stateOwnerId: plan.stateOwnerId, initialStateSha256: stateCommitment(plan.initialState), finalStateSha256: stateCommitment(state), events, completed: true, nonce: randomUUID(), issuedAt };
  const semantic = { ...semanticUnsigned, hmacSha256: semanticSign(semanticUnsigned) };
  const adapterUnsigned = {
    schemaVersion: 1, issuer: 'resolve-boundary-adapter-host@1', runId, connectionId,
    adapter: { id: plan.adapter.id, protocol: plan.adapter.protocol, version: plan.adapter.version, implementationSha256: plan.adapter.implementationSha256, conformanceSha256: plan.adapter.conformanceSha256 },
    transport: { kind: 'byte-stream', network: 'tcp', framing: 'uint32be-length-prefix' }, controlsSha256: sha(canonical(controls)), lifecycle, semantic,
    scope: { connectionCount: 1, exchangeCount: events.length, lifecycleComplete: true, exactFrameOrder: true, exactState: true },
    claims: { universal: false, absenceProved: false, alternateSchedulesCovered: false, transportOnly: true },
    limitations: ['Receipt covers one scripted connection and its exact normalized frames only.', 'Unobserved peers, alternate schedules, kernel behavior and global absence remain outside this receipt.'], issuedAt,
  };
  writeFileSync(outputFd, `${JSON.stringify({ ...adapterUnsigned, hmacSha256: adapterSign(adapterUnsigned) })}\n`);
}

const server = net.createServer(socket => {
  if (socketSeen || failure || complete) { fail('undeclared-extra-connection'); socket.destroy(); return; }
  socketSeen = true; record('connect', null, Buffer.alloc(0));
  socket.on('data', chunk => {
    try {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length > 64_000_000) throw new Error('buffer-limit');
      while (buffer.length >= 4) {
        const length = buffer.readUInt32BE(0); if (length > 4_000_000) throw new Error('frame-limit'); if (buffer.length < length + 4) break;
        const payload = buffer.subarray(4, length + 4); buffer = buffer.subarray(length + 4);
        const expected = plan.exchanges[events.length]; if (!expected) throw new Error('undeclared-extra-frame');
        if (controlledFault(expected.id, 'before-ingress')) throw new Error(`controlled-disconnect-before-ingress:${expected.id}`);
        if (sha(payload) !== expected.ingress.payloadSha256 || payload.length !== expected.ingress.payloadBytes) throw new Error(`frame-reordered-or-mutated:${expected.id}`);
        const before = stateCommitment(state); if (before !== stateCommitment(expected.stateBefore)) throw new Error(`state-discontinuous:${expected.id}`);
        state = structuredClone(expected.stateAfter); const response = Buffer.from(expected.egress.payloadBase64, 'base64'), sequence = events.length;
        events.push({ sequence, exchangeId: expected.id, operationId: expected.operationId, transactionId: expected.transactionId, ingressChannel: expected.ingress.channel, ingressFrameType: expected.ingress.frameType, egressChannel: expected.egress.channel, egressFrameType: expected.egress.frameType, ingressBytes: payload.length, egressBytes: response.length, ingressCommitment: payloadCommitment(sequence, 'ingress', payload), egressCommitment: payloadCommitment(sequence, 'egress', response), stateBeforeSha256: before, stateAfterSha256: stateCommitment(state) });
        record('ingress-frame', expected.id, payload);
        if (controlledFault(expected.id, 'before-egress')) throw new Error(`controlled-disconnect-before-egress:${expected.id}`);
        const wire = encoded(response); record('egress-frame', expected.id, wire); writeFragmented(socket, wire);
      }
    } catch (error) { fail(error instanceof Error ? error.message : String(error)); socket.destroy(); }
  });
  socket.on('error', error => fail(`socket-error:${error.message}`));
  socket.on('end', () => { record('disconnect', null, Buffer.alloc(0)); if (buffer.length || events.length !== plan.exchanges.length) fail(`premature-disconnect:${plan.exchanges.slice(events.length).map(item => item.id).join(',')}`); finalize(); server.close(); });
});
server.on('error', error => { fail(`server-error:${error.message}`); process.exitCode = 1; });
server.listen(47194, '127.0.0.1', () => { writeFileSync(readyFd, 'ready\n'); closeSync(readyFd); });
const stop = () => { if (!complete && !failure) fail(`pending-exchanges:${plan.exchanges.slice(events.length).map(item => item.id).join(',')}`); server.close(() => { closeSync(outputFd); closeSync(failureFd); process.exit(failure ? 1 : 0); }); setTimeout(() => process.exit(1), 500).unref(); };
process.on('SIGTERM', stop); process.on('SIGINT', stop);
