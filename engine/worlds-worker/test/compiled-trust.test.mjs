import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, X509Certificate } from 'node:crypto';
import { rootCertificates } from 'node:tls';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOwnedTlsMaterial } from '@thewrkr/worlds-boundary/core/owned-tls';
import { DockerBackend } from '@thewrkr/worlds-worker/container/oci';
import { Readable } from 'node:stream';
import tar from 'tar-stream';
import { COMPILED_ROOT_LIMITS, compiledRootCarriers, compiledRoots, elfRole, planCompiledSubstitutions, subjectOfLength, substituteRoot, trustAnchorParts } from '@thewrkr/worlds-worker/container/compiled-trust';
const WIN_SKIP = process.platform === 'win32' ? 'needs POSIX symlinks, file modes or process groups (Linux or macOS); skipped on Windows' : false;

// The roots are those this Node.js carries, and a Node.js release can drop one.
const root = name => { const pem = rootCertificates.find(pem => new X509Certificate(pem).subject.split('\n').includes(`CN=${name}`)); assert.ok(pem, `Node.js ${process.version} carries no root "${name}": this test needs another one of the same shape`); return pem; };
/** A 64-bit little-endian ELF header of `type` with one program header: PT_INTERP when `interpreter`, else PT_LOAD. */
function elf(type, interpreter) {
  const header = Buffer.alloc(120);
  header.writeUInt32BE(0x7f454c46, 0); header[4] = 2; header[5] = 1; header[6] = 1;
  header.writeUInt16LE(type, 16); header.writeBigUInt64LE(64n, 32); header.writeUInt16LE(56, 54); header.writeUInt16LE(1, 56);
  header.writeUInt32LE(interpreter ? 3 : 1, 64);
  return header;
}
const shapeOf = binary => planCompiledSubstitutions([{ path: '/program', roots: compiledRoots(binary) }]).planned[0].displaced;
// A program image the way webpki-roots lays out its anchors: subject and key bytes among other data.
const program = (...names) => Buffer.concat([elf(3, true), randomBytes(4096), ...names.flatMap(name => { const parts = trustAnchorParts(new X509Certificate(root(name)).raw); return [parts.subject, randomBytes(64), parts.spki, randomBytes(512)]; }), randomBytes(4096)]);

test('the roots a program carries are found by their compiled trust anchors, and a well-known one is chosen', () => {
  const binary = program('ISRG Root X1', 'Amazon Root CA 1', 'GlobalSign');
  const found = compiledRoots(binary);
  assert.deepEqual(found.map(item => item.name).sort(), ['Amazon Root CA 1', 'GlobalSign', 'ISRG Root X1']);
  assert.equal(shapeOf(binary).name, 'Amazon Root CA 1');
  assert.deepEqual(shapeOf(binary).key, { type: 'rsa', bits: 2048 });
  assert.deepEqual(compiledRoots(randomBytes(8192)), []);
  assert.deepEqual(planCompiledSubstitutions([]), { shape: null, planned: [], unreached: [] });
  // A key without its subject is not a compiled root.
  const keyOnly = Buffer.concat([randomBytes(256), trustAnchorParts(new X509Certificate(root('ISRG Root X1')).raw).spki, randomBytes(256)]);
  assert.deepEqual(compiledRoots(keyOnly), []);
});

test('a subject of any length from 12 to 300 bytes can be spelled', () => {
  for (const length of [12, 57, 75, 76, 150, 151, 299, 300]) {
    const subject = subjectOfLength(length, 'a1b2');
    const encoded = subject.split('/').slice(1).reduce((total, attribute) => total + attribute.length - attribute.indexOf('=') - 1 + 11, 0);
    assert.equal(encoded, length, subject);
  }
  assert.throws(() => subjectOfLength(11, 'x'), /12 to 300/);
});

