import { X509Certificate, createHash } from 'node:crypto';
import { rootCertificates } from 'node:tls';
import tar from 'tar-stream';

/**
 * Trust roots compiled into a program (Rust's webpki-roots, and any other
 * binary that embeds the Mozilla roots the same way) cannot be extended from
 * outside. Inside a network world nothing beyond the gateway is reachable, so
 * a public root that program carries has nothing to verify there. The world
 * therefore substitutes one of them, in a copy of the program that exists
 * only inside the world, with a world CA shaped exactly like it: a subject of
 * the same encoded length and a key of the same algorithm and size, so every
 * slice the compiler laid out keeps its length. The program is otherwise byte
 * for byte the one that was built; the substitution, the root it displaced and
 * both digests are recorded.
 *
 * The roots may live in the program the image starts, in a helper it execs or
 * in a shared library it links or loads: the world reads every ELF executable
 * and shared object of the application image (Linux containers load no other
 * format) and substitutes in a world copy of each one that carries a root.
 *
 * A trust anchor is the DER content of a certificate's subject Name and of
 * its SubjectPublicKeyInfo, without their outer SEQUENCE header: the form
 * webpki-roots (every version) compiles in.
 */
export const COMPILED_ROOT_LIMITS = Object.freeze({
  binaryBytes: 512 * 1024 * 1024, occurrences: 8,
  // An image's file system is read once, as a stream; the files that carry roots are kept until substituted.
  imageBytes: 16 * 1024 ** 3, carriers: 16, carrierBytes: 1024 * 1024 * 1024, keyPrefixes: 65536,
});

/** Well-known roots with no applied name constraints, preferred in this order. */
const PREFERRED = Object.freeze(['Amazon Root CA 1', 'DigiCert Global Root G2', 'Amazon Root CA 3', 'ISRG Root X1', 'Amazon Root CA 2']);
/** Bytes of a SubjectPublicKeyInfo that identify one root among those sharing its algorithm. */
const KEY_WINDOW = 64;

export function trustAnchorParts(der) {
  const certificate = element(der, 0), tbs = element(der, certificate.start);
  let at = tbs.start;
  if (der[at] === 0xa0) at = element(der, at).end; // [0] version
  const fields = [];
  for (let index = 0; index < 6; index++) { const field = element(der, at); fields.push(field); at = field.end; }
  const [, , , , subject, spki] = fields;
  return { subject: Buffer.from(der.subarray(subject.start, subject.end)), spki: Buffer.from(der.subarray(spki.start, spki.end)) };
}

const indexes = new WeakMap();
/** The roots of `roots` (PEM) with a substitutable key, grouped by the algorithm identifier that opens their key. */
function rootIndex(roots) {
  let index = indexes.get(roots);
  if (index) return index;
  const groups = new Map();
  for (const pem of roots) {
    const certificate = new X509Certificate(pem), key = keyShape(certificate);
    if (!key) continue;
    const anchor = trustAnchorParts(certificate.raw);
    if (anchor.spki.length < KEY_WINDOW) continue;
    const algorithm = anchor.spki.subarray(0, element(anchor.spki, 0).end), window = anchor.spki.toString('hex', 0, KEY_WINDOW);
    const group = groups.get(algorithm.toString('hex')) ?? { algorithm, byWindow: new Map() };
    groups.set(algorithm.toString('hex'), group);
    group.byWindow.set(window, [...(group.byWindow.get(window) ?? []), { name: commonName(certificate), subject: certificate.subject.replaceAll('\n', ', '), fingerprint256: certificate.fingerprint256, key, anchor }]);
  }
  index = [...groups.values()];
  indexes.set(roots, index);
  return index;
}

/** Public roots from `roots` (PEM) whose trust anchor `binary` carries. One
 * pass per key algorithm finds the keys; only a root whose key is present has
 * its subject looked for. */
export function compiledRoots(binary, roots = rootCertificates) {
  if (!Buffer.isBuffer(binary) || binary.length > COMPILED_ROOT_LIMITS.binaryBytes) throw new Error('A compiled program to scan must be at most 512 MiB');
  const found = new Map();
  for (const { algorithm, byWindow } of rootIndex(roots)) {
    let hits = 0;
    for (let at = binary.indexOf(algorithm); at >= 0 && at + KEY_WINDOW <= binary.length; at = binary.indexOf(algorithm, at + 1)) {
      if (++hits > COMPILED_ROOT_LIMITS.keyPrefixes) throw new Error('A compiled program carries too many public keys to scan');
      for (const root of byWindow.get(binary.toString('hex', at, at + KEY_WINDOW)) ?? []) {
        if (!found.has(root.fingerprint256) && binary.compare(root.anchor.spki, 0, root.anchor.spki.length, at, at + root.anchor.spki.length) === 0) found.set(root.fingerprint256, root);
      }
    }
  }
  return [...found.values()].filter(root => binary.indexOf(root.anchor.subject) >= 0);
}

