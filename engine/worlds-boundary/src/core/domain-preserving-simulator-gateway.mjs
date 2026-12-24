import { createHash, X509Certificate } from 'node:crypto';
import { createSecureContext } from 'node:tls';
import { createServer as createHttpsServer } from 'node:https';
import { createServer as createHttpServer } from 'node:http';
import { loadContractBoundSimulatorCheckpoint, replayContractBoundSimulatorOffline } from '@thewrkr/worlds-boundary/provider/provider-simulator-checkpoint';
import { sealHostAdmission, verifyHostAdmission } from '@thewrkr/worlds-boundary/core/host-admission';
const sha = value => `sha256:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`;
const hash = value => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value);
const plain = value => value && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
const exact = (value, keys, label) => { if (!plain(value) || Object.keys(value).some(key => !keys.includes(key))) throw new Error(`Invalid ${label}`); };
const hostname = value => typeof value === 'string' && value.length <= 253 && /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(value) && !/(^|\.)(localhost|local|internal)(\.|$)/i.test(value) ? value.toLowerCase() : null;
const pem = value => typeof value === 'string' && value.length <= 1024 * 1024 && value.includes('-----BEGIN ') && value.includes('-----END ') ? value : null;
const privateListener = value => value === '127.0.0.1' || value === '::1' ? value : null;
function verifyBinding(binding) {
 exact(binding, ['kind', 'version', 'source', 'boundaryId', 'hostname', 'transport', 'contractDigest', 'evidencePlanDigest', 'digest'], 'source-authorized domain binding');
 exact(binding.source, ['commit', 'tree'], 'binding source');
 const { digest, ...body } = binding, canonicalHostname = hostname(binding.hostname);
 if (binding.kind !== 'SourceAuthorizedDomainBinding' || binding.version !== 1 || !/^[a-f0-9]{40,64}$/i.test(binding.source.commit) || !/^[a-f0-9]{40,64}$/i.test(binding.source.tree) || typeof binding.boundaryId !== 'string' || !binding.boundaryId || !canonicalHostname || !DOMAIN_SIMULATOR_TRANSPORTS.includes(binding.transport) || !hash(binding.contractDigest) || !hash(binding.evidencePlanDigest) || !hash(digest) || sha(body) !== digest) throw new Error('Invalid source-authorized domain binding');
 // DNS names are case-insensitive. The digest authenticates the bytes the
 // source produced; every downstream DNS, SAN and Host decision uses the one
 // canonical lower-case name.
 return Object.freeze({ ...binding, hostname: canonicalHostname });
}
function verifyCheckpoint(checkpoint, binding) {
 exact(checkpoint, ['kind', 'version', 'modelId', 'contractDigest', 'evidencePlanDigest', 'boundaryId', 'providerId', 'operation', 'request', 'response', 'replay', 'digest', 'path'], 'provider simulator checkpoint');
 const { digest, path, ...body } = checkpoint;
 if (checkpoint.kind !== 'ContractBoundSimulatorCheckpoint' || checkpoint.version !== 1 || checkpoint.contractDigest !== binding.contractDigest || checkpoint.evidencePlanDigest !== binding.evidencePlanDigest || checkpoint.boundaryId !== binding.boundaryId || checkpoint.replay !== 'offline-exact-request-v1' || !hash(digest) || sha(body) !== digest || typeof path !== 'string') throw new Error('Simulator checkpoint is not bound to the source domain binding');
 return checkpoint;
}
function verifyCredential(credential, binding) {
 exact(credential, ['kind', 'version', 'subjectDigest', 'sourceBindingDigest', 'scope', 'customer', 'digest'], 'simulator credential');
 const { digest, ...body } = credential;
 if (credential.kind !== 'WorldsSimulatorCredential' || credential.version !== 1 || !hash(credential.subjectDigest) || credential.sourceBindingDigest !== binding.digest || credential.scope !== 'simulator-only' || credential.customer !== false || !hash(digest) || sha(body) !== digest) throw new Error('A non-customer, source-bound simulator credential is required');
 return credential;
}
function verifyTls(tls, expectedHostname) {
 exact(tls, ['certificatePem', 'privateKeyPem'], 'TLS identity');
 if (!pem(tls.certificatePem) || !pem(tls.privateKeyPem)) throw new Error('TLS certificate and private key required');
 let certificate; try { certificate = new X509Certificate(tls.certificatePem); createSecureContext({ cert: tls.certificatePem, key: tls.privateKeyPem }); } catch { throw new Error('Invalid TLS identity material'); }
 if (!String(certificate.subjectAltName ?? '').split(/,\s*/).includes(`DNS:${expectedHostname}`)) throw new Error('TLS certificate does not preserve the source-authorized DNS identity');
 return tls;
}
/** A binding is served over TLS under its DNS identity, or over plain HTTP
 * under its Host identity; both are sealed with the same host key. */