test('the world CA is shaped like the displaced root and replaces exactly its anchor in a copy of the program', { skip: WIN_SKIP }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'pw-compiled-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const binary = program('Amazon Root CA 1', 'ISRG Root X1');
  const displaced = shapeOf(binary);
  const material = await createOwnedTlsMaterial({ directory, worldId: 'compiled', hostnames: ['api.rates.example.com'], ca: { subject: subjectOfLength(displaced.anchor.subject.length, 'compiled'), key: displaced.key } });
  const ca = await readFile(material.caPath, 'utf8'), world = trustAnchorParts(new X509Certificate(ca).raw);
  assert.equal(world.subject.length, displaced.anchor.subject.length);
  assert.equal(world.spki.length, displaced.anchor.spki.length);
  // The leaf the gateway serves is issued under exactly that subject.
  assert.equal(new X509Certificate(await readFile(material.certPath)).issuer, new X509Certificate(ca).subject);
  const { patched, occurrences, before, after } = substituteRoot(binary, displaced, ca);
  assert.deepEqual(occurrences, { subject: 1, spki: 1 });
  assert.equal(patched.length, binary.length);
  assert.notEqual(before, after);
  assert.equal(patched.indexOf(displaced.anchor.spki), -1);
  assert.ok(patched.indexOf(world.subject) >= 0 && patched.indexOf(world.spki) >= 0);
  // Every other root is untouched, and the original program is not modified.
  assert.ok(compiledRoots(patched).some(item => item.name === 'ISRG Root X1'));
  assert.ok(binary.indexOf(displaced.anchor.spki) >= 0);
  const unshaped = await createOwnedTlsMaterial({ directory, worldId: 'unshaped', hostnames: ['api.rates.example.com'] });
  assert.throws(() => substituteRoot(binary, { ...displaced, anchor: { ...displaced.anchor, subject: Buffer.alloc(13) } }, ca), /not shaped like/);
  assert.ok(await readFile(unshaped.caPath));
  await assert.rejects(createOwnedTlsMaterial({ directory, worldId: 'bad', hostnames: ['a.example.com'], ca: { subject: '/CN=a b', key: displaced.key } }), /CA subject/);
  await assert.rejects(createOwnedTlsMaterial({ directory, worldId: 'bad', hostnames: ['a.example.com'], ca: { subject: '/CN=ab', key: { type: 'dsa', bits: 1024 } } }), /CA key/);
});

test('an ELF file is an executable when it is ET_EXEC or has an interpreter, else a shared object; anything else is not loadable', () => {
  assert.equal(elfRole(elf(2, false)), 'executable');
  assert.equal(elfRole(elf(3, true)), 'executable');
  assert.equal(elfRole(elf(3, false)), 'shared-object');
  assert.equal(elfRole(elf(1, false)), null); // a relocatable object is never loaded
  assert.equal(elfRole(Buffer.from('#!/bin/sh\nexec /usr/local/bin/rates\n'.padEnd(80))), null);
  const narrow = Buffer.alloc(96); narrow.writeUInt32BE(0x7f454c46, 0); narrow[4] = 1; narrow[5] = 2; narrow.writeUInt16BE(3, 16); narrow.writeUInt32BE(52, 28); narrow.writeUInt16BE(32, 42); narrow.writeUInt16BE(1, 44); narrow.writeUInt32BE(3, 52);
  assert.equal(elfRole(narrow), 'executable'); // 32-bit big-endian, with PT_INTERP
});

/** A container file system export: entries of { name, type?, linkname?, mode?, content? }. */
async function exported(entries) {
  const pack = tar.pack(), chunks = [];
  pack.on('data', chunk => chunks.push(chunk));
  const ended = new Promise(resolve => pack.on('end', resolve));
  for (const { content, ...header } of entries) await new Promise((resolve, reject) => pack.entry({ mode: 0o755, ...header }, content, error => error ? reject(error) : resolve()));
  pack.finalize();
  await ended;
  return Buffer.concat(chunks);
}
const stream = bytes => Readable.from([bytes]);

test('every ELF executable and shared object of the image that carries a root is found, whoever execs or loads it', async () => {
  const entry = program('Amazon Root CA 1'), helper = Buffer.concat([elf(2, false), program('ISRG Root X1', 'Amazon Root CA 1')]), library = Buffer.concat([elf(3, false), program('Amazon Root CA 1')]);
  const bytes = await exported([
    { name: 'usr/', type: 'directory' },
    { name: 'usr/local/bin/rates', content: entry },
    { name: 'app', type: 'symlink', linkname: 'usr/local/bin/rates-current' },
    { name: 'usr/local/bin/rates-current', type: 'symlink', linkname: 'rates' },
    { name: 'usr/libexec/rates-fetch', content: helper },
    { name: 'usr/lib/librates_tls.so', content: library, mode: 0o644 },
    { name: 'usr/lib/librates_tls.so.1', type: 'link', linkname: 'usr/lib/librates_tls.so' },
    // Bytes that carry a root but are not a loadable ELF file are not code: a script, a DER bundle, an object file.
    { name: 'etc/roots.der', content: program('Amazon Root CA 1').subarray(120) },
    { name: 'usr/lib/rates.o', content: Buffer.concat([elf(1, false), program('Amazon Root CA 1')]) },
    { name: 'usr/bin/plain', content: Buffer.concat([elf(2, false), randomBytes(8192)]) },
  ]);
  const scan = await compiledRootCarriers(stream(bytes), { entry: '/app' });
  assert.equal(scan.entry, '/usr/local/bin/rates');
  assert.deepEqual(scan.carriers.map(carrier => [carrier.path, carrier.role, carrier.mode]), [
    ['/usr/lib/librates_tls.so', 'shared-object', 0o644], ['/usr/lib/librates_tls.so.1', 'shared-object', 0o644],
    ['/usr/libexec/rates-fetch', 'executable', 0o755], ['/usr/local/bin/rates', 'entry', 0o755]]);
  assert.equal(scan.scanned, 4);
  assert.deepEqual(scan.unreached, []);
  assert.deepEqual(scan.carriers.find(carrier => carrier.path === '/usr/libexec/rates-fetch').roots.map(item => item.name).sort(), ['Amazon Root CA 1', 'ISRG Root X1']);
  // One world CA: every carrier displaces the root they all carry.
  const plan = planCompiledSubstitutions(scan.carriers);
  assert.equal(plan.shape.name, 'Amazon Root CA 1');
  assert.deepEqual(plan.planned.map(item => item.displaced.name), ['Amazon Root CA 1', 'Amazon Root CA 1', 'Amazon Root CA 1', 'Amazon Root CA 1']);
  assert.deepEqual(plan.unreached, []);
});

