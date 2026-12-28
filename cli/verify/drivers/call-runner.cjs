'use strict';
// The JavaScript and TypeScript guest of the call protocol (guests.js says what it is asked and what it
// answers). It runs in a child process, once per side and run, and writes each answer as it has it, so a
// call that never returns still leaves the earlier results. Its first line also names TypeScript (`ts`)
// and the repo's own packages (`workspaces`). The engine never imports this file.
//
// What it changes in the process, so that two runs of the same code agree:
//   - the clock moves on by the same each time it is read, and to the next timer when nothing is left to do but wait; random numbers and ids come from
//     a seeded generator;
//   - a connection goes only to where this program itself listens, and no program is started: all else is noted and answered with an error;
//   - files are written only in the folder it is given (Node holds that, see guests.js);
//   - TypeScript and ES-module sources load through TypeScript's transpiler;
//   - a package of the repo's own workspaces loads from its source, not a build that may be missing.

const Module = require('node:module');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const os = require('node:os');
const crypto = require('node:crypto');
const decoder = new (require('node:string_decoder').StringDecoder)('utf8');
// (The guest's own.)
const { setTimeout: later, setInterval: often, clearTimeout: never, setImmediate: soon } = globalThis, leave = process.reallyExit.bind(process);

const ran = new Set();   // the marks (marks.js) that were passed since the last line
Object.defineProperty(globalThis, '__wrkrRan', { value: Object.assign((n, v) => { ran.add(n); return v; }, { there: (n, v) => { if (v !== null && v !== undefined) ran.add(n); return v; } }) });
let unread = '';
const nap = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const chunk = Buffer.alloc(1 << 16);
/** The next line it is given, waiting for it; null when there are no more. */
function nextLine() {
  while (!unread.includes('\n')) {
    let n = 0;
    try { n = fs.readSync(0, chunk); } catch (e) { if (e.code === 'EAGAIN') { nap(5); continue; } if (e.code !== 'EOF') throw e; }
    if (!n) return null;
    unread += decoder.write(chunk.subarray(0, n));
  }
  const at = unread.indexOf('\n'), line = unread.slice(0, at);
  unread = unread.slice(at + 1);
  return JSON.parse(line);
}
const { key, ...job } = nextLine(), encoder = new TextEncoder(), bytesOf = encoder.encode.bind(encoder);   // (key: what an answer begins with, known to nobody else in this process)
chunk.fill(0);
const root = path.resolve(job.root);
// stdout carries the results, each behind the key; what the code under test prints is kept per call instead, as part of
// what the call did (a summary table, a warning, a progress line).
const { writeSync } = fs;
/**
 * Write one line to its end before anything else is done. (On Linux `process.stdout` leaves what a full pipe does not
 * take for later, and there is no later: nothing else runs while the next question is waited for, and the end waits for nothing.)
 */
function write(o) {
  // (What ran while the file was loaded is said apart.)
  if ((o.input !== undefined || o.loaded) && ran.size) o.ran = [...ran];
  tellRefusals();
  const lacks = new Set([...without, ...lacking.splice(0)]);
  if (o.input !== undefined && lacks.size) o.lacks = [...lacks].map(cut);
  ran.clear();
  tell(o);
}
function tell(o) {
  const line = bytesOf(`\n${key} ${JSON.stringify(o)}\n`);   // (no Buffer: those share their memory)
  for (let at = 0; at < line.length;) {
    try { at += writeSync(1, line, at); } catch (e) { if (e.code !== 'EAGAIN') leave(1); nap(1); }   // (anything else: nobody reads it any more)
  }
}
// (What cannot be written whole for its size is said to be cut, never called the same.)
const MOST = job.most;
const cut = (why) => ({ $: 'more', why, unread: true });
let printed = null, printedCut = false;
const lacking = [];   // what Node refused in the call that is made (tellRefusals)
const keep = (chunk) => { if (printed !== null && !printedCut) { printed += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString(); printedCut = printed.length > MOST.letters; } return true; };
process.stdout.write = (chunk, ...rest) => { keep(chunk); const cb = rest.find((x) => typeof x === 'function'); if (cb) cb(); return true; };
process.stderr.write = (chunk, ...rest) => { keep(chunk); const cb = rest.find((x) => typeof x === 'function'); if (cb) cb(); return true; };

// ---- the same answers from the world on every run ----
// A trace names lines, and those move with every change of a file: an error is printed without it. Whether it went
// through the project's code is kept for whoever asks (`within`).
const within = new WeakSet();
Error.prepareStackTrace = (e, frames) => {
  if (e && typeof e === 'object' && frames.some((f) => String(f.getFileName() ?? '').includes(root))) within.add(e);
  try { return Error.prototype.toString.call(e); } catch { return 'Error'; }
};
let seed = job.seed;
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
let clock = job.clock.at, begins = clock;   // begins: what a call finds, once the file is loaded
const passes = () => (clock += job.clock.step / 1000), nowIs = () => Math.floor(passes()), sinceStart = () => passes() - job.clock.at;
globalThis.Date = new Proxy(RealDate, {
  construct: (t, args, of) => Reflect.construct(t, args.length ? args : [passes()], of),
  apply: () => new RealDate(passes()).toString(),
  get: (t, k) => (k === 'now' ? nowIs : Reflect.get(t, k)),
});
put(RealDate.prototype, 'constructor', globalThis.Date);
put(performance, 'now', sinceStart);
put(process, 'hrtime', Object.assign((from = [0, 0]) => { const ms = sinceStart() - from[0] * 1e3 - from[1] / 1e6; return [Math.floor(ms / 1e3), Math.floor((ms - Math.floor(ms / 1e3) * 1e3) * 1e6)]; }, { bigint: () => BigInt(Math.round(sinceStart() * 1e6)) }));

// A timer goes off when its time has come, or as soon as nothing else is left to do: then the clock moves on to it. So what
// a call leaves for later is seen, and no call takes longer for it. (One that the file began when it was loaded goes off only
// when the call has none of its own and still has not answered: it may be what the call waits for.)
const due = new Map();   // timer -> { at, n, fire, loaded: was it there before the first call? }
let timers = 0, waited = 0, loading = true, more = Infinity;   // more: how many of a call may still go off
const start = (fn, ms, args, every) => {
  if (typeof fn !== 'function') return later(fn);   // (fails as it does)
  const wait = ms >= 1 && ms <= 2 ** 31 - 1 ? Math.trunc(ms) : 1;
  const fire = (turn) => {
    const d = due.get(t);
    if (!d || (d.loaded ? !turn : !more)) return;
    if (!d.loaded) more--;
    waited += Math.max(0, d.at - clock);
    clock = Math.max(clock, d.at);
    if (every) d.at = clock + wait; else { due.delete(t); never(t); }
    fn.apply(t, args);
  };
  const t = (every ? often : later)(() => fire(false), wait).unref();
  due.set(t, { at: clock + wait, n: timers++, fire, loaded: loading });
  return t;
};
const stop = (t) => { for (const x of typeof t === 'object' ? [t] : [...due.keys()].filter((y) => +y === +t)) { due.delete(x); never(x); } };
const pause = (ms, value, { signal } = {}) => new Promise((done, fail) => {
  const over = () => fail(Object.assign(new Error('The operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR' }));
  if (signal?.aborted) { over(); return; }
  const t = start(done, ms, [value], false);
  signal?.addEventListener('abort', () => { stop(t); over(); }, { once: true });
});
{
  const mine = { setTimeout: (fn, ms, ...args) => start(fn, ms, args, false), setInterval: (fn, ms, ...args) => start(fn, ms, args, true), clearTimeout: stop, clearInterval: stop };
  Object.defineProperty(mine.setTimeout, require('node:util').promisify.custom, { value: pause });
  for (const [k, f] of Object.entries(mine)) { put(globalThis, k, f); put(require('node:timers'), k, f); }
  put(require('node:timers/promises'), 'setTimeout', pause);
}
let idle = null;     // told when nothing is left to do but wait for a timer
let broken = [];     // what failed with nobody to catch it: elsewhere the program ends with it
process.on('beforeExit', () => { soon(() => {}); idle?.(); });
process.on('uncaughtException', (e) => broken.push(errOf(e)));
process.on('unhandledRejection', (e) => broken.push(errOf(e)));
/** The next timer goes off; false when there is none. */
const moveOn = () => {
  const all = [...due.values()], own = all.filter((d) => !d.loaded), [next] = (own.length ? own : all).sort((x, y) => x.at - y.at || x.n - y.n);
  try { next?.fire(true); } catch (e) { if (!next.loaded) broken.push(errOf(e)); }
  return !!next;
};
/** Run something while `then` is what is done when nothing is left to do. */
const whileIdle = async (then, run) => { const was = idle; idle = then; try { return await run(); } finally { idle = was; } };

