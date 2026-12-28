// Files to facts, fast: in parallel, and only once for the same text.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { availableParallelism, freemem } from 'node:os';
import { basename, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deserialize, getHeapStatistics, serialize } from 'node:v8';
import { Worker, isMainThread, parentPort } from 'node:worker_threads';
import * as cpp from './cpp.mjs';
import * as csharp from './csharp.mjs';
import * as ecma from './ecma.mjs';
import * as go from './go.mjs';
import * as java from './java.mjs';
import * as kotlin from './kotlin.mjs';
import * as php from './php.mjs';
import * as python from './python.mjs';
import * as ruby from './ruby.mjs';
import * as rust from './rust.mjs';
import { Store, placeOf } from './store.mjs';
import * as swift from './swift.mjs';

export const READERS = { cpp, csharp, ecma, go, java, kotlin, php, python, ruby, rust, swift };
const BY_EXT = new Map(Object.entries(READERS).flatMap(([lang, r]) => r.extensions.map((e) => [e, lang])));

/** Project files a language needs to find its modules. */
export const isConfig = (path) => /^(package\.json|(ts|js)config[\w.-]*\.json|pnpm-workspace\.yaml|pyproject\.toml|setup\.cfg|go\.(mod|work)|Cargo\.toml|[\w.-]+\.csproj|Directory\.Build\.(props|targets))$/.test(basename(path));

/** The language of a file, or null when the graph has no reader for it. */
export const languageOf = (path) => BY_EXT.get(extname(path).toLowerCase()) || null;
/** Pages: only looked at for the modules they load. */
export const isPage = (path) => /\.html?$/i.test(path);
/** Languages whose files are found by where they are, so that one can be taken in when a value leads to it. */
export const BY_PATH = new Set(['ecma', 'python']);
/** Languages whose files are found by the folder an import names: no other place can define what is missing. */
export const BY_FOLDER = new Set(['go']);

const HERE = fileURLToPath(import.meta.url);
const FEW = 150;     // below this many files, starting workers costs more than it saves
const PACK = 30;     // files handed to a worker at a time
const WORKER = 100e6;   // bytes: a worker with its grammars and a pack of files, at the most over four projects
const DEEP = 'nested too deeply to be read';

/** One file's facts, packed: { path, facts } or { path, reason }. */
async function readOne({ path, text }) {
  try { return { path, facts: new Uint8Array(serialize(await READERS[languageOf(path)].read(path, text))) }; } catch (e) { return { path, reason: e instanceof RangeError ? DEEP : String(e?.message || e) }; }
}

if (!isMainThread && parentPort) parentPort.on('message', async (files) => { const out = await Promise.all(files.map(readOne)); parentPort.postMessage(out, out.filter((x) => x.facts).map((x) => x.facts.buffer)); });

/** Workers that read files, as long as there are more: each has to load the grammars first, so they stay for the next lot. */
class Crew {
  constructor(most) { this.workers = Array.from({ length: Math.max(1, Math.min(8, availableParallelism() - 1, Math.ceil(most / PACK), Math.floor(freemem() / 2 / WORKER))) }, () => new Worker(HERE)); }
  async read(files) {
    const packs = [], out = [], lost = [];
    for (let i = 0; i < files.length; i += PACK) packs.push(files.slice(i, i + PACK));
    await Promise.all(this.workers.map((w) => new Promise((done) => {
      let mine = null;
      const ways = { message: (m) => { out.push(...m); next(); }, error: () => gone(), messageerror: () => gone(), exit: () => gone() };
      const over = () => { for (const k in ways) w.off(k, ways[k]); done(); };
      const next = () => { mine = packs.shift(); if (mine) w.postMessage(mine); else over(); };
      // a worker that dies, for whatever reason, leaves its files to us
      const gone = () => { if (mine) lost.push(...mine); mine = null; this.workers = this.workers.filter((x) => x !== w); over(); w.on('error', () => {}); };
      for (const k in ways) w.on(k, ways[k]);
      next();
    })));
    for (const f of [...lost, ...packs.flat()]) out.push(await readOne(f));
    return out;
  }
  end() { for (const w of this.workers) w.terminate(); }
}
async function parallel(files) { const crew = new Crew(files.length); try { return await crew.read(files); } finally { crew.end(); } }

const LOT = 2000;    // files whose facts are in memory at once, when nobody asks for them yet

/** Reads files whose facts are not kept yet, so that they are, and gives nothing: `lot` at a time, and `heard(left, of)` after each. A file taken in later is only found when it was kept. */
export async function prepare(files, options) {
  const kept = new Store(placeOf(options.store, 'facts', readerVersion())), wanted = files.filter((f) => languageOf(f.path)), lack = new Set(kept.hold(wanted.filter((f) => f.id).map((f) => `${f.id} ${f.path}`))), todo = wanted.filter((f) => !f.id || lack.has(`${f.id} ${f.path}`));
  const lot = options.lot || LOT, crew = todo.length > lot ? new Crew(lot) : null;
  try {
    for (let i = 0; i < todo.length; i += lot) { await load(todo.slice(i, i + lot), { ...options, crew }); options.heard?.(Math.max(0, todo.length - i - lot), todo.length); }
  } finally { crew?.end(); }
}

/** What the readers themselves are, with everything they import from here: facts read by another version of them are read again. */
let version;
export const readerVersion = () => (version ||= versionOf(Object.keys(READERS).map((r) => join(HERE, '..', `${r}.mjs`))));
/** A name for these source files and those they import from this folder, by what is in them. */
export function versionOf(files) {
  const seen = new Map(), next = [...files];
  while (next.length) {
    const f = next.pop();
    if (seen.has(f)) continue;
    const text = readFileSync(f, 'utf8');
    seen.set(f, text);
    // (\x27 is a quote, so that this line is not taken for an import itself)
    for (const m of text.matchAll(/from \x27(\.[^\x27]+\.mjs)\x27/g)) next.push(join(f, '..', m[1]));
  }
  return createHash('sha256').update([...seen].sort(([x], [y]) => (x < y ? -1 : 1)).map(([, t]) => t).join('\0')).digest('hex').slice(0, 16);
}

