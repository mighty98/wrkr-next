// Did the changed code run? The browser counts what it executes; source maps lead each count back to the file and
// line a person changed. So verify knows which states a change can have altered, keeps looking until the change has
// run, and says so when it never did: a check that never ran the change found nothing because it did not look.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { TraceMap, eachMapping, originalPositionFor } from '@jridgewell/trace-mapping';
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
/** Is this served or mapped name the file at `path`? Its folders may be cut off on either side (public/, a workspace, webpack's own prefix). */
export const isFile = (name, path) => { const n = tidy(name); return !!n && (n === path || path.endsWith(`/${n}`) || n.endsWith(`/${path}`)); };

/** The same for what the browser names by a page's address: a script written in a page is that page's file. */
export const isServed = (url, path) => isFile(url, path) || (/\.html?$/.test(path) && /\/([^/.]*\.html?)?([?#]|$)/.test(url) && isFile(url.replace(/\/([?#].*)?$/, '/index.html'), path));

/** Watches one side of a comparison ('base' or 'head') for the changed lines. */
export class Ran {
  constructor(lines, side) {
    this.lines = new Map([...lines].map(([p, l]) => [p, l[side]]).filter(([, l]) => l.size));
    this.maps = new Map();
    this.known = new Map();   // a script's hash -> where its changed lines are
    this.seen = new Set();    // changed files that were part of a script the browser ran
    this.ran = new Set();     // 'path:line' that ran at any time
    this.near = new Set();    // 'path:line' whose function ran and went another way
    this.met = new Map();     // 'path:line' -> name -> the values it ran with (held.js)
    this.used = new Set();    // changed files whose changed code did its work, not only got loaded
    this.sources = new Map(); // a script's hash -> the names of the files its source map leads to, or null without one
    this.questions = null;    // what else is asked of this side while it runs (questions.js)
    this.shut = new Map();    // a function -> its pieces that were once seen not to run
  }

  /**
   * Watch a stage (engine/state/stage.js), which counts what runs. Returns take(): what of the change has run since the
   * last time: { ran: ['path:line'], files, work, used, near, ground }. near: the function around the
   * change ran, and went another way; close: around which lines; done: the lines
   * that did their work, not only got loaded. ground: the pieces of the changed files that ran.
   */
  on(stage) {
    const { cdp, scripts } = stage, asked = new Set();
    const take = async () => {
      const all = { ran: new Set(), files: new Set(), work: new Set(), ground: new Set(), close: new Set(), done: new Set(), used: false, near: false };
      for (const s of await stage.coverage().catch(() => [])) {
        const meta = scripts.get(s.scriptId);
        if (!meta?.url || /^(chrome|node|extensions):/.test(meta.url)) continue;
        const places = await this.places(cdp, meta);
        await this.questions?.put(cdp, meta, this);
        for (const f of places) { all.files.add(f.path); if (!stage.shadow) this.count(f, s.functions, all); }
        if (places.length && !asked.has(meta.hash)) { asked.add(meta.hash); await ask(cdp, meta, places, s.functions); }
      }
      return { ran: [...all.ran], files: [...all.files], work: all.work.size, used: all.used, near: all.near && !all.used, ground: [...all.ground], close: [...all.close], done: [...all.done] };
    };
    return Object.assign(take, { page: { cdp, scripts, mapOf: (meta) => this.mapOf(meta) } });
  }

  meets(met) { for (const [at, names] of Object.entries(met)) for (const [k, l] of Object.entries(names)) { const all = this.met.get(at) ?? this.met.set(at, new Map()).get(at), set = all.get(k) ?? all.set(k, new Set()).get(k); for (const x of l) set.add(x); } }

  /** Where the changed files are in a script: [{ path, from, to, lines: [{ line, at }] }], offsets in the script. */
  places(cdp, meta) {
    const key = `${meta.url}|${meta.hash}|${meta.startLine}`;
    if (!this.known.has(key)) this.known.set(key, this.locate(cdp, meta).catch(() => []));
    return this.known.get(key);
  }

  async locate(cdp, meta) {
    const own = [...this.lines.keys()].filter((p) => isServed(meta.url, p));
    if (!own.length && !meta.sourceMapURL) return [];
    const { scriptSource: text } = await cdp.send('Debugger.getScriptSource', { scriptId: meta.scriptId }), starts = [0];
    for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) starts.push(i + 1);
    const out = new Map(), put = (path, line, at) => { if (!out.has(path)) out.set(path, { path, from: at, to: at, lines: [], all: new Map() }); const f = out.get(path); f.from = Math.min(f.from, at); f.to = Math.max(f.to, at); if (!f.all.has(line)) f.all.set(line, []); f.all.get(line).push(at); };
    const map = meta.sourceMapURL ? await this.map(meta) : null;
    this.sources.set(meta.hash, map && [...map.sources, ...map.resolvedSources]);
    if (map) {
      const which = map.resolvedSources.map((s) => (s && !/node_modules/.test(s) ? [...this.lines.keys()].find((p) => isFile(s, p)) : null));
      if (which.some(Boolean)) { const by = new Map([...map.sources, ...map.resolvedSources].map((s, i) => [s, which[i % which.length]])); eachMapping(map, (m) => { const p = m.source != null && by.get(m.source); if (p && m.originalLine) put(p, m.originalLine, (starts[m.generatedLine - 1] ?? 0) + m.generatedColumn); }); }
    }
    // served as it is written; in a page, a script starts further down
    if (!out.size) for (const p of own) starts.forEach((at, i) => { const pad = /^\s*/.exec(text.slice(at, at + 200))[0].length, end = starts[i + 1] ?? text.length; if (at + pad < end) { put(p, i + 1 + (meta.startLine ?? 0), at + pad); out.get(p).to = end; } });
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
  async calledFrom({ scripts }, stack) {
    for (const [, url, line, column] of stack.matchAll(/(https?:\/\/[^\s()]+):(\d+):(\d+)\)?$/gm)) {
      const meta = [...scripts.values()].find((s) => s.url === url), own = [...this.lines.keys()].find((p) => isServed(url, p)), map = meta?.sourceMapURL ? await this.mapOf(meta) : null;
      const from = map && originalPositionFor(map, { line: Number(line) - (meta.startLine ?? 0), column: Number(column) - 1 }), path = from?.source ? !/node_modules/.test(from.source) && [...this.lines.keys()].find((p) => isFile(from.source, p)) : own;
      if (path) return `${path}:${from?.source ? from.line : line}`;
    }
    return null;
  }

  /** The names a script's source map has for the files it leads to, or null. */
  async sourcesOf(meta) {
    if (!this.sources.has(meta.hash)) { const map = await this.mapOf(meta); this.sources.set(meta.hash, map && [...map.sources, ...map.resolvedSources]); }
    return this.sources.get(meta.hash);
  }

  /** A script's source map, read once. */
  mapOf(meta) {
    if (!meta.sourceMapURL) return null;
    const key = `${meta.url}|${meta.hash}`;
    if (!this.maps.has(key)) this.maps.set(key, this.map(meta));
    return this.maps.get(key);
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