/** An ELF file's role: `executable` (ET_EXEC, or ET_DYN with an interpreter)
 * or `shared-object`; null for anything that is not a loadable ELF file. */
export function elfRole(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 52 || bytes.readUInt32BE(0) !== 0x7f454c46 || ![1, 2].includes(bytes[4]) || ![1, 2].includes(bytes[5])) return null;
  const wide = bytes[4] === 2, little = bytes[5] === 1;
  const u16 = at => little ? bytes.readUInt16LE(at) : bytes.readUInt16BE(at), u32 = at => little ? bytes.readUInt32LE(at) : bytes.readUInt32BE(at);
  const type = u16(16);
  if (type === 2) return 'executable';
  if (type !== 3 || (wide && bytes.length < 64)) return null;
  const offset = wide ? Number(little ? bytes.readBigUInt64LE(32) : bytes.readBigUInt64BE(32)) : u32(28);
  const size = u16(wide ? 54 : 42), count = Math.min(u16(wide ? 56 : 44), 256);
  for (let index = 0; index < count; index++) {
    const at = offset + index * size;
    if (!Number.isSafeInteger(at) || at + 4 > bytes.length) break;
    if (u32(at) === 3) return 'executable'; // PT_INTERP
  }
  return 'shared-object';
}

/**
 * Read a container file system export (a tar stream) and return every ELF
 * executable and shared object that carries a public root: its path, mode,
 * role (`entry` when it is the program `entry` names, through symbolic
 * links), bytes and the roots it carries. A hard link to such a file is a
 * carrier at its own path too. A carrier the world cannot keep (beyond the
 * carrier limits) or an ELF file it cannot read (over 512 MiB) is `unreached`.
 */
export async function compiledRootCarriers(stream, { entry = null, roots = rootCertificates, limits = COMPILED_ROOT_LIMITS } = {}) {
  const extract = tar.extract(), carriers = [], unreached = [], links = [], symlinks = new Map();
  let kept = 0, read = 0, scanned = 0;
  stream.on('error', error => extract.destroy(error));
  stream.pipe(extract);
  for await (const member of extract) {
    const { header } = member, path = memberPath(header.name);
    if (header.type === 'symlink') symlinks.set(path, header.linkname);
    if (header.type === 'link') links.push({ path, target: memberPath(header.linkname) });
    const chunks = [];
    let elf = null, size = 0;
    for await (const chunk of member) {
      read += chunk.length;
      if (read > limits.imageBytes) throw new Error('The image file system is larger than the world reads for compiled roots');
      if (header.type !== 'file' && header.type !== 'contiguous-file') continue;
      if (elf === null) elf = chunk.length >= 4 && chunk.readUInt32BE(0) === 0x7f454c46;
      size += chunk.length;
      if (elf && size <= limits.binaryBytes) chunks.push(chunk);
    }
    if (!elf) continue;
    if (size > limits.binaryBytes) { unreached.push({ path, reason: 'the file is larger than 512 MiB' }); continue; }
    const binary = Buffer.concat(chunks), role = elfRole(binary);
    if (!role) continue;
    scanned++;
    const found = compiledRoots(binary, roots);
    if (!found.length) continue;
    if (carriers.length >= limits.carriers || kept + binary.length > limits.carrierBytes) { unreached.push({ path, reason: `the world substitutes in at most ${limits.carriers} files of ${limits.carrierBytes} bytes together` }); continue; }
    kept += binary.length;
    carriers.push({ path, mode: header.mode & 0o7777, role, binary, roots: found });
  }
  for (const link of links) {
    const target = carriers.find(carrier => carrier.path === link.target);
    if (target) carriers.push({ ...target, path: link.path });
  }
  const program = entry ? resolveLink(entry, symlinks) : null;
  for (const carrier of carriers) if (carrier.path === program) carrier.role = 'entry';
  return { carriers: carriers.sort((left, right) => left.path < right.path ? -1 : 1), unreached, scanned, entry: program };
}

/**
 * The one world CA every carrier must trust: shaped like the root the most
 * carriers carry (preferred well-known roots first). Each carrier displaces
 * that root, else another it carries of the very same shape; a carrier with
 * neither cannot take the world CA and is `unreached`.
 */
export function planCompiledSubstitutions(carriers) {
  const tally = new Map();
  for (const carrier of carriers) for (const root of carrier.roots) tally.set(root.fingerprint256, { root, count: (tally.get(root.fingerprint256)?.count ?? 0) + 1 });
  const rank = root => { const index = PREFERRED.indexOf(root.name); return index < 0 ? PREFERRED.length : index; };
  const order = (left, right) => rank(left) - rank(right) || (left.fingerprint256 < right.fingerprint256 ? -1 : 1);
  const shape = [...tally.values()].sort((left, right) => right.count - left.count || order(left.root, right.root))[0]?.root ?? null;
  const planned = [], unreached = [];
  for (const carrier of carriers) {
    const displaced = carrier.roots.find(root => root.fingerprint256 === shape.fingerprint256) ?? carrier.roots.filter(root => sameShape(root, shape)).sort(order)[0];
    if (displaced) planned.push({ ...carrier, displaced });
    else unreached.push({ path: carrier.path, reason: `it carries no public root shaped like ${shape.subject}, whose shape the world CA takes` });
  }
  return { shape, planned, unreached };
}

