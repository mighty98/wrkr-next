import { X509Certificate, createHash } from 'node:crypto';

/**
 * A Java KeyStore (JKS, version 2) holding only trusted certificate entries,
 * written without OpenSSL or a JDK on the worker. Every JVM reads it as a
 * trust store with -Djavax.net.ssl.trustStoreType=JKS.
 *
 * Layout: magic FEEDFEED, version 2, entry count; per entry tag 2 (trusted
 * certificate), alias, creation time, certificate type and DER bytes; then a
 * SHA-1 over the password (UTF-16BE), the fixed salt "Mighty Aphrodite" and
 * every preceding byte, which the JVM checks when a password is configured.
 */
export const JAVA_TRUST_STORE_TYPE = 'JKS';
const MAGIC = 0xfeedfeed, VERSION = 2, TRUSTED_CERTIFICATE = 2;

export function javaTrustStore({ certificates, password } = {}) {
  if (!Array.isArray(certificates) || !certificates.length || certificates.length > 64) throw new Error('A Java trust store needs one to sixty-four certificates');
  if (typeof password !== 'string' || !password || password.length > 128) throw new Error('A Java trust store needs a password');
  const parts = [u32(MAGIC), u32(VERSION), u32(certificates.length)];
  certificates.forEach((pem, index) => {
    const certificate = new X509Certificate(pem);
    parts.push(u32(TRUSTED_CERTIFICATE), utf(`worlds-${index}`), u64(Date.parse(certificate.validFrom)), utf('X.509'), u32(certificate.raw.length), certificate.raw);
  });
  const body = Buffer.concat(parts);
  return Buffer.concat([body, integrity(body, password)]);
}

/** Read back the certificates of a trust store this module wrote, checking its integrity digest. */
export function readJavaTrustStore(buffer, password) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 32) throw new Error('Java trust store is truncated');
  const body = buffer.subarray(0, buffer.length - 20);
  if (!integrity(body, password).equals(buffer.subarray(buffer.length - 20))) throw new Error('Java trust store integrity check failed');
  let offset = 0;
  const int = () => { const value = body.readUInt32BE(offset); offset += 4; return value; };
  const text = () => { const length = body.readUInt16BE(offset); const value = body.subarray(offset + 2, offset + 2 + length).toString('utf8'); offset += 2 + length; return value; };
  if (int() !== MAGIC || int() !== VERSION) throw new Error('Not a version 2 Java KeyStore');
  const entries = [];
  for (let count = int(); count > 0; count--) {
    if (int() !== TRUSTED_CERTIFICATE) throw new Error('Java trust store holds an entry that is not a trusted certificate');
    const alias = text(); offset += 8;
    if (text() !== 'X.509') throw new Error('Java trust store holds a certificate that is not X.509');
    const length = int();
    entries.push({ alias, certificate: new X509Certificate(body.subarray(offset, offset + length)) });
    offset += length;
  }
  if (offset !== body.length) throw new Error('Java trust store has trailing bytes');
  return entries;
}

function integrity(body, password) {
  const characters = Buffer.alloc(password.length * 2);
  for (let index = 0; index < password.length; index++) characters.writeUInt16BE(password.charCodeAt(index), index * 2);
  return createHash('sha1').update(characters).update('Mighty Aphrodite', 'utf8').update(body).digest();
}
function u32(value) { const buffer = Buffer.alloc(4); buffer.writeUInt32BE(value); return buffer; }
function u64(value) { const buffer = Buffer.alloc(8); buffer.writeBigInt64BE(BigInt(value)); return buffer; }
function utf(value) {
  if (!/^[\x01-\x7f]*$/u.test(value)) throw new Error('Java trust store aliases are ASCII');
  return Buffer.concat([Buffer.from([value.length >> 8, value.length & 0xff]), Buffer.from(value, 'utf8')]);
}
