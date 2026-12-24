'use strict';
// The JavaScript and TypeScript guest of the call protocol (guests.js says what it is asked and what it
// answers). It runs in a child process, once per side and run, and writes each answer as it has it, so a
// call that never returns still leaves the earlier results. Its first line also names TypeScript (`ts`)
// and the repo's own packages (`workspaces`). The engine never imports this file.
//
// What it changes in the process, so that two runs of the same code agree:
//   - the clock is fixed, random numbers and ids come from a seeded generator;
//   - network connections leave only for this machine (a call under test reaches nothing outside);
//   - TypeScript and ES-module sources load through TypeScript's transpiler;
//   - a package of the repo's own workspaces loads from its source, not a build that may be missing.

const Module = require('node:module');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const os = require('node:os');
const crypto = require('node:crypto');
const decoder = new (require('node:string_decoder').StringDecoder)('utf8');

let unread = '';
const chunk = Buffer.alloc(1 << 16);
/** The next line it is given, waiting for it; null when there are no more. */
function nextLine() {
  while (!unread.includes('\n')) {
    let n = 0;
    try { n = fs.readSync(0, chunk); } catch (e) { if (e.code === 'EAGAIN') { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5); continue; } if (e.code !== 'EOF') throw e; }
    if (!n) return null;
    unread += decoder.write(chunk.subarray(0, n));
  }
  const at = unread.indexOf('\n'), line = unread.slice(0, at);
  unread = unread.slice(at + 1);
  return JSON.parse(line);
}
const job = nextLine();
const root = path.resolve(job.root);
// stdout carries the results; what the code under test prints is kept per call instead, as part of
// what the call did (a summary table, a warning, a progress line).
const out = process.stdout.write.bind(process.stdout);
const write = (o) => out(`${JSON.stringify(o)}\n`);
let printed = null;
const keep = (chunk) => { if (printed !== null && printed.length < 8000) printed += String(chunk); return true; };
process.stdout.write = (chunk, ...rest) => { keep(chunk); const cb = rest.find((x) => typeof x === 'function'); if (cb) cb(); return true; };
process.stderr.write = (chunk, ...rest) => { keep(chunk); const cb = rest.find((x) => typeof x === 'function'); if (cb) cb(); return true; };

