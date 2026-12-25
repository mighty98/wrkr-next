'use strict';
// Loaded into every Node process of an app the wrkr runs on a copy (cli/verify/gate.js), before the app's own code.
// Where a connection may go is not decided here: the gate is asked for each new place, and until it has answered the
// connection is on its way. What the gate refuses fails as a closed port does, so the app handles it as it always would.
const net = require('node:net'), http = require('node:http'), https = require('node:https'), dgram = require('node:dgram'), path = require('node:path'), child = require('node:child_process'), { AsyncLocalStorage } = require('node:async_hooks'), { syncBuiltinESMExports } = require('node:module');
const gate = Number(process.env.WRKR_GATE), copy = process.env.WRKR_COPY;
if (gate && !globalThis.__wrkrGate) {
  globalThis.__wrkrGate = true;
  const asking = new AsyncLocalStorage(), known = new Map(), mine = new Set(), connect = net.Socket.prototype.connect;
  /** Asks the gate; the way there is the one that is never asked about. */
  const ask = (what) => {
    const key = JSON.stringify([what.to, what.port, what.path, what.method, what.listens]);
    if (!known.has(key)) known.set(key, new Promise((ok) => {
      const s = new net.Socket(); let text = '';
      s.setEncoding('utf8'); s.on('data', (b) => { text += b; }); s.on('error', () => ok({ no: 'the wrkr is gone' })); s.on('close', () => { try { ok(JSON.parse(text)); } catch { ok({ no: 'the wrkr is gone' }); } });
      connect.call(s, { host: '127.0.0.1', port: gate }, () => s.write(`${JSON.stringify({ ...what, copy, pid: process.pid })}\n`));
    }).then((a) => { if (!a.keep) known.delete(key); return a; }));
    return known.get(key);
  };
  const closed = (what, why) => Object.assign(new Error(`connect ECONNREFUSED ${what.path ?? `${what.to}:${what.port}`} (closed by the wrkr: ${why})`), { code: 'ECONNREFUSED', errno: -111, syscall: 'connect', address: what.to, port: what.port });
  net.Socket.prototype.connect = function (...args) {
    const list = Array.isArray(args[0]) ? args[0] : args, first = list[0], o = first && typeof first === 'object' ? first : typeof first === 'string' && Number.isNaN(Number(first)) ? { path: first } : { port: first, host: typeof list[1] === 'string' ? list[1] : undefined };
    const what = { to: o.host || 'localhost', port: Number(o.port) || 0, ...(o.path ? { path: String(o.path) } : {}), method: asking.getStore()?.method ?? null };
    if (mine.has(what.path ?? what.port) && (what.path || /^(localhost|127\.|::1$|0\.0\.0\.0$|::$)/.test(what.to))) return connect.apply(this, args);
    this.connecting = true;   // what is written meanwhile waits, as on any connection that is not there yet
    ask(what).then((a) => { if (this.destroyed) return; if (a.no) this.destroy(closed(what, a.no)); else connect.apply(this, args); });
    return this;
  };
  // What this app opens itself is its own, for every process of it.
  const listen = net.Server.prototype.listen;
  net.Server.prototype.listen = function (...args) {
    this.prependOnceListener('listening', () => { const a = this.address(); const at = typeof a === 'string' ? a : a?.port; if (at) { mine.add(at); ask({ listens: at }); } });
    return listen.apply(this, args);
  };
  // A request over HTTP says itself whether it reads. One that writes gets a connection of its own, or it would go out
  // on one that was opened for reading.
  for (const lib of [http, https]) {
    const request = lib.request;
    lib.request = function (...args) {
      const at = typeof args[0] === 'string' || args[0] instanceof URL ? 1 : 0, o = args[at] && typeof args[at] === 'object' ? args[at] : null, method = String(o?.method ?? 'GET').toUpperCase();
      if (o && !/^(GET|HEAD|OPTIONS)$/.test(method)) args[at] = { ...o, agent: false };
      return asking.run({ method }, () => request.apply(this, args));
    };
    lib.get = function (...args) { const rq = lib.request(...args); rq.end(); return rq; };
  }
  const fetch = globalThis.fetch;
  if (fetch) globalThis.fetch = async function (input, init) {
    const method = String(init?.method ?? input?.method ?? 'GET').toUpperCase(); let u = null;
    try { u = new URL(typeof input === 'string' || input instanceof URL ? input : input.url); } catch { /* fetch says so itself */ }
    if (u && /^https?:$/.test(u.protocol)) { const what = { to: u.hostname.replace(/^\[|\]$/g, ''), port: Number(u.port) || (u.protocol === 'https:' ? 443 : 80), method }, a = await ask(what); if (a.no) throw Object.assign(new TypeError('fetch failed'), { cause: closed(what, a.no) }); }
    return asking.run({ method }, () => fetch.call(this, input, init));
  };
  const send = dgram.Socket.prototype.send;
  dgram.Socket.prototype.send = function (msg, ...rest) {
    const done = rest.find((x) => typeof x === 'function'), nums = rest.filter((x) => typeof x === 'number'), what = { to: rest.find((x) => typeof x === 'string') ?? 'localhost', port: nums[nums.length === 3 ? 2 : 0] ?? 0, method: 'UDP' };
    ask(what).then((a) => { if (a.no) done?.(closed(what, a.no)); else send.call(this, msg, ...rest); });
  };
  // What the app starts is guarded as well, also when it is given settings of its own: those stay, behind the guard's.
  const pass = Object.entries({ NODE_OPTIONS: ' ', PYTHONPATH: path.delimiter, WRKR_GATE: '', WRKR_COPY: '' }).filter(([k]) => process.env[k]).map(([k, by]) => [k, by, process.env[k]]);
  const guarded = (env) => { const out = { ...env }; for (const [k, by, own] of pass) out[k] = !by || !out[k] ? own : out[k].includes(own) ? out[k] : `${own}${by}${out[k]}`; return out; };
  for (const name of ['spawnSync', 'execSync', 'execFileSync']) { const f = child[name]; child[name] = function (...args) { return f.apply(this, args.map((a) => (a && typeof a === 'object' && !Array.isArray(a) && a.env ? { ...a, env: guarded(a.env) } : a))); }; }
  const spawn = child.ChildProcess.prototype.spawn;
  child.ChildProcess.prototype.spawn = function (o) {
    if (o?.envPairs) o.envPairs = Object.entries(guarded(Object.fromEntries(o.envPairs.map((p) => [p.slice(0, p.indexOf('=', 1)), p.slice(p.indexOf('=', 1) + 1)])))).map(([k, v]) => `${k}=${v}`);
    return spawn.call(this, o);
  };
  syncBuiltinESMExports();
}
