// The look at the whole project, once: every file read, who uses what (who.mjs), and what decides each connection
// (ports/look.mjs). In a process of its own, because it takes minutes and a lot of memory: see `spare`.
//
// How far it is stands in a file beside what it keeps, so that whoever needs the look can wait for one that is running,
// and say how long. What it has read is kept as it goes: one that is broken off goes on from there.
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { constants, freemem, setPriority, totalmem } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { serialize } from 'node:v8';
import { BY_PATH, languageOf, prepare, readerVersion, versionOf } from './load.mjs';
import { LIBRARIES } from './ports/libraries.mjs';
import { look } from './ports/look.mjs';
import { SERVER_MODULES } from './ports/servers.mjs';
import { LONG, filesWith, sizesOf, storeOf, testsOf, treeIdOf } from './project.mjs';
import { Store, placeOf } from './store.mjs';
import { ids, open, read, side } from './version.mjs';
import { Who } from './who.mjs';

const HERE = fileURLToPath(import.meta.url);
export const FEW = 1500;       // files: so many are opened, all of them, without a second thought
export const SHORT = 10;       // seconds: starting a process for less, or saying anything about it, is not worth it
const LOT = 1000;              // files read or asked before that is kept and told
const PER_MB = 3.5;            // seconds a megabyte of code takes: 2.5 to 5 on a laptop, over three projects of 30 to 80 MB
const LEAST = 400;             // megabytes: less is not enough for any project that has a process of its own
const SILENT = 5 * 60_000;     // milliseconds without a word: whoever looked is gone, and its number may be somebody else's

let version;
const own = (f) => join(HERE, '..', f);
export const lookVersion = () => (version ||= versionOf([own('index.mjs'), own('ports/look.mjs'), own('who.mjs'), own('version.mjs')]));
export const looksOf = (root) => new Store(placeOf(storeOf(root), 'look', lookVersion()));

// ---- how far it is
const stateFile = (root) => join(root, '.wrkr', 'graph', 'looking.json');
const tell = (root, state) => { try { const f = stateFile(root), draft = `${f}.${process.pid}`; mkdirSync(join(f, '..'), { recursive: true }); writeFileSync(draft, JSON.stringify({ pid: process.pid, at: Date.now(), ...state })); renameSync(draft, f); } catch { /* only for whoever waits */ } };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

/** The look that is running now, or null: { key, files, stage: 'read' or 'ask' or 'join', done, left } with `left` in seconds. */
export function looking(root) {
  let s;
  try { s = JSON.parse(readFileSync(stateFile(root), 'utf8')); } catch { return null; }
  return s.pid !== process.pid && alive(s.pid) && Date.now() - s.at < SILENT ? s : null;
}
/** The same in words. */
export function told(s) {
  const n = (x) => x.toLocaleString('en');
  return `${s.stage === 'read' ? `${n(s.done)} of ${n(s.files)} files read` : s.stage === 'ask' ? `all ${n(s.files)} files read, who uses what found for ${n(s.done)}` : `all ${n(s.files)} files read, now the requests and the routes that answer them`}, ${minutes(s.left)} left`;
}
export const minutes = (seconds) => (seconds < 50 ? 'less than a minute' : `about ${Math.round(seconds / 60)} minute${Math.round(seconds / 60) === 1 ? '' : 's'}`);
/** How long a look at these files takes, in seconds. */
export function lasts(root, ref, files) {
  const kept = new Store(placeOf(storeOf(root), 'facts', readerVersion()));
  let bytes = 0;
  for (const [path, { id, size }] of sizesOf(root, ref)) if (files.has(path) && languageOf(path) && size <= LONG) bytes += size * (kept.has(`${id} ${path}`) ? 0.6 : 1);
  return bytes / 1e6 * PER_MB;
}

// ---- in as much memory as there is
// All of it is quickest with every file open. That takes five bytes of memory for each byte of facts, so where there is less
// free the files are asked in parts: a part is opened with the files its answers lead to, asked, and let go. The answers are
// the same, and it takes about twice as long.
const PER_BYTE = 5;            // bytes of memory a byte of facts comes to, at the most in one look: 1,050 MB for 222 MB
const LEADS = 3;               // a part and what it leads to: so many times the part, over projects of 1,500 to 13,000 files
/** What a look may take, in bytes: half of what is free. The other half is for whoever works at this computer. */
export const spare = () => freemem() / 2;

