// Server probe: preloaded into a server-rendered app's Node process
// (NODE_OPTIONS=--import, set by builder/build.js), so data the server
// fetches comes from the engine's world, like the browser's requests do.
//
// Server code (SvelteKit load functions, Nuxt SSR useAsyncData) fetches from
// its API inside the sandbox, where nothing answers and the browser can't
// see it. A proxy in the sandbox network could answer those requests, but
// not tell which render they belong to: the engine renders many worlds at
// once against one server. In the process, AsyncLocalStorage can: every
// page request the engine makes carries the world's id and the render's id
// (x-wrkr-world, x-wrkr-render), the request is handled inside that
// context, and every fetch made while handling it (whatever library makes
// it) is answered from that world. Answers carry the same envelope as the
// browser's ({ __wrkr, __wrkrBody }); JSON.parse and Response.json unwrap
// it into recording proxies, like the browser probe (probe.js), so the
// fields server code reads are recorded with their callers (file:// stack
// frames; the engine maps them through the server bundle's source maps to
// tell app code from library code). What the server rendered reaches the
// browser as HTML and hydration data: sentinel tracing on the rendered page
// sees where values landed, as for any app.
//
// Control endpoints (only the engine calls them; the server is reachable
// only through the sandbox's published port):
//   GET  /__wrkr/ping                 -> { wrkrServerProbe: 1 }
//   PUT  /__wrkr/world/<id>           <- { world, planted } (planted: the
//                                         engine's pattern for values it put in URLs)
//   GET  /__wrkr/log/<render>         -> what one render's server side did (then forgotten)
//   GET  /__wrkr/source?url=<file:>   -> a file of the app (bundles and maps under the
//                                         working directory), for attribution
import http from 'node:http';
import { AsyncLocalStorage } from 'node:async_hooks';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve, sep } from 'node:path';

const als = new AsyncLocalStorage();
const SELF = fileURLToPath(import.meta.url);
// Memory budget: worlds and render logs held at once (oldest dropped first).
const KEEP = 512;
const worlds = new Map();
const logs = new Map();
const remember = (map, k, v) => { map.set(k, v); while (map.size > KEEP) map.delete(map.keys().next().value); return v; };
const newLog = () => ({ missing: new Map(), touched: new Map(), unknownReads: new Map(), copied: new Map(), errors: [], seen: new Set(), numbers: {}, storage: new Set(), storageLayers: {} });

// ---- Recording proxies (as in probe.js) ----

// Who made a read: the first frame outside this file. A frame of the
// language or the runtime itself (JSON.parse, Array.prototype.map, node:
// internals) is recorded as "native"; enumeration skips those, so the code
// that asked for the copy counts.
// Callers kept per entry: up to MAX_CALLERS per file, so that a serializer
// reading everything first (it has its own file on the server) leaves room for
// the app code that read the same field.
const MAX_CALLERS = 3;
const MAX_FILES = 4;
const STACK_FRAMES = 40;
// A read forwarded by another proxy (a framework's reactive wrapper: its get
// trap calls Reflect.get with the outer proxy as receiver) was made by
// whoever read the outer proxy: the frame past Reflect.get and the trap.
function note(map, entry, skipNative = false, forwarded = false) {
  let callers = map.get(entry);
  if (!callers) map.set(entry, (callers = new Set()));
  if (callers.size >= MAX_CALLERS * MAX_FILES) return;
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = STACK_FRAMES;
  const stack = new Error().stack;
  Error.stackTraceLimit = limit;
  let skip = 0;
  for (const line of stack.split('\n').slice(2)) {
    if (line.includes(SELF)) continue;
    if (forwarded && !skip && /at Reflect\.get \(/.test(line)) skip = 2;
    if (skip && skip--) continue;
    const m = line.match(/(file:\/\/\/[^\s()]+|\/[^\s():]+):(\d+):(\d+)\)?$/);
    if (m) {
      const file = m[1].startsWith('file:') ? fileURLToPath(m[1]) : m[1];
      if (file === SELF) continue;
      const inFile = [...callers].filter((c) => c.startsWith(`file://${file}|`)).length;
      const files = new Set([...callers].map((c) => c.split('|')[0])).size;
      if (inFile < MAX_CALLERS && (inFile || files < MAX_FILES)) callers.add(`file://${file}|${m[2]}|${m[3]}`);
      return;
    }
    if (!skipNative && /\(<anonymous>\)$|\(native\)$|\(node:[^)]*\)$|at node:/.test(line.trim())) { callers.add('native'); return; }
  }
}
const ARRAY_HINTS = new Set(['map', 'forEach', 'filter', 'reduce', 'reduceRight', 'some', 'every', 'find', 'findIndex', 'findLast', 'flatMap', 'flat', 'join', 'sort', 'reverse', 'push', 'entries', 'keys', 'values']);
const PROTOCOL = new Set(['then', 'toJSON', 'valueOf', 'toString', 'toLocaleString', 'constructor']);
const MARK = '__wrkrp';
const wrapped = new WeakMap();

