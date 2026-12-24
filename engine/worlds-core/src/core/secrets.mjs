import { privateMode, syncDirectory } from '@thewrkr/worlds-core/core/host-platform';
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { mkdirSync, openSync, writeFileSync, readFileSync, closeSync, fsyncSync, renameSync, unlinkSync, readdirSync, lstatSync, mkdtempSync, chmodSync, rmdirSync, createReadStream } from 'node:fs'
import { open as openFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { StringDecoder } from 'node:string_decoder'
import { gunzipSync, createGunzip } from 'node:zlib'
import { once } from 'node:events'
import tar from 'tar-stream'

const scopeKeys = new Set(['namespace', 'worldId', 'tenant', 'actor', 'target', 'revision'])
const sha = value => createHash('sha256').update(value).digest('hex')
// A literal header appears in upstream manuals (for example npm documents a
// `XXXX` placeholder). Retention must reject key *material*, not prose that
// teaches a user what a PEM header looks like. Require matching begin/end
// labels and a plausible base64 payload (Ed25519 fits on one line).
const retainedPrivateKey = /-----BEGIN ((?:[A-Z0-9]+ )?PRIVATE KEY|OPENSSH PRIVATE KEY)-----\r?\n(?:[A-Za-z][A-Za-z0-9-]*:[^\r\n]*\r?\n)*\r?\n?[A-Za-z0-9+/]{32,}={0,2}\r?\n(?:[A-Za-z0-9+/]+={0,2}\r?\n)*-----END \1-----/i
const secretReference = /^pwsecret:v1:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const digestReference = /^sha256:[a-f0-9]{64}$/
function normalizeScope(scope) {
  if (!scope || typeof scope !== 'object' || Array.isArray(scope) || !scope.namespace) throw new Error('Secret scope requires namespace')
  for (const [key, value] of Object.entries(scope)) if (!scopeKeys.has(key) || typeof value !== 'string' || !value || value.length > 1024 || value.includes('\0')) throw new Error('Invalid secret scope')
  return Object.fromEntries(Object.entries(scope).sort(([a], [b]) => a.localeCompare(b)))
}
function identifier(ref) {
  const match = /^pwsecret:v1:([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/.exec(ref ?? '')
  if (!match) throw new Error('Invalid secret reference')
  return match[1]
}
function privateDirectory(directory) {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const info = lstatSync(directory)
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Secret directory must be a real directory')
  if (!privateMode(info)) throw new Error('Secret directory must have mode 0700 or stricter')
}
function equalHex(a, b) { const left = Buffer.from(a, 'hex'), right = Buffer.from(b, 'hex'); return left.length === right.length && timingSafeEqual(left, right) }

/** Retained/cached artifacts may carry public certificates and digests, but
 * never a private PEM.  This is deliberately a byte-level gate: callers do
 * not get to waive it by naming a field or file innocuously. */
export function assertNoRetainedPrivateKeyBytes(value, { label = 'retained artifact' } = {}) {
  if (typeof label !== 'string' || !label || label.length > 256) throw new Error('Retained artifact audit label is invalid')
  const bytes = typeof value === 'string' || value instanceof Uint8Array ? Buffer.from(value) : null
  if (bytes === null) throw new Error('Retained artifact audit requires text or bytes')
  if (retainedPrivateKey.test(bytes.toString('latin1'))) throw new Error(`${label} contains a private PEM key and cannot be retained`)
  return { kind: 'WorldsRetainedArtifactSecretAudit', version: 1, status: 'clear', bytes: bytes.length, privateKeyPem: false }
}

// An OCI layer is a tar filesystem snapshot, not one text document.  Looking
// for a PEM delimiter in the complete decompressed byte stream incorrectly
// treats strings embedded in an ELF/shared-library test fixture as a retained
// key file. Retention therefore inspects bounded file payloads at tar-member
// boundaries. A binary payload still refuses if it contains a PEM block unless
// it is an exact, reviewed distribution-library byte identity below. The
// allowlist is deliberately file-byte-specific: a source-built executable,
// an unknown library, or one changed byte remains a refusal.
const embeddedPemDistributionBytes = new Map([
  ['usr/lib/aarch64-linux-gnu/libgnutls.so.30.31.0:sha256:90d868475199c518b6c5e4802806730e3cbb425f2133ec6da48942d10ca5041c', 'ubuntu-jammy-libgnutls30-3.7.3-4ubuntu1-arm64'],
  ['usr/lib/aarch64-linux-gnu/libgnutls.so.30.34.3:sha256:a28310df0a36465608473face05bf89b87759804bd0df83b161d564b9804b3fc', 'debian-bookworm-gnutls-3.7.9-2+deb12u5-arm64'],
  ['usr/lib/aarch64-linux-gnu/libgnutls.so.30.34.3:sha256:ff07dad531c0f82e432b62e206931b8a01f0ee0287939f691da37d00c5cb3bd7', 'debian-bookworm-node-24.15.0-slim-arm64'],
  // Independently matched inside eclipse-temurin@sha256:3e3c176ffed168beb42c607be9bc1639b466cf00261a0fb04425562c9d0c5c2b.
  ['usr/lib/aarch64-linux-gnu/libgnutls.so.30.41.1:sha256:3bedde401d4593c973560dff1c403a1aa2010d52cf0b53e68150346f721d4bff', 'ubuntu-noble-libgnutls30-arm64-in-temurin-21.0.12.1_1'],
  // Independently matched inside php@sha256:f1ed6d1fd0aa769ab94ca307b9deaf55fbc18434315b70e319cd79078515cd2b.
  ['usr/lib/aarch64-linux-gnu/libgnutls.so.30.40.3:sha256:560c04722d04d0331b0eeda8a249491139ba46bf0e294897ebceb04993380596', 'debian-trixie-libgnutls30-arm64-in-php-8.3-cli'],
  ['usr/lib/libgnutls.so.30.42.0:sha256:c105c97c329421b45b1afbfae7b72b6e0b22241637676a08c6e7119a5569a92b', 'alpine-3.22-gnutls-3.8.9-r0-arm64'],
])
// File-byte identities break on every distro rebuild, architecture and
// security update (amd64 Debian/Alpine runtime bases refused every Rust/Java
// service). The material that actually trips the gate in GnuTLS is not a
// secret: it is the fixed key set GnuTLS compiles in for its power-on
// self-tests (upstream lib/crypto-selftests-pk.c), published in source and
// identical in every build. A binary member is therefore also admissible when
// EVERY private-key PEM block it contains is one of these exact published
// blocks (sha256 of the block with CR removed). One unknown block, a textual
// file, or any other key keeps the refusal; a customer key cannot collide.
const publicSelfTestPrivateKeyBlocks = new Map([
  ['d039c8119a029ab9f9c83c04d67002d887b6bc6026c4264402ab27cdf24cf138', 'gnutls-crypto-selftests-pk:rsa_2048_privkey'],
  ['7c4c63ee462e0e700cd9e29c8e0f730b3f1b484c4abdd83f1e69fcd477c061fa', 'gnutls-crypto-selftests-pk:dsa_2048_privkey'],
  ['91ea1699ff6b1a34b4a1d500a9c75a808441e47b9ea68da6fb0195e01ce1dc61', 'gnutls-crypto-selftests-pk:ecdsa_secp256r1_privkey'],
  ['ef237ea8db4f2ae9ee100e8ced96d29b5dceb0e6a948443e6b8a00b1791f9ec9', 'gnutls-crypto-selftests-pk:gost01_privkey'],
  ['fa0b06a72461ec0a963dcfccb8d5b61bd88a6074fc7271573bff68ab86b8c1af', 'gnutls-crypto-selftests-pk:gost12_256_privkey'],
  ['a4d138d7ef9748464117b44fb9c0a4b5b85a1599a127d02690abaa96d03c16e6', 'gnutls-crypto-selftests-pk:gost12_512_privkey'],
  ['5a09eb5df3674472eda0077d83cbccef72692c3d052ab393368ac57295439c58', 'gnutls-crypto-selftests-pk:eddsa_ed25519_privkey'],
  ['fed7079dd4491609e4c996e232f366ac434fa4cc9df19df363391d079d470964', 'gnutls-crypto-selftests-pk:eddsa_ed448_privkey'],
])
const retainedPrivateKeyBlocks = new RegExp(retainedPrivateKey.source, 'gi')
const maxPemBlocksPerMember = 64
/** Record the identity (never the bytes) of each private-key PEM block in a
 * scan window. Overlapping windows see the same block; the set dedupes. */
function collectPrivateKeyBlocks(text, blocks) {
  for (const match of text.matchAll(retainedPrivateKeyBlocks)) { blocks.add(sha(match[0].replace(/\r/g, ''))); if (blocks.size > maxPemBlocksPerMember) return }
}
/** Decide one binary member that contains private-key PEM. Returns a bounded,
 * secret-free exclusion record for the receipt or throws the refusal. */
function admitBinaryPemMember(label, memberPath, memberDigest, blocks) {
  const distribution = embeddedPemDistributionBytes.get(`${memberPath}:sha256:${memberDigest}`)
  const boundedPath = String(memberPath).slice(0, 4096)
  if (distribution) return { memberPath: boundedPath, memberDigest: `sha256:${memberDigest}`, basis: 'reviewed-distribution-file-bytes', distribution }
  const vectors = [...blocks].map(block => publicSelfTestPrivateKeyBlocks.get(block))
  if (blocks.size && blocks.size <= maxPemBlocksPerMember && vectors.every(Boolean)) return { memberPath: boundedPath, memberDigest: `sha256:${memberDigest}`, basis: 'published-self-test-key-vectors', vectors: [...new Set(vectors)].sort() }
  throw unapprovedBinaryPem(label, memberPath, `sha256:${memberDigest}`)
}
/** Raw (envelope-level) scans cannot see member boundaries. They may defer to
 * the member audit only when every private-key block they saw is a published
 * self-test vector; any other block remains an unexplained refusal. */
export function rawPrivateKeyBlocksArePublishedSelfTestVectors(chunks) {
  const blocks = new Set()
  for (const chunk of chunks) collectPrivateKeyBlocks(Buffer.from(chunk).toString('latin1'), blocks)
  return blocks.size > 0 && blocks.size <= maxPemBlocksPerMember && [...blocks].every(block => publicSelfTestPrivateKeyBlocks.has(block))
}
function recordAdmittedBinary(onAdmittedBinary, record) {
  if (typeof onAdmittedBinary === 'function') onAdmittedBinary(record)
}
function tarOctal(header, start, width, label) {
  const field=header.subarray(start,start+width)
  // GNU tar uses a base-256 size field when octal cannot represent the
  // member size.  OCI producers legitimately emit it, so parse it before the
  // conservative raw fallback.  Negative sizes remain invalid.
  if(field[0]&0x80) {
    if(field[0]&0x40) throw Object.assign(new Error(`${label} has invalid member size`), { code: 'OCI_SECRET_AUDIT_MALFORMED' })
    let value=BigInt(field[0]&0x7f)
    for(let index=1;index<field.length;index++) value=(value<<8n)|BigInt(field[index])
    if(value>BigInt(Number.MAX_SAFE_INTEGER)) throw Object.assign(new Error(`${label} has invalid member size`), { code: 'OCI_SECRET_AUDIT_MALFORMED' })
    return Number(value)
  }
  const raw = field.toString('ascii').replace(/\0.*$/u, '').trim()
  if (!/^[0-7]*$/u.test(raw)) throw Object.assign(new Error(`${label} has invalid member size`), { code: 'OCI_SECRET_AUDIT_MALFORMED' })
  const value = parseInt(raw || '0', 8)
  if (!Number.isSafeInteger(value) || value < 0) throw Object.assign(new Error(`${label} has invalid member size`), { code: 'OCI_SECRET_AUDIT_MALFORMED' })
  return value
}
function supportedTarHeader(header) {
  // OCI layers are tar streams, but valid producers may emit POSIX ustar,
  // GNU tar, or v7-compatible headers. Restricting retention to one magic
  // spelling rejected otherwise valid application layers. A valid tar checksum
  // is the common structural invariant; member parsing and the secret gate
  // still apply unchanged after this recognition step.
  if (header.length !== 512) return false
  if (header.subarray(257, 262).toString('ascii') === 'ustar') return true
  const raw = header.subarray(148, 156).toString('ascii').replace(/\0.*$/u, '').trim()
  if (!/^[0-7]+$/u.test(raw)) return false
  const expected = parseInt(raw, 8)
  let actual = 0
  for (let index = 0; index < 512; index++) actual += index >= 148 && index < 156 ? 32 : header[index]
  return Number.isSafeInteger(expected) && expected === actual
}
function countArtifactControls(text) { return text.match(/[\x00-\x08\x0b\x0c\x0e-\x1f]/gu)?.length ?? 0 }
function isTextualArtifactFile(bytes) {
  if (!bytes.length || bytes.includes(0)) return false
  let text
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes) } catch { return false }
  // PEM is ASCII. Text files may contain ordinary whitespace controls but not
  // a meaningful amount of binary control data.
  let controls = 0
  controls += countArtifactControls(text)
  return controls <= Math.max(1, Math.floor(text.length / 1000))
}
function tarPath(header) {
  const name = header.subarray(0, 100).toString('utf8').replace(/\0.*$/u, '')
  const prefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/u, '')
  return prefix ? `${prefix}/${name}` : name
}
function unapprovedBinaryPem(label, memberPath, memberDigest) {
  // This is private diagnostic identity only; never include matched key bytes.
  const boundedPath=String(memberPath).slice(0,4096)
  const error=ociError(`${label} contains a private PEM key in unapproved binary member ${boundedPath} (${memberDigest}) and cannot be retained`,'OCI_SECRET_AUDIT_PRIVATE_PEM_BINARY')
  error.memberPath=boundedPath;error.memberDigest=memberDigest
  return error
}
function auditOciLayerTar(layer, { label, maxEntries, onAdmittedBinary }) {
  let offset = 0, entries = 0
  while (offset < layer.length) {
    const header = layer.subarray(offset, offset + 512)
    if (header.length !== 512 || header.every(value => value === 0)) return
    if (!supportedTarHeader(header)) throw Object.assign(new Error(`${label} has malformed layer tar`), { code: 'OCI_SECRET_AUDIT_MALFORMED' })
    const size = tarOctal(header, 124, 12, label), start = offset + 512, end = start + size
    if (++entries > maxEntries || end > layer.length) throw Object.assign(new Error(`${label} exceeds layer member bounds`), { code: 'OCI_SECRET_AUDIT_BOUNDS' })
    // POSIX tar type 0 / NUL is a regular file.  Directories, links, PAX
    // metadata and whiteouts never contain a recoverable PEM file payload.
    const type = header[156]
    if (type === 0 || type === 48) {
      const payload = layer.subarray(start, end)
      if (retainedPrivateKey.test(payload.toString('latin1'))) {
        if (isTextualArtifactFile(payload)) assertNoRetainedPrivateKeyBytes(payload, { label })
        const blocks = new Set(); collectPrivateKeyBlocks(payload.toString('latin1'), blocks)
        recordAdmittedBinary(onAdmittedBinary, admitBinaryPemMember(label, tarPath(header), createHash('sha256').update(payload).digest('hex'), blocks))
      }
    }
    offset = start + Math.ceil(size / 512) * 512
  }
  throw Object.assign(new Error(`${label} lacks terminal layer tar blocks`), { code: 'OCI_SECRET_AUDIT_MALFORMED' })
}

