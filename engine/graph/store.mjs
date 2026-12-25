// What was read once, kept on disk: many small pieces under a key each, so that a question reads only the pieces it needs
// and a change adds only its own.
//
// A folder holds parts (pieces one after the other, never written again) and a list that says where each piece is. A run
// that adds pieces writes one new part and a new list, one run at a time. What is not in the list is worked out again.
import { closeSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deserialize, serialize } from 'node:v8';

const LIST = 'list', LOCK = 'lock';
const LEFT = 30_000;  // milliseconds
/** What this process works with, per folder: that is not thrown away for being old, also when it alone is more than the room. */
const HELD = new Map();
const ROOM = 400e6;   // bytes: two branches in turn should not read everything twice, and a disk is not ours to fill

export class Store {
  /** @param dir a folder for this kind of pieces, in this version; null keeps nothing */
  constructor(dir) {
    this.dir = dir;
    this.at = new Map();   // key -> [part, from, length], the latest used last
    this.again();
  }

  /** Reads the list, also anew when another process has added to it. */
  again() { if (this.dir) try { this.at = deserialize(readFileSync(join(this.dir, LIST))); } catch { /* none yet, or unreadable */ } }

  has(key) { return this.at.has(key); }
  /** How many bytes are kept under a key; 0 when there is nothing. */
  sizeOf(key) { return this.at.get(key)?.[2] || 0; }
  /** Of these keys those that are not here; the others are kept while this process runs. */
  hold(keys) {
    if (!HELD.has(this.dir)) HELD.set(this.dir, new Set());
    const held = HELD.get(this.dir), out = [];
    for (const k of keys) { held.add(k); if (!this.at.has(k)) out.push(k); }
    return out;
  }
  /** Keys, the one used last at the end. */
  keys() { return [...this.at.keys()]; }

  /** Map key -> bytes, of those keys that are here. */
  get(keys) {
    const out = new Map(), byPart = new Map();
    for (const k of keys) { const p = this.at.get(k); if (p) { if (!byPart.has(p[0])) byPart.set(p[0], []); byPart.get(p[0]).push([k, p[1], p[2]]); } }
    for (const [part, list] of byPart) {
      let fd;
      try { fd = openSync(join(this.dir, part), 'r'); } catch { continue; }   // gone: as if it had never been read
      try {
        const size = fstatSync(fd).size, all = list.reduce((n, x) => n + x[2], 0) * 2 > size ? readAll(fd, 0, size) : null;
        for (const [k, from, length] of list) { const b = all ? all.subarray(from, from + length) : readAll(fd, from, length); if (b.length === length) out.set(k, b); }
      } catch { /* cut short by somebody else: the rest is read again */ } finally { closeSync(fd); }
    }
    return out;
  }

  /** Add pieces, and forget the ones least lately used when there is no room. `used`: keys that are in use now. What cannot be kept only costs time, so nothing is thrown: it gives why, for whoever has to know, or null. */
  put(pieces, used = []) {
    if (!this.dir || !pieces.size) return this.dir ? null : new Error('there is no folder that can be written to');
    try {
      mkdirSync(this.dir, { recursive: true });
      this.alone(() => {
        // what somebody else has added in the meantime stays
        const mine = this.at;
        this.at = new Map(); this.again();
        for (const k of used) { const p = this.at.get(k) || mine.get(k); if (p) { this.at.delete(k); this.at.set(k, p); } }
        const name = `${Date.now().toString(36)}-${process.pid}-${this.at.size}`, parts = [];
        let from = 0;
        for (const [k, b] of pieces) { this.at.delete(k); this.at.set(k, [name, from, b.length]); parts.push(b); from += b.length; }
        writeFileSync(join(this.dir, name), Buffer.concat(parts));
        this.tidy();
        const draft = join(this.dir, `${LIST}.${process.pid}`);
        writeFileSync(draft, serialize(this.at));
        become(draft, join(this.dir, LIST));
        const live = new Set([...this.at.values()].map((p) => p[0]));
        for (const f of readdirSync(this.dir)) if (!f.startsWith(LIST) && f !== LOCK && !live.has(f)) rmSync(join(this.dir, f), { force: true });
      });
      return null;
    } catch (e) { return e; }
  }
  /** One process writes at a time. A lock older than a write can take was left by one that was stopped. */
  alone(work) {
    const lock = join(this.dir, LOCK);
    for (;;) {
      try { mkdirSync(lock); break; } catch (e) {
        if (e.code !== 'EEXIST' && e.code !== 'EPERM') throw e;
        let age = 0;
        try { age = Date.now() - statSync(lock).mtimeMs; } catch { continue; /* just let go */ }
        if (age > LEFT) { rmSync(lock, { recursive: true, force: true }); continue; }
        wait(20);
      }
    }
    try { return work(); } finally { rmSync(lock, { recursive: true, force: true }); }
  }

  /** Leave out the oldest beyond the room there is, and write the rest anew when most of what the parts hold is not used. */
  tidy() {
    let size = 0;
    const mine = HELD.get(this.dir);
    for (const [k, p] of [...this.at].reverse()) { size += p[2]; if (size > ROOM && !mine?.has(k)) this.at.delete(k); }
    const live = [...this.at.values()].reduce((n, p) => n + p[2], 0), parts = new Set([...this.at.values()].map((p) => p[0]));
    let held = 0;
    for (const f of parts) { const fd = openSync(join(this.dir, f), 'r'); held += fstatSync(fd).size; closeSync(fd); }
    if (held <= live * 2) return;
    const all = this.get(this.at.keys()), name = `${Date.now().toString(36)}-${process.pid}-whole`;
    let from = 0;
    this.at = new Map([...all].map(([k, b]) => { const p = [name, from, b.length]; from += b.length; return [k, p]; }));
    writeFileSync(join(this.dir, name), Buffer.concat([...all.values()]));
  }
}

const wait = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
/** Puts a file in the place of another one. Windows refuses that while somebody reads the old one, which takes a moment: then again, as long as the lock is surely ours. */
export function become(draft, file) {
  for (const until = Date.now() + LEFT / 2; ; wait(5)) try { renameSync(draft, file); return; } catch (e) { if (!/^(EPERM|EACCES|EBUSY)$/.test(e.code) || Date.now() > until) throw e; }
}

function readAll(fd, from, length) {
  const b = Buffer.allocUnsafeSlow(length);
  let n = 0;
  while (n < length) { const got = readSync(fd, b, n, length - n, from + n); if (!got) break; n += got; }
  return b.subarray(0, n);
}

/** The folder of one kind of pieces in one version, `facts-1a2b`; the same kind from other versions is thrown away. */
export function placeOf(store, kind, version) {
  if (!store) return null;
  try { for (const f of readdirSync(store)) if (f.startsWith(`${kind}-`) && !f.startsWith(`${kind}-${version}`)) rmSync(join(store, f), { recursive: true, force: true }); } catch { /* no folder yet */ }
  return join(store, `${kind}-${version}`);
}