let ended = null;   // told when the call that is made ends the program
// ---- what called code asks of the machine: noted, refused, and compared like what it asks of a function it was given ----
const note = (call, ...given) => { if (!reading) asked.push({ call, with: given.map((x) => ser(x)) }); };
let dialled = [];   // [host, port] (or [null, a path]) of each connection that was asked for: what goes through one is only known of a request
const stops = new WeakSet();   // the errors that stand for something called code is kept from
const stopping = (e) => { stops.add(e); return e; };
/** Something is refused: what comes after that, no answer can have (in words). Said where it happens among what was asked. */
const kept = (from, at = asked.length) => { if (reading) return; if (loading || inFile) without.add(from); if (loading) return; asked.splice(at, 0, { refused: from }); if (!lacking.includes(from)) { lacking.push(from); tell({ refused: from }); } };
const refused = (code, message, from, more) => { if (from) kept(from); return stopping(Object.assign(new Error(`${message} (while the wrkr calls code)`), { code, ...more })); };
const OUTSIDE = 'what was to be written outside the temp folder', PROGRAM = 'what comes after a program, which is not started here', toHost = (to) => `what comes after a connection to ${to}, which is refused here`;
{
  const local = (h) => !h || h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '0.0.0.0' || h === '::';
  const callback = (args) => args.findLast((x) => typeof x === 'function');
  // Where this program itself listens. A connection to anybody else is refused, also on this computer: a proxy there leads out, and a
  // database there would be given invented values. (A port it was given is another one each time.)
  const TCP = net.Server.prototype, UDP = require('node:dgram').Socket.prototype, listens = new Map([[TCP, new Map()], [UDP, new Map()]]);
  for (const [proto, all] of listens) {
    const { emit } = proto;
    proto.emit = function (event, ...args) { if (event === 'listening') { const at = this.address(); all.set(this, at?.port ?? at); } if (event === 'close') all.delete(this); return emit.call(this, event, ...args); };
  }
  const isAt = (proto, at) => [...listens.get(proto).values()].includes(at), isOwn = (port, proto = TCP) => isAt(proto, Number(port));
  const mine = (host, port, proto) => local(host) && isOwn(port, proto), named = (host, port) => (local(host) ? `${host || 'localhost'}:${port}` : host);
  const placed = (text) => String(text).replace(/:(\d+)(?!\d)/, (all, port) => (isOwn(port) ? ':its own port' : all));
  // A request is noted whole: where to, how, its headers, and what is in it.
  const request = (method, url, headers) => ({ method, url: placed(url), headers: Object.fromEntries(headers.map(([k, v]) => [k, k === 'host' ? placed(v) : v])) });
  const { fetch } = globalThis;
  put(globalThis, 'fetch', function (input, init) {
    let r;
    try { r = new Request(input, init); } catch { return fetch(input, init); }   // (fails as it does)
    if (!reading) asked.push({ call: 'fetch', with: [ser(request(r.method, r.url, [...r.headers]))], sends: { host: new URL(r.url).hostname, body: r.body ? r.clone() : null } });
    return fetch(r);
  });
  const { ClientRequest, OutgoingMessage } = require('node:http'), begun = new WeakMap();
  for (const name of ['write', 'end']) ClientRequest.prototype[name] = function (chunk, encoding, ...rest) {
    if (!begun.has(this) && !reading) { const x = { call: 'request', with: null, sends: { host: this.host, parts: [], head: () => request(this.method, `${this.protocol}//${this.getHeader('host') ?? this.host}${this.path}`, Object.entries(this.getHeaders())) } }; begun.set(this, x.sends); asked.push(x); }
    if (typeof chunk === 'string' || ArrayBuffer.isView(chunk)) begun.get(this)?.parts.push(Buffer.from(chunk, typeof encoding === 'string' ? encoding : undefined));
    return OutgoingMessage.prototype[name].call(this, chunk, encoding, ...rest);
  };
  const { connect } = net.Socket.prototype;
  net.Socket.prototype.connect = function (...args) {
    const o = args[0] && typeof args[0] === 'object' ? (Array.isArray(args[0]) ? args[0][0] : args[0]) : { port: args[0], host: typeof args[1] === 'string' ? args[1] : undefined };
    if (!o || (o.path ? isAt(TCP, o.path) : mine(o.host, o.port))) return connect.apply(this, args);
    const at = o.path ? [o.path] : [o.host ?? 'localhost', o.port];
    dialled.push(o.path ? [null, o.path] : at);
    note('connect', ...at);
    process.nextTick(() => this.destroy(refused('ECONNREFUSED', `connect ECONNREFUSED ${at.join(':')}`, toHost(o.path ?? named(...at)))));
    return this;
  };
  for (const [name, to] of [['connect', ([port, host]) => [port, host]], ['send', ([, a, b, c, d]) => (d || (c && typeof c !== 'function') ? [c, d] : [a, b])]]) {
    const real = UDP[name], isConnected = (s) => { try { return !!s.remoteAddress(); } catch { return false; } };
    UDP[name] = function (...args) {
      const [port, host] = to(args), done = callback(args);
      // (One that is connected has said before where to.)
      if ((name === 'send' && isConnected(this)) || mine(typeof host === 'string' ? host : '', port, UDP)) return real.apply(this, args);
      note(name, host, port, ...(name === 'send' ? [args[0]] : []));
      const e = refused('ENETUNREACH', `${name} ENETUNREACH ${host}:${port}`, toHost(named(host, port)));
      process.nextTick(() => { if (done) done(e); else this.emit('error', e); });
      return undefined;
    };
  }
  // Who listens at a path makes a file of it. (On Windows it is none.)
  const { _listen2 } = net.Server.prototype;
  if (!_listen2) throw new Error(`Node ${process.version} listens in a way that is not known here`);
  net.Server.prototype._listen2 = function (address, port, ...rest) {
    if (port !== -1 || process.platform === 'win32' || address.startsWith('\0') || path.resolve(address).startsWith(path.dirname(job.work) + path.sep)) return _listen2.call(this, address, port, ...rest);
    note('listen', address);
    const e = refused('EACCES', `listen EACCES: permission denied ${address}`, OUTSIDE);
    process.nextTick(() => this.emit('error', e));
    return undefined;
  };
  // Whichever way the code took: with these a connection is made and a message sent, and by now it is known where to.
  const [NO_WAY] = [...require('node:util').getSystemErrorMap()].find(([, [name]]) => name === 'ECONNREFUSED'), tcp = net._createServerHandle('127.0.0.1', 0), datagrams = require('node:dgram').createSocket('udp4');
  const datagram = datagrams[Object.getOwnPropertySymbols(datagrams).find((s) => s.description === 'state symbol')].handle, file = new net.Socket().on('error', () => {});
  connect.call(file, { path: path.join(path.dirname(job.work), 'nobody') });
  for (const [handle, proto, name, to] of [[tcp, TCP, 'connect', (_, host, port) => [host, port]], [file._handle, TCP, 'connect', (_, at) => [at]], [datagram, UDP, 'connect', (host, port) => [host, port]], [datagram, UDP, 'send', (_, list, n, port, host) => [host, port]]]) for (const one of [name, `${name}6`]) {
    const of = Object.getPrototypeOf(handle), real = of[one], isFile = handle === file._handle;
    if (real) of[one] = function (...args) {
      const [host, port] = to(...args);
      // (What is sent by one that is connected has no address.)
      if (typeof host !== 'string' || (isFile ? isAt(TCP, host) : mine(host, port, proto))) return real.apply(this, args);
      note(name, ...(isFile ? [host] : [host, port]));
      kept(toHost(isFile ? host : named(host, port)));
      return NO_WAY;
    };
  }
  file.destroy();
  tcp.close();
  datagrams.close();
  // A name is asked of a server elsewhere.
  const dns = require('node:dns');
  for (const [of, later] of [[dns, false], [dns.Resolver.prototype, false], [dns.promises, true], [dns.promises.Resolver.prototype, true]]) for (const name of Object.getOwnPropertyNames(of).filter((k) => /^(?:lookup|resolve|reverse)/.test(k))) {
    const real = of[name];
    of[name] = function (...args) {
      if (name === 'lookup' && (local(args[0]) || net.isIP(args[0]))) return real.apply(this, args);
      note('look up', args[0]);
      const e = refused('ENOTFOUND', `${name} ENOTFOUND ${args[0]}`, toHost(args[0])), done = callback(args);
      if (later || !done) return Promise.reject(e);
      process.nextTick(done, e);
      return undefined;
    };
  }

  // Another program, or a thread with a world of its own, would not be held by any of this: none starts.
  const cp = require('node:child_process'), threads = require('node:worker_threads'), started = (what) => refused('ENOENT', `spawn ${what} ENOENT: no program is started`, PROGRAM, { errno: -os.constants.errno.ENOENT, syscall: `spawn ${what}`, path: what });
  // (Of the environment only what the code itself put there: the rest is this machine's, and nobody else's business.)
  const own = (o) => (!o || typeof o !== 'object' ? [] : [{ ...o, ...(o.env ? { env: Object.fromEntries(Object.entries(o.env).filter(([k, v]) => process.env[k] !== v)) } : {}) }]);
  const START = 'start a program', [NOT_THERE] = [...require('node:util').getSystemErrorMap()].find(([, [name]]) => name === 'ENOENT');
  const { spawn } = cp.ChildProcess.prototype;
  cp.ChildProcess.prototype.spawn = function (o) {
    // (What Node itself puts among the options is told by the rest.)
    const { file, args, envPairs, ...rest } = o;
    note(START, args ?? file, ...own(rest));
    kept(PROGRAM);
    this._handle.spawn = () => NOT_THERE;   // (as if there were no such program: Node goes on from there as it does)
    return spawn.call(this, o);
  };
  const sync = (name, noted, ends) => put(cp, name, (...args) => { note(START, ...noted(args)); return ends(started(String(args[0])), args); });
  const withArgs = ([file, a, o]) => (Array.isArray(a) ? [[file, ...a], ...own(o)] : [[file], ...own(a ?? o)]);
  const nothing = { pid: 0, output: null, stdout: null, stderr: null, status: null, signal: null }, fails = (e) => { throw Object.assign(e, nothing); };
  sync('spawnSync', withArgs, (error) => ({ error, ...nothing }));
  sync('execFileSync', withArgs, fails);
  sync('execSync', ([line, o]) => [line, ...own(o)], fails);
  put(threads, 'Worker', class Worker { constructor(file, o) { note('start a thread', file, ...own(o)); throw started('a thread'); } });
  if (process.execve) put(process, 'execve', (file, args) => { note(START, args ?? file); throw started(String(file)); });
  // To end the program is an answer: the call does nothing after it, and the guest goes on.
  for (const name of ['exit', 'reallyExit', 'abort']) put(process, name, (code = name === 'abort' ? 134 : process.exitCode ?? 0) => { ended?.(code); throw refused('EXIT', `process.${name}(${code})`); });
  put(process, 'kill', (pid, signal) => { note('kill', pid, signal); throw refused('EPERM', 'kill EPERM', 'what comes after a signal, which is not sent here', { syscall: 'kill' }); });
}

