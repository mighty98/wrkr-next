import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

// Host-keyed admission records. A content digest identifies a record; only the
// host key can make it admissible. Whoever can hand a record to a gateway can
// recompute a digest, but cannot recompute the HMAC without the key.
const canonical = value => JSON.stringify(value, (_, entry) => entry && typeof entry === 'object' && !Array.isArray(entry) ? Object.fromEntries(Object.keys(entry).sort().map(key => [key, entry[key]])) : entry);
const sha = value => `sha256:${createHash('sha256').update(value).digest('hex')}`;
const plain = value => value && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;

export function requireHostAdmissionKey(key) {
  if (!(key instanceof Uint8Array) || key.byteLength < 32) throw new Error('A host-owned admission key of at least 32 bytes is required');
  return Buffer.from(key);
}
export const hostAdmissionKeyId = key => sha(Buffer.concat([Buffer.from('worlds:host-admission-key-id:v1\0'), requireHostAdmissionKey(key)]));
const mac = (key, body) => createHmac('sha256', key).update(`worlds:host-admission:${body.kind}:v${body.version}\0`).update(canonical(body)).digest('hex');

/** Seal `body` with the host key. `body.kind` and `body.version` separate MAC
 * domains so one admission cannot be replayed as another. */
export function sealHostAdmission(body, key) {
  const signingKey = requireHostAdmissionKey(key);
  if (!plain(body) || typeof body.kind !== 'string' || !Number.isSafeInteger(body.version) || ['keyId', 'hmacSha256', 'digest'].some(field => Object.hasOwn(body, field))) throw new Error('Invalid host admission body');
  const unsigned = { ...body, keyId: hostAdmissionKeyId(signingKey) }, signed = { ...unsigned, hmacSha256: mac(signingKey, unsigned) };
  return Object.freeze({ ...signed, digest: sha(canonical(signed)) });
}

/** Verify a sealed admission in constant time and return its body. */
export function verifyHostAdmission(record, key, label = 'host admission') {
  const verificationKey = requireHostAdmissionKey(key);
  if (!plain(record)) throw new Error(`Invalid ${label}`);
  const { digest, hmacSha256, ...unsigned } = record, { keyId, ...body } = unsigned;
  if (typeof digest !== 'string' || digest !== sha(canonical({ ...unsigned, hmacSha256 }))) throw new Error(`Invalid ${label}`);
  if (keyId !== hostAdmissionKeyId(verificationKey) || typeof hmacSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(hmacSha256)) throw new Error(`${label} is not authenticated by this host key`);
  const expected = Buffer.from(mac(verificationKey, unsigned), 'hex'), actual = Buffer.from(hmacSha256, 'hex');
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw new Error(`${label} is not authenticated by this host key`);
  return body;
}