/** Inspect the wrkr's OCI tar envelope and each gzip-compressed member before
 * retention. Unsupported compression and malformed tar are refusals, never a
 * reason to fall back to a raw-byte-only audit. */
export function assertNoRetainedPrivateKeyOciArchive(value,{label='retained OCI archive',maxBytes=134217728,maxEntries=10000,maxDecompressedLayerBytes=Math.min(536870912,maxBytes*4)}={}){
 if(!Number.isSafeInteger(maxDecompressedLayerBytes)||maxDecompressedLayerBytes<1024*1024||maxDecompressedLayerBytes>536870912)throw new Error(`${label} has invalid OCI decompression bound`);
 const admitted=[];const data=Buffer.from(value);if(data.length<512||data.length>maxBytes)throw Object.assign(new Error(`${label} exceeds OCI audit bounds`),{code:'OCI_SECRET_AUDIT_BOUNDS'});let offset=0,count=0;
 while(offset<data.length){const header=data.subarray(offset,offset+512);if(header.every(x=>x===0))return {kind:'WorldsOciSecretAudit',version:1,status:'clear',entries:count,bytes:data.length,...(admitted.length?{admittedBinaryPemMembers:admitted}:{})};if(header.length!==512||header.subarray(257,262).toString('ascii')!=='ustar')throw Object.assign(new Error(`${label} is not a supported ustar OCI envelope`),{code:'OCI_SECRET_AUDIT_MALFORMED'});const size=tarOctal(header,124,12,label),start=offset+512,end=start+size;if(++count>maxEntries||end>data.length)throw Object.assign(new Error(`${label} exceeds member bounds`),{code:'OCI_SECRET_AUDIT_BOUNDS'});const body=data.subarray(start,end);if(body[0]===0x1f&&body[1]===0x8b){let plain;try{plain=awaitlessGunzip(body,maxDecompressedLayerBytes);}catch(error){const code=error?.code==='ERR_BUFFER_TOO_LARGE'||/max output length/i.test(String(error?.message??''))?'OCI_SECRET_AUDIT_BOUNDS':'OCI_SECRET_AUDIT_UNSUPPORTED_COMPRESSION';throw Object.assign(new Error(code==='OCI_SECRET_AUDIT_BOUNDS'?`${label} decompressed layer exceeds bounds`:`${label} has unsupported or malformed compressed layer`),{code});}if(plain.length>maxDecompressedLayerBytes)throw Object.assign(new Error(`${label} decompressed layer exceeds bounds`),{code:'OCI_SECRET_AUDIT_BOUNDS'});auditOciLayerTar(plain,{label,maxEntries,onAdmittedBinary:record=>admitted.push(record)});}else assertNoRetainedPrivateKeyBytes(body,{label});offset=start+Math.ceil(size/512)*512;
 }throw Object.assign(new Error(`${label} lacks terminal tar blocks`),{code:'OCI_SECRET_AUDIT_MALFORMED'});
}
function awaitlessGunzip(bytes,maxOutputLength){return gunzipSync(bytes,{maxOutputLength});}