/**
 * The files in parts of at most `room` bytes of facts each, one part when all of them fit. Only JavaScript and Python can be
 * parted: there an import says which file is meant. Files found by the names in them stay together, and so do Go's, where any
 * type anywhere can be the one an interface asks for. @param size (path) => bytes
 */
export function partsOf(paths, size, room) {
  const units = new Map(), parts = [[]];
  let left = room;
  if (paths.reduce((n, p) => n + size(p), 0) <= room) return [paths];
  for (const p of paths) { const key = BY_PATH.has(languageOf(p)) ? p : ''; if (!units.has(key)) units.set(key, []); units.get(key).push(p); }
  for (const unit of units.values()) {
    const bytes = unit.reduce((n, p) => n + size(p), 0) * LEADS;
    if (bytes > left && parts.at(-1).length) { parts.push([]); left = room; }
    parts.at(-1).push(...unit); left -= bytes;
  }
  return parts;
}

// ---- the look itself
/**
 * Everything, or what is missing of it: `key` is the tree's id, or that and ` who` when only who uses what is asked for.
 * `share` of the time each part takes, from the same three projects.
 */
const SHARE = { read: 0.4, ask: 0.3, join: 0.3 };
async function lookAtAll(root, ref, key, room = spare()) {
  const v = side(root, ref), looks = looksOf(root), all = [...v.files.values()], files = all.filter((f) => languageOf(f.path)).length, tree = key.replace(/ who$/, '');
  const guess = lasts(root, ref, v.files), begun = Date.now();
  let from = null;
  const step = (stage, done, part) => {
    const share = { read: 0, ask: SHARE.read, join: SHARE.read + SHARE.ask }[stage] + SHARE[stage] * part;
    from ??= share;
    // by its own pace, once there is one
    const spent = (Date.now() - begun) / 1000, left = share - from > 0.1 ? spent / (share - from) * (1 - share) : guess * (1 - share) / (1 - from);
    tell(root, { key: tree, files, stage, done, left });
  };
  step('read', 0, 0);
  await prepare(all, { store: v.store, read: v.readAnew, limit: LONG, lot: LOT, heard: (lack, of) => step('read', files - lack, of ? 1 - lack / of : 1) });
  step('ask', 0, 0);
  const half = new Store(placeOf(v.store, 'half', lookVersion())), project = new Whole(v, room);
  let known = read(looks, `${tree} who`), who = known && new Who(known);
  if (!who) {
    who = await project.who(read(half, tree), (now) => step('ask', now.files.size, now.files.size / project.paths.length), (now) => half.put(new Map([[tree, serialize(now.data())]])));
    known = { ...who.data(), ids: ids(v) };
    looks.put(new Map([[`${tree} who`, serialize(known)]]));
  }
  rmSync(half.dir, { recursive: true, force: true });
  if (key !== tree) return known;
  step('join', files, 0);
  known = null;
  const kept = { ...await project.joins(who, startsIn(root, ref, [...v.files.keys()])), ids: ids(v) };
  looks.put(new Map([[tree, serialize(kept)]]));
  return kept;
}

/** What is asked of a project as a whole, in as many parts as there is room for. Its files have been read: `prepare`. */
export class Whole {
  constructor(v, room) {
    const facts = new Store(placeOf(v.store, 'facts', readerVersion())), size = (p) => facts.sizeOf(`${v.files.get(p).id} ${p}`), paths = [...v.files.keys()].filter((p) => languageOf(p)).sort();
    this.v = v; this.graph = null;   // the one with every file, when there is only one part
    this.paths = v.store ? paths.filter((p) => size(p)) : paths;
    this.parts = v.store ? partsOf(this.paths, size, room / PER_BYTE) : [paths];
  }
  async open(paths, around) { return this.parts.length === 1 ? (this.graph ||= await open(this.v, this.paths, null)) : open({ ...this.v, around }, paths, null); }

  /** Who uses what. @param before what was asked before it was broken off; @param heard (who) after each lot; @param keep (who) now and then */
  async who(before = null, heard = () => {}, keep = () => {}) {
    const who = new Who(before);
    if (!before) for (const what of ['defined', 'beneath']) for (const part of this.parts) who[what]((await this.open(part, who)).resolver, part);
    let since = 0;
    for (const part of this.parts) {
      const lack = part.filter((p) => !who.files.has(p)), r = lack.length ? (await this.open(lack, who)).resolver : null;
      for (let i = 0; i < lack.length; i += LOT) {
        who.ask(r, lack.slice(i, i + LOT));
        r.forget();
        heard(who);
        if ((since += LOT) >= 4 * LOT) { since = 0; keep(who); }
      }
    }
    return who;
  }

