// Did the changed code run? The browser counts what it executes; source maps lead each count back to the file and
// line a person changed. So verify knows which states a change can have altered, keeps looking until the change has
// run, and says so when it never did: a check that never ran the change found nothing because it did not look.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { TraceMap, eachMapping, originalPositionFor } from '@jridgewell/trace-mapping';
import { WORKTREE, readMany, readNow, treeOf } from '../../engine/graph/project.mjs';
import { ask } from './held.js';

/**
 * The lines a change touches: Map path -> { base: Set, head: Set }. Where one side has none (lines only added, or only
 * removed), its lines right around the place stand for it. `instead`: those of head that stand where others stood.
 */
export function changedLines(root, mergeBase, files) {
  const out = new Map(files.map((f) => [f.path, { base: new Set(), head: new Set(), instead: new Set() }]));
  const r = spawnSync('git', ['-c', 'core.quotepath=off', 'diff', '-U0', '--ignore-cr-at-eol', '--no-renames', '--no-color', mergeBase], { cwd: root, encoding: 'utf8', windowsHide: true, maxBuffer: 256 * 1024 * 1024 });
  let from = null, to = null;
  for (const l of (r.stdout ?? '').split('\n')) {
    if (l.startsWith('--- ')) from = l.slice(4).replace(/^a\//, '');
    else if (l.startsWith('+++ ')) to = l.slice(4).replace(/^b\//, '');
    const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(l), t = m && out.get(to === '/dev/null' ? from : to);
    if (!t) continue;
    for (const [set, at, n] of [[t.base, +m[1], +(m[2] ?? 1)], [t.head, +m[3], +(m[4] ?? 1)]]) for (let i = 0; i < (n || 2); i++) set.add(at + i);
    if (m[2] !== '0') for (let i = 0; i < +(m[4] ?? 1); i++) t.instead.add(+m[3] + i);
  }
  // a file git does not know yet is new as a whole
  for (const f of files) { const t = out.get(f.path); if (f.status === 'A' && !t.head.size) try { readFileSync(join(root, f.path), 'utf8').split('\n').forEach((_, i) => t.head.add(i + 1)); } catch { /* gone, or not text */ } }
  return out;
}

const tidy = (s) => { try { s = decodeURIComponent(s); } catch { /* as it is */ } return s.replace(/\\/g, '/').replace(/^[a-z-]+:\/\/[^/]*\//i, '').replace(/[?#].*$/, '').replace(/^(\.{1,2}\/)+/, '').replace(/^\/+/, ''); };
const PAGE = /\.html?$/i, even = (s) => s.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

/**
 * All files of a project as one version has them, and which of them the browser means by a name: that of what it was
 * served, or of what a source map leads to. text(path): what the file says, or undefined.
 */
export class Files {
  constructor(paths, text = () => undefined) { this.text = text; this.last = new Map(); for (const p of paths) { const k = p.split('/').at(-1); (this.last.get(k) ?? this.last.set(k, []).get(k)).push(p); } }

  static at(root, rev) {
    const read = rev === WORKTREE ? readNow(root) : (l) => readMany(root, rev, l), had = new Map();
    return new Files(treeOf(root, rev).map((f) => f.path), (p) => { if (!had.has(p)) had.set(p, read([p]).get(p)); return had.get(p); });
  }

  /** Those whose place says the same as the name. Folders may be cut off on either side (public/, a workspace, webpack's own prefix); a script written in a page is that page's file. */
  named(name) {
    const n = tidy(name), all = [n, ...(/^[a-z]+:.*\/([?#]|$)/i.test(name) ? [`${n && `${n.replace(/\/$/, '')}/`}index.html`] : [])].filter(Boolean);
    return all.flatMap((x) => (this.last.get(x.split('/').at(-1)) ?? []).filter((path) => path === x || path.endsWith(`/${x}`) || x.endsWith(`/${path}`)).map((path) => ({ path, whole: path.length >= x.length, same: Math.min(path.length, x.length) })));
  }

  /**
   * The file a name means, or null. said: what stands under that name, where that is known. The one that says the same is
   * it. Where none does (it was made over on the way), it is the one that has all of the name in its place: one that only
   * ends alike is another file. And where two are as near as each other, nobody knows which.
   */
  of(name, said = null) {
    const all = this.named(name).map((x) => ({ ...x, text: said === null ? undefined : this.text(x.path) })), own = said === null ? '' : even(said);
    const same = all.filter((x) => x.text !== undefined && (even(x.text) === own || (PAGE.test(x.path) && own.trim() && even(x.text).includes(own))));
    const left = same.length ? same : all.filter((x) => x.whole || x.text === undefined), most = Math.max(...left.map((x) => x.same)), near = left.filter((x) => x.same === most);
    return near.length === 1 ? near[0].path : null;
  }
}

/** Watches one side of a comparison ('base' or 'head') for the changed lines. */
export class Ran {
  constructor(lines, side, files = new Files(lines.keys())) {
    this.files = files;
    this.lines = new Map([...lines].map(([p, l]) => [p, l[side]]).filter(([, l]) => l.size));
    this.owners = new Map();  // a script -> whose code it is
    this.known = new Map();   // a script's hash -> where its changed lines are
    this.seen = new Set();    // changed files that were part of a script the browser ran
    this.ran = new Set();     // 'path:line' that ran at any time
    this.near = new Set();    // 'path:line' whose function ran and went another way
    this.met = new Map();     // 'path:line' -> name -> the values it ran with (held.js)
    this.used = new Set();    // changed files whose changed code did its work, not only got loaded
    this.questions = null;    // what else is asked of this side while it runs (questions.js)
    this.shut = new Map();    // a function -> its pieces that were once seen not to run
  }

  /**
   * Watch a stage (engine/state/stage.js), which counts what runs. Returns take(): what of the change has run since the
   * last time: { ran: ['path:line'], files, work, used, near, ground }. near: the function around the
   * change ran, and went another way; close: around which lines; done: the lines
   * that did their work, not only got loaded. ground: the pieces of the changed files that ran.
   * went: which way the conditions went that are watched: [[key, true or false]] (questions.js, `watch`).
   */
  on(stage) {
    const { cdp, scripts } = stage, asked = new Set();
    const take = async () => {
      const counted = await stage.coverage().catch(() => []), fell = stage.fallen?.() ?? null, went = [];
      const all = { ran: new Set(), files: new Set(), work: new Set(), ground: new Set(), close: new Set(), done: new Set(), used: false, near: false };
      for (const s of counted) {
        const meta = scripts.get(s.scriptId);
        if (!meta?.url || /^(chrome|node|extensions):/.test(meta.url)) continue;
        const places = await this.places(cdp, meta);
        await this.questions?.put(cdp, meta, this);
        if (this.questions && !stage.shadow) went.push(...this.questions.went(meta, s.functions, fell && fell.filter((x) => x.scriptId === s.scriptId)));
        for (const f of places) { all.files.add(f.path); if (!stage.shadow) this.count(f, s.functions, all); }
        if (places.length && !asked.has(meta.hash)) { asked.add(meta.hash); await ask(cdp, meta, places, s.functions); }
      }
      return { ran: [...all.ran], files: [...all.files], work: all.work.size, used: all.used, near: all.near && !all.used, ground: [...all.ground], close: [...all.close], done: [...all.done], went };
    };
    return Object.assign(take, { page: { cdp, scripts, owner: (meta) => this.owner(cdp, meta) } });
  }

  meets(met) { for (const [at, names] of Object.entries(met)) for (const [k, l] of Object.entries(names)) { const all = this.met.get(at) ?? this.met.set(at, new Map()).get(at), set = all.get(k) ?? all.set(k, new Set()).get(k); for (const x of l) set.add(x); } }

  /** Where the changed files are in a script: [{ path, from, to, lines: [{ line, at }] }], offsets in the script. (Kept when it is known: a page that went down meanwhile has said nothing, and the next one is asked again.) */
  places(cdp, meta) {
    const key = `${meta.url}|${meta.hash}|${meta.startLine}`;
    if (!this.known.has(key)) this.known.set(key, this.locate(cdp, meta).catch(() => { this.known.delete(key); return []; }));
    return this.known.get(key);
  }

  async locate(cdp, meta) {
    const { map, path: own, of, lost } = await this.owner(cdp, meta);
    if (lost) throw new Error('not known');
    if (!this.lines.has(own) && ![...of.values()].some((p) => this.lines.has(p))) return [];
    const { scriptSource: text } = await cdp.send('Debugger.getScriptSource', { scriptId: meta.scriptId }), starts = [0];
    for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) starts.push(i + 1);
    const out = new Map(), put = (path, line, at) => { if (!out.has(path)) out.set(path, { path, from: at, to: at, lines: [], all: new Map() }); const f = out.get(path); f.from = Math.min(f.from, at); f.to = Math.max(f.to, at); if (!f.all.has(line)) f.all.set(line, []); f.all.get(line).push(at); };
    if (map) eachMapping(map, (m) => { const p = m.source != null && of.get(m.source); if (this.lines.has(p) && m.originalLine) put(p, m.originalLine, (starts[m.generatedLine - 1] ?? 0) + m.generatedColumn); });
    // served as it is written; in a page, a script starts further down
    if (!out.size && this.lines.has(own)) starts.forEach((at, i) => { const pad = /^\s*/.exec(text.slice(at, at + 200))[0].length, end = starts[i + 1] ?? text.length; if (at + pad < end) { put(own, i + 1 + (meta.startLine ?? 0), at + pad); out.get(own).to = end; } });
    // a build may note only where statements begin: a line without a place of its own belongs to the one before it
    for (const f of out.values()) {
      const noted = [...f.all.keys()].sort((x, y) => x - y), ends = [...new Set([...f.all.values()].map((l) => Math.min(...l)))].sort((x, y) => x - y);
      for (const line of this.lines.get(f.path)) for (const at of f.all.get(f.all.has(line) || !map ? line : noted.findLast((l) => l < line)) ?? []) f.lines.push({ line, at, text: text.slice(at, ends.find((e) => e > at) ?? at + 300) });
      f.where = (at) => { const i = starts.findLastIndex((x) => x <= at); return { lineNumber: i + (meta.startLine ?? 0), columnNumber: at - starts[i] + (i ? 0 : meta.startColumn ?? 0) }; };
      delete f.all;
      this.seen.add(f.path);
    }
    return [...out.values()];
  }

  /** Where in the changed files somebody called from, by the stack of an error of the page: 'path:line', the nearest first, or null. */
  async calledFrom({ cdp, scripts }, stack) {
    for (const [, url, line, column] of stack.matchAll(/(https?:\/\/[^\s()]+):(\d+):(\d+)\)?$/gm)) {
      const meta = [...scripts.values()].find((s) => s.url === url);
      if (!meta) continue;
      const { map, path: own, of } = await this.owner(cdp, meta);
      const from = map && originalPositionFor(map, { line: Number(line) - (meta.startLine ?? 0), column: Number(column) - 1 }), path = from?.source ? of.get(from.source) : own;
      if (this.lines.has(path)) return `${path}:${from?.source ? from.line : line}`;
    }
    return null;
  }

  /** Whose code a script is, looked up once: { map, of, path }, and `lost` when the page did not say, and the next one is asked. of: a name in its source map -> the project's file; path: the file it is as it was served. */
  owner(cdp, meta) {
    const key = `${meta.url}|${meta.hash}`;
    if (!this.owners.has(key)) this.owners.set(key, this.whose(cdp, meta).then((x) => { if (x.lost) this.owners.delete(key); return x; }));
    return this.owners.get(key);
  }

  async whose(cdp, meta) {
    const map = meta.sourceMapURL ? await this.map(meta) : null, of = new Map();
    map?.resolvedSources.forEach((s, i) => { const p = s && !/node_modules/.test(s) ? this.files.of(s, map.sourcesContent?.[i] ?? null) : null; if (p) for (const k of [s, map.sources[i]]) of.set(k, p); });
    const asked = this.files.named(meta.url).length > 0, said = asked ? (await cdp.send('Debugger.getScriptSource', { scriptId: meta.scriptId }).catch(() => null))?.scriptSource ?? null : null;
    return { map, of, path: said === null ? null : this.files.of(meta.url, said), ...(asked && said === null ? { lost: true } : {}) };
  }

  async map(meta) {
    try {
      const u = meta.sourceMapURL, inline = /^data:[^,]*?(;base64)?,(.*)$/s.exec(u);
      const json = inline ? (inline[1] ? Buffer.from(inline[2], 'base64').toString('utf8') : decodeURIComponent(inline[2])) : await (await fetch(new URL(u, meta.url), { signal: AbortSignal.timeout(10_000) })).text();
      return new TraceMap(json, meta.url);
    } catch { return null; }
  }

  count(f, functions, all) {
    const holds = (r, at) => r.startOffset <= at && at < r.endOffset, size = (r) => r.endOffset - r.startOffset;
    // code that runs when the file is loaded: held by no function that lies within the file. What spans all of it is the
    // file itself, as the browser or a bundler wraps it (no name, or a path for one), unless it has a function's name.
    const within = functions.filter((x) => x.ranges[0].startOffset >= f.from && x.ranges[0].endOffset <= f.to + 100_000 && x.ranges[0].startOffset <= f.to && (/^[\w$]+$/.test(x.functionName) || !(x.ranges[0].startOffset <= f.from && x.ranges[0].endOffset >= f.to)));
    for (const x of within) if (x.ranges[0].count > 0) all.work.add(`${f.path}:${x.ranges[0].startOffset}`);   // how much of the file is at work: a way to it
    // The pieces of it that ran. The browser does not name a piece that ran as often as its function did, so one is
    // known from having been seen not to run: from then on, not being named so means that it ran.
    for (const x of within) {
      const [whole, ...parts] = x.ranges, key = `${f.path}:${whole.startOffset}-${whole.endOffset}`;
      if (!whole.count) continue;
      all.ground?.add(key);
      const shut = this.shut.get(key) ?? this.shut.set(key, new Set()).get(key), idle = parts.filter((r) => !r.count);
      for (const r of idle) shut.add(`${r.startOffset}-${r.endOffset}`);
      for (const k of shut) { const [a, b] = k.split('-').map(Number); if (!idle.some((r) => r.startOffset <= a && b <= r.endOffset)) all.ground?.add(`${key} ${k}`); }
    }
    const working = within.some((x) => x.ranges[0].count > 0);
    for (const { line, at, text = '' } of f.lines) {
      // a line may hold a function whole (`const f = (x) => x + 1;`): where the line begins is not where that begins
      const whole = within.filter((x) => x.ranges[0].count && x.ranges[0].startOffset > at && x.ranges[0].startOffset < at + text.length);
      let best = null;
      for (const x of functions) for (const r of x.ranges) if (holds(r, at) && (!best || size(r) <= size(best.r))) best = { r, x };
      if (!best?.r.count && !whole.length) { if (within.includes(best?.x) && best.x.ranges[0].count) { all.near = true; this.near.add(`${f.path}:${line}`); all.close?.add(`${f.path}:${line}`); } continue; }
      const key = `${f.path}:${line}`;
      all.ran.add(key); this.ran.add(key);
      if (whole.length || within.includes(best.x) || working) { all.used = true; all.done?.add(key); this.used.add(f.path); }
    }
  }
}

/**
 * What became of the change in all that was done: 'ran' (it did its work), 'loaded' (it was only read in), 'not run'
 * (its file was there, its lines never ran) or 'unseen' (no page used it: it runs on a server, or nowhere we looked).
 */
export function fate(...sides) {
  const all = (k) => new Set(sides.flatMap((s) => [...s[k]])), used = all('used'), ran = all('ran'), seen = all('seen');
  return { state: used.size ? 'ran' : ran.size ? 'loaded' : seen.size ? 'not run' : 'unseen', files: [...seen] };
}

/**
 * One roll of the dice for both sides: the same random numbers and ids, so what differs is the change. (The time: moment.js.)
 * Each file of the app that rolls has dice of its own, and so has each script from elsewhere: a change that rolls once more
 * in one file moves nothing in the others. New ones with every action: `__wrkrDeal`. How often each file has rolled since
 * the page opened, in the order of their first roll: `__wrkrDraws`. `__wrkrChance`, when a page is given one: names: what a
 * file is called in the other version (a build puts another word into the name of each file); files, other: these have
 * other dice than usual, so that it shows what hangs on them (level in walk.js).
 */
export const SAME_DICE = (seed) => {
  let dice = new Map(), round = 0; const draws = new Map();
  window.__wrkrDeal = (n) => { dice = new Map(); round = n; };
  window.__wrkrDraws = () => [...draws];
  // Who asks is the nearest file on the stack that is not ours.
  const asks = () => {
    const E = Error, was = E.stackTraceLimit, say = E.prepareStackTrace;
    E.stackTraceLimit = 6; E.prepareStackTrace = (_, frames) => frames;
    const frames = new E().stack; E.stackTraceLimit = was; E.prepareStackTrace = say;
    const at = Array.isArray(frames) && frames.map((f) => f.getScriptNameOrSourceURL?.() ?? '').find((u) => /^https?:/.test(u) && !/wrkr-probe/.test(u));
    if (!at) return '';
    const u = new URL(at), name = `${u.host === location.host ? '' : u.host}${u.pathname}`; return window.__wrkrChance?.names[name] ?? name;
  };
  const next = () => {
    const who = asks();
    draws.set(who, (draws.get(who) ?? 0) + 1);
    let a = dice.get(who);
    if (a === undefined) { const c = window.__wrkrChance; a = (seed + Math.imul(round, 0x9e3779b1) + (c?.files.includes(who) ? Math.imul(c.other, 0x85ebca6b) : 0)) | 0; for (let i = 0; i < who.length; i++) a = Math.imul(a ^ who.charCodeAt(i), 0x01000193); }
    a = (a + 0x6d2b79f5) | 0; dice.set(who, a); let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  Math.random = next;
  if (globalThis.crypto) {
    const fill = (b) => { const v = new Uint8Array(b.buffer, b.byteOffset, b.byteLength); for (let i = 0; i < v.length; i++) v[i] = next() * 256; return b; };
    try { Object.defineProperty(crypto, 'getRandomValues', { value: fill, configurable: true }); } catch { /* sealed */ }
    if (crypto.randomUUID) try { Object.defineProperty(crypto, 'randomUUID', { value: () => { const h = [...fill(new Uint8Array(16))].map((x, i) => (i === 6 ? (x & 15) | 64 : i === 8 ? (x & 63) | 128 : x).toString(16).padStart(2, '0')).join(''); return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`; }, configurable: true }); } catch { /* sealed */ }
  }
};