function ociAuditBounds({ label, maxBytes, maxEntries, maxDecompressedLayerBytes }) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 512) throw new Error(`${label} has invalid OCI audit bound`)
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) throw new Error(`${label} has invalid OCI entry bound`)
  if (!Number.isSafeInteger(maxDecompressedLayerBytes) || maxDecompressedLayerBytes < 1024 * 1024) throw new Error(`${label} has invalid OCI decompression bound`)
}
function ociError(message, code) { return Object.assign(new Error(message), { code }) }
async function readExact(handle, length) {
  const value = Buffer.allocUnsafe(length); let offset = 0
  while (offset < length) { const { bytesRead } = await handle.read(value, offset, length - offset, null); if (!bytesRead) return offset ? value.subarray(0, offset) : null; offset += bytesRead }
  return value
}
async function skipExact(handle, length) {
  const buffer = Buffer.allocUnsafe(Math.min(65536, Math.max(1, length))); let remaining = length
  while (remaining) { const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, remaining), null); if (!bytesRead) return false; remaining -= bytesRead }
  return true
}
function privateKeyScanner(label) {
  let tail = Buffer.alloc(0)
  return {
    write(chunk) { const window = tail.length ? Buffer.concat([tail, chunk]) : chunk; if (retainedPrivateKey.test(window.toString('latin1'))) throw new Error(`${label} contains a private PEM key and cannot be retained`); tail = window.subarray(Math.max(0, window.length - 8192)) },
    end() {},
  }
}
function createStreamingTarMemberAudit({label,maxEntries,onPrivateKey,onAdmittedBinary}) {
  const extract=tar.extract();let entries=0
  const completion=new Promise((resolve,reject)=>{extract.once('finish',resolve);extract.once('error',reject)})
  extract.on('entry',(header,entry,next)=>{
    if(++entries>maxEntries){extract.destroy(ociError(`${label} exceeds layer member bounds`,'OCI_SECRET_AUDIT_BOUNDS'));entry.resume();return}
    const regular=header.type==='file'||header.type==='contiguous-file'
    if(!regular){entry.resume();entry.once('end',next);entry.once('error',error=>extract.destroy(error));return}
    const hash=createHash('sha256'),blocks=new Set();let tail=Buffer.alloc(0),sawPem=false,sawNul=false,utf8=true,controls=0,characters=0;const decoder=new TextDecoder('utf-8',{fatal:true})
    entry.on('data',chunk=>{hash.update(chunk);sawNul ||= chunk.includes(0);const window=tail.length?Buffer.concat([tail,chunk]):chunk,text=window.toString('latin1');if(retainedPrivateKey.test(text)){sawPem=true;collectPrivateKeyBlocks(text,blocks)}tail=window.subarray(Math.max(0,window.length-8192));if(utf8)try{const text=decoder.decode(chunk,{stream:true});characters+=text.length;controls+=countArtifactControls(text)}catch{utf8=false}})
    entry.once('error',error=>extract.destroy(error));entry.once('end',()=>{try{if(sawPem){if(utf8)try{const text=decoder.decode();characters+=text.length;controls+=countArtifactControls(text)}catch{utf8=false};const textual=!sawNul&&utf8&&controls<=Math.max(1,Math.floor(characters/1000));if(textual){if(onPrivateKey){onPrivateKey(header.name);next();return}const error=ociError(`${label} contains a private PEM key in ${header.name} and cannot be retained`,'OCI_SECRET_AUDIT_PRIVATE_PEM_TEXT');error.memberPath=header.name;throw error}recordAdmittedBinary(onAdmittedBinary,admitBinaryPemMember(label,header.name,hash.digest('hex'),blocks))}next()}catch(error){extract.destroy(error)}})
  })
  return {extract,completion}
}
async function auditRawFileRange(file, start, length, {label,maxEntries,onPrivateKey,onAdmittedBinary}) {
  const {extract,completion}=createStreamingTarMemberAudit({label,maxEntries,onPrivateKey,onAdmittedBinary});const input=createReadStream(file,{start,end:start+length-1})
  try{input.pipe(extract);await completion}catch(error){input.destroy();extract.destroy();if(error?.code?.startsWith('OCI_SECRET_AUDIT_')||/private PEM key|cannot be retained/.test(String(error?.message??'')))throw error;throw ociError(`${label} has unsupported or malformed layer tar`,'OCI_SECRET_AUDIT_UNSUPPORTED_COMPRESSION')}
}
async function auditRawByteRange(file,start,length,label) { const scan=privateKeyScanner(label);for await(const chunk of createReadStream(file,{start,end:start+length-1}))scan.write(chunk) }
async function auditGzipRawFileRange(file, start, length, { label, maxDecompressedLayerBytes }) {
  const scan = privateKeyScanner(label); let decompressed = 0
  const compressed = createReadStream(file, { start, end: start + length - 1 }); const unzip = createGunzip()
  try { compressed.pipe(unzip); for await (const chunk of unzip) { decompressed += chunk.length; if (decompressed > maxDecompressedLayerBytes) throw ociError(`${label} decompressed layer exceeds bounds`, 'OCI_SECRET_AUDIT_BOUNDS'); scan.write(chunk) } }
  catch (error) { compressed.destroy(); unzip.destroy(); if (error?.code?.startsWith('OCI_SECRET_AUDIT_') || /private PEM key|cannot be retained/.test(String(error?.message ?? ''))) throw error; throw ociError(`${label} has unsupported or malformed compressed layer`, 'OCI_SECRET_AUDIT_UNSUPPORTED_COMPRESSION') }
}
class StreamingLayerTarAudit {
  constructor({ label, maxEntries, onAdmittedBinary }) { this.label = label; this.maxEntries = maxEntries; this.onAdmittedBinary = onAdmittedBinary; this.buffer = Buffer.alloc(0); this.entries = 0; this.terminal = false; this.member = null; this.padding = 0 }
  beginMember(header) {
    if (header.every(value => value === 0)) { this.terminal = true; return }
    if (!supportedTarHeader(header)) throw ociError(`${this.label} has malformed layer tar`, 'OCI_SECRET_AUDIT_MALFORMED')
    const size = tarOctal(header, 124, 12, this.label)
    if (++this.entries > this.maxEntries) throw ociError(`${this.label} exceeds layer member bounds`, 'OCI_SECRET_AUDIT_BOUNDS')
    const type = header[156]
    this.member = { remaining: size, regular: type === 0 || type === 48, path: tarPath(header), hash: createHash('sha256'), blocks: new Set(), sawPem: false, sawNul: false, decoder: new TextDecoder('utf-8', { fatal: true }), utf8: true, controls: 0, characters: 0 }
    this.padding = (512 - (size % 512)) % 512
  }
  consumePayload(chunk) {
    const member = this.member; if (!member.regular) return
    member.hash.update(chunk); member.sawNul ||= chunk.includes(0)
    const window = member.scanTail ? Buffer.concat([member.scanTail, chunk]) : chunk
    const text = window.toString('latin1'); if (retainedPrivateKey.test(text)) { member.sawPem = true; collectPrivateKeyBlocks(text, member.blocks) }
    member.scanTail = window.subarray(Math.max(0, window.length - 8192))
    if (member.utf8) { try { const text = member.decoder.decode(chunk, { stream: true }); member.characters += text.length; member.controls += countArtifactControls(text) } catch { member.utf8 = false } }
  }
  finishMember() {
    const member = this.member
    if (member?.regular && member.sawPem) {
      if (member.utf8) { try { const text = member.decoder.decode(); member.characters += text.length; member.controls += countArtifactControls(text) } catch { member.utf8 = false } }
      const textual = !member.sawNul && member.utf8 && member.controls <= Math.max(1, Math.floor(member.characters / 1000))
      // Identify the member, never its content.  A receipt must not carry
      // secret text, but a bounded worker diagnostic needs enough identity to
      // distinguish a genuine retained key from a known binary fixture.
      if (textual) throw new Error(`${this.label} contains a private PEM key in ${member.path} and cannot be retained`)
      recordAdmittedBinary(this.onAdmittedBinary, admitBinaryPemMember(this.label, member.path, member.hash.digest('hex'), member.blocks))
    }
    this.member = null
  }
  write(chunk) {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk
    for (;;) {
      if (this.terminal) return
      if (!this.member) { if (this.buffer.length < 512) return; const header = this.buffer.subarray(0, 512); this.buffer = this.buffer.subarray(512); this.beginMember(header); if (this.terminal) return; if (this.member.remaining === 0) { this.finishMember(); continue } }
      if (this.member.remaining) { if (!this.buffer.length) return; const amount = Math.min(this.member.remaining, this.buffer.length); const payload = this.buffer.subarray(0, amount); this.buffer = this.buffer.subarray(amount); this.consumePayload(payload); this.member.remaining -= amount; if (this.member.remaining) return; this.finishMember() }
      if (this.padding) { if (this.buffer.length < this.padding) return; this.buffer = this.buffer.subarray(this.padding); this.padding = 0 }
    }
  }
  end() { if (!this.terminal) throw ociError(`${this.label} lacks terminal layer tar blocks`, 'OCI_SECRET_AUDIT_MALFORMED') }
}
async function auditGzipLayerFileRange(file, start, length, { label, maxEntries, maxDecompressedLayerBytes, onPrivateKey, onAdmittedBinary }) {
  // `tar-stream` handles POSIX/PAX/GNU metadata records that a fixed ustar
  // reader cannot, while every file payload remains streamed through our own
  // bounded private-key policy.  A parser error is a refusal, never a reason
  // to accept raw bytes or silently skip a member.
  const extract=tar.extract(); let entries=0, decompressed=0, memberFailure=null
  const completion=new Promise((resolve,reject)=>{extract.once('finish',resolve);extract.once('error',reject)})
  extract.on('entry',(header,entry,next)=>{
    if(++entries>maxEntries) { memberFailure??=ociError(`${label} exceeds layer member bounds`, 'OCI_SECRET_AUDIT_BOUNDS'); entry.resume(); entry.once('end',next); return }
    const regular=header.type==='file'||header.type==='contiguous-file'
    if(!regular) { entry.resume(); entry.once('end',next); entry.once('error',error=>{memberFailure??=error;next()}); return }
    const hash=createHash('sha256'),blocks=new Set(); let tail=Buffer.alloc(0),sawPem=false,sawNul=false,utf8=true,controls=0,characters=0
    const decoder=new TextDecoder('utf-8',{fatal:true})
    entry.on('data',chunk=>{
      hash.update(chunk); sawNul ||= chunk.includes(0)
      const window=tail.length?Buffer.concat([tail,chunk]):chunk
      const text=window.toString('latin1'); if(retainedPrivateKey.test(text)) { sawPem=true; collectPrivateKeyBlocks(text,blocks) }
      tail=window.subarray(Math.max(0,window.length-8192))
      if(utf8) try { const text=decoder.decode(chunk,{stream:true});characters+=text.length;controls+=countArtifactControls(text) } catch { utf8=false }
    })
    entry.once('error',error=>{memberFailure??=error;next()})
    entry.once('end',()=>{
      try {
        if(sawPem) {
          if(utf8) try { const text=decoder.decode();characters+=text.length;controls+=countArtifactControls(text) } catch { utf8=false }
          const textual=!sawNul&&utf8&&controls<=Math.max(1,Math.floor(characters/1000))
          if(textual) { if(onPrivateKey){onPrivateKey(header.name);next();return} const error=ociError(`${label} contains a private PEM key in ${header.name} and cannot be retained`,'OCI_SECRET_AUDIT_PRIVATE_PEM_TEXT');error.memberPath=header.name;throw error }
          recordAdmittedBinary(onAdmittedBinary,admitBinaryPemMember(label,header.name,hash.digest('hex'),blocks))
        }
        next()
      } catch(error) { memberFailure??=error; next() }
    })
  })
  const compressed=createReadStream(file,{start,end:start+length-1}),unzip=createGunzip()
  try {
    compressed.pipe(unzip)
    for await(const chunk of unzip) { decompressed+=chunk.length;if(decompressed>maxDecompressedLayerBytes)throw ociError(`${label} decompressed layer exceeds bounds`,'OCI_SECRET_AUDIT_BOUNDS');if(!extract.write(chunk))await once(extract,'drain') }
    extract.end(); await completion; if(memberFailure)throw memberFailure
  } catch(error) {
    compressed.destroy();unzip.destroy();extract.destroy()
    if(error?.code?.startsWith('OCI_SECRET_AUDIT_')||/private PEM key|cannot be retained/.test(String(error?.message??'')))throw error
    throw ociError(`${label} has unsupported or malformed compressed layer`,'OCI_SECRET_AUDIT_UNSUPPORTED_COMPRESSION')
  }
}

