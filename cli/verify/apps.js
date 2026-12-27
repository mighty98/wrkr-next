// Run the user's app on this computer: their start command (`npm run dev`), on a free port given
// as PORT, until a page answers. The address is the one the command prints, else localhost:PORT.
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { basename, join, relative, sep } from 'node:path';
import { parseEnv } from 'node:util';
import { appToStart, detectSurfaces } from './surfaces.js';
import { carry, moved, network, settingsIn, settled } from './data.js';
import { Gate } from './gate.js';
import { checkoutBase, checkoutNow } from './git.js';
import { familyOf, listening, stopNow, stopTree, treeOf } from '../../engine/processes.js';
import { busy } from './watch.js';

/** A port nothing on this machine listens on, on any of its addresses. */
function freePort() {
  return new Promise((res, rej) => {
    const s = createServer();
    s.once('error', rej);
    s.listen(0, () => { const { port } = s.address(); s.close(() => res(port)); });
  });
}

const URL_IN = /\bhttps?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|[\w.-]+\.localhost)(?::\d+)?(?:\/[^\s"'`)\]]*)?/g;
// (ANSI colours some dev servers print around the address.)
const plain = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');

/** Addresses a start command printed, localhost first, 0.0.0.0 made reachable. */
export function urlsIn(text) {
  return [...new Set((plain(text).match(URL_IN) ?? []).map((u) => u.replace('0.0.0.0', 'localhost').replace(/[.,;:]+$/, '')))];
}

const TAKEN = /EADDRINUSE|address already in use|port \d+ is (already )?in use/i;

async function answers(url, ms = 3000) {
  try {
    const r = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(ms) });
    await r.arrayBuffer().catch(() => {});
    return r.status < 500 || r.status === 503 ? r.status : null;
  } catch { return null; }
}

/**
 * The settings an app started in these folders would get that lead to something kept on another computer: an address
 * that is no web address (a database, a queue) or carries a sign-in, on a host that is not this machine. Their names only.
 */