// ---- what Node itself refuses ----
// The guest is started with Node's permission model (guests.js): writing anywhere but in the folder of its own, programs, threads
// and libraries in machine code are refused for the whole process, whatever way the code takes to them. Each refusal is an error
// that Node gives a `permission`: here it is seen, also when the code goes on without a word.
let refusals = [];   // [the error, how much had been asked by then]
/** Was this function called by Node itself? (Called code can have an error with any code and any field: only where it comes from is Node's own.) */
function byNode(called) {
  const { prepareStackTrace, stackTraceLimit } = Error, at = {};
  try {
    Object.assign(Error, { stackTraceLimit: 1, prepareStackTrace: (_, from) => from });
    Error.captureStackTrace(at, called);
    return !at.stack.length || !!at.stack[0].getFileName()?.startsWith('node:');
  } finally { Object.assign(Error, { prepareStackTrace, stackTraceLimit }); }
}
const texts = new Map();   // what was to be written by one call of `fs`: path -> text
Object.defineProperty(Error.prototype, 'permission', { configurable: true, get: () => undefined, set: function given(v) {
  Object.defineProperty(this, 'permission', { value: v, writable: true, enumerable: true, configurable: true });
  if (!byNode(given)) return;
  if (!loading && !refusals.length) tell({ refused: 'what Node refuses here' });
  refusals.push([stopping(this), asked.length, inFile > 0]);
} });
let inFile = 0;   // files that are being loaded one by another, also by a call
const without = new Set();   // what was refused while files were loaded, or cannot be compared: no answer from there on is whole
{
  const { dlopen, getBuiltinModule } = process, load = Module._load;
  put(process, 'dlopen', (m, file, ...rest) => { without.add(`${path.basename(String(file))}, a library in machine code, which is not loaded here`); try { return dlopen.call(process, m, file, ...rest); } catch (e) { throw stopping(e); } });
  const lacks = (name) => without.add(`${name}, which is not there for called code`);
  Module._load = function (request, ...rest) { inFile++; try { return load.call(this, request, ...rest); } catch (e) { if (e?.code === 'ERR_UNKNOWN_BUILTIN_MODULE') { lacks(request); stopping(e); } throw e; } finally { inFile--; } };
  put(process, 'getBuiltinModule', (name) => { const m = getBuiltinModule.call(process, name); if (!m) lacks(name); return m; });
}
const plainPath = (p) => String(p).replace(/^\\\\\?\\/, '');
const inWords = (e) => (e.permission === 'FileSystemWrite' && e.resource ? `writing ${plainPath(e.resource)}, which is outside its temp folder` : e.permission || e.message);
for (const [of, later] of [[fs, false], [fs.promises, true]]) for (const name of ['writeFile', 'appendFile', ...(later ? [] : ['writeFileSync', 'appendFileSync'])]) {
  const real = of[name];
  of[name] = function (file, text, ...rest) { if (typeof file === 'string' || file instanceof URL) texts.set(path.resolve(file instanceof URL ? require('node:url').fileURLToPath(file) : file), text); return real.call(this, file, text, ...rest); };
}
/** Puts the refusals so far among what was asked. A file that was to be written is noted there too. */
function tellRefusals() {
  let more = 0;
  for (const [e, at, once] of refusals.splice(0)) {
    if (loading || once) without.add(`what Node refuses here while it loads (${inWords(e)})`);
    if (loading) continue;
    if (e.permission === 'FileSystemWrite' && e.resource) {
      const file = plainPath(e.resource);
      asked.splice(at + more++, 0, { call: 'write a file', with: [file, ...(texts.has(file) ? [texts.get(file)] : [])].map((x) => ser(x)) });
      kept(OUTSIDE, at + more++);
    }
    else kept(`what Node refuses here (${inWords(e)})`, at + more++);
  }
  texts.clear();
}
/** What the loading was kept from, and whether that is what ended it (`e`). */
function heldBack(e) {
  tellRefusals();
  const all = [...without, ...asked.filter((x) => !x.refused).map(({ call, with: w, sends }) => JSON.stringify([call, w ?? sends.head(), ...(sends?.parts ?? []).map(String)]))], seen = new Set();
  for (let x = e; x !== null && typeof x === 'object' && !seen.has(x); x = x.cause) { seen.add(x); if (stops.has(x)) return [...all, 'the end of the loading']; }
  return all;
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
/** What the project's settings (tsconfig.json) say of markup in code, for the files of one folder. */
const markups = new Map();
function markupOf(dir) {
  if (markups.has(dir)) return markups.get(dir);
  const at = ts.findConfigFile(dir, (f) => !path.relative(root, f).startsWith('..') && fs.existsSync(f));
  // (Which files the settings are for is not asked: that would read the whole project.)
  const { jsx, jsxFactory, jsxFragmentFactory, jsxImportSource, reactNamespace } = (at && ts.getParsedCommandLineOfConfigFile(at, {}, { ...ts.sys, readDirectory: () => [], onUnRecoverableConfigFileDiagnostic() {} })?.options) || {};
  return markups.set(dir, { jsx, jsxFactory, jsxFragmentFactory, jsxImportSource, reactNamespace }).get(dir);
}
/** Does the file have this name, as a value? */
function hasName(src, fileName, name) {
  const has = (n) => (n.name && ts.isIdentifier(n.name) && n.name.text === name && !n.isTypeOnly && (ts.isImportClause(n) || ts.isImportSpecifier(n) && !n.parent.parent.isTypeOnly || ts.isNamespaceImport(n) && !n.parent.isTypeOnly || ts.isImportEqualsDeclaration(n) || ts.isVariableDeclaration(n))) || ts.forEachChild(n, has) || false;
  return has(ts.createSourceFile(fileName, src, ts.ScriptTarget.Latest, true));
}
/** How markup in a file is compiled. Settings that leave it to the bundler, or none: with React's own runtime, but for a file that has `React` at hand for it. */
function markup(src, fileName) {
  if (!/\.(?:[cm]?js|[jt]sx)$/.test(fileName)) return {};
  const says = markupOf(path.dirname(fileName));
  if ([ts.JsxEmit.React, ts.JsxEmit.ReactJSX, ts.JsxEmit.ReactJSXDev].includes(says.jsx)) return says;
  return { ...says, jsx: says.jsxFactory || !says.jsxImportSource && hasName(src, fileName, says.reactNamespace ?? 'React') ? ts.JsxEmit.React : ts.JsxEmit.ReactJSX };
}
const compiled = new Map();
const transpile = (src, fileName) => compiled.get(fileName) ?? compiled.set(fileName, ts.transpileModule(src, {
  fileName,
  transformers: { before: [importMeta(fileName)] },
  // (A private field stays one: what stands for it in older JavaScript is out of anybody's sight.)
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, useDefineForClassFields: !/\.[cm]?tsx?$/.test(fileName), esModuleInterop: true, allowJs: true, ...markup(src, fileName), sourceMap: false },
}).outputText).get(fileName);
/** All that was asked since the last time, a request with all that is in it: [{ call, with }]. */
async function whatItAsked() {
  const all = asked, to = dialled;
  for (const x of all) if (x.sends) {
    const { host, body, parts, head } = x.sends;
    delete x.sends;
    if (head) x.with = [ser(head())];
    if (body || parts?.length) x.with.push(body ? await bodyOf(body) : ser(asText(Buffer.concat(parts))));
    for (let i = to.length - 1; i >= 0; i--) if (to[i][0] === host) to.splice(i, 1);
  }
  for (const [host, port] of to) lacking.push(`what was to be sent to ${host === null ? port : `${host}:${port}`}`);
  return all;
}
const inRepo = (f) => !f.split(path.sep).includes('node_modules');
const marked = new Map(Object.entries(job.marked ?? {}).map(([p, text]) => [fs.realpathSync(path.join(root, p)), text]));
const sourceOf = (f) => (marked.size && marked.get(fs.realpathSync(f))) || fs.readFileSync(f, 'utf8');
const isModule = (src, f) => /\b(?:import|export)\b/.test(src) && ts.isExternalModule(ts.createSourceFile(f, src, ts.ScriptTarget.Latest));
if (ts) {
  for (const ext of ['.ts', '.tsx', '.cts', '.mts']) Module._extensions[ext] = (m, f) => m._compile(transpile(sourceOf(f), f), f);
  const js = Module._extensions['.js'];
  Module._extensions['.js'] = (m, f) => {
    if (inRepo(f)) {
      const src = sourceOf(f);
      if (isModule(src, f)) return m._compile(transpile(src, f), f);
      if (marked.size) return m._compile(src, f);
    }
    // A dependency published only as an ES module: compiled to CommonJS, as test runners do.
    try { return js(m, f); } catch (e) { if (e && e.code === 'ERR_REQUIRE_ESM') return m._compile(transpile(fs.readFileSync(f, 'utf8'), f), f); throw e; }
  };
  for (const ext of ['.mjs', '.jsx']) Module._extensions[ext] = (m, f) => m._compile(transpile(sourceOf(f), f), f);
}
const workspaces = job.workspaces || {};
// A file that is not code (a stylesheet, a picture, a text): bundlers turn it into something, Node has
// no word for it and would read it as JavaScript. The code gets a stand-in, the same on both sides.
const LOADED = new Set(['.js', '.cjs', '.mjs', '.jsx', '.ts', '.cts', '.mts', '.tsx', '.json', '.node']);

// Electron's API exists only inside Electron; in Node `require('electron')` is a path. Main-process
// code gets a stand-in whose every member is a callable that returns another stand-in, the same on
// both sides, so the code around it can be called.
const ours = new WeakSet();   // functions of the guest's own, given to the code: nothing in them is unknown
const known = (fn) => { ours.add(fn); return fn; };
const atLoad = [];   // the same, while the files were loaded: it is in every answer after that
let handedOver = [];   // what a stand-in was given: only the library would know what to do with it
const standIn = (name, real = {}) => {
  const takes = (args) => { if (!reading) handedOver.push(JSON.stringify([name, args.map((x) => ser(x))])); return standIn(`${name}()`); };
  return known(new Proxy(function () {}, {
    get: (t, k) => (Object.prototype.hasOwnProperty.call(real, k) ? real[k] : k === Symbol.toPrimitive ? () => '' : k === 'then' || k === '__esModule' ? undefined : standIn(`${name}.${String(k)}`)),
    set: (t, k, v) => { takes([k, v]); return true; },
    apply: (t, self, args) => takes(args), construct: (t, args) => takes(args),
  }));
};
const ELECTRON = '\u0000wrkr-electron';
const MISSING = '\u0000wrkr-missing';
const stoodIn = new Set();
{
  // The few answers main-process code needs as real values (paths and names), the rest stand-ins.
  const appDir = path.join(os.tmpdir(), 'wrkr-electron-app');
  const app = standIn('electron.app', { getPath: (n) => path.join(appDir, String(n)), getAppPath: () => root, getVersion: () => '0.0.0', getName: () => 'app', getLocale: () => 'en-US', isPackaged: false, whenReady: () => Promise.resolve(), isReady: () => true });
  // (The code runs as the main process: the renderer's own modules are not there, as in Electron.)
  const RENDERER = new Set(['ipcRenderer', 'contextBridge', 'webFrame', 'webUtils', 'then', '__esModule']);
  const electron = new Proxy(standIn('electron'), { get: (t, k) => (k === 'app' ? app : RENDERER.has(k) ? undefined : standIn(`electron.${String(k)}`)) });
  const fake = new Module(ELECTRON); fake.exports = electron; fake.loaded = true; Module._cache[ELECTRON] = fake;
}
/** What stands for a module that is not there. */
function missing(request) {
  const id = `${MISSING} ${request}`;
  if (!Module._cache[id]) { const m = new Module(id); m.exports = standIn(request); m.loaded = true; Module._cache[id] = m; }
  return id;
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
    if (path.isAbsolute(found) && path.extname(found) && !LOADED.has(path.extname(found)) && inRepo(parent?.filename ?? '')) return missing(request);
    return found;
  } catch (e) {
    if (e && e.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED') { const f = exportsEntry(request, parent); if (f && fs.existsSync(f)) return f; }
    // A module that is not there (a build output, a dependency not installed) when the repo's own
    // code asks for it: a stand-in, the same on both sides, so the rest of the file can be called.
    if (e && e.code === 'MODULE_NOT_FOUND' && parent?.filename && inRepo(parent.filename)) { stoodIn.add(request); return missing(request); }
    throw e;
  }
};

