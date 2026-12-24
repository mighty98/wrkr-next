#!/usr/bin/env node
'use strict';

// Root-owned, code-free HTTP boundary frontend. The unprivileged target sees
// only its loopback address. Plan, state, commitment key, and receipt remain in
// /resolve-private and cannot be read or rewritten by product code.
const { createHash, createHmac, randomUUID, timingSafeEqual } = require('node:crypto');
const { closeSync, openSync, readFileSync, writeFileSync } = require('node:fs');
const http = require('node:http');

const [planPath, keyPath, outputPath, readyPath, runId = `FABRIC-${randomUUID()}`] = process.argv.slice(2);
if (!planPath || !keyPath || !outputPath || !readyPath || process.getuid?.() !== 0) process.exit(125);
const planBytes = readFileSync(planPath);
if (planBytes.length > 16_000_000) throw new Error('Boundary Fabric plan exceeds its maximum size.');
const plan = JSON.parse(planBytes.toString('utf8'));
const key = readFileSync(keyPath);
if (key.length < 32 || plan?.schemaVersion !== 1 || plan?.transport?.kind !== 'http' || !Array.isArray(plan.exchanges) || plan.exchanges.length < 1 || plan.exchanges.length > 10000) throw new Error('Boundary Fabric plan or key is invalid.');
// Open the evidence sinks while privileged, then permanently become a UID
// distinct from both the root-owned collector (0) and product (10001). Linux
// checks the parent directory at open time; the already-open descriptors let
// the sidecar emit evidence without retaining privilege or exposing paths.
const outputFd = openSync(outputPath, 'w', 0o600);
const failureFd = openSync(`${outputPath}.failure`, 'w', 0o600);
const readyFd = openSync(readyPath, 'w', 0o600);
process.setgroups?.([]);
process.setgid?.(10002);
process.setuid?.(10002);
if (process.getuid?.() !== 10002 || process.getgid?.() !== 10002) process.exit(125);
let state = structuredClone(plan.initialState), events = [], closed = false, failure = null;
const canonical = value => JSON.stringify(stable(value));
function stable(value) { if (Array.isArray(value)) return value.map(stable); if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).sort(([a],[b]) => a.localeCompare(b)).map(([name,item]) => [name, stable(item)])); return value; }
const sha = value => createHash('sha256').update(value).digest('hex');
const commitment = (sequence, direction, bytes) => createHmac('sha256', key).update('resolve:boundary-payload:v1\0').update(runId).update('\0').update(String(sequence)).update('\0').update(direction).update('\0').update(bytes).digest('hex');
const stateCommitment = value => createHmac('sha256', key).update('resolve:boundary-run-state:v1\0').update(runId).update('\0').update(canonical(value)).digest('hex');
const sign = value => createHmac('sha256', key).update('resolve:boundary-fabric:v1\0').update(canonical(value)).digest('hex');
const fail = message => { if (!failure) { failure = message; writeFileSync(failureFd, `${message}\n`); } };
function finalize() {
  if (closed || failure || events.length !== plan.exchanges.length) return;
  closed = true;
  const unsigned = { schemaVersion: 1, issuer: 'resolve-boundary-fabric@1', runId, planSha256: sha(canonical(plan)), adapterImplementationSha256: plan.adapter.implementationSha256, adapterConformanceSha256: plan.adapter.conformanceSha256, stateOwnerId: plan.stateOwnerId, initialStateSha256: stateCommitment(plan.initialState), finalStateSha256: stateCommitment(state), events, completed: true, nonce: randomUUID(), issuedAt: new Date().toISOString() };
  writeFileSync(outputFd, `${JSON.stringify({ ...unsigned, hmacSha256: sign(unsigned) })}\n`);
}
const server = http.createServer((request, response) => {
  const chunks = []; let bytes = 0;
  request.on('data', chunk => { bytes += chunk.length; if (bytes > 1_000_000) request.destroy(new Error('body-limit')); else chunks.push(chunk); });
  request.on('error', error => { fail(`request-error:${error.message}`); response.destroy(); });
  request.on('end', () => {
    try {
      if (failure || closed) throw new Error('undeclared-extra-exchange');
      const expected = plan.exchanges[events.length];
      if (!expected) throw new Error('undeclared-extra-exchange');
      const body = Buffer.concat(chunks), method = String(request.method || '').toUpperCase(), path = request.url || '';
      const headers = Object.fromEntries(Object.entries(request.headers).map(([name,value]) => [name.toLowerCase(), Array.isArray(value) ? value.join(', ') : String(value ?? '')]));
      const expectedHeaders = Object.fromEntries(Object.entries(expected.request.headers || {}).sort(([a],[b]) => a.localeCompare(b)));
      if (method !== expected.request.method || path !== expected.request.path || body.length !== expected.request.bodyBytes || sha(body) !== expected.request.bodySha256 || Object.entries(expectedHeaders).some(([name,value]) => headers[name] !== value) || (expected.request.forbiddenHeaders || []).some(name => headers[name] !== undefined)) throw new Error(`exchange-mismatch:${expected.id}`);
      const before = stateCommitment(state);
      if (before !== stateCommitment(expected.stateBefore)) throw new Error(`state-discontinuous:${expected.id}`);
      state = structuredClone(expected.stateAfter);
      const payload = Buffer.from(expected.response.bodyBase64, 'base64'), sequence = events.length;
      events.push({ sequence, exchangeId: expected.id, operationId: expected.operationId, transactionId: expected.transactionId, method, path, requestBytes: body.length, responseBytes: payload.length, requestCommitment: commitment(sequence, 'request', body), requestHeadersCommitment: commitment(sequence, 'request-headers', Buffer.from(canonical(expectedHeaders))), responseCommitment: commitment(sequence, 'response', payload), stateBeforeSha256: before, stateAfterSha256: stateCommitment(state) });
      response.writeHead(expected.response.status, expected.response.headers); response.end(payload); finalize();
      // A complete finite plan has no reason to retain a listener. Exit only
      // after Node has flushed the final response and the signed receipt.
      if (closed) setTimeout(() => { server.closeAllConnections?.(); server.close(); process.exit(0); }, 50);
    } catch (error) { fail(error instanceof Error ? error.message : String(error)); response.writeHead(409, { 'content-type': 'text/plain' }); response.end('Resolve Boundary Fabric rejected the exchange.'); }
  });
});
server.on('error', error => { fail(`server-error:${error.message}`); process.exitCode = 1; });
server.listen(47193, '127.0.0.1', () => { writeFileSync(readyFd, 'ready\n'); closeSync(readyFd); });
const stop = () => { if (!closed && !failure) fail(`pending-exchanges:${plan.exchanges.slice(events.length).map(item => item.id).join(',')}`); server.close(() => { closeSync(outputFd); closeSync(failureFd); process.exit(failure ? 1 : 0); }); setTimeout(() => process.exit(1), 500).unref(); };
process.on('SIGTERM', stop); process.on('SIGINT', stop);