test('a carrier without the root the world CA is shaped like displaces another of the same shape, else it is unreached', { skip: WIN_SKIP }, () => {
  const carriers = [['/a', 'T-TeleSec GlobalRoot Class 3', 'ISRG Root X1'], ['/b', 'T-TeleSec GlobalRoot Class 3'], ['/c', 'T-TeleSec GlobalRoot Class 2'], ['/d', 'Amazon Root CA 3']]
    .map(([path, ...names]) => ({ path, roots: compiledRoots(program(...names)) }));
  const plan = planCompiledSubstitutions(carriers);
  // The root the most carriers carry gives the world CA its shape.
  assert.equal(plan.shape.name, 'T-TeleSec GlobalRoot Class 3');
  assert.deepEqual(plan.planned.map(item => [item.path, item.displaced.name]), [['/a', 'T-TeleSec GlobalRoot Class 3'], ['/b', 'T-TeleSec GlobalRoot Class 3'], ['/c', 'T-TeleSec GlobalRoot Class 2']]);
  // An EC root is never shaped like an RSA world CA.
  assert.deepEqual(plan.unreached.map(item => item.path), ['/d']);
  assert.match(plan.unreached[0].reason, /no public root shaped like .*CN=T-TeleSec GlobalRoot Class 3/);
});

test('a carrier beyond the limits, or an ELF file too large to read, is unreached, never silently skipped', async () => {
  const bytes = await exported([{ name: 'one', content: program('Amazon Root CA 1') }, { name: 'two', content: program('Amazon Root CA 1') }, { name: 'big', content: Buffer.concat([elf(2, false), randomBytes(65536)]) }]);
  const scan = await compiledRootCarriers(stream(bytes), { limits: { ...COMPILED_ROOT_LIMITS, carriers: 1, binaryBytes: 32768 } });
  assert.deepEqual(scan.carriers.map(carrier => carrier.path), ['/one']);
  assert.deepEqual(scan.unreached.map(item => item.path), ['/two', '/big']);
  await assert.rejects(compiledRootCarriers(stream(bytes), { limits: { ...COMPILED_ROOT_LIMITS, imageBytes: 1024 } }), /larger than the world reads/);
  await assert.rejects(compiledRootCarriers(stream(Buffer.from('not a tar archive at all'.repeat(40)))));
});

test('the engine streams a created container\'s file system export to the scan, and a failed export is never a clean scan', { skip: WIN_SKIP }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'pw-export-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, 'rootfs.tar'), await exported([{ name: 'rates', content: program('Amazon Root CA 1') }]));
  const docker = join(directory, 'docker');
  await writeFile(docker, `#!/bin/sh\n[ "$1" = export ] || exit 2\n[ "$2" = pw-reader ] || { echo "No such container: $2" >&2; exit 1; }\nexec cat '${join(directory, 'rootfs.tar')}'\n`);
  await chmod(docker, 0o755);
  const backend = new DockerBackend({ binary: docker });
  const scan = await backend.readContainerExport('pw-reader', stream => compiledRootCarriers(stream, { entry: '/rates' }));
  assert.deepEqual(scan.carriers.map(carrier => [carrier.path, carrier.role]), [['/rates', 'entry']]);
  await assert.rejects(backend.readContainerExport('pw-missing', stream => compiledRootCarriers(stream)), /No such container|Unexpected end/);
  await assert.rejects(backend.readContainerExport('pw-reader', async () => { throw new Error('scan refused'); }), /scan refused/);
  await assert.rejects(backend.readContainerExport('pw reader', async () => null), /Invalid container export/);
});