// Unlike the browser probe, the prototype is the object's own: servers
// serialize what they render into hydration data, and serializers accept
// only plain objects (checked by prototype).
function wrap(value, endpoint, path, S) {
  if (value === null || typeof value !== 'object') return value;
  if (wrapped.has(value)) return wrapped.get(value);
  const unknown = Object.prototype.hasOwnProperty.call(value, MARK);
  const childOf = (t, prop) => (Array.isArray(t) && /^\d+$/.test(prop) ? `${path}[]` : path ? `${path}.${prop}` : prop);
  const p = new Proxy(value, {
    ownKeys: (t) => { note(S.copied, `${endpoint}|${path}`, true); return Reflect.ownKeys(t).filter((k) => k !== MARK); },
    has: (t, k) => k !== MARK && Reflect.has(t, k),
    getOwnPropertyDescriptor: (t, k) => {
      if (k === MARK) return undefined;
      const d = Reflect.getOwnPropertyDescriptor(t, k);
      if (d?.configurable && 'value' in d && typeof k === 'string') d.value = wrap(d.value, endpoint, childOf(t, k), S);
      return d;
    },
    get(t, prop, recv) {
      if (unknown) note(S.unknownReads, `${endpoint}|${path}|${String(prop)}`);
      if (prop === MARK) return undefined;
      if (prop === Symbol.iterator || ARRAY_HINTS.has(prop)) {
        if (Array.isArray(t)) note(S.touched, `${endpoint}|${path}.@iterate`);
        else if (prop === Symbol.iterator && !(prop in t)) note(S.missing, `${endpoint}|${path}|@array`);
      }
      if (typeof prop === 'symbol' || PROTOCOL.has(prop)) return Reflect.get(t, prop, recv);
      const fwd = recv !== p;
      if (!(prop in t)) {
        note(S.missing, `${endpoint}|${path}|${ARRAY_HINTS.has(prop) && !Array.isArray(t) ? '@array' : prop}`, false, fwd);
        return undefined;
      }
      const childPath = childOf(t, prop);
      note(S.touched, `${endpoint}|${childPath}`, false, fwd);
      return wrap(Reflect.get(t, prop, recv), endpoint, childPath, S);
    },
  });
  wrapped.set(value, p);
  return p;
}