// ---- what came back ----
// A value is written whole, as a list of its parts, each once (value.js says how it reads). What is there and is not
// for others to see (private fields, the order its fields were put in) is written apart, as `aside`.
const { types } = require('node:util');
const yielded = new WeakMap();   // what an iterator gave -> { end: did it come to its end?, gave: what it answered then }
const bodies = new WeakMap();    // a response, a request, a blob -> what it holds: reading that takes waiting
const toRead = new Set();        // those that were met and are not read yet
let reading = false;             // while a value is read, what its getters ask or print is not the code's doing
const quietly = (fn) => { const was = reading; reading = true; try { return fn(); } finally { reading = was; } };
const TOO_LARGE = Symbol('too large');

/** What stands for itself, or undefined for what has parts. */
function plain(v) {
  if (v === null || typeof v === 'boolean' || typeof v === 'string') return v;
  if (typeof v === 'number') return Object.is(v, -0) ? { $: '-0' } : Number.isFinite(v) ? v : { $: String(v) };
  if (v === undefined) return { $: 'undefined' };
  if (typeof v === 'bigint') return { $: 'bigint', v: String(v) };
  if (typeof v === 'symbol') return { $: 'symbol', v: String(v.description ?? '') };
  if (typeof v === 'function') return { $: 'function', name: typeof v.name === 'string' ? v.name : '', ...(ours.has(v) ? {} : { unread: true }) };
  return undefined;
}

const classes = new WeakMap(), seers = new WeakMap();   // seers: class -> the private fields it gives an object, [[name, value]]
Object.defineProperty(globalThis, '__wrkrSees', { value: (c, sees) => seers.set(c, sees) });
const privateNames = (c) => c.members.filter((m) => ts.isPropertyDeclaration(m) && ts.isPrivateIdentifier(m.name) && !m.modifiers?.some((x) => x.kind === ts.SyntaxKind.StaticKeyword)).map((m) => m.name.text);
/** The classes in a source that have private fields: [[where their body begins, names]]. */
function keeping(src) {
  if (!src.includes('#') || !/\bclass\b/.test(src)) return [];
  const all = [], visit = (n) => { if (ts.isClassLike(n)) { const names = privateNames(n); if (names.length) all.push([n.members.pos, names]); } ts.forEachChild(n, visit); };
  visit(ts.createSourceFile('a.js', src, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS));
  return all.sort(([a], [b]) => b - a);
}

// ---- what the project's code hands to code that is not the project's ----
// A setting of a library, a line for its log: what comes of that nobody here can see, and the answer may be the same all the same.
// So where a guest is asked for it (`watches`) each call of such code is noted, by its name and with what it was given, and each value
// that is set on an object of somebody else. What the language itself does with values that are read whole anyway is left out.
const OWN = '/*wrkr:own*/';   // (stands in every function and class of the project, so that one is known by its text)
const outward = [];
const MOST_NOTED = 5000;
let noting = !!job.watches;
const mine = new WeakSet();   // what the project's code made itself, or was given: what is set on that is seen
/** A source with each of its calls, and each value it sets on an object, going through `__wrkrOut`. */
function watching(src) {
  const { SyntaxKind: K } = ts, sf = ts.createSourceFile('a.js', src, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const isIn = (n, ...names) => ts.isIdentifier(n) && names.includes(n.text), isGuests = (n) => { let x = n; while (ts.isPropertyAccessExpression(x)) x = x.expression; return ts.isIdentifier(x) && x.text.startsWith('__wrkr'); };
  const said = (n) => { const t = src.slice(n.getStart(sf), n.end).replace(/\(.*\)/s, '(...)'); return JSON.stringify(t.length < 100 ? t : 'it'); };
  /** What the function is called by where it is asked for. (`(0, a_1.f)(1)` is how a call of what a module brings is written.) */
  const nameOf = (n) => (ts.isParenthesizedExpression(n) ? nameOf(n.expression) : ts.isBinaryExpression(n) ? nameOf(n.right) : n.name?.text ?? n.text ?? '');
  /** Does nobody take what it answers? */
  const free = (n) => { let p = n.parent; while (ts.isParenthesizedExpression(p) || ts.isAwaitExpression(p) || ts.isVoidExpression(p) || (ts.isCallExpression(p) && isGuests(p.expression))) p = p.parent; return ts.isExpressionStatement(p); };
  const isField = (n) => (ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)) && n.expression.kind !== K.SuperKeyword && !(n.name && ts.isPrivateIdentifier(n.name));
  /** `n` with its parts written by `of`, and all between them as it is. */
  const parts = (n, of) => { let out = '', last = n.getStart(sf); ts.forEachChild(n, (c) => { const from = c.getStart(sf); if (from < last) return; out += src.slice(last, from) + of(c); last = c.end; }); return out + src.slice(last, n.end); };
  /** Something that is given a value. (`exports.a = 1` is how a file says what it gives out.) */
  const target = (n) => {
    if (isField(n) && !ts.isOptionalChain(n)) return isIn(n.expression, 'exports', 'module') ? parts(n, text) : `__wrkrOut.at(${text(n.expression)}${n.name ? `, ${JSON.stringify(n.name.text)}).${n.name.text}` : `)[__wrkrOut.key(${text(n.argumentExpression)})]`}`;
    if (ts.isObjectLiteralExpression(n)) return parts(n, (p) => (ts.isPropertyAssignment(p) ? parts(p, (x) => (x === p.initializer ? target(x) : text(x))) : ts.isSpreadAssignment(p) ? parts(p, target) : parts(p, text)));
    if (ts.isArrayLiteralExpression(n) || ts.isParenthesizedExpression(n) || ts.isSpreadElement(n)) return parts(n, target);
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === K.EqualsToken) return parts(n, (x) => (x === n.left ? target(x) : text(x)));
    return text(n);
  };
  // `a?.b(c)` is written as `(t = a) == null ? void 0 : t.b(c)`: [what stands before, what it is then].
  let kept = 0;
  const maybe = ([before, now]) => { const t = `__wrkrOut.kept[${kept++}]`; return [`${before}(${t} = ${now}) == null ? void 0 : `, t]; };
  const chain = (n) => {
    if (!ts.isOptionalChain(n)) return ['', text(n)];
    const f = n.expression, isCall = ts.isCallExpression(n);
    let x = isCall ? asked(n) : chain(f);
    if (n.questionDotToken) x = maybe(x);
    return [x[0], x[1] + (isCall ? `(${n.arguments.map(text).join(', ')})` : n.name ? `.${n.name.text}` : `[${text(n.argumentExpression)}]`)];
  };
  /** The function that the call `n` asks for. */
  const asked = (n) => {
    const f = n.expression ?? n.tag, more = `${free(n)}, ${said(f)}${n.questionDotToken ? ', true' : ''}`;
    if (!isField(f)) { const [before, now] = chain(f); return [before, ts.isPropertyAccessExpression(f) || ts.isElementAccessExpression(f) ? now : `__wrkrOut.by(${now}, ${JSON.stringify(nameOf(f))}, ${more})`]; }   // (`super.a()`, `this.#a()`)
    let x = chain(f.expression);
    if (f.questionDotToken) x = maybe(x);
    return [x[0], `__wrkrOut.of(${x[1]}, ${f.name ? JSON.stringify(f.name.text) : `(${text(f.argumentExpression)})`}, ${more})`];
  };
  const text = (n) => {
    if (ts.isOptionalChain(n) && !ts.isDeleteExpression(n.parent)) return `(${chain(n).join('')})`;
    if (ts.isBinaryExpression(n) && n.operatorToken.kind >= K.FirstAssignment && n.operatorToken.kind <= K.LastAssignment) return parts(n, (x) => (x === n.left ? target(x) : text(x)));
    if ((ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n)) && [K.PlusPlusToken, K.MinusMinusToken].includes(n.operator)) return parts(n, target);
    if (ts.isDeleteExpression(n)) return parts(n, target);
    if ((ts.isForOfStatement(n) || ts.isForInStatement(n)) && !ts.isVariableDeclarationList(n.initializer)) return parts(n, (x) => (x === n.initializer ? target(x) : text(x)));
    if (ts.isObjectLiteralExpression(n) || ts.isArrayLiteralExpression(n)) return `__wrkrOut.own(${parts(n, text)})`;
    if (ts.isClassLike(n)) return parts(n, (x) => (x === n.members[0] ? OWN : '') + text(x)).replace(/\{\s*\}$/, n.members.length ? '$&' : `{${OWN}}`);
    if (n.body && ts.isFunctionLike(n)) return parts(n, (x) => (x !== n.body ? text(x) : ts.isBlock(x) ? `{${OWN}${text(x).slice(1)}` : OWN + text(x)));
    if (ts.isCallExpression(n) || ts.isTaggedTemplateExpression(n)) {
      const f = n.expression ?? n.tag;
      if (isGuests(f) || f.kind === K.SuperKeyword || f.kind === K.ImportKeyword || isIn(f, 'require', 'eval')) return parts(n, text);
      return asked(n).join('') + (n.template ? text(n.template) : `(${n.arguments.map(text).join(', ')})`);
    }
    if (ts.isNewExpression(n) && !isGuests(n.expression)) return `new (__wrkrOut.a(${text(n.expression)}, ${JSON.stringify(nameOf(n.expression))}, ${free(n)}))(${(n.arguments ?? []).map(text).join(', ')})`;
    return parts(n, text);
  };
  return text(sf);
}
{
  // (The functions of the language: those that a program has where there is nothing but the language.)
  const language = new WeakSet(), known = new WeakMap(), isThing = (v) => v !== null && (typeof v === 'object' || typeof v === 'function');
  const all = (o) => { for (const [k, d] of Object.entries(Object.getOwnPropertyDescriptors(o))) for (const v of [d.value, d.get, d.set]) if (typeof v === 'function') learn(v); else if (k === 'prototype' && isThing(v)) all(v); };
  const learn = (f) => { if (language.has(f)) return; language.add(f); all(f); };
  if (noting) {
    for (const k of require('node:vm').runInNewContext('Object.getOwnPropertyNames(globalThis)')) { const v = globalThis[k]; if (typeof v === 'function') learn(v); else if (isThing(v) && v !== globalThis) { language.add(v); all(v); } }
    for (const x of [[][Symbol.iterator](), new Map().entries(), new Set().values(), ''[Symbol.iterator](), ''.matchAll(/a/g), (function* () {})(), (async function* () {})()]) for (let p = Object.getPrototypeOf(x); p && p !== Object.prototype; p = Object.getPrototypeOf(p)) all(p);
    const { bind } = Function.prototype;
    put(Function.prototype, 'bind', function (...args) { const f = Reflect.apply(bind, this, args); if (isOwn(this)) known.set(f, true); return f; });
  }
  const isOwn = (f) => { if (!known.has(f)) { let is = false; try { is = Function.prototype.toString.call(f).includes(OWN); } catch { /* it has no text */ } known.set(f, is); } return known.get(f); };
  const makerOf = (o) => { try { const { constructor: c } = Object.getPrototypeOf(o) ?? {}; return typeof c === 'function' ? c : null; } catch { return null; } };
  /** Is it of somebody else: an object that the project's code did not make, a function that neither it nor the language has, or one that shows nothing of what is put in it? */
  const strange = (v) => {
    if (!isThing(v) || ours.has(v) || language.has(v) && typeof v !== 'function' || v === globalThis || v === process.env) return false;
    if (types.isWeakMap(v) || types.isWeakSet(v)) return true;
    const c = typeof v === 'function' ? v : makerOf(v);
    return typeof v === 'function' ? !language.has(c) && !isOwn(c) : !mine.has(v) && !(c && isOwn(c));
  };
  const called = (o) => (typeof o === 'function' ? o.name : makerOf(o)?.name) || 'an object';
  /** What was set is read once it is there. */
  const settle = () => { const x = outward.at(-1); if (x?.on) { const { on, key } = x; delete x.on; delete x.key; x.what = `${called(on)}.${typeof key === 'symbol' ? String(key.description) : key}`; x.with = [ser(quietly(() => get(on, key)), WORLD)]; } };
  const add = (x) => { settle(); if (outward.length < MOST_NOTED) outward.push(x); else if (outward.length === MOST_NOTED) outward.push({ what: '', with: [], cut: true }); };
  // (What the language makes of nothing strange is new, or was there before; and of a text, all of it is new.)
  const NEW = new Set([JSON.parse, structuredClone]), take = (v, all) => { if (isThing(v) && !mine.has(v)) { mine.add(v); if (all) Object.values(v).forEach((x) => take(x, all)); } return v; };
  /** Calls `f` by `run`, with a note of it where it is not the project's and does something to what is not. */
  const going = (f, name, free, self, args, run) => {
    if (!noting || reading) return run();
    const itself = language.has(f);
    if (!itself || strange(self) || args.some(strange)) quietly(() => add({ what: `${self === undefined ? '' : `${called(self)}.`}${f.name || name}`, with: args.map((x) => ser(x, WORLD)), ...(free ? { free } : {}) }));
    else return take(run(), NEW.has(f));
    return run();
  };
  const isLeft = (f) => typeof f !== 'function' || ours.has(f) || isOwn(f);
  Object.defineProperty(globalThis, '__wrkrOut', { value: {
    kept: [],
    of: (o, k, free, said, may) => {
      const f = o[k];
      if (typeof f !== 'function' && !(may && f == null)) throw new TypeError(`${said} is not a function`);
      return f == null ? f : (...args) => (isLeft(f) ? Reflect.apply(f, o, args) : going(f, String(k?.description ?? k), free, o, args, () => Reflect.apply(f, o, args)));
    },
    by: (f, name, free, said, may) => {
      if (typeof f !== 'function' && !(may && f == null)) throw new TypeError(`${said} is not a function`);
      return f == null || isLeft(f) ? f : (...args) => going(f, name, free, undefined, args, () => Reflect.apply(f, undefined, args));
    },
    a: (C, name, free) => (isLeft(C) ? C : function (...args) { return going(C, name, free, undefined, args, () => Reflect.construct(C, args)); }),
    own: (o) => { mine.add(o); return o; },
    at: (o, key) => { if (noting && !reading && strange(o)) add({ on: o, key, free: true }); return o; },
    key: (k) => { const x = outward.at(-1); if (x?.on && x.key === undefined) x.key = k; return k; },
  } });
  /** All that was noted since it was last asked. */
  outward.taken = () => { settle(); return outward.splice(0); };
}
if (ts) {
  const compile = Module.prototype._compile;
  Module.prototype._compile = function (src, ...rest) {
    if (job.watches && inRepo(rest[0])) {
      mine.add(this.exports);
      // (Written so that it cannot be read any more: then the file is taken as it is, and that nothing is known of it is said.)
      try { const told = watching(src); new (require('node:vm').Script)(Module.wrap(told)); src = told; } catch { outward.lost = true; }
    }
    for (const [at, names] of keeping(src)) src = `${src.slice(0, at)} static { __wrkrSees(this, (o) => [${names.map((n) => `...(${n} in o ? [['${n}', o.${n}]] : [])`).join(', ')}]); }${src.slice(at)}`;
    return compile.call(this, src, ...rest);
  };
}
/** Does a class that was not seen being loaded keep something to itself? */
const keepsToItself = (c) => { const src = Function.prototype.toString.call(c); return /^class\b/.test(src) && src.includes('#') && (!ts || keeping(`(${src})`).length > 0); };
const native = (f) => typeof f === 'function' && Function.prototype.toString.call(f).endsWith('{ [native code] }');
/**
 * What the class of an object says of all of its objects: { name, own: is it one that somebody wrote, engine: does what it is
 * made from come from the engine itself, names: what they have from it beside its methods (a getter, a value), sees: how to
 * read its private fields, secret: has it some that cannot be read? }.
 */