/** Streaming equivalent of the OCI retention audit. It never buffers a whole
 * image or decompressed layer, yet preserves tar-member private-key detection. */
export async function assertNoRetainedPrivateKeyOciArchiveFile(file, { label = 'retained OCI archive', maxBytes = 134217728, maxEntries = Math.min(1000000, Math.max(10000, Math.floor(maxBytes / 1024))), maxDecompressedLayerBytes = Math.min(8 * 1024 * 1024 * 1024, maxBytes * 4) } = {}) {
  ociAuditBounds({ label, maxBytes, maxEntries, maxDecompressedLayerBytes })
  const memberPaths = new Set();
  const onPrivateKey = memberPath => { memberPaths.add(memberPath); if(memberPaths.size > 1024 || [...memberPaths].reduce((n,p)=>n+Buffer.byteLength(p),0) > 65536) throw ociError(`${label} exceeds private-key member identity bounds`,'OCI_SECRET_AUDIT_BOUNDS'); };
  const admitted = [], onAdmittedBinary = record => { admitted.push(record); if (admitted.length > 1024) throw ociError(`${label} exceeds admitted binary member bounds`, 'OCI_SECRET_AUDIT_BOUNDS') }
  const handle = await openFile(file, 'r'); let bytes = 0, entries = 0
  try {
    const stat = await handle.stat(); if (!stat.isFile() || stat.size < 512 || stat.size > maxBytes) throw ociError(`${label} exceeds OCI audit bounds`, 'OCI_SECRET_AUDIT_BOUNDS')
    while (bytes < stat.size) {
      const header = await readExact(handle, 512); if (!header || header.length !== 512) throw ociError(`${label} lacks terminal tar blocks`, 'OCI_SECRET_AUDIT_MALFORMED'); bytes += 512
      if (header.every(value => value === 0)) {
        if(memberPaths.size) { const error=ociError(`${label} contains private PEM key files and cannot be retained`,'OCI_SECRET_AUDIT_PRIVATE_PEM_TEXT');error.memberPaths=[...memberPaths].sort();error.memberPath=error.memberPaths[0];throw error; }
        return { kind: 'WorldsOciSecretAudit', version: 1, status: 'clear', entries, bytes: stat.size, ...(admitted.length ? { admittedBinaryPemMembers: admitted } : {}) };
      }
      if (header.subarray(257, 262).toString('ascii') !== 'ustar') throw ociError(`${label} is not a supported ustar OCI envelope`, 'OCI_SECRET_AUDIT_MALFORMED')
      const size = tarOctal(header, 124, 12, label); const bodyStart = bytes; const padded = Math.ceil(size / 512) * 512
      if (++entries > maxEntries || size > stat.size - bytes || padded > stat.size - bytes) throw ociError(`${label} exceeds member bounds`, 'OCI_SECRET_AUDIT_BOUNDS')
      const prefix = await readExact(handle, Math.min(2, size)); if (prefix === null || prefix.length !== Math.min(2, size)) throw ociError(`${label} exceeds member bounds`, 'OCI_SECRET_AUDIT_BOUNDS')
      // The range readers use independent descriptors, so advance this cursor over the full member exactly once.
      if (!(await skipExact(handle, size - prefix.length))) throw ociError(`${label} exceeds member bounds`, 'OCI_SECRET_AUDIT_BOUNDS')
      // Carry only the OCI layer member name into diagnostics.  It is a
      // content-addressed blob identity, not secret content, and lets a
      // conservative raw fallback be investigated without retaining it.
      const memberLabel=`${label} layer ${tarPath(header)}`
      if (size) { if (prefix[0] === 0x1f && prefix[1] === 0x8b) await auditGzipLayerFileRange(file, bodyStart, size, { label:memberLabel, maxEntries, maxDecompressedLayerBytes, onPrivateKey, onAdmittedBinary }); else if(prefix[0]===0x7b||prefix[0]===0x5b) await auditRawByteRange(file,bodyStart,size,memberLabel); else await auditRawFileRange(file, bodyStart, size, { label:memberLabel,maxEntries,onPrivateKey,onAdmittedBinary }) }
      const padding = padded - size; if (padding && !(await skipExact(handle, padding))) throw ociError(`${label} exceeds member bounds`, 'OCI_SECRET_AUDIT_BOUNDS'); bytes += padded
    }
    throw ociError(`${label} lacks terminal tar blocks`, 'OCI_SECRET_AUDIT_MALFORMED')
  } finally { await handle.close() }
}