/** Facts as they were kept, with one copy of each text: names come back again and again, and are a quarter of the memory. */
function opened(bytes, texts) {
  const one = (s) => { const had = texts.get(s); if (had !== undefined) return had; texts.set(s, s); return s; }, facts = deserialize(bytes), seen = new Set();
  const walk = (v) => {
    if (seen.has(v)) return;
    seen.add(v);
    if (v instanceof Map) { for (const x of v.values()) if (x && typeof x === 'object') walk(x); return; }
    for (const k in v) { const x = v[k]; if (typeof x === 'string') v[k] = one(x); else if (x && typeof x === 'object') walk(x); }
  };
  walk(facts);
  return facts;
}

/**
 * How much may be open at once, in bytes of kept facts: what this process has left, by what a byte of them came to when
 * whole projects were asked who uses what (8 bytes, with all that is worked out on the way), and a quarter kept free.
 */
export function roomNow() { const { heap_size_limit: limit, used_heap_size: used } = getHeapStatistics(); return { left: (limit - used) * 0.75 / 8, full: false }; }

/**
 * @param files [{ path, text?, id? }]; `id` is any name for this exact text (a git blob id), hashed from the text if absent
 * @param store a folder to keep facts in, or null
 * @param read (paths) => Map path -> text, for files given without their text: asked only for what has to be read
 * @param limit files longer than this are left out and listed as failed
 * @param room see `roomNow`: files beyond it are left out, it is marked as full, and `out` has their paths; `near()` says that there is no more, whatever was reckoned
 * @param have Map path -> facts of files that were opened before, with the same room
 * @returns { mods, failed, read, config, more } where `read` counts the files that had to be parsed, and `more(path)` gives
 *   the facts of another file of `known`, when they are kept
 */
export async function load(files, { store = null, read = null, limit = Infinity, known = null, room = null, crew = null, have = null } = {}) {
  const wanted = files.filter((f) => languageOf(f.path) && !have?.has(f.path)), mods = files.map((f) => have?.get(f.path)).filter(Boolean), failed = [], todo = [];
  const fill = (list) => { const none = list.filter((f) => f.text === undefined); if (none.length && read) { const got = read(none.map((f) => f.path)); for (const f of none) texts.set(f, got.get(f.path)); } };
  const texts = new Map(files.map((f) => [f, f.text]).filter(([, t]) => t !== undefined));
  fill(files.filter((f) => isConfig(f.path) || (languageOf(f.path) && !f.id)));
  const key = (f) => `${f.id || createHash('sha1').update(texts.get(f) ?? '').digest('hex')} ${f.path}`;
  const kept = new Store(placeOf(store, 'facts', readerVersion())), keys = new Map(store ? wanted.map((f) => [f, key(f)]) : []), had = kept.get(keys.values()), now = new Map(), strings = new Map();
  // one file nested deeper than the machine can follow costs that file, not the run
  const facts = (path, b) => { try { return opened(b, strings); } catch (e) { if (!(e instanceof RangeError)) throw e; failed.push({ path, reason: DEEP }); return null; } };
  const taken = (path, b) => { const m = facts(path, b); if (m) mods.push(m); };
  // (one that was left out stays out, also when two versions are opened with the same room: there in one and not in the other, it would look like a change)
  // (one that is open is asked for again by whoever compares two versions: it has its room already)
  const inside = new Set(have?.keys());
  const fits = (path, b) => { if (!room || inside.has(path)) return true; const out = (room.out ||= new Set()); if (out.has(path) || room.near?.() || room.left < b.length) { room.full = true; out.add(path); return false; } room.left -= b.length; inside.add(path); return true; };
  for (const f of wanted) {
    const k = keys.get(f), b = k && had.get(k);
    if (!b) todo.push({ f, path: f.path, k }); else if (fits(f.path, b)) taken(f.path, b);
  }
  fill(todo.map((x) => x.f).filter((f) => !texts.has(f)));
  for (let i = todo.length - 1; i >= 0; i--) {
    const x = todo[i];
    x.text = texts.get(x.f);
    if (x.text === undefined || x.text.length > limit) { failed.push({ path: x.path, reason: x.text === undefined ? 'could not be read' : `longer than ${limit} characters` }); todo.splice(i, 1); }
  }
  const names = new Map(todo.map((f) => [f.path, f.k]));
  const given = todo.map(({ path, text }) => ({ path, text }));
  for (const r of await (crew ? crew.read(given) : todo.length > FEW ? parallel(given) : Promise.all(given.map(readOne)))) {
    if (!r.facts) { failed.push(r); continue; }
    if (fits(r.path, r.facts)) taken(r.path, r.facts);
    if (store) now.set(names.get(r.path), r.facts);
  }
  kept.put(now, had.keys());
  mods.sort((a, b) => (a.path < b.path ? -1 : 1));
  const fresh = new Map(files.map((f) => [f.path, f])), more = (path) => { const f = fresh.get(path) || known?.get(path), k = store && f && (f.id || texts.has(f)) && key(f), b = k && (now.get(k) || kept.get([k]).get(k)); return b && fits(path, b) ? facts(path, b) : null; };
  return { mods, failed, read: todo.length, more, config: files.filter((f) => isConfig(f.path) && texts.get(f) !== undefined).map((f) => ({ path: f.path, text: texts.get(f) })) };
}