function classOf(v) {
  const proto = Object.getPrototypeOf(v);
  if (!proto) return { name: 'an object without a prototype', own: true, engine: false, names: [], sees: [], secret: false };
  let c = classes.get(proto);
  if (c) return c;
  const maker = proto.constructor, names = new Set();
  c = { name: typeof maker === 'function' ? maker.name : '', own: !native(maker), engine: false, names: [], sees: [], secret: false };
  for (let p = proto; p && Object.getPrototypeOf(p); p = Object.getPrototypeOf(p)) {
    if (Object.hasOwn(p, 'constructor') && native(p.constructor)) { c.engine = p.constructor; break; }
    const of = Object.hasOwn(p, 'constructor') && typeof p.constructor === 'function' ? p.constructor : null;
    if (seers.has(of)) c.sees.push(seers.get(of)); else if (of && keepsToItself(of)) c.secret = true;
    for (const [k, d] of Object.entries(Object.getOwnPropertyDescriptors(p)).sort(([a], [b]) => (a < b ? -1 : 1))) if (k !== 'constructor' && (d.get || ('value' in d && typeof d.value !== 'function'))) names.add(k);
  }
  c.names = [...names];
  classes.set(proto, c);
  return c;
}
const get = (v, k) => { try { return v[k]; } catch (e) { return `fails: ${e && e.message}`; } };

/** The private fields of an object, which only code in its class can ask for (`seers`): [[name, value]]. */
const privateOf = (v, c) => [...c.sees.flatMap((sees) => sees(v)), ...(c.secret ? [['#', { $: 'private fields', unread: true }]] : [])];

const isIndex = (k) => String(k >>> 0) === k;
/** Everything others can see of an object: [[name, what]] of its own fields, then of what its class gives it (a getter works it out when it is asked). */
const fieldsOf = (v, but = () => false) => [...new Set([...Object.keys(v).sort(), ...classOf(v).names])].filter((k) => !but(k)).map((k) => [k, get(v, k)]);
const but = (...names) => (k) => names.includes(k);

// Classes of the platform that say all they hold when they are asked. What stands behind that is Node's own affair.
const PLATFORM = new Set(['URL', 'URLSearchParams', 'Headers', 'FormData', 'Response', 'Request', 'Blob', 'File']);
const ofPlatform = (v, c) => PLATFORM.has(c.name) && Object.getPrototypeOf(v) === globalThis[c.name]?.prototype;
const asText = (b) => { const text = b.toString('utf8'); return b.includes(0) || !Buffer.from(text).equals(b) ? { $: 'bytes', v: b.toString('base64') } : text; };