export function kept(dirs, env = process.env) {
  const out = new Set(), here = /^(localhost|.*\.localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[?::1\]?|host\.docker\.internal|)$/;
  const look = (name, value) => { let u; try { u = new URL(value); } catch { return; } if (u.host && !here.test(u.hostname) && (!/^https?:$/.test(u.protocol) || u.password)) out.add(name); };
  for (const [k, v] of Object.entries(env)) if (/:\/\//.test(v ?? '')) look(k, v);
  for (const d of dirs) {
    for (const f of settingsIn(d)) { try { for (const [k, v] of Object.entries(parseEnv(readFileSync(f, 'utf8')))) look(k, v); } catch { /* not readable */ } }
  }
  return [...out];
}

/**
 * How this project itself says it is started, for these files: { start, dir, others, said, barred } or null.
 * barred: why it is not started without being told to.
 */
export function ownApp(root, files, surfaces = detectSurfaces(root)) {
  const app = appToStart(root, surfaces, files);
  if (!app) return null;
  const said = `\`${app.start}\`${app.dir === root ? '' : ` in ${relative(root, app.dir).split(sep).join('/')}`}`;
  // a check clicks and types: nobody's real data may be behind it unless they said so
  const real = kept([root, app.dir]);
  return { ...app, said, barred: real.length ? `${said} would run with ${real.join(', ')}, which leads to data on another computer, and the wrkr clicks and types` : null };
}

/**
 * What is at this address, as a browser asks for it: 'page'; 'none', the app says that no page is there, by the kind of its
 * answer or by 404; 'away', it sends whoever asks to another server, which is not asked; null, it did not say. given: a signal
 * that nobody waits for it any more.
 */
export async function answersWith(url, given = null) {
  try {
    // (Each on a connection of its own: a server closes one that was idle, and the next question would be lost with it.)
    const { origin } = new URL(url), signal = AbortSignal.any([AbortSignal.timeout(60_000), given].filter(Boolean)), had = new Set();
    let r;
    for (let at = new URL(url).href; ; at = new URL(r.headers.get('location'), at).href) {
      if (new URL(at).origin !== origin) return 'away';
      if (had.has(at)) return null;   // it sends round in a circle
      had.add(at); r = await fetch(at, { headers: { accept: 'text/html', connection: 'close' }, signal, redirect: 'manual' });
      await r.body?.cancel().catch(() => {});   // (what kind it is it has said; one that sends for ever is not read to its end)
      if (r.status < 300 || r.status >= 400 || !r.headers.get('location')) break;
    }
    return r.status === 404 ? 'none' : r.status >= 400 ? null : /html/.test(r.headers.get('content-type') ?? '') ? 'page' : 'none';
  } catch { return null; }
}
export const showsPage = async (url) => ['page', 'away'].includes(await answersWith(url));

/** What a command started is one group on Linux and Mac, and the command stands for it. */
const signal = (child, how) => { try { process.kill(-child.pid, how); } catch { /* nobody left in it */ } };
const gone = (child) => !child?.pid || child.exitCode !== null || child.signalCode !== null;
// What was started here and is not gone: the command, or what came of it. When we end ourselves and nobody could wait, it goes at once.
const running = new Set();
if (process.platform !== 'win32') process.on('exit', () => { for (const child of running) signal(child, 'SIGKILL'); });
export function killTree(child) { if (gone(child) && !running.has(child)) return; if (process.platform === 'win32') stopNow(child.pid); else signal(child, 'SIGTERM'); }

const GRACE_MS = 5000;   // to end by itself what it is doing; whoever is still there then is ended, and has as long again to be gone
const pause = (ms) => new Promise((ok) => setTimeout(ok, ms)), lives = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const ends = new WeakMap();
/**
 * The same, and wait until it is gone; nothing else has to wait meanwhile. Gone is it when nobody lives of all that came of
 * the command, and not when the command itself has ended: a shell goes when it is told to, and what it started may stay and
 * go on serving. true: nobody is left.
 */
const stopped = (child) => { if (!ends.has(child)) ends.set(child, ending(child)); return ends.get(child); };
async function ending(child) {
  let left = [];
  if (!child.pid) return true;   // it was never there
  if (process.platform === 'win32') { if (!gone(child)) await stopTree(child.pid); } else {
    left = familyOf(child.pid);
    const all = new Set(left.map((p) => p.pid)), tell = (how) => { signal(child, how); for (const p of left) if (p.group !== child.pid) try { process.kill(p.pid, how); } catch { /* gone, or not ours to stop */ } };
    // (While they have ended, asking for their numbers says so. One that has ended and is not cleared away still has one: the list says that.)
    const rest = () => { if (!lives(-child.pid) && ![...all].some(lives)) return []; const now = familyOf(child.pid, all); for (const p of now) all.add(p.pid); return now; };
    tell('SIGTERM');
    for (let t = Date.now(), hard = false; (left = rest()).length && Date.now() - t < 2 * GRACE_MS;) { if (!hard && Date.now() - t >= GRACE_MS) { hard = true; tell('SIGKILL'); } await pause(20); }
  }
  // (Who has left the group may still hold the other end of these: nobody listens any more.)
  child.stdout?.destroy(); child.stderr?.destroy();
  return !left.length;
}

/**
 * Start `cmd` in `cwd` and wait for it to serve. Returns { url, port, stop, halt, again, output }; `again` starts it anew at
 * the same address, as it was before anybody used it; what it keeps in its folder is put back by `reset`, when it has one
 * (startVersions).
 *
 * Whatever is started here is stopped here: `stop` ends every process there ever was for this app, also one that is only
 * coming up, and from then on none is started any more, whoever is in the middle of `again`. keep(stop) is called before the
 * first of them, so there is no moment in which one runs that nobody would stop. Two who ask for `again` get it one after the
 * other. halt: only for now; true when nobody of it is left. Anew is it only when the one before is gone and its port with it:
 * else the old one would go on answering, with all that was done to it, and pass for a new one.
 * The app gets PORT (and the usual HOST/BROWSER quieting) in its environment. begun(child): told of each process it is.
 */
export async function startApp({ keep = () => {}, ...o }) {
  const own = new Set(), life = { over: false, begun: (child) => { own.add(child); running.add(child); child.once('exit', () => stopped(child).then((all) => { if (all) { own.delete(child); running.delete(child); } })); o.begun?.(child); } };   // (what it leaves behind goes with it)
  let doing = Promise.resolve();
  // (stop does its part at once as well: it is also called when there is no later.)
  const halt = async () => (await Promise.all([...own].map(stopped))).every(Boolean), stop = () => { life.over = true; for (const child of own) killTree(child); return halt(); };
  keep(stop);
  const begin = (more) => startOnce({ ...o, ...more }, life), app = { stop, halt };
  const cleared = async () => {
    const all = await halt(), ports = [...new Set([app.port, portOf(app.url)])]; let held = [], now;
    for (const t = Date.now(); (now = listening(), held = ports.filter((p) => now.has(p))).length && Date.now() - t < GRACE_MS;) await pause(50);   // (the system may still be clearing up)
    if (!all || held.length) throw new Error(`${o.name ?? 'app'}: it cannot be started anew, for ${all ? `somebody else answers on port ${held.join(' and ')}` : 'the one before did not end'}`);
    return now;
  };
  app.again = () => (doing = doing.catch(() => {}).then(async () => { const before = await cleared(); await app.reset?.(); Object.assign(app, await begin({ port: app.port, before, log: () => {} })); }));
  // between finding a free port and the app taking it, something else may; and a build falls over now and then. Then once
  // more, on another port
  try { Object.assign(app, await begin()); } catch (e) { if (!e.ended || life.over) throw e; o.log?.(`  ${o.name ?? 'app'}: stopped before it served a page; once more`); Object.assign(app, await begin()); }
  return app;
}
const portOf = (url) => { const u = new URL(url); return +u.port || (u.protocol === 'https:' ? 443 : 80); };
async function startOnce({ cmd, cwd, name = 'app', env = process.env, timeoutMs = 180_000, log = () => {}, port = null, before = listening() }, life) {
  port ??= await freePort();
  if (life.over) throw new Error(`${name}: it was stopped`);
  // Who answers has to be the one started here. Its port was nobody's just before (`before`: those somebody listened on). An
  // address it prints may be somebody else's: who listened there before was there already, and who belongs to another app started
  // here is that one.
  const foreign = new Set();
  if (before.has(port)) throw new Error(`${name}: somebody else answers on port ${port}`);
  const ours = async (url) => {
    const at = portOf(url), others = [...running].filter((x) => x !== child); if (at === port) return true;
    if (!before.has(at)) {
      if (!others.length) return true;
      const { procs, open } = await network(), who = open.filter((x) => x.to === null && x.port === at).map((x) => x.pid);
      const its = (x) => { const all = process.platform === 'win32' ? treeOf(procs, x.pid) : new Set(familyOf(x.pid).map((p) => p.pid)); return who.some((p) => all.has(p)); };
      if (its(child) || !others.some(its)) return true;
    }
    if (!foreign.has(at)) { foreign.add(at); log(`  ${name}: somebody else answers at ${url}, and is not taken for it`); }
    return false;
  };
  const child = spawn(cmd, { cwd, shell: true, detached: process.platform !== 'win32', windowsHide: true, env: { ...env, PORT: String(port), BROWSER: 'none', NO_UPDATE_NOTIFIER: '1', FORCE_COLOR: '0', CI: env.CI ?? '' }, stdio: ['ignore', 'pipe', 'pipe'] });
  life.begun(child);
  let output = '';
  const keep = (b) => { output += b.toString(); if (output.length > 200_000) output = output.slice(-100_000); };
  child.stdout.on('data', keep);
  child.stderr.on('data', keep);
  let exited = null;
  child.on('exit', (code) => { exited = code ?? 'signal'; });
  const started = Date.now();
  log(`  ${name}: ${cmd} (PORT=${port})`);
  while (Date.now() - started < timeoutMs) {
    if (life.over) throw new Error(`${name}: it was stopped`);
    if (exited !== null) { throw Object.assign(new Error(`${name}: \`${cmd}\` stopped (exit ${exited}) before serving.${TAKEN.test(output) ? ` Its port is taken: verify runs two copies at once and gives each a free one as PORT, so let the command use it (for example "npx serve -l $PORT").` : ''}\n${plain(output).trim().split('\n').slice(-8).join('\n')}`), { ended: true }); }
    for (const u of [...urlsIn(output), `http://localhost:${port}/`]) {
      if (await answers(u) && await ours(u)) { log(`  ${name}: serving at ${u} (${((Date.now() - started) / 1000).toFixed(0)} s)`); return { url: u, port, output: () => output, child }; }
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  await stopped(child);
  throw new Error(`${name}: \`${cmd}\` did not serve a page within ${timeoutMs / 1000} s (tried the address it printed and localhost:${port}${foreign.size ? `; on port ${[...foreign].join(' and ')} somebody else answers` : ''}).`);
}

/**
 * Both versions of an app, side by side, each in a copy of the project: the change as it is here (its folder: `now`), and
 * the version before it (`old`). Both begin with the same data (data.js), and neither writes into the user's folder. An
 * address given is used as it is. Neither gets to a server that keeps something of the project's (gate.js); allow: ports of
 * this machine that may be written to all the same. keep(stop): what has to be undone, called as it happens.
 * Returns { head, base: their addresses, apps: { head?, base? }, old, now, copy, gate, data (carry in data.js), giveMade(): both
 * apps anew with the code tools had made, or null }.
 */
export async function startVersions({ root, mergeBase, start, dir: home = root, headUrl = null, baseUrl = null, install = null, checkout = checkoutBase, allow = new Set(), log = () => {}, keep }) {
  const gate = await Gate.open({ allow }); keep(() => gate.close());
  // (Each in a folder of its own: what an app puts beside its project is beside its copy then.)
  const place = (name) => { const top = join(tmpdir(), `wrkr-verify-${name}-${randomBytes(5).toString('hex')}`); const at = join(top, basename(root)); keep(() => { if (!existsSync(at)) try { rmSync(top, { recursive: true, force: true }); } catch { /* something is still open in it */ } }); return at; };
  let old = null, now = null, copy = null;
  if (!baseUrl) {
    old = place(`base-${mergeBase.slice(0, 8)}`);
    install ??= (cmd, cwd) => busy(() => spawnSync(cmd, { cwd, shell: true, stdio: 'ignore', windowsHide: true, timeout: 15 * 60_000 }).status);
    copy = checkout(root, mergeBase, old, { install, log }); old = copy.dir;
    keep(copy.remove);
  }
  if (!headUrl) { const x = checkoutNow(root, place('head'), { log }); now = x.dir; keep(x.remove); }
  const homes = [...new Set(['.', relative(root, home) || '.'])], data = carry(root, [old, now].filter(Boolean), homes), { carried, made } = data, close = () => { for (const d of [old, now]) if (d) gate.settle(d, homes); };
  close();
  if (carried.length) log(`  both copies begin with the same ${carried.length} file${carried.length === 1 ? '' : 's'} git ignores (${carried.slice(0, 3).join(', ')}${carried.length > 3 ? ', ...' : ''})`);
  const apps = {}, env = (name, dir) => gate.env(name, Object.fromEntries(Object.entries(process.env).map(([k, v]) => [k, moved(v, root, dir)])));
  // (What it begins with once more is taken from the project, and closed once more.)
  const kept = async (dir) => { const back = await settled(dir, data); return async () => { await back(); close(); }; };
  const up = async (name, dir) => { const x = await startApp({ cmd: start, cwd: join(dir, relative(root, home)), name, log, env: env(name, dir), begun: (child) => gate.copy(name).pids.add(child.pid), keep: (stop) => { keep(stop); gate.copy(name).stop = stop; } }); apps[name] = x; x.gate = gate; x.reset = await kept(dir); return x.url; };
  // both at once: a dev server can take a minute to be ready
  const both = () => Promise.allSettled([headUrl ?? up('head', now), old ? up('base', old) : baseUrl]);
  const give = () => { log(`  what tools had made goes into both copies (${made.slice(0, 3).join(', ')}): the app does not come up without`); data.give(); data.given = true; close(); };
  let [h, b] = await both();
  if (made.length && [h, b].some((x) => x.status === 'rejected')) { await Promise.all(Object.values(apps).map((x) => x.stop())); give(); [h, b] = await both(); }
  for (const x of [h, b]) if (x.status === 'rejected') throw x.reason;
  await gate.ask({ sure: true, next: 'when its start page was asked for' });   // each has answered once: now it may have turned to its database
  const giveMade = async () => { await Promise.all(Object.values(apps).map((x) => x.halt())); give(); await Promise.all(Object.entries(apps).map(async ([name, x]) => { x.reset = null; await x.again(); x.reset = await kept(name === 'head' ? now : old); })); };
  return { head: h.value, base: b.value, apps, old, now, copy, gate, data, giveMade: made.length && !data.given ? giveMade : null };
}

/** Wait for a URL the user gave to answer. */
export async function reachable(url, { timeoutMs = 15_000 } = {}) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) { if (await answers(url)) return true; await new Promise((r) => setTimeout(r, 500)); }
  return false;
}
