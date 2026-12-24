import { createHash } from 'node:crypto';
import { link, mkdir, open, readFile, stat, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

function canonical(value) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') { if (!Number.isFinite(value)) throw new Error('Object is not canonical JSON'); return JSON.stringify(value); }
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) throw new Error('Object is not canonical JSON');
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
}
function sha(bytes) { return `sha256:${createHash('sha256').update(bytes).digest('hex')}`; }
function validDigest(value) { return typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value); }

/** Immutable local object-store implementation. Production backends implement
 * this same digest/byte contract; no repository-specific path enters the key. */
export class LocalObjectStore {
  constructor({ directory }) { if (typeof directory !== 'string') throw new Error('Object store directory required'); this.directory = resolve(directory); }
  path(kind, digest) { if (!/^[a-z][a-z0-9-]{0,63}$/.test(kind) || !validDigest(digest)) throw new Error('Invalid object locator'); return join(this.directory, kind, digest.slice(7, 9), `${digest.slice(7)}.json`); }
  async put(kind, value) {
    const bytes = Buffer.from(canonical(value)); const digest = sha(bytes), file = this.path(kind, digest);
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    try { const existing = await readFile(file); if (sha(existing) !== digest) throw new Error('Object-store digest collision'); return { kind, digest, bytes: existing.length, reused: true }; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    const temporary = `${file}.${process.pid}.${Date.now()}.tmp`; const handle = await open(temporary, 'wx', 0o600);
    try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
    // link() publishes only if the content-addressed destination does not
    // already exist. rename() would silently replace an existing object.
    try { await link(temporary, file); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const existing = await readFile(file);
      if (sha(existing) !== digest) throw new Error('Object-store digest collision');
      return { kind, digest, bytes: existing.length, reused: true };
    } finally { await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
    return { kind, digest, bytes: bytes.length, reused: false };
  }
  async get(kind, digest) { const file = this.path(kind, digest), bytes = await readFile(file); if (sha(bytes) !== digest) throw new Error('Object-store integrity failure'); return JSON.parse(bytes); }
  async has(kind, digest) { try { const file = this.path(kind, digest); return (await stat(file)).isFile(); } catch (error) { if (error.code === 'ENOENT') return false; throw error; } }
}
const objectDigest = value => sha(typeof value === 'string' || Buffer.isBuffer(value) ? value : canonical(value));
export { canonical as canonicalJson, objectDigest };