const tag = (obj) => {
  if (!obj || typeof obj !== 'object' || !Object.prototype.hasOwnProperty.call(obj, '__wrkr')) return obj;
  const { __wrkr: endpoint, __wrkrBody: body } = obj;
  const ctx = als.getStore();
  if (!ctx) return body;
  note(ctx.log.touched, `${endpoint}|`);
  return wrap(body, endpoint, '', ctx.log);
};
// ---- Sessions in cookies ----
//
// A session the server reads from a cookie is learned like a stored login in
// the browser (probe.js). Which cookies the server reads: every request the
// engine tags gets one more cookie, named COOKIE_PROBE, first in its Cookie
// header. Cookie parsers build a plain object from the header, assigning
// each pair; the assignment of this name reaches a setter on
// Object.prototype, which gives that object a recording prototype. A lookup
// of any name the header doesn't have (the app's session cookie when signed
// out) falls through to it and is recorded as a read of "cookie:<name>".
// (A parser that builds a null-prototype object never reaches the setter.)
// Signed in, the engine sends each cookie the world holds with a sentinel
// value (JSON text holding a marker, so it passes the JSON checks decoders
// make); decoders the app applies to it (base64, JWT split, JSON.parse) are
// traced as in the browser, and what JSON.parse yields is the payload
// "storage:cookie:<name>" of the world.
const COOKIE_PROBE = 'zqc0x';
const cookieSentinel = (x) => {
  if (typeof x !== 'string') return null;
  const ctx = als.getStore();
  if (!ctx?.sentinels) return null;
  const m = x.match(/^\{"(zqs\d+x)":1\}$/);
  const s = m ? m[1] : x;
  return ctx.sentinels.has(s) ? s : null;
};
const layer = (s, kind) => {
  const ctx = als.getStore();
  const id = ctx.sentinels.get(s);
  (ctx.log.storageLayers[id] ??= []).push(kind);
  return id;
};
// A decoded sentinel is a new sentinel for the same stored value.
const derived = (id) => { const ctx = als.getStore(); const t = `zqs${1e6 + ctx.sentinels.size}x`; ctx.sentinels.set(t, id); return t; };
const recorders = new Map();
const cookieRecorder = (ctx) => {
  if (!recorders.has(ctx)) {
    recorders.set(ctx, new Proxy(Object.create(Object.prototype), {
      get(t, prop, recv) {
        if (typeof prop === 'symbol' || prop in Object.prototype || prop === COOKIE_PROBE || ctx.cookies.has(prop)) return Reflect.get(Object.prototype, prop, recv);
        ctx.log.storage.add(`cookie:${prop}`);
        return undefined;
      },
    }));
  }
  return recorders.get(ctx);
};
Object.defineProperty(Object.prototype, COOKIE_PROBE, {
  configurable: true,
  get() { return undefined; },
  set(v) {
    Object.defineProperty(this, COOKIE_PROBE, { value: v, writable: true, enumerable: false, configurable: true });
    const ctx = als.getStore();
    if (ctx && Object.getPrototypeOf(this) === Object.prototype) Object.setPrototypeOf(this, cookieRecorder(ctx));
  },
});

const parse = JSON.parse;
JSON.parse = function (text, reviver) {
  const s = cookieSentinel(text);
  if (s) {
    const id = layer(s, 'json');
    const ctx = als.getStore();
    note(ctx.log.touched, `${id}|`);
    return wrap(structuredClone(ctx.world.bodies[id] ?? { [MARK]: 1 }), id, '', ctx.log);
  }
  return tag(parse.call(this, text, reviver));
};
const _atob = globalThis.atob;
globalThis.atob = function (x) { const s = cookieSentinel(x); return s ? derived(layer(s, 'base64')) : _atob.call(globalThis, x); };
const _bufferFrom = Buffer.from;
Buffer.from = function (x, enc, ...rest) {
  const s = (enc === 'base64' || enc === 'base64url') && cookieSentinel(x);
  return s ? _bufferFrom.call(Buffer, derived(layer(s, 'base64'))) : _bufferFrom.call(Buffer, x, enc, ...rest);
};
const _split = String.prototype.split;
String.prototype.split = function (sep, limit) {
  const s = sep === '.' && cookieSentinel(String(this));
  if (s) return ['eyJhbGciOiJub25lIn0', derived(layer(s, 'jwt')), 'c2ln'];
  return _split.call(this, sep, limit);
};
const json = Response.prototype.json;
Response.prototype.json = async function () { return tag(await json.call(this)); };

// ---- Outbound requests ----

