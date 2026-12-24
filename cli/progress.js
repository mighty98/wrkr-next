// What a person (or an agent) sees while a long check runs. Learning a whole app takes minutes to
// hours, so the run says where it is, what it has found so far and about how long is left, and
// where the full log is; stopped, it says that what it learned is kept and the same command
// picks up from there.
//
//   tty    one status line, redrawn in place (stderr), plus the notes that matter, above it
//   lines  a CI log: one line per step, and a status line every 30 s
//   json   one JSON object per event (stderr), for agents, CI dashboards and the Cloud
//   off    nothing (--quiet)
// The engine's own log (render phases, slots, data) goes to a file, never over the status line;
// --verbose shows it as well.
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const CLEAR = '\r\x1b[2K';

export function progressMode({ quiet = false, json = false, stream = process.stderr, env = process.env } = {}) {
  if (quiet) return 'off';
  if (json || env.WRKR_PROGRESS === 'json') return 'json';
  if (env.WRKR_PROGRESS === 'lines' || env.CI || !stream.isTTY) return 'lines';
  return 'tty';
}

export const clock = (s) => {
  s = Math.max(0, Math.round(s));
  if (s < 60) return `${s} s`;
  const m = Math.round(s / 60);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
};

/**
 * @param {{ mode?: string, stream?: NodeJS.WriteStream, logFile?: string|null, verbose?: boolean, now?: () => number }} o
 */