export const DOMAIN_SIMULATOR_TRANSPORTS = Object.freeze(['dns-tls-simulator-v1', 'dns-http-simulator-v1']);
const plainHttp = binding => binding.transport === 'dns-http-simulator-v1';
function verifyIdentity(tls, binding) {
 if (!plainHttp(binding)) return verifyTls(tls, binding.hostname);
 if (tls !== undefined && tls !== null) throw new Error('A plain-HTTP domain binding carries no TLS identity');
 return null;
}
/** The SecretStore purpose whose derived key seals gateway admissions. */
export const DOMAIN_SIMULATOR_GATEWAY_ADMISSION_KEY_PURPOSE = 'domain-simulator-gateway';
/** Admit only one exact public DNS identity into a private, TLS-terminating
 * simulator world. The admission is HMAC-sealed with a host-owned key (for a
 * SecretStore owner: `secretStore.admissionKey('domain-simulator-gateway')`),
 * so whoever holds an admission can neither forge nor reseal it. */
export function admitDomainPreservingSimulatorGateway({ privateWorld, sourceBinding, checkpoint, credential, tls, key } = {}) {
 exact(privateWorld, ['networkId', 'internal'], 'private world');
 if (typeof privateWorld.networkId !== 'string' || !privateWorld.networkId || privateWorld.internal !== true) throw new Error('An exact internal private world is required');
 const binding = verifyBinding(sourceBinding), admittedCheckpoint = verifyCheckpoint(checkpoint, binding);
 verifyCredential(credential, binding); verifyIdentity(tls, binding);
 const body = { kind: 'DomainPreservingSimulatorGatewayAdmission', version: 1, privateWorld: { networkId: privateWorld.networkId, internal: true }, sourceBindingDigest: binding.digest, hostname: binding.hostname, dns: { [binding.hostname]: 'gateway-private-ip-only' }, tlsIdentity: plainHttp(binding) ? null : binding.hostname, checkpointDigest: admittedCheckpoint.digest, contractDigest: binding.contractDigest, credentialDigest: credential.digest, egress: 'deny-all-except-private-gateway', state: 'checkpoint-bound' };
 return sealHostAdmission(body, key);
}
/** Verify that an admission was sealed by this host key and has the only
 * admissible shape. It does not re-verify the admitted inputs; gateway start
 * does that against the source binding, stored checkpoint and credential. */
export function verifyDomainPreservingSimulatorGatewayAdmission({ admission, key } = {}) {
 const body = verifyHostAdmission(admission, key, 'Gateway admission');
 exact(body, ['kind', 'version', 'privateWorld', 'sourceBindingDigest', 'hostname', 'dns', 'tlsIdentity', 'checkpointDigest', 'contractDigest', 'credentialDigest', 'egress', 'state'], 'gateway admission');
 if (body.kind !== 'DomainPreservingSimulatorGatewayAdmission' || body.version !== 1 || hostname(body.hostname) !== body.hostname || (body.tlsIdentity !== body.hostname && body.tlsIdentity !== null) || body.egress !== 'deny-all-except-private-gateway' || body.state !== 'checkpoint-bound' || !hash(body.checkpointDigest) || !hash(body.contractDigest) || !hash(body.sourceBindingDigest) || !hash(body.credentialDigest)) throw new Error('Invalid gateway admission');
 return admission;
}
/** Start a gateway only after admission. It re-verifies the host-keyed
 * admission and re-admits the source binding, the stored checkpoint and the
 * credential, then accepts one SNI/Host identity and exact checkpoint replay.
 * `onExchange`, when given, receives one record per request: its method,
 * path, answered status and whether the checkpoint matched it. */