const _fetch = globalThis.fetch;
globalThis.fetch = function (input, init) {
  const ctx = als.getStore();
  if (!ctx) return _fetch.apply(this, arguments);
  let req;
  try { req = new Request(input, init); } catch { return _fetch.apply(this, arguments); }
  const u = new URL(req.url);
  // The server calling itself isn't data from elsewhere.
  if (u.host === ctx.host) return _fetch.apply(this, arguments);
  const planted = new RegExp(ctx.planted);
  const endpoint = `${req.method} ${u.host}${u.pathname.split('/').map((s) => (planted.test(s) ? ':param' : s)).join('/')}`;
  ctx.log.seen.add(endpoint);
  for (const [, v] of u.searchParams) if (/^\d+$/.test(v)) (ctx.log.numbers[endpoint] ??= new Set()).add(Number(v));
  const o = ctx.world.override;
  const mine = o?.endpoint === endpoint ? o : null;
  if (mine?.pending) return new Promise(() => {});
  const key = mine?.key ?? endpoint;
  const body = ctx.world.bodies[key] ?? { [MARK]: 1 };
  return Promise.resolve(new Response(JSON.stringify({ __wrkr: key, __wrkrBody: body }), { status: mine?.status ?? 200, headers: { 'content-type': 'application/json' } }));
};

// Errors the server reports while rendering a page (console.error and
// logging libraries all end in stderr).
const write = process.stderr.write;
process.stderr.write = function (chunk, ...rest) {
  const ctx = als.getStore();
  if (ctx) ctx.log.errors.push(String(chunk).replace(/\x1b\[[0-9;]*m/g, '').trim().slice(0, 300));
  return write.call(this, chunk, ...rest);
};

// ---- Requests to the server ----

const send = (res, status, body, type = 'application/json') => { res.writeHead(status, { 'content-type': type }); res.end(type === 'application/json' ? JSON.stringify(body) : body); };
const dump = (m) => [...m].map(([entry, callers]) => [entry, [...callers]]);
async function control(req, res) {
  const u = new URL(req.url, 'http://x');
  const [, , what, id] = u.pathname.split('/');
  try {
    if (what === 'ping') return send(res, 200, { wrkrServerProbe: 1 });
    if (what === 'world' && req.method === 'PUT') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      remember(worlds, id, parse(Buffer.concat(chunks).toString()));
      return send(res, 200, { ok: true });
    }
    if (what === 'log') {
      const log = logs.get(id);
      logs.delete(id);
      if (!log) return send(res, 200, null);
      return send(res, 200, {
        missing: dump(log.missing), touched: dump(log.touched), unknownReads: dump(log.unknownReads), copied: dump(log.copied),
        errors: log.errors, seen: [...log.seen], numbers: Object.fromEntries(Object.entries(log.numbers).map(([k, v]) => [k, [...v]])),
        storage: [...log.storage], storageLayers: log.storageLayers,
      });
    }
    if (what === 'source') {
      const file = resolve(fileURLToPath(u.searchParams.get('url')));
      if (!file.startsWith(process.cwd() + sep)) return send(res, 403, null);
      return send(res, 200, await readFile(file, 'utf8'), 'text/plain; charset=utf-8');
    }
    send(res, 404, null);
  } catch (e) { send(res, 404, { error: String(e.message) }); }
}

const emit = http.Server.prototype.emit;
http.Server.prototype.emit = function (type, req, res) {
  if (type !== 'request') return emit.apply(this, arguments);
  if (req.url.startsWith('/__wrkr/')) { control(req, res); return true; }
  const w = worlds.get(req.headers['x-wrkr-world']);
  const render = req.headers['x-wrkr-render'];
  if (!w || !render) return emit.apply(this, arguments);
  const log = logs.get(render) ?? remember(logs, render, newLog());
  const header = req.headers.cookie ?? '';
  const cookies = new Set(header.split(';').map((c) => c.slice(0, c.indexOf('=')).trim()).filter(Boolean));
  req.headers.cookie = `${COOKIE_PROBE}=1${header ? `; ${header}` : ''}`;
  const sentinels = new Map(Object.entries(w.sentinels ?? {}));
  return als.run({ world: w.world, planted: w.planted, host: req.headers.host, log, cookies, sentinels, render }, () => emit.apply(this, arguments));
};