  /** What decides each connection. Nobody waits for the answers to a test: where there is little room the tests are not open. */
  async joins(who, starts) {
    const isTest = (p) => this.v.tests.is(p), g = await this.open(this.paths.filter((p) => !isTest(p)), who.leaving(isTest));
    return look(g.among(who, (p) => starts.has(p)));
  }
}
/**
 * Where a connection can begin: any script, and a Python file that names a library for one. Everything else is taken in when
 * a value leads there. Tests ask for addresses that are not there on purpose, and nobody waits for their answers.
 */
export function startsIn(root, ref, paths) {
  const named = new Set(filesWith(root, ref, [...SERVER_MODULES.python, ...Object.keys(LIBRARIES.python)], '*.py'));
  const tests = testsOf(root, ref);
  return new Set(paths.filter((p) => !tests.is(p) && (languageOf(p) !== 'python' || named.has(p))));
}

/**
 * What a look gives under this key, looked at now or waited for when somebody is at it. A small project is looked at right
 * here. `heard(words)` is told how far it is, now and then; `begun` says that somebody has told already that it begins.
 */
export async function wholeLook(root, ref, key, { heard = () => {}, begun = false } = {}) {
  const looks = looksOf(root), kept = () => { looks.again(); return read(looks, key); };
  let got = null;
  for (;;) {
    const now = looking(root);
    if (!now) { got = kept(); if (got) return got; break; }
    if (!begun) heard(`The first look at this project is on its way: ${told(now)}.`);
    await waited(root, heard, async () => !looking(root) || !!kept());
    got = kept();
    if (got) return got;
  }
  const seconds = lasts(root, ref, side(root, ref).files);
  if (seconds < SHORT) { try { return await lookAtAll(root, ref, key); } finally { rmSync(stateFile(root), { force: true }); } }
  if (!begun) heard(`First look at this project: ${minutes(seconds)}, once.`);
  let over = false;
  // it takes no more than there is to spare; when that is not enough it goes on from where it was with all there is
  const work = inOwnProcess([limit(), HERE, root, ref, key]).catch((e) => { if (!/memory/.test(e.message)) throw e; return inOwnProcess([limit(totalmem()), HERE, root, ref, key]); }).finally(() => { over = true; });
  work.catch(() => {});
  await waited(root, heard, async () => over);
  await work;
  got = kept();
  if (!got) throw new Error('the look at the whole project could not be kept');
  return got;
}
async function waited(root, heard, done) {
  for (let last = Date.now(); !await done(); await pause(400)) if (Date.now() - last > 30_000) { last = Date.now(); const s = looking(root); if (s) heard(`${told(s)}.`); }
}
const limit = (bytes = spare()) => `--max-old-space-size=${Math.max(LEAST, Math.floor(bytes / 1048576))}`;
function inOwnProcess(args) {
  return new Promise((done, fail) => {
    const p = spawn(process.execPath, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    let said = '';
    p.stderr.on('data', (b) => { said += b; });
    p.on('error', fail);
    p.on('close', (code) => (code ? fail(new Error(`the project could not be looked at as a whole: ${/out of memory/.test(said) ? 'there was not enough memory' : said.trim().split('\n').pop() || `it ended with ${code}`}`)) : done()));
  });
}
/** Begins the look at what is committed and does not wait for it: { files, seconds }, or null when it is there already, or on its way. */
export function beginLook(root, ref = 'HEAD') {
  const key = treeIdOf(root, ref);
  if (!key || looksOf(root).has(key) || looking(root)) return null;
  const v = side(root, ref), files = [...v.files.keys()].filter(languageOf).length;
  if (!files || !v.store) return null;
  spawn(process.execPath, [limit(), HERE, root, ref, key], { stdio: 'ignore', windowsHide: true, detached: true }).unref();
  return { files, seconds: lasts(root, ref, v.files) };
}

if (process.argv[1] === HERE) {
  // whoever works at this computer comes first
  try { setPriority(constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* as it is, then */ }
  const [root, ref, key] = process.argv.slice(2);
  lookAtAll(root, ref, key).catch((e) => { console.error(e.message); process.exitCode = 1; }).finally(() => { rmSync(stateFile(root), { force: true }); });
}
