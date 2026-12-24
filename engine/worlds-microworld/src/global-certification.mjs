import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';

const sha = value => createHash('sha256').update(value).digest('hex');
const digest = value => /^sha256:[a-f0-9]{64}$/iu.test(value ?? '');
const revision = value => /^[a-f0-9]{40,64}$/iu.test(value ?? '');
const plain = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
const canonical = value => JSON.stringify(stable(value));
const stable = value => Array.isArray(value) ? value.map(stable) : plain(value) ? Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, stable(item)])) : value;

/**
 * The final behavioural certificate is owned by MicroWorld.  Callers provide
 * opaque causal and execution attestations; this module neither reads source
 * code nor knows a product, graph implementation, runtime, or provider.
 */
export function issueGlobalMicroWorldCertificate(input = {}) {
  validateInput(input);
  const issuedAt = (input.now ?? new Date()).toISOString();
  const nonce = randomUUID();
  const body = certificateBody(input, issuedAt, nonce);
  const certificateSha256 = sha(canonical(body));
  return Object.freeze({ ...body, certificateSha256, hmacSha256: sign({ ...body, certificateSha256 }, input.key) });
}

export function verifyGlobalMicroWorldCertificate(certificate, input = {}) {
  validateInput(input);
  validateCertificate(certificate);
  const body = certificateBody(input, certificate.issuedAt, certificate.nonce);
  const certificateSha256 = sha(canonical(body));
  if (certificate.certificateSha256 !== certificateSha256 || !safeEqual(certificate.hmacSha256, sign({ ...body, certificateSha256 }, input.key))) throw new Error('the wrkr global MicroWorld certificate failed host authentication.');
  if (canonical({ ...certificate, hmacSha256: undefined }) !== canonical({ ...body, certificateSha256, hmacSha256: undefined })) throw new Error('the wrkr global MicroWorld certificate does not bind current evidence.');
  return certificate;
}

function certificateBody(input, issuedAt, nonce) {
  return {
    kind: 'WorldsGlobalMicroWorldCertificate', version: 1, issuer: 'worlds-microworld@1',
    repository: input.repository, baseRevision: input.baseRevision.toLowerCase(), headRevision: input.headRevision.toLowerCase(),
    microWorldCertificateId: input.microWorld.certificateId, microWorldManifestSha256: input.microWorld.proofManifestSha256,
    causalEvidenceSha256: input.causalEvidence.sha256, targetExecutionSha256: input.targetExecution.sha256,
    runtimeStateSha256: input.runtimeStateSha256, scope: 'global', fullProductAcceptance: true, nonce, issuedAt,
  };
}

function validateInput(input) {
  if (!plain(input) || typeof input.repository !== 'string' || !input.repository || !revision(input.baseRevision) || !revision(input.headRevision) || !digest(input.runtimeStateSha256) || !(input.key instanceof Uint8Array) || input.key.byteLength < 32) throw new Error('the wrkr global MicroWorld certification needs a repository, pinned revisions, runtime-state digest, and host key.');
  if (!plain(input.microWorld) || typeof input.microWorld.certificateId !== 'string' || !input.microWorld.certificateId || !digest(input.microWorld.proofManifestSha256)) throw new Error('the wrkr global MicroWorld certification needs an authenticated MicroWorld proof identity.');
  if (!plain(input.causalEvidence) || input.causalEvidence.scope !== 'global' || input.causalEvidence.status !== 'closed' || !digest(input.causalEvidence.sha256)) throw new Error('the wrkr global MicroWorld certification requires closed global causal evidence.');
  if (!plain(input.targetExecution) || input.targetExecution.status !== 'complete' || input.targetExecution.cleanupVerified !== true || !digest(input.targetExecution.sha256)) throw new Error('the wrkr global MicroWorld certification requires complete cleanup-verified target execution.');
  if (input.now !== undefined && (!(input.now instanceof Date) || !Number.isFinite(input.now.getTime()))) throw new Error('Invalid the wrkr certificate clock.');
}
function validateCertificate(value) {
  if (!plain(value) || value.kind !== 'WorldsGlobalMicroWorldCertificate' || value.version !== 1 || value.issuer !== 'worlds-microworld@1' || value.scope !== 'global' || value.fullProductAcceptance !== true || typeof value.repository !== 'string' || !value.repository || !revision(value.baseRevision) || !revision(value.headRevision) || typeof value.microWorldCertificateId !== 'string' || !value.microWorldCertificateId || !digest(value.microWorldManifestSha256) || !digest(value.causalEvidenceSha256) || !digest(value.targetExecutionSha256) || !digest(value.runtimeStateSha256) || typeof value.nonce !== 'string' || !/^[a-f0-9-]{36}$/iu.test(value.nonce) || !Number.isFinite(new Date(value.issuedAt).getTime()) || !/^[a-f0-9]{64}$/iu.test(value.certificateSha256 ?? '') || !/^[a-f0-9]{64}$/iu.test(value.hmacSha256 ?? '')) throw new Error('Invalid the wrkr global MicroWorld certificate.');
}
function sign(value, key) { return createHmac('sha256', key).update('worlds:microworld:global:v1\0').update(canonical(value)).digest('hex'); }
function safeEqual(a, b) { return /^[a-f0-9]{64}$/iu.test(a ?? '') && /^[a-f0-9]{64}$/iu.test(b ?? '') && timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex')); }