export function makeProgress({ mode = progressMode(), stream = process.stderr, logFile = null, verbose = false, now = Date.now } = {}) {
  const t0 = now();
  let phase = null; // { name, unit, total, done, t0, stepTimes: [] }
  const counts = {};
  let current = '';
  let lastDraw = 0, lastLine = 0, drawn = false, timer = null;
  if (logFile) { try { mkdirSync(dirname(logFile), { recursive: true }); } catch { /* the log is best effort */ } }

  const emit = (o) => stream.write(`${JSON.stringify({ t: Math.round((now() - t0) / 1000), ...o })}\n`);
  const toLog = (s) => { if (logFile) { try { appendFileSync(logFile, `${s}\n`); } catch { /* best effort */ } } };

  // About how long is left in this phase: the average time of the steps done so far, times the
  // steps left. Said only once there is something to average, and always as "about".
  function left() {
    if (!phase || !phase.total || phase.done < 1 || phase.done >= phase.total) return null;
    const per = (now() - phase.t0) / 1000 / phase.done;
    return per * (phase.total - phase.done);
  }
  function statusText() {
    const parts = [];
    if (phase) parts.push(`${phase.name}${phase.total ? ` ${phase.done}/${phase.total} ${phase.unit}` : ''}`);
    for (const [k, v] of Object.entries(counts)) parts.push(`${v} ${k}`);
    parts.push(clock((now() - t0) / 1000));
    const l = left();
    if (l != null) parts.push(`about ${clock(l)} left`);
    let s = parts.join(' · ');
    if (current) s += ` · ${current}`;
    return s;
  }
  function draw(force = false) {
    if (mode !== 'tty') return;
    const t = now();
    if (!force && t - lastDraw < 200) return;
    lastDraw = t;
    const cols = stream.columns || 100;
    const s = statusText();
    stream.write(CLEAR + (s.length > cols - 1 ? `${s.slice(0, cols - 2)}…` : s));
    drawn = true;
  }
  function lineStatus(force = false) {
    if (mode !== 'lines') return;
    const t = now();
    if (!force && t - lastLine < 30_000) return;
    lastLine = t;
    stream.write(`${statusText()}\n`);
  }
  function above(s) { // a note printed above the status line
    if (mode === 'tty') { stream.write(`${drawn ? CLEAR : ''}${s}\n`); drawn = false; draw(true); } else if (mode === 'lines') stream.write(`${s}\n`);
  }
  if (mode === 'tty') { timer = setInterval(() => draw(true), 1000); timer.unref?.(); }
  if (mode === 'lines') { timer = setInterval(() => lineStatus(true), 30_000); timer.unref?.(); }

  const api = {
    mode,
    logFile,
    /** Start a phase: "learning" 60 routes, "checking" 412 states. */
    phase(name, { total = 0, unit = '' } = {}) {
      phase = { name, unit, total, done: 0, t0: now() };
      current = '';
      toLog(`== ${name}${total ? ` (${total} ${unit})` : ''}`);
      if (mode === 'json') emit({ event: 'phase', name, total, unit });
      else if (mode === 'lines') stream.write(`${name}${total ? `: ${total} ${unit}` : ''}\n`);
      draw(true);
    },
    /** The total can grow (more routes found) or shrink (routes skipped). */
    total(n) { if (phase) { phase.total = n; draw(); } },
    /** Working on `label` now (a route, a page). */
    working(label) {
      current = label;
      if (mode === 'json') emit({ event: 'working', phase: phase?.name, label, done: phase?.done ?? 0, total: phase?.total ?? 0 });
      draw();
    },
    /** One step of the phase finished. */
    step(label, extra = {}) {
      if (phase) phase.done++;
      if (mode === 'json') emit({ event: 'step', phase: phase?.name, label, done: phase?.done ?? 0, total: phase?.total ?? 0, ...extra });
      else if (mode === 'lines') stream.write(`  ${phase ? `[${phase.done}${phase.total ? `/${phase.total}` : ''}] ` : ''}${label}${extra.note ? `: ${extra.note}` : ''}\n`);
      draw();
    },
    /** Set how far the phase is without a line per step (hundreds of small steps). */
    at(done) { if (phase) { phase.done = done; if (mode === 'json' && (done === phase.total || done % 25 === 0)) emit({ event: 'at', phase: phase.name, done, total: phase.total }); draw(); } },
    /** Running counts shown on the status line: { states: 120, findings: 9 }. */
    count(o) {
      Object.assign(counts, o);
      if (mode === 'json') emit({ event: 'count', ...o });
      draw();
    },
    /** A problem found while the run goes on (json: an event the page lists). */
    found(f) { if (mode === 'json') emit({ event: 'found', ...f }); },
    /** Something the person should read (kept above the status line). */
    note(s) { toLog(s); if (mode === 'json') emit({ event: 'note', text: s }); else above(s); },
    /** The engine's own log: to the log file; to the screen only with --verbose. */
    detail(s) { toLog(s); if (verbose && mode !== 'json' && mode !== 'off') above(s); },
    /** Stopped before the end: what is kept and how to go on. */
    stopped(reason, { resume = null } = {}) {
      const msg = `Stopped (${reason}). What it learned so far is saved${resume ? `; run the same command again to go on from there (${resume})` : '; run the same command again to go on from there'}.`;
      toLog(msg);
      if (mode === 'json') emit({ event: 'stopped', reason, resume });
      else if (mode !== 'off') above(msg);
      api.close();
    },
    /** Finished: the status line is replaced by the summary. */
    done(summary) {
      toLog(summary ?? 'done');
      if (mode === 'json') emit({ event: 'done', summary: summary ?? null, seconds: Math.round((now() - t0) / 1000) });
      else if (mode === 'tty') { stream.write(`${drawn ? CLEAR : ''}${summary ? `${summary}\n` : ''}`); drawn = false; } else if (mode === 'lines' && summary) stream.write(`${summary}\n`);
      api.close();
    },
    close() { if (timer) clearInterval(timer); timer = null; if (mode === 'tty' && drawn) { stream.write(CLEAR); drawn = false; } },
    /** For tests. */
    statusText,
  };
  return api;
}

/**
 * The explorer's events (engine/state/explore.js onProgress) shown through a progress.
 * Learning is the long part: routes done of the routes known, states kept so far.
 */
export function exploreProgress(p, { resume = null } = {}) {
  let learning = false;
  return (e) => {
    if (e.kind === 'replaying') p.phase('checking what changed since the last run', { total: e.total, unit: 'saved states' });
    else if (e.kind === 'replayed') p.at(e.done);
    else if (e.kind === 'reused') p.note(`Reused ${e.states} states on ${e.routes} routes from the last run (${clock(e.seconds)}); ${e.relearn ? `${e.relearn} route${e.relearn === 1 ? '' : 's'} changed and ${e.relearn === 1 ? 'is' : 'are'} learned again` : 'nothing changed'}.`);
    else if (e.kind === 'route') {
      if (!learning) { learning = true; p.phase('learning the app', { total: e.total, unit: 'routes' }); }
      p.total(e.total);
      p.working(e.route);
      p.count({ states: e.states });
    } else if (e.kind === 'tick') p.count({ states: e.states });
    else if (e.kind === 'routeDone') { p.total(e.total); p.step(e.route, { states: e.states }); p.count({ states: e.states }); }
    else if (e.kind === 'stopped') p.stopped(e.reason, { resume });
  };
}