/** Metadata can refer to secrets only through an opaque SecretStore reference
 * (or a content digest). Public certificate text is allowed; private-key text
 * and raw values under a credential-like field are rejected. */
export function assertReusableArtifactMetadata(value, { label = 'reusable artifact metadata' } = {}) {
  let nodes = 0
  const inspect = (item, key = '', depth = 0) => {
    if (++nodes > 100000 || depth > 32) throw new Error(`${label} exceeds secret-audit structure bounds`)
    if (typeof item === 'string') {
      assertNoRetainedPrivateKeyBytes(item, { label })
      if (/(?:secret|password|credential|private[_-]?key|privateKey|access[_-]?token|accessToken)/i.test(key) && !secretReference.test(item) && !digestReference.test(item)) throw new Error(`${label} contains a raw secret value`)
      return
    }
    if (item === null || typeof item === 'boolean' || typeof item === 'number') return
    if (item instanceof Uint8Array) { assertNoRetainedPrivateKeyBytes(item, { label }); return }
    if (!item || typeof item !== 'object') throw new Error(`${label} contains unsupported value`)
    for (const [childKey, child] of Object.entries(item)) inspect(child, childKey, depth + 1)
  }
  inspect(value)
  return { kind: 'WorldsReusableArtifactMetadataSecretAudit', version: 1, status: 'clear', nodes }
}