export async function startDomainPreservingSimulatorGateway({ admission, key, sourceBinding, credential, checkpointDirectory, port = 0, host = '127.0.0.1', tls, onExchange, keepAliveMs } = {}) {
 verifyDomainPreservingSimulatorGatewayAdmission({ admission, key });
 if (onExchange !== undefined && typeof onExchange !== 'function') throw new Error('Gateway exchange observer must be a function');
 const report = value => { try { onExchange?.(value); } catch {} };
 if (typeof checkpointDirectory !== 'string' || !checkpointDirectory) throw new Error('Owned checkpoint directory required');
 const checkpoint = loadContractBoundSimulatorCheckpoint({ directory: checkpointDirectory, checkpointDigest: admission.checkpointDigest });
 // Deterministic re-admission: the same key and inputs reproduce the same
 // HMAC, so any drift in binding, checkpoint, credential or TLS name refuses.
 if (admitDomainPreservingSimulatorGateway({ privateWorld: admission.privateWorld, sourceBinding, checkpoint, credential, tls, key }).digest !== admission.digest) throw new Error('Gateway admission is not bound to the presented source binding, checkpoint and credential');
 // A loopback listener is sufficient for a host-local world.  A container
 // gateway must bind all of its *container* interfaces for another member of
 // the same worker-owned internal network to reach the source DNS name.  The
 // admission has already required that exact internal network and the runtime
 // adapter must apply it without published ports; do not make that valid
 // domain-preserving topology impossible by treating container 0.0.0.0 as a
 // public host listener.
 if (!privateListener(host) && !(host === '0.0.0.0' && admission.privateWorld?.internal === true)) throw new Error('Domain simulator gateway may bind only to loopback or a worker-admitted internal container network');
 if (!Number.isSafeInteger(port) || port < 0 || port > 65535) throw new Error('Domain simulator gateway port is invalid');
 const handler = async (request, response) => {
  try {
   const receivedHost = String(request.headers.host ?? '').replace(/:\d+$/, '').toLowerCase();
   if (receivedHost !== admission.hostname) { report({ method: request.method ?? '', path: request.url ?? '', status: 421, matched: false }); response.writeHead(421).end(); return; }
   const chunks = []; for await (const chunk of request) chunks.push(chunk);
   const replay = replayContractBoundSimulatorOffline({ directory: checkpointDirectory, checkpointDigest: admission.checkpointDigest, request: { method: request.method ?? '', path: request.url ?? '', bodyBase64: Buffer.concat(chunks).toString('base64') } });
   report({ method: request.method ?? '', path: request.url ?? '', status: replay.status, matched: true });
   response.writeHead(replay.status, replay.headers); response.end(Buffer.from(replay.bodyBase64, 'base64'));
  } catch { report({ method: request.method ?? '', path: request.url ?? '', status: 404, matched: false }); response.writeHead(404).end(); }
 };
 const server = plainHttp(verifyBinding(sourceBinding)) ? createHttpServer(handler) : createHttpsServer({ cert: tls.certificatePem, key: tls.privateKeyPem, minVersion: 'TLSv1.2' }, handler);
 if (keepAliveMs !== undefined) { if (!Number.isSafeInteger(keepAliveMs) || keepAliveMs < 1000 || keepAliveMs > 3600000) throw new Error('Gateway keep-alive must be one second to one hour'); server.keepAliveTimeout = keepAliveMs; }
 await new Promise((resolve, reject) => { server.once('error', reject); server.listen({ host, port }, resolve); });
 const address = server.address();
 return Object.freeze({ hostname: admission.hostname, port: typeof address === 'object' && address ? address.port : port, close: () => new Promise(resolve => server.close(() => resolve())) });
}