// ---- the same answers from the world on every run ----
const SEED = 0x2f6b3a1d;
let seed = SEED;
const rand = () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
Math.random = rand;
const fill = (buf) => { for (let i = 0; i < buf.length; i++) buf[i] = Math.floor(rand() * 256); return buf; };
// Some of these are getters on some Node versions: define, and leave any that will not change.
const put = (o, k, v) => { try { Object.defineProperty(o, k, { value: v, writable: true, configurable: true }); } catch { /* fixed by the runtime */ } };
const randomBytes = (n, cb) => { const b = fill(Buffer.alloc(n)); if (cb) { process.nextTick(cb, null, b); return undefined; } return b; };
const randomUUID = () => { const b = fill(Buffer.alloc(16)); b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80; const h = b.toString('hex'); return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`; };
const getRandomValues = (a) => { fill(new Uint8Array(a.buffer, a.byteOffset, a.byteLength)); return a; };
put(crypto, 'randomBytes', randomBytes);
put(crypto, 'randomUUID', randomUUID);
put(crypto, 'getRandomValues', getRandomValues);
if (globalThis.crypto) { put(globalThis.crypto, 'getRandomValues', getRandomValues); put(globalThis.crypto, 'randomUUID', randomUUID); }
const RealDate = Date;
const FIXED = RealDate.UTC(2025, 0, 15, 12, 0, 0);
class FixedDate extends RealDate {
  constructor(...a) { if (a.length) super(...a); else super(FIXED); }
  static now() { return FIXED; }
}
globalThis.Date = FixedDate;

const local = (h) => !h || h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '0.0.0.0';
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const o = args[0] && typeof args[0] === 'object' ? (Array.isArray(args[0]) ? args[0][0] : args[0]) : { port: args[0], host: typeof args[1] === 'string' ? args[1] : undefined };
  if (o && o.path === undefined && !local(o.host)) {
    const e = Object.assign(new Error(`connect ECONNREFUSED ${o.host}:${o.port} (no network while the wrkr calls code)`), { code: 'ECONNREFUSED' });
    process.nextTick(() => this.destroy(e));
    return this;
  }
  return connect.apply(this, args);
};

// The code is called with made-up inputs in the user's own checkout: it may write, move or delete
// files only inside the temp folder (where it runs). Elsewhere the call fails, the same way on both
// sides, and nothing of the user's is touched.
{
  const scratch = (() => { try { return fs.realpathSync.native(os.tmpdir()); } catch { return os.tmpdir(); } })();
  const fold = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const inside = (p) => {
    if (typeof p === 'number') return true;
    let s = p instanceof URL ? (p.protocol === 'file:' ? require('url').fileURLToPath(p) : null) : Buffer.isBuffer(p) ? p.toString() : p;
    if (typeof s !== 'string') return true;
    let abs = path.resolve(s);
    try { abs = path.join(fs.realpathSync.native(path.dirname(abs)), path.basename(abs)); } catch { /* not there yet */ }
    const rel = path.relative(fold(scratch), fold(abs));
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  };
  const refuse = (name, p) => Object.assign(new Error(`EACCES: permission denied, ${name} '${String(p)}' (the wrkr lets called code write only in its temp folder)`), { code: 'EACCES', syscall: name });
  const WRITES = /[wa+]/;
  const writesFlags = (f) => (typeof f === 'string' ? WRITES.test(f) : typeof f === 'number' ? (f & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_APPEND)) !== 0 : false);
  // name: [which arguments are paths written to]
  const MUTATE = {
    appendFile: [0], chmod: [0], chown: [0], copyFile: [1], cp: [1], link: [1], lchown: [0], lutimes: [0], mkdir: [0], mkdtemp: [0],
    rename: [0, 1], rm: [0], rmdir: [0], symlink: [1], truncate: [0], unlink: [0], utimes: [0], writeFile: [0],
  };
  const guard = (obj, name, which, kind) => {
    const real = obj[name];
    if (typeof real !== 'function') return;
    const wrapped = function (...args) {
      const bad = which.map((i) => args[i]).find((p) => p !== undefined && !inside(p));
      if (bad !== undefined) {
        const e = refuse(name, bad);
        if (kind === 'sync') throw e;
        if (kind === 'promise') return Promise.reject(e);
        const cb = args.findLast?.((a) => typeof a === 'function') ?? [...args].reverse().find((a) => typeof a === 'function');
        if (cb) { process.nextTick(cb, e); return undefined; }
        throw e;
      }
      return real.apply(this, args);
    };
    Object.defineProperty(obj, name, { value: wrapped, writable: true, configurable: true, enumerable: true });
  };
  for (const [name, which] of Object.entries(MUTATE)) { guard(fs, name, which, 'cb'); guard(fs, `${name}Sync`, which, 'sync'); guard(fs.promises, name, which, 'promise'); }
  const openGuard = (obj, name, kind) => {
    const real = obj[name];
    Object.defineProperty(obj, name, { value: function (p, flags, ...rest) {
      if (writesFlags(flags) && !inside(p)) { const e = refuse('open', p); if (kind === 'sync') throw e; if (kind === 'promise') return Promise.reject(e); const cb = [flags, ...rest].reverse().find((a) => typeof a === 'function'); if (cb) { process.nextTick(cb, e); return undefined; } throw e; }
      return real.call(this, p, flags, ...rest);
    }, writable: true, configurable: true, enumerable: true });
  };
  openGuard(fs, 'open', 'cb'); openGuard(fs, 'openSync', 'sync'); openGuard(fs.promises, 'open', 'promise');
  const stream = fs.createWriteStream;
  Object.defineProperty(fs, 'createWriteStream', { value: function (p, o) { if (!inside(p)) throw refuse('open', p); return stream.call(this, p, o); }, writable: true, configurable: true, enumerable: true });
}

// ---- loading sources ----
let ts = null;
try { ts = job.ts ? require(job.ts) : null; } catch { ts = null; }
// `import.meta` exists only in ES modules, and the code runs as CommonJS here: it gets the same facts.
const importMeta = (fileName) => (context) => (file) => {
  const f = context.factory;
  const facts = f.createObjectLiteralExpression([
    f.createPropertyAssignment('url', f.createStringLiteral(require('node:url').pathToFileURL(fileName).href)),
    f.createPropertyAssignment('env', f.createObjectLiteralExpression()),
  ]);
  const visit = (n) => (ts.isMetaProperty(n) && n.keywordToken === ts.SyntaxKind.ImportKeyword ? f.createParenthesizedExpression(facts) : ts.visitEachChild(n, visit, context));
  return ts.visitNode(file, visit);
};
const compiled = new Map();
const transpile = (src, fileName) => compile(src, fileName).outputText;
const compile = (src, fileName) => compiled.get(fileName) ?? compiled.set(fileName, ts.transpileModule(src, {
  fileName,
  transformers: { before: [importMeta(fileName)] },
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true, allowJs: true, jsx: ts.JsxEmit.React, sourceMap: true },
})).get(fileName);
const inRepo = (f) => !f.split(path.sep).includes('node_modules');
if (ts) {
  for (const ext of ['.ts', '.tsx', '.cts', '.mts']) Module._extensions[ext] = (m, f) => m._compile(transpile(fs.readFileSync(f, 'utf8'), f), f);
  const js = Module._extensions['.js'];
  Module._extensions['.js'] = (m, f) => {
    if (inRepo(f)) {
      const src = fs.readFileSync(f, 'utf8');
      if (/^\s*(?:import\s+[\w{*'"]|export\s+(?:default|const|function|class|let|var|async|\{|\*))/m.test(src)) return m._compile(transpile(src, f), f);
    }
    // A dependency published only as an ES module: compiled to CommonJS, as test runners do.
    try { return js(m, f); } catch (e) { if (e && e.code === 'ERR_REQUIRE_ESM') return m._compile(transpile(fs.readFileSync(f, 'utf8'), f), f); throw e; }
  };
  Module._extensions['.mjs'] = (m, f) => m._compile(transpile(fs.readFileSync(f, 'utf8'), f), f);
  Module._extensions['.jsx'] = (m, f) => m._compile(transpile(fs.readFileSync(f, 'utf8'), f), f);
}
const workspaces = job.workspaces || {};
// A file that is not code (a stylesheet, a picture, a text): bundlers turn it into something, Node has
// no word for it and would read it as JavaScript. The code gets a stand-in, the same on both sides.
const LOADED = new Set(['.js', '.cjs', '.mjs', '.jsx', '.ts', '.cts', '.mts', '.tsx', '.json', '.node']);

// Electron's API exists only inside Electron; in Node `require('electron')` is a path. Main-process
// code gets a stand-in whose every member is a callable that returns another stand-in, the same on
// both sides, so the code around it can be called.
const standIn = (real = {}) => new Proxy(function () {}, {
  get: (t, k) => (Object.prototype.hasOwnProperty.call(real, k) ? real[k] : k === Symbol.toPrimitive ? () => '' : k === 'then' || k === '__esModule' ? undefined : standIn()),
  apply: () => standIn(), construct: () => standIn(),
});
const ELECTRON = '\u0000wrkr-electron';
const MISSING = '\u0000wrkr-missing';
const stoodIn = new Set();
{
  // The few answers main-process code needs as real values (paths and names), the rest stand-ins.
  const appDir = path.join(os.tmpdir(), 'wrkr-electron-app');
  const app = standIn({ getPath: (n) => path.join(appDir, String(n)), getAppPath: () => root, getVersion: () => '0.0.0', getName: () => 'app', getLocale: () => 'en-US', isPackaged: false, whenReady: () => Promise.resolve(), isReady: () => true });
  // (The code runs as the main process: the renderer's own modules are not there, as in Electron.)
  const RENDERER = new Set(['ipcRenderer', 'contextBridge', 'webFrame', 'webUtils', 'then', '__esModule']);
  const electron = new Proxy(standIn(), { get: (t, k) => (k === 'app' ? app : RENDERER.has(k) ? undefined : standIn()) });
  const fake = new Module(ELECTRON); fake.exports = electron; fake.loaded = true; Module._cache[ELECTRON] = fake;
  const gone = new Module(MISSING); gone.exports = standIn(); gone.loaded = true; Module._cache[MISSING] = gone;
}

// A package whose exports map offers only `import`: the entry an ES-module consumer would get.
function exportsEntry(request, parent) {
  const name = request.startsWith('@') ? request.split('/').slice(0, 2).join('/') : request.split('/')[0];
  const key = request.length > name.length ? `.${request.slice(name.length)}` : '.';
  const cond = (x) => (typeof x === 'string' ? x : Array.isArray(x) ? cond(x[0]) : x && typeof x === 'object' ? cond(x.require ?? x.node ?? x.import ?? x.default) : null);
  for (const dir of Module._nodeModulePaths(parent?.filename ? path.dirname(parent.filename) : root)) {
    const pkgDir = path.join(dir, name);
    let pkg;
    try { pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8')); } catch { continue; }
    const ex = pkg.exports;
    const target = typeof ex === 'string' ? (key === '.' ? ex : null) : ex && (key in ex ? cond(ex[key]) : Object.keys(ex)[0]?.startsWith('.') ? null : key === '.' ? cond(ex) : null);
    if (target) return path.join(pkgDir, target);
  }
  return null;
}
const ENTRIES = ['src/index.ts', 'src/index.tsx', 'src/index.js', 'index.ts', 'index.js'];
const resolve = Module._resolveFilename;
Module._resolveFilename = function (request, parent, ...rest) {
  if (request === 'electron') return ELECTRON;
  const name = request.startsWith('@') ? request.split('/').slice(0, 2).join('/') : request.split('/')[0];
  const dir = workspaces[name];
  if (dir) {
    const sub = request.slice(name.length).replace(/^\//, '');
    if (!sub) {
      for (const e of ENTRIES) if (fs.existsSync(path.join(dir, e))) return path.join(dir, e);
    } else {
      for (const p of [path.join(dir, 'src', sub), path.join(dir, sub)]) { try { return resolve.call(this, p, parent, ...rest); } catch { /* next */ } }
    }
  }
  try {
    const found = resolve.call(this, request, parent, ...rest);
    if (path.isAbsolute(found) && path.extname(found) && !LOADED.has(path.extname(found)) && inRepo(parent?.filename ?? '')) return MISSING;
    return found;
  } catch (e) {
    if (e && e.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED') { const f = exportsEntry(request, parent); if (f && fs.existsSync(f)) return f; }
    // A module that is not there (a build output, a dependency not installed) when the repo's own
    // code asks for it: a stand-in, the same on both sides, so the rest of the file can be called.
    if (e && e.code === 'MODULE_NOT_FOUND' && parent?.filename && inRepo(parent.filename)) { stoodIn.add(request); return MISSING; }
    throw e;
  }
};

// ---- which places of the change a call came to ----
// Asked of the engine itself, which counts what it runs. A place is { file, from, to, line? }: a function, or only one
// line of it. What it is called here is where it stands in the list it was given.
function watcher(places) {
  const { Session } = require('node:inspector'), session = new Session();
  session.connect();
  const post = (method, params) => { let said; session.post(method, params, (e, r) => { said = r; }); return said; };
  post('Profiler.enable');
  post('Profiler.startPreciseCoverage', { callCount: true, detailed: true });
  const byFile = new Map(), spots = new Map();
  places.forEach((p, i) => { let f = path.resolve(root, p.file); try { f = fs.realpathSync(f); } catch { /* not on this side */ } byFile.set(f, [...(byFile.get(f) ?? []), [i, p]]); });
  // Where the code of each place begins in what the engine runs.
  const spotsIn = (file) => {
    const pairs = [], done = compiled.get(file), text = done ? done.outputText : fs.readFileSync(file, 'utf8'), starts = [0];
    for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) starts.push(i + 1);
    if (done) for (const [line, column, from, at] of mapped(JSON.parse(done.sourceMapText).mappings)) pairs.push([starts[line] + column, from + 1, at]);
    else starts.forEach((s, l) => { for (const m of text.slice(s, starts[l + 1] ?? text.length).matchAll(/[\w$]+|[^\s\w$]/g)) pairs.push([s + m.index, l + 1, m.index]); });
    const after = (l, c, [fl, fc]) => l > fl || (l === fl && c >= fc);
    return byFile.get(file).map(([i, p]) => [i, pairs.filter(([, l, c]) => after(l, c, p.from) && !after(l, c, p.to) && (!p.line || p.line === l)).map(([o]) => o)]);
  };
  /** The places that ran since it was asked last. */
  return () => {
    const came = [];
    for (const s of post('Profiler.takePreciseCoverage')?.result ?? []) {
      let file = s.url;
      if (file.startsWith('file:')) try { file = require('node:url').fileURLToPath(file); } catch { continue; }
      if (!byFile.has(file)) continue;
      if (!spots.has(file)) spots.set(file, spotsIn(file));
      const ranges = s.functions.flatMap((f) => f.ranges).sort((a, b) => (a.endOffset - a.startOffset) - (b.endOffset - b.startOffset));
      for (const [i, offsets] of spots.get(file)) if (offsets.some((o) => ranges.find((r) => r.startOffset <= o && o < r.endOffset)?.count)) came.push(i);
    }
    return came;
  };
}
/** The mappings of a source map: [line, column, line in the source, column in the source], from 0. */
function mapped(text) {
  const out = [], digits = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let from = 0, at = 0;
  text.split(';').forEach((row, line) => {
    let column = 0;
    for (const one of row.split(',')) {
      const n = [];
      let value = 0, shift = 0;
      for (const c of one) { const d = digits.indexOf(c); value += (d & 31) << shift; shift += 5; if (!(d & 32)) { n.push(value & 1 ? -(value >> 1) : value >> 1); value = shift = 0; } }
      if (n.length) column += n[0];
      if (n.length > 3) { from += n[2]; at += n[3]; out.push([line, column, from, at]); }
    }
  });
  return out;
}
const visited = job.places?.length ? watcher(job.places) : null;

// ---- what came back ----
function ser(v, stack = [], d = 0) {
  if (v === undefined) return { $: 'undefined' };
  if (v === null || typeof v === 'boolean') return v;
  if (typeof v === 'string') return v.length > 20000 ? `${v.slice(0, 20000)}…(${v.length})` : v;
  if (typeof v === 'number') return Number.isFinite(v) ? v : { $: String(v) };
  if (typeof v === 'bigint') return { $: 'bigint', v: String(v) };
  if (typeof v === 'symbol') return { $: 'symbol', v: String(v.description ?? '') };
  if (typeof v === 'function') return { $: 'function', name: v.name || '' };
  if (d > 10) return { $: 'deep' };
  if (stack.includes(v)) return { $: 'circular' };
  stack.push(v);
  try {
    if (v instanceof Error) return { $: 'Error', name: v.name, message: v.message };
    if (v instanceof RealDate) return { $: 'Date', v: Number.isNaN(v.getTime()) ? 'Invalid' : v.toISOString() };
    if (v instanceof RegExp) return { $: 'RegExp', v: String(v) };
    if (ArrayBuffer.isView(v)) return { $: 'bytes', v: Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString('base64').slice(0, 8000) };
    if (v instanceof Map) return { $: 'Map', v: [...v].slice(0, 300).map(([k, x]) => [ser(k, stack, d + 1), ser(x, stack, d + 1)]) };
    if (v instanceof Set) return { $: 'Set', v: [...v].slice(0, 300).map((x) => ser(x, stack, d + 1)) };
    if (Array.isArray(v)) { const a = v.slice(0, 500).map((x) => ser(x, stack, d + 1)); if (v.length > 500) a.push({ $: 'more', n: v.length - 500 }); return a; }
    if (typeof v.then === 'function') return { $: 'Promise' };
    const proto = Object.getPrototypeOf(v);
    const cls = proto && proto !== Object.prototype && proto.constructor && proto.constructor.name;
    const o = {};
    for (const k of Object.keys(v).sort().slice(0, 300)) { try { o[k] = ser(v[k], stack, d + 1); } catch { o[k] = { $: 'unreadable' }; } }
    return cls && cls !== 'Object' ? { $: cls, v: o } : o;
  } finally { stack.pop(); }
}
const errOf = (e) => (e instanceof Error ? { name: e.name || 'Error', message: String(e.message ?? '') } : { name: typeof e, message: JSON.stringify(ser(e)) });
// ---- functions given as arguments ----
// Code that is handed a function (charge this card, save this row, tell me when done) is seen from
// outside by what it asks of it: which one, how often, with what. A given function notes each call
// and answers as its input says: { $f: name, a: [answer, ...] }, the last answer for every call after.
// An answer is a value, { $throw: 1 } (it fails) or { $later: answer } (a promise of it).
let asked = [];
let handed = {};   // functions the code handed to a given one: 'on#1' -> the function
// (The second function handed over in the same place is another one: a handler for each event.)
const handedAs = (name, i, so) => { let k = `${name}#${i + 1}`; for (let n = 2; k in so; n++) k = `${name}#${i + 1}.${n}`; return k; };
const given = ({ $f: name, a: answers = [] }) => {
  let n = 0;
  const answer = (x) => {
    if (x && typeof x === 'object' && x.$throw === 1) throw new Error(`${name} failed`);
    if (x && typeof x === 'object' && '$later' in x) { try { return Promise.resolve(answer(x.$later)); } catch (e) { return Promise.reject(e); } }
    return made(x);
  };
  const fn = (...args) => {
    const x = answers[Math.min(n++, answers.length - 1)];
    // Bounded: a loop that asks until it is told no ends as a failure, the same on both sides.
    if (n > 1000) throw new Error(`${name} was called more than 1000 times`);
    asked.push({ call: name, with: args.map((v) => ser(v)) });
    args.forEach((v, i) => { if (typeof v === 'function') handed[handedAs(name, i, handed)] = v; });
    return answer(x);
  };
  Object.defineProperty(fn, 'name', { value: name });
  return fn;
};
// (What a given function answers is made when it answers, new each time: it may hold functions itself.)
const made = (x) => {
  if (!x || typeof x !== 'object') return x;
  if (Array.isArray(x)) return x.map(made);
  if (x.$u === 1 && Object.keys(x).length === 1) return undefined;
  if (typeof x.$f === 'string') return given(x);
  const o = {};
  for (const k of Object.keys(x)) { const v = made(x[k]); if (v !== undefined) Object.defineProperty(o, k, { value: v, writable: true, enumerable: true, configurable: true }); }
  return o;
};
const revive = (s) => made(JSON.parse(s));

// Wait for a call that is only watched. What it answers is not looked at: reading a probe is what the
// code does, never the runner.
const wait = (v, ms) => (v instanceof Promise ? Promise.race([v.then(() => {}, () => {}), new Promise((r) => { setTimeout(r, ms).unref(); })]) : undefined);

// Settle a call: a promise gets `ms`; an unhandled rejection or exception inside it is its error.
const settle = (v, ms) => new Promise((res) => {
  if (!v || typeof v.then !== 'function') return res({ ok: true, value: ser(v) });
  const t = setTimeout(() => res({ timeout: true }), ms);
  v.then((x) => { clearTimeout(t); res({ ok: true, value: ser(x) }); }, (e) => { clearTimeout(t); res({ ok: false, error: errOf(e) }); });
});

// ---- shapes: what a function reads of its arguments ----
// Each argument is a recording proxy: every property read, iteration, array or string method and
// conversion to a number or string is noted against its path. The parent turns the shape into
// concrete arguments (calls.js valuesFromShape). Bounded, so `while (x.next)` cannot run forever.
const ARRAY = new Set(['map', 'filter', 'forEach', 'reduce', 'reduceRight', 'some', 'every', 'find', 'findIndex', 'flatMap', 'includes', 'indexOf', 'join', 'slice', 'concat', 'sort', 'entries', 'keys', 'values', 'at', 'flat', 'push']);
const STRING = new Set(['toLowerCase', 'toUpperCase', 'trim', 'trimStart', 'trimEnd', 'split', 'startsWith', 'endsWith', 'replace', 'replaceAll', 'match', 'matchAll', 'charAt', 'charCodeAt', 'substring', 'substr', 'padStart', 'padEnd', 'localeCompare', 'normalize', 'repeat', 'search']);
function recorder() {
  const root = {};
  let reads = 0;
  const node = (n, ...ks) => { let x = n; for (const k of ks) { x.k ??= {}; x = x.k[k] ??= {}; } return x; };
  const mark = (n, t) => { (n.t ??= {})[t] = 1; };
  const probes = new WeakSet();
  const probe = (n) => { const p = probeOf(n); probes.add(p); return p; };
  const probeOf = (n) => new Proxy(function () {}, {
    get(t, k) {
      if (++reads > 4000) throw new Error('shape: too many reads');
      if (k === Symbol.toPrimitive) return (hint) => { mark(n, hint === 'number' ? 'number' : 'string'); return hint === 'number' ? 1 : 'x'; };
      if (k === Symbol.iterator) { mark(n, 'array'); const e = (n.e ??= {}); return function* () { yield probe(e); }; }
      if (k === 'then') mark(n, 'awaited');
      if (typeof k === 'symbol' || k === 'then' || k === 'toJSON' || k === '__esModule' || k === 'constructor' || k === 'prototype') return undefined;
      if (k === 'length') { mark(n, 'length'); return 1; }
      if (k === 'toString' || k === 'valueOf') return () => { mark(n, 'string'); return 'x'; };
      if (ARRAY.has(k)) { mark(n, 'array'); const e = (n.e ??= {}); return (...a) => Array.prototype[k].apply([probe(e)], a); }
      if (STRING.has(k)) { mark(n, 'string'); return (...a) => String.prototype[k].apply('x', a); }
      return probe(node(n, String(k)));
    },
    has(t, k) { if (typeof k === 'string') node(n, k); return true; },
    ownKeys() { mark(n, 'object'); return ['prototype']; },
    getOwnPropertyDescriptor(t, k) { return k === 'prototype' ? Reflect.getOwnPropertyDescriptor(t, k) : undefined; },
    // (Written to and never read: still an object somebody has to give.)
    set() { mark(n, 'object'); return true; },
    // What it is handed is called back, so that what that code reads of the outer arguments shows too.
    apply(t, self, args) {
      mark(n, 'function');
      for (const f of args) if (typeof f === 'function' && !probes.has(f)) try { const r = f(probe({}), probe({}), probe({})); if (r instanceof Promise) r.catch(() => {}); } catch { /* what it read so far counts */ }
      return probe(n.r ??= {});
    },
    construct() { mark(n, 'function'); return probe(n.r ??= {}); },
  });
  // A concrete value, read through: reads of what it has are noted (their types are the seed's
  // own, so not), and a read of what it lacks is noted and answers undefined, as it would (a seed
  // leaves a value out so the code takes the branch it takes without it).
  const concrete = (v, n) => {
    if (v === null || typeof v !== 'object') return v;
    return new Proxy(v, {
      get(t, k) {
        if (++reads > 4000) throw new Error('shape: too many reads');
        if (typeof k === 'symbol' || k === 'then' || k === 'toJSON' || k === 'constructor') return Reflect.get(t, k);
        if (Array.isArray(t)) return /^\d+$/.test(k) ? concrete(t[k], (n.e ??= {})) : k === 'length' ? t.length : Reflect.get(t, k);
        if (Object.prototype.hasOwnProperty.call(t, k)) return concrete(t[k], node(n, k));
        if (k in Object.prototype) return Reflect.get(t, k);
        node(n, k);
        return undefined;
      },
      has(t, k) { if (typeof k === 'string' && !Array.isArray(t)) node(n, k); return Reflect.has(t, k); },
    });
  };
  return { root, arg: (i) => probe(node(root, String(i))), seeded: (i, v) => concrete(v, node(root, String(i))) };
}

// ---- what a call leaves behind: files written in its temp folder, arguments it changed ----
// A function that writes a report or fills in the object it is given returns little or nothing:
// what callers see of it is the file and the object. Both are part of the call's answer.
const MAX_FILES = 40;
function filesIn(dir, rel = '', out = {}) {
  let names;
  try { names = fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1)); } catch { return out; }
  for (const d of names) {
    if (Object.keys(out).length >= MAX_FILES) break;
    const p = rel ? `${rel}/${d.name}` : d.name;
    if (d.isDirectory()) { out[`${p}/`] = 'folder'; filesIn(dir, p, out); continue; }
    try { const b = fs.readFileSync(path.join(dir, p)); out[p] = b.includes(0) ? { $: 'bytes', size: b.length } : b.toString('utf8').slice(0, 6000); } catch { out[p] = { $: 'unreadable' }; }
  }
  return out;
}
const clear = (dir) => { for (const n of fs.readdirSync(dir)) { try { fs.rmSync(path.join(dir, n), { recursive: true, force: true }); } catch { /* best effort */ } } };
/** What one call did beyond its answer, or null: { calls?, files?, args? } (args: the arguments as they are after it). */
function effectsOf(work, args) {
  const effects = {};
  if (asked.length) effects.calls = asked;
  const files = filesIn(work);
  if (Object.keys(files).length) effects.files = files;
  // (Where the call changed nothing the other version may have: both say how they left it.)
  try { effects.args = ser(args); } catch { /* unreadable */ }
  return Object.keys(effects).length ? effects : null;
}