/** Immutable encrypted references. The master key must come from outside this directory. */
export class SecretStore {
  #key
  constructor({ directory, key, now = () => Date.now() }) {
    if (!(key instanceof Uint8Array) || key.byteLength !== 32) throw new Error('SecretStore requires a 32-byte external key')
    privateDirectory(directory); this.directory = directory; this.#key = Buffer.from(key); this.now = now
  }
  assertOpen() { if (!this.#key) throw new Error('SecretStore is closed') }
  /** A host-owned HMAC key for one admission purpose. It is derived from the
   * external master key, so it survives restarts, never persists, and cannot
   * authenticate a record for a different purpose. */
  admissionKey(purpose) {
    this.assertOpen()
    if (typeof purpose !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(purpose)) throw new Error('Invalid admission key purpose')
    return Buffer.from(hkdfSync('sha256', this.#key, Buffer.from('worlds:admission-key:v1'), Buffer.from(`worlds:admission-key:v1:${purpose}`), 32))
  }
  put({ name, value, scope, expiresAt }) {
    this.assertOpen(); scope = normalizeScope(scope)
    if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/.test(name)) throw new Error('Invalid logical secret name')
    if (typeof value !== 'string' && !(value instanceof Uint8Array)) throw new Error('Secret value must be text or bytes')
    const bytes = Buffer.from(value); if (!bytes.length || bytes.length > 1048576) throw new Error('Secret value must contain 1 to 1048576 bytes')
    if (expiresAt !== undefined && (!Number.isSafeInteger(expiresAt) || expiresAt <= this.now())) throw new Error('Secret expiry must be in the future')
    const id = randomUUID(), scopeHash = sha(JSON.stringify(scope)), salt = randomBytes(32), iv = randomBytes(12)
    const header = { version: 1, id, algorithm: 'AES-256-GCM', scopeHash, ...(expiresAt === undefined ? {} : { expiresAt }) }
    const derived = Buffer.from(hkdfSync('sha256', this.#key, salt, Buffer.from(`worlds:secret:v1:${id}:${scopeHash}`), 32))
    let ciphertext, tag
    try {
      const cipher = createCipheriv('aes-256-gcm', derived, iv); cipher.setAAD(Buffer.from(JSON.stringify(header)))
      const plaintext = Buffer.from(JSON.stringify({ name, scope, type: typeof value === 'string' ? 'text' : 'bytes', value: bytes.toString('base64'), createdAt: this.now() }))
      try { ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]); tag = cipher.getAuthTag() } finally { plaintext.fill(0) }
    } finally { derived.fill(0); bytes.fill(0) }
    const envelope = { ...header, salt: salt.toString('base64'), iv: iv.toString('base64'), ciphertext: ciphertext.toString('base64'), tag: tag.toString('base64') }
    const temporary = join(this.directory, `.${id}.tmp`), file = join(this.directory, `${id}.json`)
    const fd = openSync(temporary, 'wx', 0o600)
    try { writeFileSync(fd, JSON.stringify(envelope)); fsyncSync(fd) } finally { closeSync(fd) }
    renameSync(temporary, file); syncDirectory(this.directory)
    return `pwsecret:v1:${id}`
  }
  decrypt(ref, scope, { permitExpired = false } = {}) {
    this.assertOpen(); scope = normalizeScope(scope); const id = identifier(ref)
    const file = join(this.directory, `${id}.json`), stat = lstatSync(file)
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 2 * 1048576 || !privateMode(stat)) throw new Error('Invalid or insufficiently private encrypted secret file')
    const envelope = JSON.parse(readFileSync(file, 'utf8')), scopeHash = sha(JSON.stringify(scope))
    if (envelope.version !== 1 || envelope.id !== id || envelope.algorithm !== 'AES-256-GCM') throw new Error('Invalid encrypted secret envelope')
    if (typeof envelope.scopeHash !== 'string' || !/^[0-9a-f]{64}$/.test(envelope.scopeHash) || !equalHex(envelope.scopeHash, scopeHash)) throw new Error('Secret scope mismatch')
    const { version, algorithm, expiresAt } = envelope
    const header = { version, id, algorithm, scopeHash, ...(expiresAt === undefined ? {} : { expiresAt }) }
    let plaintext, derived
    try {
      const salt = Buffer.from(envelope.salt, 'base64'), iv = Buffer.from(envelope.iv, 'base64'), tag = Buffer.from(envelope.tag, 'base64')
      if (salt.length !== 32 || iv.length !== 12 || tag.length !== 16) throw new Error('Invalid encryption parameters')
      derived = Buffer.from(hkdfSync('sha256', this.#key, salt, Buffer.from(`worlds:secret:v1:${id}:${scopeHash}`), 32))
      const decipher = createDecipheriv('aes-256-gcm', derived, iv); decipher.setAAD(Buffer.from(JSON.stringify(header))); decipher.setAuthTag(tag)
      plaintext = Buffer.concat([decipher.update(Buffer.from(envelope.ciphertext, 'base64')), decipher.final()])
    } catch { throw new Error('Secret authentication failed: key or ciphertext mismatch') }
    finally { derived?.fill(0) }
    try {
      const payload = JSON.parse(plaintext)
      if (JSON.stringify(payload.scope) !== JSON.stringify(scope) || !['text', 'bytes'].includes(payload.type)) throw new Error('Invalid encrypted secret payload')
      if (!permitExpired && expiresAt !== undefined && (!Number.isSafeInteger(expiresAt) || expiresAt <= this.now())) throw new Error('Secret has expired')
      return { ...payload, ref, ...(expiresAt === undefined ? {} : { expiresAt }) }
    } finally { plaintext.fill(0) }
  }
  get(ref, { scope }) { const payload = this.decrypt(ref, scope); const bytes = Buffer.from(payload.value, 'base64'); return payload.type === 'text' ? bytes.toString('utf8') : bytes }
  metadata(ref, { scope }) { const { name, createdAt, expiresAt } = this.decrypt(ref, scope); return { ref, name, scope: normalizeScope(scope), createdAt, ...(expiresAt === undefined ? {} : { expiresAt }) } }
  list({ scope }) {
    this.assertOpen()
    const normalized = normalizeScope(scope), scopeHash = sha(JSON.stringify(normalized))
    return readdirSync(this.directory).filter(file => /^[0-9a-f-]{36}\.json$/.test(file)).flatMap(file => {
      const location = join(this.directory, file), stat = lstatSync(location)
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 2 * 1048576 || !privateMode(stat)) throw new Error('Invalid encrypted secret file')
      const envelope = JSON.parse(readFileSync(location, 'utf8'))
      return envelope.scopeHash === scopeHash ? [this.metadata(`pwsecret:v1:${file.slice(0, -5)}`, { scope: normalized })] : []
    })
  }
  remove(ref, { scope }) { this.decrypt(ref, scope, { permitExpired: true }); unlinkSync(join(this.directory, `${identifier(ref)}.json`)); syncDirectory(this.directory) }
  materializeFile(ref, { scope, directory = tmpdir() }) { return new SecretFileHandle(this.get(ref, { scope }), { directory }) }
  materializeEnvFile(bindings, { scope, directory = tmpdir() }) {
    this.assertOpen()
    if (!bindings || typeof bindings !== 'object' || Array.isArray(bindings)) throw new Error('Environment bindings must map names to secret references')
    const lines = Object.entries(bindings).sort(([a], [b]) => a.localeCompare(b)).map(([name, ref]) => {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error('Invalid environment variable name')
      const value = this.get(ref, { scope })
      if (typeof value !== 'string' || /[\r\n\0]/.test(value)) throw new Error('Environment secret must be text without CR, LF, or NUL; use a secret file')
      return `${name}=${value}`
    })
    return new SecretFileHandle(`${lines.join('\n')}\n`, { directory })
  }
  close() { this.#key?.fill(0); this.#key = undefined }
}

/** Plaintext handle for one owned subprocess operation; never put its content in argv. */
export class SecretFileHandle {
  constructor(value, { directory = tmpdir() } = {}) {
    const parent = lstatSync(directory); if (!parent.isDirectory() || parent.isSymbolicLink()) throw new Error('Secret handle parent must be a real directory')
    this.directory = mkdtempSync(join(directory, 'pwsecret-')); chmodSync(this.directory, 0o700)
    this.path = join(this.directory, 'value'); const fd = openSync(this.path, 'wx', 0o600)
    try { writeFileSync(fd, value); fsyncSync(fd) } catch (error) { closeSync(fd); this.close(); throw error }
    closeSync(fd)
  }
  close() {
    if (!this.directory) return
    try { unlinkSync(this.path) } catch (error) { if (error.code !== 'ENOENT') throw error }
    rmdirSync(this.directory); this.directory = undefined
  }
  [Symbol.dispose]() { this.close() }
}

function budget(value) { if (value !== Infinity && (!Number.isSafeInteger(value) || value < 0)) throw new Error('maxBytes must be a non-negative integer'); return value }

/** Aho-Corasick matching with overlapping match spans merged before output. */
export class Redactor {
  constructor({ values = [], replacement = '[REDACTED]' } = {}) {
    if (!Array.isArray(values) || values.length > 4096 || values.some(value => typeof value !== 'string' || !value || value.length > 65536) || values.reduce((sum, value) => sum + value.length, 0) > 262144) throw new Error('Redaction values must be nonempty bounded strings')
    if (typeof replacement !== 'string' || !replacement || Buffer.byteLength(replacement) > 1024) throw new Error('Invalid redaction replacement')
    this.replacement = replacement; this.root = { edges: new Map(), output: 0 }; this.root.fail = this.root; this.maxLength = 1
    for (const value of new Set(values)) {
      const characters = [...value]; this.maxLength = Math.max(this.maxLength, characters.length)
      let node = this.root
      for (const char of characters) { if (!node.edges.has(char)) node.edges.set(char, { edges: new Map(), output: 0 }); node = node.edges.get(char) }
      node.output = Math.max(node.output, characters.length)
    }
    const queue = []
    for (const node of this.root.edges.values()) { node.fail = this.root; queue.push(node) }
    for (let index = 0; index < queue.length; index++) {
      const node = queue[index]
      for (const [char, child] of node.edges) {
        let fallback = node.fail
        while (fallback !== this.root && !fallback.edges.has(char)) fallback = fallback.fail
        child.fail = fallback.edges.get(char) ?? this.root
        child.output = Math.max(child.output, child.fail.output); queue.push(child)
      }
    }
  }
  stream({ maxBytes = Infinity } = {}) { return new StreamingRedactor(this, { maxBytes }) }
  redact(value, { maxBytes = Infinity } = {}) { const stream = this.stream({ maxBytes }); return stream.write(value) + stream.end() }
}

export class StreamingRedactor {
  constructor(redactor, { maxBytes = Infinity } = {}) {
    this.redactor = redactor; this.maxBytes = budget(maxBytes); this.decoder = new StringDecoder('utf8'); this.node = redactor.root
    this.index = -1; this.emittedIndex = 0; this.characters = []; this.head = 0; this.intervals = []; this.lastMasked = false
    this.outputBytes = 0; this.truncated = false; this.ended = false; this.highSurrogate = ''
  }
  write(chunk) {
    if (this.ended) throw new Error('Redaction stream is ended')
    if (typeof chunk !== 'string' && !(chunk instanceof Uint8Array)) throw new Error('Redaction input must be text or bytes')
    const mode = typeof chunk === 'string' ? 'text' : 'bytes'
    if (this.inputMode && this.inputMode !== mode) throw new Error('Redaction stream input type cannot change')
    this.inputMode = mode
    return this.consume(mode === 'text' ? chunk : this.decoder.write(Buffer.from(chunk)))
  }
  consume(text) {
    text = this.highSurrogate + text; this.highSurrogate = ''
    if (text.length && /[\uD800-\uDBFF]/.test(text.at(-1))) { this.highSurrogate = text.at(-1); text = text.slice(0, -1) }
    let output = ''
    for (const char of text) {
      this.index++; this.characters.push(char)
      while (this.node !== this.redactor.root && !this.node.edges.has(char)) this.node = this.node.fail
      this.node = this.node.edges.get(char) ?? this.redactor.root
      if (this.node.output) {
        let start = this.index - this.node.output + 1
        while (this.intervals.length && this.intervals.at(-1).end >= start - 1) start = Math.min(start, this.intervals.pop().start)
        this.intervals.push({ start, end: this.index })
      }
      if (this.characters.length - this.head >= this.redactor.maxLength) output += this.emitOne()
    }
    return output
  }
  emitOne() {
    const char = this.characters[this.head++], position = this.emittedIndex++
    while (this.intervals.length && this.intervals[0].end < position) this.intervals.shift()
    const masked = this.intervals.length > 0 && this.intervals[0].start <= position && this.intervals[0].end >= position
    const value = masked ? (this.lastMasked ? '' : this.redactor.replacement) : char
    this.lastMasked = masked
    if (this.head > 4096 && this.head * 2 >= this.characters.length) { this.characters = this.characters.slice(this.head); this.head = 0 }
    let output = ''
    for (const codepoint of value) {
      const size = Buffer.byteLength(codepoint)
      if (this.truncated || this.outputBytes + size > this.maxBytes) { this.truncated = true; break }
      output += codepoint; this.outputBytes += size
    }
    return output
  }
  end(chunk) {
    if (this.ended) throw new Error('Redaction stream is ended')
    let result = chunk === undefined ? '' : this.write(chunk)
    result += this.consume(this.decoder.end())
    if (this.highSurrogate) { this.highSurrogate = ''; result += this.consume('\uFFFD') }
    while (this.head < this.characters.length) result += this.emitOne()
    this.ended = true; return result
  }
}