/**
 * An OpenSSL -subj whose DER Name content is exactly `length` bytes. Each
 * attribute (a three-byte OID and a value of n ≤ 64 bytes) encodes as n + 11
 * bytes, so up to four of them reach any length from 12 to 300.
 */
export function subjectOfLength(length, label) {
  if (!Number.isSafeInteger(length) || length < 12 || length > 300) throw new Error('A world CA subject must be 12 to 300 bytes');
  const count = Math.ceil(length / 75), attributes = [['CN'], ['O', 'CN'], ['O', 'OU', 'CN'], ['O', 'OU', 'L', 'CN']][count - 1];
  let remaining = length - 11 * count;
  const base = `Worlds-network-world-${String(label).replace(/[^A-Za-z0-9]/gu, '')}-`;
  return attributes.map((attribute, index) => {
    const size = Math.min(64, remaining - (attributes.length - index - 1));
    remaining -= size;
    return `/${attribute}=${base.padEnd(size, 'x').slice(0, size)}`;
  }).join('');
}

/** Replace the displaced root's anchor with the world CA's in a copy of `binary`. */
export function substituteRoot(binary, displaced, worldCa) {
  const world = trustAnchorParts(new X509Certificate(worldCa).raw);
  if (world.subject.length !== displaced.anchor.subject.length || world.spki.length !== displaced.anchor.spki.length) throw new Error('The world CA is not shaped like the root it displaces');
  const patched = Buffer.from(binary);
  const occurrences = { subject: replaceAll(patched, displaced.anchor.subject, world.subject), spki: replaceAll(patched, displaced.anchor.spki, world.spki) };
  if (!occurrences.subject || !occurrences.spki) throw new Error('The program does not carry the root it would displace');
  return { patched, occurrences, before: digest(binary), after: digest(patched) };
}

function sameShape(left, right) { return left.anchor.subject.length === right.anchor.subject.length && left.anchor.spki.length === right.anchor.spki.length && JSON.stringify(left.key) === JSON.stringify(right.key); }
function memberPath(name) { return `/${String(name).replace(/^(?:\.\/|\/)+/u, '').replace(/\/+$/u, '')}`; }
/** Follow `path`'s final symbolic links inside the exported file system (at most 16). */
function resolveLink(path, symlinks) {
  let current = path;
  for (let hops = 0; hops < 16 && symlinks.has(current); hops++) {
    const target = symlinks.get(current);
    const parts = [];
    for (const part of (target.startsWith('/') ? target : `${current.slice(0, current.lastIndexOf('/'))}/${target}`).split('/')) { if (part === '..') parts.pop(); else if (part && part !== '.') parts.push(part); }
    current = `/${parts.join('/')}`;
  }
  return current;
}
function keyShape(certificate) {
  const { asymmetricKeyType: type, asymmetricKeyDetails: details } = certificate.publicKey;
  if (type === 'rsa' && [2048, 3072, 4096].includes(details.modulusLength) && details.publicExponent === 65537n) return { type: 'rsa', bits: details.modulusLength };
  if (type === 'ec' && ['prime256v1', 'secp384r1'].includes(details.namedCurve)) return { type: 'ec', curve: details.namedCurve === 'prime256v1' ? 'P-256' : 'P-384' };
  return null;
}
function commonName(certificate) { return /(?:^|\n)CN=([^\n]*)/u.exec(certificate.subject)?.[1] ?? null; }
function replaceAll(buffer, from, to) {
  let count = 0;
  for (let at = buffer.indexOf(from); at >= 0; at = buffer.indexOf(from, at + from.length)) {
    if (++count > COMPILED_ROOT_LIMITS.occurrences) throw new Error('A compiled root occurs too often to substitute safely');
    to.copy(buffer, at);
  }
  return count;
}
function element(der, offset) {
  if (offset + 2 > der.length) throw new Error('Truncated DER');
  let length = der[offset + 1], header = 2;
  if (length & 0x80) {
    const bytes = length & 0x7f;
    if (bytes < 1 || bytes > 4) throw new Error('Unsupported DER length');
    length = 0;
    for (let index = 0; index < bytes; index++) length = length * 256 + der[offset + 2 + index];
    header += bytes;
  }
  const end = offset + header + length;
  if (end > der.length) throw new Error('Truncated DER');
  return { tag: der[offset], start: offset + header, end };
}
function digest(bytes) { return `sha256:${createHash('sha256').update(bytes).digest('hex')}`; }