/**
 * Every function a call gives out: those in what it answers, and those it hands to the functions it was
 * given (a handler for an event, what to do with an answer). `state` is all that can be seen of it.
 */
async function handout(fn, holder, args) {
  handed = {};
  const answer = await fn.apply(holder, args);
  const own = answer && typeof answer === 'object' ? Object.fromEntries(Object.keys(answer).filter((k) => typeof answer[k] === 'function').map((k) => [k, answer[k].bind(answer)])) : typeof answer === 'function' ? { '()': answer } : {};
  return { object: { ...own, ...handed }, state: () => ser([answer, args]) };
}

(async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'wrkr-calls-'));
  write({ work });
  process.on('unhandledRejection', () => {});
  process.on('uncaughtException', () => {});
  let mod = null;
  if (job.file) {
    try { mod = require(path.resolve(root, job.file)); } catch (e) { write({ load: errOf(e) }); try { fs.rmSync(work, { recursive: true, force: true }); } catch { /* best effort */ } process.exit(0); }
  }
  if (stoodIn.size) write({ stoodIn: [...stoodIn].slice(0, 8) });
  write({ loaded: true });
  process.chdir(work);
  // A probe: the body of an async function the AI wrote, given load(path from the repo root), a
  // temp folder and require for the repo's dependencies.
  const AsyncFunction = (async () => {}).constructor;
  const load = (p) => require(path.resolve(root, p));
  const repoRequire = Module.createRequire(path.join(root, 'package.json'));
  // What is used in a sequence: the module itself, an instance, or what an export gives out. The repo's
  // own modules are loaded anew, and chance starts over.
  let used = null;
  const fresh = async ({ path: at, fresh: of, make }) => {
    seed = SEED;
    asked = [];
    for (const f of Object.keys(Module._cache)) if (path.isAbsolute(f) && inRepo(f)) delete Module._cache[f];
    let object = require(path.resolve(root, job.file)), holder = null;
    if (of === 'module') return { object, state: () => ser(object) };
    for (const k of at) { holder = object; object = object[k]; }
    if (of === 'answer') return handout(object, holder, revive(make));
    const instance = new object(...revive(make));
    return { object: instance, state: () => ser(instance) };
  };
  // One question answered.
  const reply = async (c, call) => {
    if (call.probe) {
      let r, failed = null;
      printed = '';
      try {
        let result;
        r = await settle(new AsyncFunction('load', 'tmp', 'require', call.probe)(load, work, repoRequire).then((x) => { result = x; return x; }, (e) => { failed = e; throw e; }), (job.timeoutMs || 3000) * 3);
        // What must be true of the answer, asked of the answer itself.
        if (call.holds && r.ok) try { r.holds = !!new Function('result', `return (${call.holds}\n);`)(result); } catch (e) { r.unasked = errOf(e); }
      } catch (e) { r = { ok: false, error: errOf(e) }; }
      // (Was it the project's code that failed, or the test itself?)
      if (failed && String(failed.stack).includes(root)) r.within = true;
      const said = printed;
      printed = null;
      write({ call: c, input: 0, ...r, ...(said ? { printed: said } : {}) });
      return;
    }
    if (call.step) {
      asked = [];
      const args = revive(call.args), given = ser(args);
      let r;
      try { r = await settle(used.object[call.step](...args), 1000); } catch (e) { r = { error: String(e && e.message) }; }
      write({ call: c, input: 0, step: { call: call.step, given, ...r, asked, state: used.state() } });
      return;
    }
    if (call.fresh) {
      try { used = await fresh(call); write({ call: c, input: 0, state: used.state() }); } catch (e) { write({ call: c, input: 0, error: errOf(e) }); }
      return;
    }
    let holder = null, fn = mod;
    for (const k of call.path) { holder = fn; fn = fn == null ? undefined : fn[k]; }
    if (call.shape) {
      // What the function reads of each argument (and, for a method, of the constructor's).
      const rec = recorder();
      let arity = 0;
      printed = '';
      // Round one: probes. Round two (seeds: values built from round one): concrete values read through.
      const rounds = call.seeds?.length ? call.seeds.map((x) => revive(x)) : [null];
      for (const seed of rounds) {
        const argsOf = (prefix) => [0, 1, 2].map((i) => (seed ? rec.seeded(`${prefix}${i}`, (prefix ? seed.ctor : seed.args ?? seed)?.[i]) : rec.arg(`${prefix}${i}`)));
        try {
          if (call.inner) { const { object } = await handout(fn, holder, revive(call.make)); arity = object[call.inner].length; await wait(object[call.inner](...argsOf('')), 1500); }
          else if (call.method) { const obj = new fn(...(call.ctor ? revive(call.ctor) : argsOf('c'))); arity = obj[call.method].length; await wait(obj[call.method](...argsOf('')), 1500); }
          else { arity = fn.length; await wait(fn.apply(holder, argsOf('')), 1500); }
        } catch { /* the shape so far is what counts */ }
      }
      printed = null;
      write({ call: c, input: 0, shape: rec.root, arity });
      return;
    }
    if (typeof fn !== 'function' || (call.method && typeof fn.prototype?.[call.method] !== 'function')) { write({ call: c, missing: true }); return; }
    // One call: its answer, what it printed, and what it did.
    const once = async (run, args) => {
      printed = '';
      asked = [];
      let r;
      let effects = null;
      try { r = await settle(run(), job.timeoutMs || 3000); } catch (e) { r = { ok: false, error: errOf(e) }; }
      if (!r.timeout) effects = effectsOf(work, args);
      const said = printed;
      printed = null;
      return { ...r, ...(effects ? { effects } : {}), ...(said ? { printed: said } : {}) };
    };
    visited?.();
    for (let i = 0; i < call.inputs.length; i++) {
      // Every input starts from an empty temp folder: what is there after the call, it wrote.
      clear(work);
      let first, again;
      try {
        const input = revive(call.inputs[i]);
        // An instance made as the repo makes one, then the method on it.
        const obj = call.method ? new fn(...input.ctor) : null;
        const args = call.method ? input.args : input;
        const run = call.method ? () => obj[call.method](...args) : () => fn.apply(holder, args);
        first = await once(run, args);
        // The same call on the same objects once more: what the first one left in them (a list not
        // emptied, a flag not reset) shows only now.
        if (!first.timeout) again = await once(run, args);
      } catch (e) { first = { ok: false, error: errOf(e) }; }
      write({ call: c, input: i, ...first, ...(again ? { again } : {}), ...(visited ? { ran: visited() } : {}) });
    }
  };
  for (let c = 0, call = nextLine(); call; c++, call = nextLine()) { await reply(c, call); write({ done: c }); }
  // (Windows will not remove the folder a process stands in.)
  try { process.chdir(os.tmpdir()); fs.rmSync(work, { recursive: true, force: true }); } catch { /* best effort */ }
  process.exit(0);
})();