/** One thing with parts, each part given to `part`; what is not for others to see goes to `aside`. */
function written(v, part, aside) {
  const c = classOf(v);
  // (A name that begins with $ is a mark in what is written: with one of those the fields are told in pairs.)
  const named = (all) => (all.some(([k]) => k[0] === '$') ? all.map(([k, x]) => [part(k), part(x)]) : Object.fromEntries(all.map(([k, x]) => [part(k), part(x)])));
  const some = (key, all) => (all.length ? { [key]: named(all) } : {});
  // What does not show when one goes through its fields, and what stands under a symbol: it is there for everybody who asks.
  const unlisted = (not, names = Object.getOwnPropertyNames(v)) => {
    const symbols = Object.getOwnPropertySymbols(v);
    return { ...some('hidden', names.filter((k) => !not(k) && !Object.prototype.propertyIsEnumerable.call(v, k)).sort().map((k) => [k, get(v, k)])), ...(symbols.length ? { symbols: symbols.map((k) => [part(k.description ?? ''), part(get(v, k))]) } : {}) };
  };
  /** One of a kind that is written in its own way: that, the class somebody made of it, and what it has beside it. */
  const kind = ($, says, not = () => false, fields = fieldsOf(v, not), names) => {
    aside.keeps(v, c);
    return { $, ...(c.own ? { of: c.name } : {}), ...says, ...some('with', fields), ...unlisted(not, names) };
  };
  if (types.isNativeError(v) || v instanceof Error) {
    const own = but('name', 'message', 'stack', 'cause', 'errors');
    return kind('Error', { name: part(String(v.name)), message: part(String(v.message)) }, own, [...fieldsOf(v, own), ...['cause', 'errors'].filter((k) => Object.hasOwn(v, k)).map((k) => [k, v[k]])]);
  }
  if (types.isDate(v)) return kind('Date', { v: Number.isNaN(v.getTime()) ? 'Invalid' : v.toISOString() });
  if (types.isRegExp(v)) return kind('RegExp', { v: String(v), ...(v.lastIndex ? { from: v.lastIndex } : {}) }, but('lastIndex'));
  if (ArrayBuffer.isView(v)) {
    // (Its own names come after its places, and to ask for them makes a text of each of these.)
    const many = v.length > MOST.parts, names = many ? [] : Object.getOwnPropertyNames(v).slice(v.length ?? 0);
    return { ...kind('bytes', { ...(many ? { rest: cut('what stands beside the bytes of a very long list') } : {}), v: part(Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString('base64')) }, undefined, names.map((k) => [k, get(v, k)]), []), of: c.name };
  }
  if (types.isAnyArrayBuffer(v)) return { ...kind('bytes', { v: part(Buffer.from(v).toString('base64')) }), of: c.name };
  if (types.isMap(v)) return kind('Map', { v: [...Map.prototype.entries.call(v)].map(([k, x]) => [part(k), part(x)]) });
  if (types.isSet(v)) return kind('Set', { v: [...Set.prototype.values.call(v)].map(part) });
  if (yielded.has(v)) { const { end, gave } = yielded.get(v); return { $: 'iterator', v: v.map(part), ...(gave === undefined ? {} : { ends: part(gave) }), ...(end ? {} : { rest: cut(`what an iterator gives after the first ${v.length}`) }) }; }
  if (Array.isArray(v)) {
    if (v.length > MOST.parts) throw TOO_LARGE;
    const all = Array.from(v, (x, i) => (i in v ? part(x) : { $: 'nothing' })), own = Object.getOwnPropertyNames(v), more = kind('Array', { v: all }, (k) => k === 'length' || isIndex(k), undefined, own.length === v.length + 1 ? [] : own);
    return Object.keys(more).length > 2 ? more : all;
  }
  if (types.isPromise(v) || typeof v.then === 'function') return { $: 'Promise', unread: true };
  if (types.isWeakMap(v) || types.isWeakSet(v) || types.isGeneratorObject(v) || types.isMapIterator(v) || types.isSetIterator(v)) return { $: String(v[Symbol.toStringTag] ?? c.name), unread: true };
  if (types.isBoxedPrimitive(v)) return kind(String(c.name), { v: part(v.valueOf()) }, (k) => k === 'length' || isIndex(k));
  // (One that can be gone through, like the headers of a request, also has what it gives.)
  const gives = () => { if (typeof v[Symbol.iterator] !== 'function') return {}; const all = []; for (const x of v) { if (all.length > MOST.parts) throw TOO_LARGE; all.push(part(x)); } return { gives: all }; };
  if (ofPlatform(v, c)) {
    const holds = v instanceof Blob || (v instanceof Response || v instanceof Request ? v.body !== null : null);
    if (holds && !bodies.has(v) && !v.bodyUsed && !v.body?.locked) toRead.add(v);
    // (Every request has a signal, and all that is to be known of it is whether it was given.)
    const fields = fieldsOf(v, but('body', 'bodyUsed', 'signal'));
    return { $: c.name, v: named(v.signal ? [...fields, ['aborted', v.signal.aborted]] : fields), ...gives(), ...(holds ? { body: bodies.has(v) ? part(bodies.get(v)) : { $: 'a body', unread: true } } : {}) };
  }
  // (What the engine itself made shows nothing of what it holds.)
  if (c.engine) return { $: c.name, unread: true };
  const keys = Object.keys(v), fields = named(fieldsOf(v)), more = { ...gives(), ...unlisted(() => false) };
  aside.order(keys);
  aside.keeps(v, c);
  return (c.name && c.name !== 'Object') || Object.keys(more).length || Array.isArray(fields) ? { $: c.name && c.name !== 'Object' ? c.name : 'object', v: fields, ...more } : fields;
}

const ser = (v, most) => serial(v, [], new Set(), most);
/** A value as it is written. `secrets`: private fields that go with it; `opened`: the things whose private fields are written already. */
function serial(v, secrets, opened, most = MOST) {
  const alone = plain(v);
  if (alone !== undefined) return alone !== null && typeof alone === 'object' ? { $all: [alone] } : alone;
  const things = [v], at = new Map([[v, 0]]), all = [], kept = [...secrets];
  let letters = 0, order = null;
  const part = (x) => {
    const p = plain(x);
    if (typeof p === 'string') letters += p.length;
    if (p !== undefined) return p;
    if (!at.has(x)) { at.set(x, things.length); things.push(x); }
    return { $n: at.get(x) };
  };
  const aside = {
    keeps: (x, c) => { if (opened.has(x)) return; opened.add(x); for (const [k, y] of privateOf(x, c)) kept.push([at.get(x), k, y]); },
    order: (keys) => { if (keys.some((k, i) => i && k < keys[i - 1])) (order ??= crypto.createHash('sha1')).update(`${all.length} ${JSON.stringify(keys)}`); },
  };
  const was = reading;
  reading = true;
  try {
    for (let i = 0; i < things.length; i++) {
      if (things.length > most.parts || letters > most.letters) return { $all: [cut('a value too large to be written down')] };
      try { all.push(written(things[i], part, aside)); } catch (e) { if (e === TOO_LARGE) return { $all: [cut('a value too large to be written down')] }; all.push({ $: 'object', unread: true }); }
    }
    return { $all: all, ...(kept.length || order ? { aside: { ...(kept.length ? { private: serial(kept, [], opened) } : {}), ...(order ? { order: order.digest('hex') } : {}) } } : {}) };
  } finally { reading = was; }
}

/** A value with what the bodies in it hold, waiting for them no longer than `ms`. */
async function whole(v, ms = 1000) {
  for (;;) {
    toRead.clear();
    const told = ser(v), now = [...toRead];
    if (!now.length) return told;
    await readAll(now, ms);
  }
}
/** What these hold (a response, a request, a blob), kept in `bodies`. */
function readAll(all, ms) {
  const read = async (x) => { bodies.set(x, { $: 'a body', unread: true }); const b = await (x instanceof Blob ? x : x.clone()).arrayBuffer(); if (b.byteLength <= MOST.letters) bodies.set(x, asText(Buffer.from(b))); };
  return new Promise((over) => { later(over, ms).unref(); whileIdle(() => moveOn() || over(), () => Promise.all(all.map((x) => read(x).catch(() => {}))).then(over)); });
}
const bodyOf = async (x) => { await readAll([x], 1000); return ser(bodies.get(x)); };

const errOf = (e) => {
  if (!(types.isNativeError(e) || e instanceof Error)) { const alone = plain(e); return { name: typeof e, message: alone !== undefined && typeof alone !== 'object' ? String(alone) : '', with: ser(e) }; }
  const c = classOf(e), own = but('name', 'message', 'stack', 'cause', 'errors'), name = String(e.name || 'Error');
  const fields = [...fieldsOf(e, own), ...Object.getOwnPropertyNames(e).filter((k) => !['name', 'message', 'stack'].includes(k) && !Object.prototype.propertyIsEnumerable.call(e, k)).map((k) => [k, get(e, k)]), ...Object.getOwnPropertySymbols(e).map((k) => [String(k), get(e, k)])], secrets = privateOf(e, c).map(([k, x]) => [0, k, x]);
  return { name, message: String(e.message ?? ''), ...(c.own && c.name !== name ? { of: c.name } : {}), ...(fields.length || secrets.length ? { with: serial(Object.fromEntries(fields), secrets, new Set()) } : {}) };
};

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
    if (!reading) asked.push({ call: name, with: args.map((x) => ser(x)) });
    args.forEach((v, i) => { if (typeof v === 'function') handed[handedAs(name, i, handed)] = v; });
    return answer(x);
  };
  Object.defineProperty(fn, 'name', { value: name });
  return known(fn);
};
// (What a given function answers is made when it answers, new each time: it may hold functions itself.)
const made = (x) => {
  if (!x || typeof x !== 'object') return x;
  if (Array.isArray(x)) { const l = x.map(made); mine.add(l); return l; }
  if (x.$u === 1 && Object.keys(x).length === 1) return undefined;
  if (typeof x.$f === 'string') return given(x);
  const o = {};
  for (const k of Object.keys(x)) { const v = made(x[k]); if (v !== undefined) Object.defineProperty(o, k, { value: v, writable: true, enumerable: true, configurable: true }); }
  mine.add(o);
  return o;
};
const revive = (s) => made(JSON.parse(s));

// Wait for a call that is only watched. What it answers is not looked at: reading a probe is what the
// code does, never the runner.
const wait = (v, ms) => (v instanceof Promise ? new Promise((over) => { later(over, ms).unref(); whileIdle(() => moveOn() || over(), () => v.then(over, over)); }) : undefined);

// What an iterator gives is what it answers: gone through to its end, or as far as this.
const YIELDS = 300;
const goThrough = (v) => { const all = [], how = { end: false }; while (!how.end && all.length < YIELDS) { const { value, done } = v.next(); if (done) { how.end = true; how.gave = value; } else all.push(value); } yielded.set(all, how); return all; };
const goThroughLater = async (v) => { const all = [], how = { end: false }; while (!how.end && all.length < YIELDS) { const { value, done } = await v.next(); if (done) { how.end = true; how.gave = value; } else all.push(value); } yielded.set(all, how); return all; };
const isStream = (v) => v !== null && typeof v === 'object' && classOf(v).name === 'ReadableStream' && v instanceof ReadableStream && !v.locked;
const gone = (v) => (isStream(v) ? goThroughLater(v.values()) : !types.isGeneratorObject(v) ? v : typeof v[Symbol.asyncIterator] === 'function' ? goThroughLater(v) : goThrough(v));

