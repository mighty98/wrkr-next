// The look at the whole project, once: every file read, who uses what (who.mjs), and what decides each connection
// (ports/look.mjs). In a process of its own, because it takes minutes and a lot of memory: see `spare`.
//
// How far it is stands in a file beside what it keeps, so that whoever needs the look can wait for one that is running,
// and say how long. What it has read is kept as it goes: one that is broken off goes on from there.
import { fork, spawn } from 'node:child_process';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { constants, freemem, setPriority } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { getHeapStatistics, serialize, setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { BY_PATH, languageOf, prepare, readerVersion, versionOf } from './load.mjs';
import { LIBRARIES } from './ports/libraries.mjs';
import { look } from './ports/look.mjs';
import { SERVER_MODULES } from './ports/servers.mjs';
import { LONG, filesWith, sizesOf, storeOf, testsOf, treeIdOf } from './project.mjs';
import { Store, become, placeOf } from './store.mjs';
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
const stateFile = (root) => join(storeOf(root) || join(root, '.wrkr', 'graph'), 'looking.json');
let worker = process.pid;   // who is at it, for everybody else: whoever keeps this process going, when somebody does
/** @param put how the note takes the place of the last one: one of many may be lost, the last one is tried again (store.mjs) */
const tell = (root, state, put = renameSync) => { try { const f = stateFile(root), draft = `${f}.${process.pid}`; writeFileSync(draft, JSON.stringify({ pid: worker, at: Date.now(), ...state })); put(draft, f); } catch { /* only for whoever waits */ } };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

const last = (root) => { try { return JSON.parse(readFileSync(stateFile(root), 'utf8')); } catch { return null; } };
/** The look that is running now, or null: { key, files, stage: 'read' or 'ask' or 'join', done, left } with `left` in seconds. */
export function looking(root) {
  const s = last(root);
  return s && !s.over && s.pid !== process.pid && alive(s.pid) && Date.now() - s.at < SILENT ? s : null;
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
// All of it is quickest with every file open. Where there is not enough memory for that the files are asked in parts: a part is
// opened with the files its answers lead to, asked, and let go. The answers are the same, and it takes longer.
//
// How much memory it takes nobody knows before: for the same amount of facts one project needs twice what another does. So the
// two numbers here are only what it begins with. While it goes it sees for itself how much is left, and goes on in smaller
// parts from where it was (`Whole`); and when it dies of it all the same, whoever started it does that (`keep`).
const PER_BYTE = 5;            // bytes of memory a byte of facts comes to: 3 to 7.5, over two projects of 9,000 and 14,000 files
const LEADS = 3;               // a part and what it leads to: so many times the part, over projects of 1,500 to 13,000 files
const FULL = 0.85, NEARLY = 0.7;   // of the memory it may take: when so much is taken it throws away what nobody needs, and when that leaves so much it goes on in smaller parts
/** What is free on this computer, or in the box this runs in, in bytes. */
const free = () => process.availableMemory?.() ?? freemem();
/** What a look may take, in bytes: half of what is free. The other half is for whoever works at this computer. */
export const spare = (now = free()) => now / 2;
/** Is hardly any memory left, once everything that nobody needs is thrown away? */
function nearly() {
  const over = (part) => { const { heap_size_limit: limit, used_heap_size: used } = getHeapStatistics(); return used > limit * part; };
  if (!over(FULL)) return false;
  if (!nearly.clean) { setFlagsFromString('--expose-gc'); nearly.clean = runInNewContext('gc'); }
  nearly.clean();
  return over(NEARLY);
}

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
 * `share` of the time each part takes, from the same three projects. @param must whoever asks reads it from what is kept, so it throws when it could not be
 */
const SHARE = { read: 0.4, ask: 0.3, join: 0.3 };
async function lookAtAll(root, ref, key, room = getHeapStatistics().heap_size_limit / PER_BYTE, must = false) {
  const v = side(root, ref), looks = looksOf(root), all = [...v.files.values()], files = all.filter((f) => languageOf(f.path)).length, tree = key.replace(/ who$/, '');
  const guess = lasts(root, ref, v.files), begun = Date.now();
  let from = null;
  const step = (stage, done, part) => {
    const share = { read: 0, ask: SHARE.read, join: SHARE.read + SHARE.ask }[stage] + SHARE[stage] * part;
    from ??= share;
    // by its own pace, once there is one
    const spent = (Date.now() - begun) / 1000, left = share - from > 0.1 ? spent / (share - from) * (1 - share) : guess * (1 - share) / (1 - from);
    tell(root, { key: tree, files, stage, done, left, next: project?.next(), thrown: project?.thrown });
  };
  let project = null;
  step('read', 0, 0);
  await prepare(all, { store: v.store, read: v.readAnew, limit: LONG, lot: LOT, heard: (lack, of) => step('read', files - lack, of ? 1 - lack / of : 1) });
  const half = new Store(placeOf(v.store, 'half', lookVersion())), whole = project = new Whole(v, room);
  step('ask', 0, 0);
  let known = read(looks, `${tree} who`), who = known && new Who(known);
  if (!who) {
    who = await whole.who(read(half, tree), (now) => step('ask', now.files.size, now.files.size / whole.paths.length), (now) => half.put(new Map([[tree, serialize(now.data())]])));
    known = { ...who.data(), ids: ids(v) };
    put(looks, `${tree} who`, known, must);
  }
  if (half.dir) rmSync(half.dir, { recursive: true, force: true });
  if (key !== tree) return known;
  step('join', files, 0);
  known = null;
  const kept = { ...await whole.joins(who, startsIn(root, ref, [...v.files.keys()])), ids: ids(v) };
  put(looks, tree, kept, must);
  return kept;
}
/** More memory does not help against this, so it is not tried again for that. */
class NotKept extends Error {}
function put(looks, key, x, must) {
  const wrong = looks.put(new Map([[key, serialize(x)]]));
  if (must && (wrong || !looks.has(key))) throw new NotKept(`what was found could not be written down: ${wrong?.message || 'it is larger than what is kept of a project'}`);
}

/**
 * What is asked of a project as a whole, in as many parts as there is room for. Its files have been read: `prepare`.
 * @param room bytes of facts a part may have, to begin with; @param full () => is there hardly any memory left?
 */
export class Whole {
  constructor(v, room, full = nearly) {
    const facts = new Store(placeOf(v.store, 'facts', readerVersion())), size = this.size = (p) => facts.sizeOf(`${v.files.get(p).id} ${p}`), paths = [...v.files.keys()].filter((p) => languageOf(p)).sort();
    this.v = v; this.held = null;   // the graph with every file and its room, when there is only one part
    this.paths = v.store ? paths.filter((p) => size(p)) : paths;
    this.room = room; this.full = full;
    this.thrown = 0;   // how often what was asked was thrown away, because memory ran short meanwhile: for the bench
    this.parts = this.split(this.paths);
  }
  split(paths, room = this.room) { return this.v.store ? partsOf(paths, this.size, room) : [paths]; }
  /** The most a part may have for these files to be in more parts than now; null when each is as small as it can be. */
  next(paths = this.paths) {
    if (!this.v.store) return null;
    const now = this.split(paths).length;
    if (now >= this.split(paths, 0).length) return null;
    for (let room = Math.min(this.room, paths.reduce((n, p) => n + this.size(p), 0)) / 2; ; room /= 2) if (this.split(paths, room).length > now) return room;
  }
  /** Goes on in smaller parts, for these files at least: false when they cannot be any smaller. */
  shrink(paths) {
    const room = this.next(paths);
    if (room === null) return false;
    this.room = room; this.parts = this.split(this.paths); this.held = null;
    return true;
  }

  /**
   * The graph of a part, with every file when there is only one part: { graph, room }. null when there is no memory for it and
   * it can be smaller. A file that is taken in later, for an answer, is let in by the same `room`: when that is `full`
   * then, the file was left out, and what was asked meanwhile is worth nothing.
   */
  async open(part, around) {
    if (this.held) return this.held;
    const all = this.parts.length === 1, can = this.next(part) !== null, room = { left: Infinity, full: false, near: () => can && (room.full ||= this.full()) };
    const graph = await open(all ? this.v : { ...this.v, around }, all ? this.paths : part, null, null, room);
    if (room.full) return null;
    return all ? (this.held = { graph, room }) : { graph, room };
  }
  /** Opens these files part by part and does something with each, so many files at a time: `work(resolver, files, good)`, where nothing may be kept of what was found when `good()` is false after it. */
  async each(paths, around, lot, work) {
    const parts = this.split(paths);
    while (parts.length) { const left = await this.some(parts[0], around, lot, work); parts.shift(); if (left.length) parts.unshift(...this.split(left)); }
  }
  /** What is left of a part, because memory ran short on the way. */
  async some(part, around, lot, work) {
    const { graph, room } = await this.open(part, around) || {};
    if (!graph) { this.shrink(part); return part; }
    for (let i = 0; i < part.length; i += lot) {
      const left = part.slice(i);
      if (i && this.full() && this.shrink(left)) return left;
      work(graph.resolver, left.slice(0, lot), () => !room.full);
      // (these files may be as few as can be together, and the others not: then those are parted)
      if (room.full) { this.thrown++; if (!this.shrink(left)) this.shrink(this.paths); return left; }
    }
    return [];
  }

  /** Who uses what. @param before what was asked before it was broken off; @param heard (who) after each lot; @param keep (who) now and then */
  async who(before = null, heard = () => {}, keep = () => {}) {
    const who = new Who(before);
    if (!before) for (const what of ['defined', 'beneath']) await this.each(this.paths, who, Infinity, (r, l, good) => who[what](r, l, good));
    let since = 0;
    await this.each(this.paths.filter((p) => !who.files.has(p)), who, LOT, (r, l, good) => {
      if (!who.ask(r, l, good)) { heard(who); return; }
      r.forget();
      heard(who);
      if ((since += LOT) >= 4 * LOT) { since = 0; keep(who); }
    });
    return who;
  }

  /** What decides each connection. Nobody waits for the answers to a test: where there is little room the tests are not open. */
  async joins(who, starts) {
    const isTest = (p) => this.v.tests.is(p);
    if (this.held && this.full()) this.shrink(this.paths);
    if (this.held) this.held.room.near = null;   // this cannot be done in parts: it has all there is, or it dies of it
    const g = this.held?.graph || (await open(this.parts.length === 1 ? this.v : { ...this.v, around: who.leaving(isTest) }, this.parts.length === 1 ? this.paths : this.paths.filter((p) => !isTest(p)), null));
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
    if (!now) { got = kept(); if (got) return got; const no = fell(root, key); if (no?.again === false) throw new Error(no.why); if (no) heard(`${no.why}. It is tried again.`); break; }
    if (!begun) heard(`The first look at this project is on its way: ${told(now)}.`);
    await waited(root, heard, async () => !looking(root) || !!kept());
    got = kept();
    if (got) return got;
  }
  const seconds = lasts(root, ref, side(root, ref).files);
  if (seconds < SHORT) { try { return await lookAtAll(root, ref, key); } finally { rmSync(stateFile(root), { force: true }); } }
  if (!begun) heard(`First look at this project: ${minutes(seconds)}, once.`);
  let over = false;
  const work = inOwnProcess([HERE, root, ref, key]).finally(() => { over = true; });
  work.catch(() => {});
  await waited(root, heard, async () => over);
  await work.catch((e) => { throw new Error(last(root)?.over || e.message); });
  got = kept();
  if (!got) throw new Error('the look at the whole project could not be kept');
  return got;
}
async function waited(root, heard, done) {
  for (let last = Date.now(); !await done(); await pause(400)) if (Date.now() - last > 30_000) { last = Date.now(); const s = looking(root); if (s) heard(`${told(s)}.`); }
}

/** Starts the look in a process of its own, for whoever waits for it. Why it did not come to its end stands in the state file. */
function inOwnProcess(args) {
  return new Promise((done, fail) => {
    const p = spawn(process.execPath, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true }), why = wrongOf(p);
    p.on('error', fail);
    p.on('close', (code) => (code ? fail(new Error(why().error || why().words || `${NOT}: it ended with ${code}`)) : done()));
  });
}
/** What a process wrote before it ended: () => { error, words }, the line that names an error, if there is one, and the last line. */
function wrongOf(p) {
  let all = '';
  p.stderr.setEncoding('utf8').on('data', (x) => { all += x; });
  return () => ({ error: /^\w*Error\b.*/m.exec(all)?.[0] ?? null, words: all.trim().split('\n').pop() });
}
const NOT = 'the project could not be looked at as a whole';
/**
 * Keeps a look going in a process with only so much memory. When that ends before it is done, for whatever reason, another
 * goes on from where it was in smaller parts; when they cannot be smaller, with all that is free. When that is not enough
 * either it is noted, with what is missing, for this command and the next. One that says itself what went wrong, and the same
 * again without having got any further, did not fail for lack of memory; nor did one that never began, or could not write down what it found.
 * @param now () => the memory that is free, in bytes; @param least megabytes it gets in any case; @param work see `atWork`
 */
export async function keep(root, ref, key, now = free, least = LEAST, work = atWork) {
  rmSync(stateFile(root), { force: true });   // of an earlier one
  for (let room = null, all = false, before = null; ;) {
    const had = now(), end = await work([root, ref, key, ...(room === null ? [] : [room])], Math.max(least, Math.floor((all ? had : spare(had)) / 1048576))), at = last(root);
    if (end.done) return;
    const here = `${end.told} ${at?.stage} ${at?.done}`, again = end.sure || (end.told && here === before);
    before = here;
    if (!again && at?.stage === 'ask' && at.next != null) { room = Math.min(at.next, room === null ? Infinity : room / 2); continue; }
    if (!again && !all) { all = true; if (at?.stage !== 'read') room = 0; continue; }
    const n = (x) => x.toLocaleString('en'), much = !at || at.stage === 'read' ? 'Not all files could be read' : at.stage === 'ask' ? `Who uses what was found for ${n(at.done)} of ${n(at.files)} files` : `Who uses what was found for all ${n(at.files)} files, which requests lead to which routes was not`;
    const over = `${NOT}: ${end.told || `it was ended before it was done, as when there is not enough memory (${end.code}, ${n(Math.round(had / 1048576))} MB were free)`}. ${much}`;
    tell(root, { ...at, key: key.replace(/ who$/, ''), stage: at?.stage || 'read', pid: process.pid, at: Date.now(), over, ...(end.told ? {} : { had }) }, become);
    throw new Error(over);
  }
}
/**
 * Why there is no look under this key: { why, again }, or null when none has failed. `again`: is there more memory now than there
 * was, so that it is worth another try? null when it was not that: then only somebody who waits for it, and reads why, tries it again.
 */
export function fell(root, key = null) {
  const s = last(root);
  return s?.over && (key === null || key === s.key || (s.stage !== 'join' && key === `${s.key} who`)) ? { why: s.over, again: s.had === undefined ? null : free() > s.had } : null;
}
/**
 * One process with so many megabytes at the look: { done } when it said so as the last thing it did, else { told, sure?, code }.
 * `told` is what it says itself went wrong; without memory it is ended and says nothing, and so it is when somebody ends it.
 * `sure`: another try can only end the same way. That it began is the first thing it says. When it does not, and it wrote down
 * an error and ended with 1, as Node does with one nobody caught, it could not be started. The 1 alone says nothing: whoever
 * ends a process from outside on Windows gives it the same.
 */
function atWork(args, most) {
  return new Promise((done) => {
    const p = fork(HERE, ['at work', ...args.map(String)], { execArgv: [`--max-old-space-size=${most}`], stdio: ['ignore', 'ignore', 'pipe', 'ipc'], windowsHide: true }), why = wrongOf(p);
    let end = null;
    p.on('message', (m) => { end = m; });
    p.on('error', (e) => done({ told: e.message }));
    p.on('close', (code, signal) => done({ ...end || (code === 1 && why().error ? { told: `it could not be started: ${why().error}`, sure: true } : {}), code: code ?? signal }));
  });
}
/** Begins the look at what is committed and does not wait for it: { files, seconds }, or null when it is there already, or on its way. */
export function beginLook(root, ref = 'HEAD') {
  const key = treeIdOf(root, ref);
  if (!key || looksOf(root).has(key) || looking(root) || (fell(root, key) || { again: true }).again !== true) return null;
  const v = side(root, ref), files = [...v.files.keys()].filter(languageOf).length;
  // (it goes on after this run: a folder that goes with it is of no use to it)
  if (!files || v.store !== join(root, '.wrkr', 'graph')) return null;
  spawn(process.execPath, [HERE, root, ref, key], { stdio: 'ignore', windowsHide: true, detached: true }).unref();
  return { files, seconds: lasts(root, ref, v.files) };
}

if (process.argv[1] === HERE) {
  // whoever works at this computer comes first
  try { setPriority(constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* as it is, then */ }
  const [first, ...rest] = process.argv.slice(2), work = first === 'at work', [root, ref, key, room] = work ? rest : [first, ...rest];
  const wrong = (e) => ({ told: String(e?.message || e), ...(e instanceof NotKept ? { sure: true } : {}) });
  if (work) {
    worker = process.ppid;
    process.on('disconnect', () => process.exit());   // nobody waits for it any more
    process.on('uncaughtException', (e) => process.send(wrong(e), () => process.exit(1)));
    process.send({}, () => lookAtAll(root, ref, key, room && +room, true).then(() => ({ done: true }), wrong).then((end) => process.send(end, () => process.disconnect())));
  }
  else keep(root, ref, key).catch((e) => { console.error(e.message); process.exitCode = 1; }).finally(() => { if (!last(root)?.over) rmSync(stateFile(root), { force: true }); });
}
