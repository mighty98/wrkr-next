import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';

const id = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,255}$/u.test(value);
const revision = value => typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(value);
const digest = value => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/u.test(value);
const keys = value => Object.keys(value).sort().join(',');
const fail = message => { throw Error(`Candidate lease: ${message}`); };
const sha = value => `sha256:${createHash('sha256').update(value).digest('hex')}`;
const expires = value => typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u.test(value)
  && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;

/** Stable, path-free identity of one proposed patch operation. Quotas are
 * separate from the later scenario proof lease. */
export function candidateOperation(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || keys(value) !== 'baseRevision,expectedTree,expiresAt,grantGeneration,operationId,patchDigest,quotaBytes,quotaEntries,repositoryId,retainedBytes,sourceAccessRef,tenantId'
    || ![value.operationId, value.tenantId, value.repositoryId, value.sourceAccessRef].every(id)
    || !revision(value.baseRevision) || !revision(value.expectedTree)
    || value.baseRevision.length !== value.expectedTree.length || !digest(value.patchDigest)
    || !Number.isSafeInteger(value.grantGeneration) || value.grantGeneration < 1
    || !Number.isSafeInteger(value.quotaBytes) || value.quotaBytes < 8 * 1024 * 1024
    || value.quotaBytes > 1024 * 1024 * 1024 || value.quotaBytes % 4096 !== 0
    || !Number.isSafeInteger(value.quotaEntries) || value.quotaEntries < 1024 || value.quotaEntries > 80_000
    || !Number.isSafeInteger(value.retainedBytes)
    || value.retainedBytes < value.quotaBytes + value.quotaEntries * 8192
    || value.retainedBytes > 2 * 1024 * 1024 * 1024 || !expires(value.expiresAt)) fail('exact operation identity or resource caps are invalid');
  return Object.freeze({ operationId: value.operationId, tenantId: value.tenantId, repositoryId: value.repositoryId,
    sourceAccessRef: value.sourceAccessRef, grantGeneration: value.grantGeneration,
    baseRevision: value.baseRevision, patchDigest: value.patchDigest, expectedTree: value.expectedTree,
    quotaBytes: value.quotaBytes, quotaEntries: value.quotaEntries, retainedBytes: value.retainedBytes,
    expiresAt: value.expiresAt });
}

export function candidateOperationDigest(value) {
  return sha(JSON.stringify(candidateOperation(value)));
}

function body(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || ![1,2,3].includes(value.version)
    || keys(value) !== (value.version===3
      ?'authorization,kind,monetaryLeaseId,operation,projectionDigest,providerAllocationMicros,quoteDigest,version'
      :value.version===2
        ?'authorization,kind,maximumProviderCostMicros,monetaryLeaseId,operation,projectionDigest,quoteDigest,version'
        :'authorization,kind,maximumProviderCostMicros,monetaryLeaseId,operation,quoteDigest,version')
    || value.kind !== 'WorldsCandidateLease'
    || !id(value.monetaryLeaseId) || !digest(value.quoteDigest)
    || value.version>=2&&!digest(value.projectionDigest)
    || (value.version===3
      ?!Number.isSafeInteger(value.providerAllocationMicros)||value.providerAllocationMicros<1
      :!Number.isSafeInteger(value.maximumProviderCostMicros)||value.maximumProviderCostMicros<1)) fail('monetary lease identity is invalid');
  return { kind: 'WorldsCandidateLease', version: value.version, operation: candidateOperation(value.operation),
    monetaryLeaseId: value.monetaryLeaseId, quoteDigest: value.quoteDigest,
    ...(value.version===3?{providerAllocationMicros:value.providerAllocationMicros}
      :{maximumProviderCostMicros:value.maximumProviderCostMicros}),
    ...(value.version>=2?{projectionDigest:value.projectionDigest}:{}) };
}

/** The issuer must have durably reserved the exact signed monetary quote
 * before signing. A valid signature by itself is not a payment receipt. */
export function signCandidateLease(value, privateKeyPem) {
  const unsigned = body({ ...value, authorization: '' });
  const key = createPrivateKey(privateKeyPem);
  if (key.asymmetricKeyType !== 'ed25519') fail('issuer key must be Ed25519');
  const authorization = `ed25519:${sign(null, Buffer.from(JSON.stringify(unsigned)), key).toString('base64url')}`;
  return Object.freeze({ ...unsigned, authorization });
}

export function verifyCandidateLease(value, publicKeyPem, now = Date.now()) {
  const unsigned = body(value);
  if (!Number.isSafeInteger(now) || now < 0 || Date.parse(unsigned.operation.expiresAt) <= now) fail('candidate lease has expired');
  if (typeof value.authorization !== 'string' || !/^ed25519:[A-Za-z0-9_-]{86}$/u.test(value.authorization)) fail('candidate lease signature is missing');
  const key = createPublicKey(publicKeyPem);
  if (key.asymmetricKeyType !== 'ed25519'
    || !verify(null, Buffer.from(JSON.stringify(unsigned)), key, Buffer.from(value.authorization.slice(8), 'base64url'))) fail('candidate lease signature differs');
  return Object.freeze({ ...unsigned, authorization: value.authorization });
}

export function requireCandidateLeaseRequest(lease, request, publicKeyPem, now = Date.now()) {
  const trusted = verifyCandidateLease(lease, publicKeyPem, now);
  if (!request || typeof request !== 'object' || Array.isArray(request)
    || typeof request.patch !== 'string' || !request.patch || Buffer.byteLength(request.patch) > 512 * 1024
    || sha(request.patch) !== trusted.operation.patchDigest
    || Object.entries(trusted.operation).some(([name, expected]) => name !== 'expiresAt' && request[name] !== expected)) fail('candidate patch or operation differs from the signed lease');
  return trusted;
}