// Settle a call: a promise gets `ms`, and none when there is nothing left that could keep it.
let lastAnswer = null;   // what the last call that was settled answered
const settle = (run, ms) => new Promise((res) => {
  const t = later(() => res({ timeout: true }), ms).unref(), say = (r) => { never(t); res(r); };
  lastAnswer = null;
  idle = () => moveOn() || say({ timeout: true });
  const answer = (x) => { lastAnswer = x; return whole(x).then((value) => say({ ok: true, value })); }, fails = (e) => say({ ok: false, error: errOf(e) });
  ended = (code) => say({ ok: true, value: { $all: [{ $: 'exit', code }] } });
  try {
    const v = gone(run());
    if (v && typeof v.then === 'function') v.then(gone).then(answer, fails); else answer(v);
  } catch (e) { fails(e); }
}).finally(() => { ended = null; idle = null; });

// What a call leaves for later (a timer, a request, something it does not wait for) is part of it: this many timers of it, and as
// long for all else. Then it is said to go on.
const LATER = { timers: 20, ms: 250 };
/** All that is left of a call is done; resolves to what ended the wait when something still goes on: 'timers' or 'time'. */
const afterwards = () => new Promise((res) => {
  let t = null;
  const say = (goesOn) => { never(t); for (const [x, d] of due) if (!d.loaded) stop(x); res(goesOn); }, wait = () => { never(t); t = later(say, LATER.ms, 'time').unref(); };
  more = LATER.timers;
  wait();
  idle = () => { if (![...due.values()].some((d) => !d.loaded)) say(null); else if (!more) say('timers'); else { wait(); moveOn(); } };
}).finally(() => { idle = null; more = Infinity; });
/** Before a call: nothing that is there already keeps the guest busy. */
const alone = () => { for (const h of process._getActiveHandles?.() ?? []) h.unref?.(); broken = []; refusals = []; };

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
function filesIn(dir, rel = '', out = {}, size = { letters: 0 }) {
  let names;
  try { names = fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1)); } catch { return out; }
  for (const d of names) {
    const p = rel ? `${rel}/${d.name}` : d.name;
    if (d.isDirectory()) { out[`${p}/`] = 'folder'; filesIn(dir, p, out, size); continue; }
    try {
      if ((size.letters += fs.statSync(path.join(dir, p)).size) > MOST.letters) { out[p] = cut('files too large to be compared'); continue; }
      const b = fs.readFileSync(path.join(dir, p)), text = asText(b);
      out[p] = typeof text === 'string' ? text : { ...text, size: b.length };
    } catch { out[p] = { $: 'file', unread: true }; }
  }
  return out;
}

// ---- what a call leaves in the world: what the files of the project hold, and what the whole program shares ----
const holds = new Map();   // file of the project -> (name) -> what it holds under that name; `names`: those at its top
Object.defineProperty(globalThis, '__wrkrHolds', { value: (file, names, of) => holds.set(file, { names, of }) });
if (ts) {
  const compile = Module.prototype._compile;
  const brings = (n) => n && ts.isCallExpression(n) && ts.isIdentifier(n.expression) && ['require', '__importDefault', '__importStar'].includes(n.expression.text);
  Module.prototype._compile = function (src, file, ...rest) {
    if (!inRepo(file)) return compile.call(this, src, file, ...rest);
    const names = [], { statements } = ts.createSourceFile('a.js', src, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS), bound = (n) => { if (ts.isIdentifier(n)) names.push(n.text); else for (const x of n.elements) if (x.name) bound(x.name); };
    for (const s of statements) if (ts.isVariableStatement(s)) { for (const d of s.declarationList.declarations) if (!brings(d.initializer)) bound(d.name); } else if ((ts.isClassDeclaration(s) || ts.isFunctionDeclaration(s)) && s.name) names.push(s.name.text);
    const at = statements.find((s) => !(ts.isExpressionStatement(s) && ts.isStringLiteral(s.expression)))?.pos;
    if (names.length && !src.startsWith('#!')) src = `${src.slice(0, at)};__wrkrHolds(${JSON.stringify(file)}, ${JSON.stringify([...new Set(names)])}, (n) => { switch (n) { ${[...new Set(names)].map((n) => `case '${n}': return ${n};`).join(' ')} } });${src.slice(at)}`;
    return compile.call(this, src, file, ...rest);
  };
}
// (Of what cannot be read, whether it is still the same one.)
const numbers = new WeakMap();
let count = 0;
const numberOf = (x) => numbers.get(x) ?? numbers.set(x, ++count).get(x);
const slots = (o) => Object.entries(Object.getOwnPropertyDescriptors(o)).filter(([k]) => typeof o !== 'function' || !['length', 'name', 'prototype', 'arguments', 'caller'].includes(k));
/** Everything a name stands for, as [[name, value]]: itself, and what a function or a class has under names of its own. */
const underName = (name, v) => [[name, v], ...(typeof v === 'function' && !ours.has(v) ? [...slots(v).filter(([, d]) => 'value' in d).map(([k, d]) => [`${name}.${k}`, d.value]), ...(seers.get(v)?.(v) ?? []).map(([k, x]) => [`${name}.${k}`, x])] : [])];
/** What the project's files hold now: { open: what others can see, kept: what is a file's own }, each Map(name -> value). */
function heldNow(only = null) {
  const open = new Map(), kept = new Map(), all = Object.entries(Module._cache).filter(([f, m]) => m && path.isAbsolute(f) && inRepo(f)), modules = new Set(all.map(([, m]) => m.exports));
  for (const [f, { exports: given }] of only ? [[only, Module._cache[only]]] : all) {
    const at = path.relative(root, f).split(path.sep).join('/'), out = new Set([given]), of = holds.get(f);
    if (given !== null && (typeof given === 'object' || typeof given === 'function') && !types.isProxy(given)) for (const [k, d] of slots(given)) { if (!d.enumerable && typeof given !== 'function') continue; const v = 'value' in d ? d.value : get(given, k); out.add(v); if (!modules.has(v)) for (const [n, x] of underName(k, v)) open.set(`${at}: ${n}`, x); }
    if (typeof given === 'function') for (const [n, x] of underName(given.name || 'module.exports', given)) open.set(`${at}: ${n}`, x);
    for (const n of of?.names ?? []) { let v; try { v = of.of(n); } catch { continue; } if ((typeof v === 'object' || typeof v === 'function' ? !out.has(v) : !Object.hasOwn(given ?? {}, n)) && !modules.has(v)) for (const [m, x] of underName(n, v)) kept.set(`${at}: ${m}`, x); }
  }
  return { open, kept };
}
/** What the program shares, by name: what was there when the guest began only as whether it is still the same. */
const shared = [];   // [name, object, Map(name -> its descriptor)]
const keysAt = (o) => new Map(Reflect.ownKeys(o).map((k) => [k, Object.getOwnPropertyDescriptor(o, k)]));
for (const [name, d] of [['globalThis', { value: globalThis }], ...Object.entries(Object.getOwnPropertyDescriptors(globalThis))]) {
  const v = d.value;
  if (v === null || (typeof v !== 'object' && typeof v !== 'function') || shared.some(([, o]) => o === v)) continue;
  shared.push([name, v, keysAt(v)]);
  if (typeof v === 'function' && v.prototype && !shared.some(([, o]) => o === v.prototype)) shared.push([`${name}.prototype`, v.prototype, keysAt(v.prototype)]);
}
const env = { ...process.env };
function sharedNow() {
  const open = new Map();
  for (const [name, o, was] of shared) {
    const now = Reflect.ownKeys(o);
    for (const k of now) {
      const d = Object.getOwnPropertyDescriptor(o, k), b = was.get(k);
      // (Some of what Node has is put there only when it is first asked for: that is no change.)
      if (b && (b.get ? d.get === b.get || d.value === b.get.call(o) : Object.is(d.value, b.value))) continue;
      for (const [n, x] of underName(`${name}.${typeof k === 'symbol' ? `[${k.description}]` : k}`, 'value' in d ? d.value : d.get)) open.set(n, x);
    }
    for (const k of was.keys()) if (!now.includes(k)) open.set(`${name}.${String(k)}`, undefined);
  }
  for (const k of new Set([...Object.keys(env), ...Object.keys(process.env)])) if (process.env[k] !== env[k]) open.set(`process.env.${k}`, process.env[k]);
  return open;
}
// (As much of one thing as is looked at after each call.)
const WORLD = { parts: 50_000, letters: 1_000_000 };
const world = { open: new Map(), kept: new Map() };
/** As others see it (and which one, of functions), and what it keeps to itself. */
const asHeld = (v, x = ser(v, WORLD)) => [`${JSON.stringify(x?.$all ?? x)} ${typeof v === 'function' ? numberOf(v) : 0}`, JSON.stringify(x?.aside)];
const GONE = asHeld(undefined);
// What a file holds when it is loaded is no doing of the one that asked for it. (Of the file that is called, it is what is compared.)
const loadFile = Module.prototype.load;
Module.prototype.load = function (file) {
  loadFile.call(this, file);
  if (!inRepo(file) || file === path.resolve(root, job.file ?? '')) return;
  for (const [which, all] of Object.entries(quietly(() => heldNow(file)))) for (const [k, v] of all) world[which].set(k, quietly(() => asHeld(v)));
};
/** What is not as it was when this was last asked: { open: { name: value as it is written }, kept: { name: value } of what a file keeps to itself }. */
const changedWorld = () => quietly(() => {
  const now = { open: new Map(), kept: new Map() }, out = { open: {}, kept: {} }, { open, kept } = heldNow();
  for (const [k, v] of sharedNow()) open.set(k, v);
  for (const [which, all] of [['open', open], ['kept', kept]]) {
    for (const [k, v] of all) { const x = ser(v, WORLD); if (x?.$all?.[0]?.why) lacking.push(`what ${k} holds, which is too much to be looked at after each call`); const had = world[which].get(k) ?? GONE, has = asHeld(v, x); now[which].set(k, has); if (had[0] !== has[0]) out[which][k] = which === 'open' ? x : v; else if (had[1] !== has[1]) out.kept[k] = v; }
    for (const k of world[which].keys()) if (!now[which].has(k)) out[which][k] = which === 'open' ? ser(undefined) : undefined;
  }
  Object.assign(world, now);
  return out;
});
const clear = (dir) => { for (const n of fs.readdirSync(dir)) { try { fs.rmSync(path.join(dir, n), { recursive: true, force: true }); } catch { /* best effort */ } } };
/**
 * What one call did beyond its answer, also later: { calls?, files?, exit?, fails?, after?, goesOn?, args, world } (args: the arguments as
 * they are after it; after: the answer, when it is not the same any more; fails: what failed with nobody to catch it).
 */