function resourceEnvelope(value) {
 exact(value, ['cpuMillis', 'memoryBytes', 'pidsLimit'], 'gateway resource envelope');
 if (![value.cpuMillis, value.memoryBytes, value.pidsLimit].every(item => Number.isSafeInteger(item) && item > 0) || value.cpuMillis > 1_000_000 || value.memoryBytes > 2 ** 40 || value.pidsLimit > 1_000_000) throw new Error('Invalid gateway resource envelope');
 return value;
}
/** Bind an admitted domain-preserving provider world to the exact private
 * network, source/contract/checkpoint coordinate, and host resource envelope.
 * The envelope is a host-enforcement coordinate: a runtime adapter must still
 * apply and attest those limits before it can call `start…World`. */
export function prepareDomainPreservingSimulatorWorld({ privateWorld, sourceBinding, checkpoint, credential, tls, resources, key } = {}) {
 const admission = admitDomainPreservingSimulatorGateway({ privateWorld, sourceBinding, checkpoint, credential, tls, key });
 const envelope = resourceEnvelope(resources);
 // TLS private material proves admission but is deliberately excluded from the
 // retained world. Every restored world receives a fresh host-owned identity
 // for the same authorized DNS name.
 const body = { kind: 'DomainPreservingSimulatorWorld', version: 1, admission, scope: { networkId: admission.privateWorld.networkId, sourceBindingDigest: admission.sourceBindingDigest, checkpointDigest: admission.checkpointDigest, contractDigest: admission.contractDigest, resources: envelope, tls: { mode: 'fresh-per-world-owned-tls-v1', hostname: admission.hostname } } };
 return sealHostAdmission(body, key);
}
/** A warm restore preserves the source/checkpoint/resource coordinate, never
 * reuses it across scopes, and validates a fresh per-world TLS identity. */
export function restoreDomainPreservingSimulatorWorld({ world, scope, tls, key } = {}) {
 let body; try { body = verifyHostAdmission(world, key, 'Prepared domain-preserving simulator world'); } catch (error) { throw new Error(`Prepared domain-preserving simulator world is invalid: ${error.message}`); }
 exact(body, ['kind', 'version', 'admission', 'scope'], 'prepared domain-preserving simulator world');
 if (world.kind !== 'DomainPreservingSimulatorWorld' || world.version !== 1) throw new Error('Prepared domain-preserving simulator world is invalid');
 verifyDomainPreservingSimulatorGatewayAdmission({ admission: world.admission, key });
 exact(world.scope, ['networkId', 'sourceBindingDigest', 'checkpointDigest', 'contractDigest', 'resources', 'tls'], 'prepared gateway scope');
 resourceEnvelope(world.scope.resources); exact(world.scope.tls, ['mode', 'hostname'], 'prepared gateway TLS scope');
 if (world.scope.tls.mode !== 'fresh-per-world-owned-tls-v1' || world.scope.tls.hostname !== world.admission.hostname) throw new Error('Prepared gateway TLS scope is invalid');
 if (world.scope.networkId !== world.admission.privateWorld.networkId || world.scope.sourceBindingDigest !== world.admission.sourceBindingDigest || world.scope.checkpointDigest !== world.admission.checkpointDigest || world.scope.contractDigest !== world.admission.contractDigest) throw new Error('Prepared gateway scope differs from its admission');
 exact(scope, ['networkId', 'sourceBindingDigest', 'checkpointDigest', 'contractDigest', 'resources', 'tls'], 'requested gateway restore scope'); resourceEnvelope(scope.resources);
 if (JSON.stringify(scope) !== JSON.stringify(world.scope)) throw Object.assign(new Error('Gateway world scope differs from its retained source/checkpoint/resource coordinate'), { code: 'DOMAIN_GATEWAY_SCOPE_MISMATCH' });
 verifyTls(tls, world.scope.tls.hostname);
 const certificateFingerprint = new X509Certificate(tls.certificatePem).fingerprint256;
 return Object.freeze({ world, scope: structuredClone(scope), restored: true, tlsIdentity: { hostname: world.scope.tls.hostname, certificateFingerprint, semantics: 'fresh-per-world-owned-tls-v1' } });
}
