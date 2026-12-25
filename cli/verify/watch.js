// The one who looks on from outside: a verify comes to an end, whatever goes wrong in it.
//
// Every wait in here has a limit of its own, and so has the walk. A limit is only as good as whoever looks at it, though:
// a loop that never waits for anything lets no timer go off, and a promise nobody keeps is waited for without one. So
// there is one rule over all of it: when nothing at all has come of it (no step done, no line said) for as long as the
// whole walk through the app may take, it is ended, and what was reached until then is told, and why it was ended. How
// long that is stands here, once: five minutes, or what --max-minutes says.
//
// Who waits for good can be told so from within: `Watch`. Who goes round for good cannot, nothing else gets a turn. So a
// command that verifies is a program of its own (`apart`), and the one that was called does nothing but look on: the other
// says every second that it is still there, and what it has reached. When it falls silent, it is ended with all it started,
// and a new one does the rest of the command: it is given what the first had finished, and says how far the verify came.
import { spawn } from 'node:child_process';
import { rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname } from 'node:path';
import { stopStarted, stopTree } from '../../engine/processes.js';

// Chosen on 23 December 2026 as 300 s for a walk, and not from a measurement. Measured since, on the small apps in
// fixtures/: of 170 walks half were over within 8 s and nine of ten within 66 s; the longest that came to an end of its own
// took 211 s, and this ended 11.
export const MINUTES = 5;
const SECOND = 1000;   // (Counted in turns of a timer and not by the clock: a laptop that slept has not been quiet.)
export const ROUND = 'it went round without doing anything any more', WAITS = 'it waited for something that never came';

// ---- from within ----

const all = new Set();
/** Something came of it: a step was done, a line was said. */
export const sign = () => { for (const w of all) w.quiet = 0; };

export class Watch {
  constructor({ minutes = MINUTES, every = SECOND } = {}) { Object.assign(this, { minutes, every, quiet: 0, held: 0, inner: [] }); }
  /** Does `work`, and ends it when nothing comes of it for so many minutes; of one within another, the inner one. Gives { value }, or { ended }: why, in words. */
  async over(work, minutes = this.minutes) {
    let end; const ended = new Promise((ok) => { end = () => ok({ ended: WAITS }); }), me = { end, minutes };
    if (!this.inner.length) { all.add(this); this.timer = setInterval(() => { if (this.held || ++this.quiet * this.every < this.inner.at(-1).minutes * 60_000) return; this.quiet = 0; this.inner.at(-1).end(); }, this.every); }
    this.inner.push(me); this.quiet = 0; most();
    try { return await Promise.race([Promise.resolve().then(work).then((value) => ({ value })), ended]); }
    finally { this.inner = this.inner.filter((x) => x !== me); if (!this.inner.length) { all.delete(this); clearInterval(this.timer); } most(); }
  }
  /** Waits for something that has a limit of its own and says nothing until it is over. */
  async wait(promise) { this.held++; try { return await promise; } finally { this.held--; this.quiet = 0; } }
}

// ---- the program that does the work ----

let first = null, reached = () => ({}), leave = async () => {};
/** Says something to the one who looks on, when there is one: a finished check (run), a folder that has to go (made), a result. Kept when it is on its way. */
export const tell = (o) => new Promise((ok) => { if (first && process.connected) process.send(o, () => ok()); else ok(); });
/** How long it may be silent now. */
const most = () => tell({ minutes: Math.min(...[...all].map((w) => w.inner.at(-1).minutes), MINUTES) });
/** Runs a program and stands still until it is over (it has a limit of its own). */
export const busy = (work) => { tell({ busy: true }); try { return work(); } finally { tell({ busy: false }); } };
/** From now on, what `f` gives is what was reached. */
export const reaching = (f) => { reached = f; };
/** What has to be done before it goes, also when it is told to in the middle of something. */
export const leaving = (f) => { leave = f; };
/** What an earlier program of the same command left, when that one had to be ended: { why, check, runs, made, ...reached }. */
export const before = () => first?.ended ?? null;

/** Is this the program that does the work? Then what it was given: { ended, args }; else null. */
export async function inside() {
  if (!process.env.WRKR_APART) return null;
  delete process.env.WRKR_APART;   // (what it starts is not)
  const given = new Promise((ok) => process.once('message', ok));
  // Told to go, or nobody is there any more to end it: what it started goes too. (Windows ends it with the one who looks on.)
  let going = false; const go = (code) => async () => { if (going) return; going = true; stopStarted(); await new Watch().over(leave).catch(() => {}); process.exit(code); };
  process.on('SIGINT', go(130)); process.on('SIGTERM', go(143)); process.on('disconnect', go(2));
  for (const s of [process.stdout, process.stderr]) s.on('error', () => {});   // (nobody reads it any more)
  first = await given;
  process.channel.unref();
  setInterval(() => tell({ reached: reached() }), SECOND).unref();
  if (first.ended?.made.length) {
    const { removeBase } = await import('./git.js');
    for (const { root, dir } of first.ended.made) { try { removeBase(root, dir); if (dirname(dir) !== tmpdir()) rmdirSync(dirname(dir)); } catch { /* something is still open in it */ } }
  }
  return first;
}

// ---- the one who looks on ----

/**
 * Runs `node <file> <args>` as a program of its own and waits for it. given: what it is told to begin with. hear(text): what it has seen, while it goes on.
 * Gives { code, result }: how it ended, and what it said its result was.
 */
export async function apart(file, args = [], { given = {}, stdio = ['inherit', 'inherit', 'inherit'], env = process.env, hear: seen = null } = {}) {
  let child = null; const pass = (s) => () => child?.kill(s), quiet = () => {}, hear = [['SIGINT', quiet], ['SIGTERM', pass('SIGTERM')], ['SIGHUP', pass('SIGHUP')]];   // (Ctrl+C reaches both)
  for (const [s, f] of hear) process.on(s, f);
  try {
    for (let ended = null; ;) {
      const r = await once(file, args, { stdio, env, given: { ...given, ended }, begun: (c) => { child = c; }, seen });
      if (!r.silent || ended) return r;
      ended = { why: ROUND, ...r.last, runs: r.runs, made: r.made, check: r.check };
    }
  } finally { for (const [s, f] of hear) process.off(s, f); }
}

const once = (file, args, { stdio, env, given, begun, seen }) => new Promise((ok, no) => {
  const child = spawn(process.execPath, [...process.execArgv, file, ...args], { stdio: [...stdio, 'ipc'], windowsHide: true, env: { ...env, WRKR_APART: '1' } });
  const r = { code: 2, result: null, last: {}, runs: [], made: [], check: null, silent: false }; let turns = 0, minutes = MINUTES, still = false;
  begun(child);
  child.on('message', (m) => {
    turns = 0;
    if ('busy' in m) still = m.busy;
    if (m.minutes) minutes = m.minutes;
    if (m.reached) r.last = m.reached;
    if (m.run) r.runs.push(m.run);
    if (m.made) r.made.push(m.made);
    if (m.check) r.check = m.check;
    if (m.result) r.result = m.result;
    if (m.seen) seen?.(m.seen);
  });
  const look = setInterval(async () => {
    if (still || ++turns * SECOND < minutes * 60_000 || r.silent) return;
    r.silent = true;
    await stopTree(child.pid);
  }, SECOND);
  child.on('error', (e) => { clearInterval(look); no(e); });
  child.on('exit', (code) => { clearInterval(look); ok({ ...r, code: code ?? 2 }); });
  child.send(given, () => {});
});