let quiet = 0;   // how many calls gave nothing back and did nothing that is seen
async function effectsOf(work, args, { value }, self) {
  const effects = {}, answer = lastAnswer, goesOn = await afterwards();
  if (goesOn) effects.goesOn = goesOn;
  if (broken.length) effects.fails = broken;
  if (answer !== null && typeof answer === 'object') { const now = await whole(answer); if (JSON.stringify(now) !== JSON.stringify(value)) effects.after = now; }
  tellRefusals();
  const calls = await whatItAsked();
  if (calls.length) effects.calls = calls;
  const files = filesIn(work);
  if (Object.keys(files).length) effects.files = files;
  // (Where the call changed nothing the other version may have: both say how they left it.)
  effects.args = [];
  for (const x of args) effects.args.push(await whole(x));
  // (The code the program is to end with, set and left for later.)
  if (process.exitCode !== undefined) effects.exit = ser(process.exitCode);
  // (Of a method that gives nothing back, its object is where it shows what it did.)
  if (answer === undefined && self) effects.self = await whole(self);
  const { open, kept } = changedWorld(), handed = [...atLoad, ...handedOver];
  if (answer === undefined && !printed && !handedOver.length && !waited && ![...Object.keys(effects).filter((k) => k !== 'args' && k !== 'self'), ...Object.keys(open), ...Object.keys(kept)].length) quiet++;
  effects.world = open;
  effects.beside = { $all: [''], aside: { ...(waited ? { waited: String(Math.round(waited)) } : {}), ...(Object.keys(kept).length ? { kept: ser(kept) } : {}), ...(handed.length ? { handed: crypto.createHash('sha1').update(handed.join('\n')).digest('hex') } : {}) } };
  return effects;
}

/**
 * Every function a call gives out: those in what it answers, and those it hands to the functions it was
 * given (a handler for an event, what to do with an answer). `state` is all that can be seen of it.
 */
async function handout(fn, holder, args) {
  handed = {};
  const answer = await fn.apply(holder, args);
  const own = answer && typeof answer === 'object' ? Object.fromEntries(Object.keys(answer).filter((k) => typeof answer[k] === 'function').map((k) => [k, answer[k].bind(answer)])) : typeof answer === 'function' ? { '()': answer } : {};
  return { object: { ...own, ...handed }, state: () => [ser(answer), args.map((x) => ser(x))] };
}

(async () => {
  const { work } = job;
  let mod = null;
  if (job.file) {
    try { mod = require(path.resolve(root, job.file)); } catch (e) { const held = heldBack(e), said = errOf(e); write({ load: e?.code === 'ERR_ACCESS_DENIED' ? { ...said, message: `Node refuses ${inWords(e)}` } : said, held }); leave(0); }
  }
  if (stoodIn.size) write({ stoodIn: [...stoodIn].slice(0, 8) });
  const held = heldBack();
  loading = false;
  atLoad.push(...handedOver);
  // (Something long is told by how it begins, and compared by a mark of the whole.)
  const short = (x) => { const text = JSON.stringify(x); return text.length <= 10_000 ? x : { $: 'more', v: text.slice(0, 200), n: text.length - 200, mark: crypto.createHash('sha1').update(text).digest('hex') }; };
  const left = Object.fromEntries(Object.entries(changedWorld().open).filter(([, x]) => x?.$all?.[0]?.$ !== 'function').map(([k, x]) => [k, short(x)]));
  begins = Math.ceil(clock);   // (on a whole millisecond: how much of one the loading took says nothing)
  write({ loaded: true, held, left, ...(noting && !outward.lost ? { outward: outward.taken() } : {}) });
  noting = false;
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
    seed = job.seed;
    clock = begins;
    asked = [];
    for (const f of Object.keys(Module._cache)) if (path.isAbsolute(f) && inRepo(f)) delete Module._cache[f];
    let object = require(path.resolve(root, job.file)), holder = null;
    if (of === 'module') return { object, state: () => ser(object) };
    for (const k of at) { holder = object; object = object[k]; }
    if (of === 'answer') return handout(object, holder, revive(make));
    const instance = new object(...revive(make));
    return { object: instance, state: () => ser(instance) };
  };
  /** What was printed since it was last asked: { printed?, rest? }. */
  const whatItSaid = () => { const said = printed, more = printedCut; printed = null; printedCut = false; return { ...(said ? { printed: said } : {}), ...(more ? { rest: cut('what it printed is too long to be compared') } : {}) }; };
  // One question answered.
  const reply = async (c, call) => {
    if (call.probe) {
      let r, failed = null;
      printed = '';
      asked = [];
      try {
        let result;
        r = await settle(() => new AsyncFunction('load', 'tmp', 'require', call.probe)(load, work, repoRequire).then((x) => { result = x; return x; }, (e) => { failed = e; throw e; }), (job.timeoutMs || 3000) * 3);
        // What must be true of the answer, asked of the answer itself.
        if (call.holds && r.ok) try { r.holds = !!new Function('result', `return (${call.holds}\n);`)(result); } catch (e) { r.unasked = errOf(e); }
      } catch (e) { r = { ok: false, error: errOf(e) }; }
      // (Was it the project's code that failed, or the test itself?)
      void failed?.stack;
      if (within.has(failed)) r.within = true;
      tellRefusals();
      if (asked.some((x) => x.refused)) r.until = 0;   // (what a probe asks for is not told)
      write({ call: c, input: 0, ...r, ...whatItSaid() });
      return;
    }
    if (call.step) {
      asked = [];
      dialled = [];
      alone();
      const args = revive(call.args), given = args.map((x) => ser(x));
      const r = await settle(() => used.object[call.step](...args), 1000), goesOn = await afterwards();
      tellRefusals();
      const calls = await whatItAsked();
      write({ call: c, input: 0, step: { call: call.step, given, ...r, asked: calls, ...(broken.length ? { fails: broken } : {}), ...(goesOn ? { goesOn } : {}), state: used.state() } });
      return;
    }
    if (call.fresh) {
      try { used = await fresh(call); write({ call: c, input: 0, state: used.state() }); } catch (e) { write({ call: c, input: 0, error: errOf(e) }); }
      return;
    }
    let holder = null, fn = mod;
    for (const k of call.path) { holder = fn; fn = fn == null ? undefined : fn[k]; }
    // (What is no function answers with what it is; of a class, the object that is made of it.)
    const use = (args) => (typeof fn !== 'function' ? fn : call.construct ? new fn(...args) : fn.apply(holder, args));
    if (call.shape) {
      // What the function reads of each argument (and, for a method, of the constructor's).
      const rec = recorder();
      let arity = 0;
      printed = '';
      // Round one: probes. Round two (seeds: values built from round one): concrete values read through.
      const rounds = call.seeds?.length ? call.seeds.map((x) => revive(x)) : [null];
      for (const seed of rounds) {
        alone();
        const argsOf = (prefix, takes = 0) => Array.from({ length: Math.max(3, takes) }, (_, i) => (seed ? rec.seeded(`${prefix}${i}`, (prefix ? seed.ctor : seed.args ?? seed)?.[i]) : rec.arg(`${prefix}${i}`)));
        try {
          if (call.inner) { const { object } = await handout(fn, holder, revive(call.make)); arity = object[call.inner].length; await wait(object[call.inner](...argsOf('')), 1500); }
          else if (call.method) { const obj = new fn(...(call.ctor ? revive(call.ctor) : argsOf('c', fn.length))); arity = obj[call.method].length; await wait(obj[call.method](...argsOf('', call.arity)), 1500); }
          else if (typeof fn === 'function') { arity = fn.length; await wait(use(argsOf('', Math.max(arity, call.arity ?? 0))), 1500); }
        } catch { /* the shape so far is what counts */ }
        await afterwards();   // (what it reads later counts too)
      }
      printed = null;
      write({ call: c, input: 0, shape: rec.root, arity });
      return;
    }
    if (call.method ? typeof fn?.prototype?.[call.method] !== 'function' : call.path.length && !(holder != null && call.path.at(-1) in Object(holder))) { write({ call: c, missing: true }); return; }
    // One call: its answer, what it printed, and what it did.
    const once = async (run, args, self) => {
      printed = '';
      asked = [];
      dialled = [];
      handedOver = [];
      noting = !!job.watches;
      clock = begins;
      waited = 0;
      process.exitCode = undefined;
      alone();
      const r = await settle(run, job.timeoutMs || 3000), effects = r.timeout ? null : await effectsOf(work, args, r, self);
      const noted = noting && !outward.lost ? { outward: outward.taken() } : {};
      noting = false;
      return { ...r, ...(effects ? { effects } : {}), ...whatItSaid(), ...noted };
    };
    for (let i = 0; i < call.inputs.length; i++) {
      // Every input starts in an empty temp folder: what is there after the call, it wrote.
      process.chdir(work);
      clear(work);
      let first, again;
      try {
        // An instance made as the repo makes one, then the method on it.
        const make = () => { const input = revive(call.inputs[i]); return call.method ? [new fn(...input.ctor), input.args] : [null, input]; };
        const [obj, args] = make();
        const run = call.method ? () => obj[call.method](...args) : () => use(args);
        quiet = 0;
        first = await once(run, args, obj);
        // The same call on the same objects once more: what the first one left in them (a list not
        // emptied, a flag not reset) shows only now.
        if (!first.timeout) again = await once(run, args, obj);
        if (quiet === 2) {
          const [self, fresh] = make(), was = [];
          for (const x of fresh) was.push(await whole(x));
          if (JSON.stringify([was, self && await whole(self)]) === JSON.stringify([again.effects.args, self && again.effects.self])) first.still = true;
          changedWorld();
        }
      } catch (e) { first = { ok: false, error: errOf(e) }; }
      write({ call: c, input: i, ...first, ...(again ? { again } : {}) });
    }
  };
  for (let c = 0, call = nextLine(); call; c++, call = nextLine()) { await reply(c, call); write({ done: c }); }
  leave(0);
})().catch((e) => { writeSync(2, `the guest itself failed: ${e?.stack ?? e}\n`); leave(1); });
