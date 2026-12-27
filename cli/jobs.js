// Runs that take long go on without you: started in the background, at low priority, with what they
// did and found written as they go. The terminal can close; the local page (wrkr ui), `wrkr status`
// and a coding agent (MCP) all read the same files. Stopped (wrkr stop, a restart), a run keeps
// what it learned: `wrkr resume` runs the same command again, and the long parts pick up from
// their saved state (the accessibility explorer replays the states it kept; nothing is learned twice).
//
//   .wrkr/jobs/<id>/job.json      what was run, where, by which process, how it ended
//   .wrkr/jobs/<id>/events.jsonl  one JSON event per line, as the run goes
//   .wrkr/jobs/<id>/log.txt       everything the run printed
import { cameWithProject, ownPlace, projectEnv, readOwn } from '../engine/project.js';
import { stopNow } from '../engine/processes.js';
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, openSync, readdirSync, writeFileSync, closeSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { setPriority, constants } from 'node:os';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const WRKR = fileURLToPath(new URL('./wrkr.js', import.meta.url));
export const jobsDir = (root) => join(root, '.wrkr', 'jobs');
const now = () => new Date().toISOString();

function write(file, o) { writeFileSync(file, JSON.stringify(o, null, 1)); }
function read(root, file) { try { return JSON.parse(readOwn(root, file)); } catch { return null; } }
const fileOf = (root, id) => join(jobsDir(root), id, 'job.json');

/** Is the process still there? */
export function alive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

/**
 * Start `wrkr <args>` in the background in `root`. Returns the job.
 * @param {string} root
 * @param {string[]} args   the wrkr command line, e.g. ['check', '--scope', 'whole']
 * @param {{ label?: string, env?: object, resumes?: string }} o
 */
export function startJob(root, args, { label = null, env = projectEnv(), resumes = null } = {}) {
  const id = `${new Date().toISOString().replace(/[-:.TZ]/g, '')}-${randomBytes(2).toString('hex')}`;
  const dir = ownPlace(root, join(jobsDir(root), id));
  mkdirSync(dir, { recursive: true });
  const out = openSync(join(dir, 'log.txt'), 'a');
  const clean = args.filter((a) => a !== '--background');
  const child = spawn(process.execPath, [WRKR, ...clean], {
    cwd: root, detached: true, windowsHide: true, stdio: ['ignore', out, out],
    env: { ...env, WRKR_JOB_DIR: dir, WRKR_PROGRESS: 'json', WRKR_NO_OPEN: '1', FORCE_COLOR: '0' },
  });
  closeSync(out);
  // (Below normal: the run gives way to whatever you are doing.)
  try { setPriority(child.pid, constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* not allowed here: runs at normal */ }
  const job = { id, args: clean, label: label ?? `wrkr ${clean.join(' ')}`, root, pid: child.pid, started: now(), status: 'running', ...(resumes && { resumes }) };
  write(join(dir, 'job.json'), job);
  child.unref();
  return job;
}

/** Inside a job: add an event (no-op outside one). */
export function emit(event) {
  const dir = process.env.WRKR_JOB_DIR;
  if (!dir) return;
  try { appendFileSync(join(dir, 'events.jsonl'), `${JSON.stringify({ at: now(), ...event })}\n`); } catch { /* the run matters more than its log */ }
}

let ended = false;
// (A job that exits without saying how it ended: by its exit code.)
if (process.env.WRKR_JOB_DIR) process.on('exit', (code) => { if (!ended) finish(code === 0 || code === 1 ? 'done' : 'failed', { exitCode: code }); }); // (1: it ran and found blocking problems)

/** Inside a job: how it ended. */
export function finish(status, extra = {}) {
  const dir = process.env.WRKR_JOB_DIR;
  if (!dir) return;
  ended = true;
  const f = join(dir, 'job.json');
  const j = read(dir, f);
  if (j) write(f, { ...j, status, ended: now(), ...extra });
  emit({ event: 'end', status, ...extra });
}

/** Every job here, newest first, each with what its events say so far. */
export function listJobs(root) {
  const d = jobsDir(root);
  if (!existsSync(d)) return [];
  return readdirSync(d).sort().reverse().map((id) => readJob(root, id)).filter(Boolean);
}

/**
 * A job and where it is: { ...job, state: running|done|failed|stopped|interrupted, events, now: {check, phase, done, total, label}, counts, elapsed }.
 * A job whose process is gone without an ending was interrupted (a restart, a crash): resume it.
 */
export function readJob(root, id, { tail = 400 } = {}) {
  if (basename(id) !== id) return null; // a name, no way to somewhere else
  const dir = join(jobsDir(root), id);
  const job = read(root, fileOf(root, id));
  if (!job) return null;
  let events = [];
  try { events = readOwn(root, join(dir, 'events.jsonl')).split('\n').filter(Boolean).slice(-tail).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch { /* none yet */ }
  const state = job.status === 'running' && !alive(job.pid) ? 'interrupted' : job.status;
  const cur = { check: null, phase: null, done: 0, total: 0, label: null };
  const counts = {};
  const checks = [];
  const found = [];
  for (const e of events) {
    if (e.event === 'found') found.push({ title: e.title, where: e.where, rule: e.rule });
    if (e.event === 'scope') cur.scope = e.line;
    if (e.event === 'check') { cur.check = e.check; cur.phase = null; cur.done = 0; cur.total = 0; cur.label = null; checks.push({ check: e.check, name: e.name, state: 'running' }); }
    if (e.event === 'checked') { const c = checks.findLast((x) => x.check === e.check); if (c) Object.assign(c, { state: e.status, findings: e.findings, blocking: e.blocking, note: e.note, unproven: !!e.unproven, learned: e.learned ?? 0, gap: e.gap ?? null }); }
    if (e.event === 'phase') { cur.phase = e.name; cur.total = e.total ?? 0; cur.done = 0; cur.unit = e.unit; }
    if (e.event === 'step' || e.event === 'at') { cur.done = e.done ?? cur.done + 1; if (e.total) cur.total = e.total; if (e.label) cur.label = e.label; }
    if (e.event === 'working') { cur.label = e.label; if (e.total) cur.total = e.total; }
    if (e.event === 'count') for (const [k, v] of Object.entries(e)) if (!['event', 'at', 't'].includes(k)) counts[k] = v;
  }
  const end = job.ended ? Date.parse(job.ended) : Date.now();
  return { ...job, state, events, now: cur, checks, counts, found: found.slice(-50), elapsed: Math.round((end - Date.parse(job.started)) / 1000), logFile: join(dir, 'log.txt') };
}

/** A run of ours, to act on. One that came with the project, because somebody committed it, is not: it names a process to stop and a command to run. */
function ourJob(root, id) {
  const j = readJob(root, id), file = fileOf(root, id);
  if (!j) throw new Error(`no job ${id}`);
  if (cameWithProject(dirname(file), 'job.json')) throw Object.assign(new Error(`job ${id} was not started here: it came with the project`), { sentence: true });
  return j;
}

/** Stop a running job. What it learned so far is kept (the long parts save as they go). */
export function stopJob(root, id) {
  const j = ourJob(root, id);
  if (j.state !== 'running') return { ...j, already: true };
  try {
    // (Written down some time ago: by now the number can be another program's. Ours was there within seconds.)
    if (process.platform === 'win32') stopNow(j.pid, { by: Date.parse(j.started) + 10_000 });
    else process.kill(-j.pid, 'SIGTERM');
  } catch { try { process.kill(j.pid, 'SIGTERM'); } catch { /* gone */ } }
  const f = ownPlace(root, fileOf(root, id));
  write(f, { ...read(root, f), status: 'stopped', ended: now() });
  appendFileSync(join(jobsDir(root), id, 'events.jsonl'), `${JSON.stringify({ at: now(), event: 'end', status: 'stopped' })}\n`);
  return readJob(root, id);
}

/** Run a stopped or interrupted job's command again: the long parts go on from what they saved. */
export function resumeJob(root, id) {
  const j = ourJob(root, id);
  if (j.state === 'running') throw new Error(`job ${id} is still running`);
  return startJob(root, j.args, { label: j.label, resumes: id });
}

const clock = (s) => (s < 60 ? `${s} s` : s < 3600 ? `${Math.round(s / 60)} min` : `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min`);

/** One job, said in a few lines (wrkr status). */
export function describeJob(j) {
  const L = [];
  const state = { running: 'running', done: 'done', failed: 'could not finish', stopped: 'stopped', interrupted: 'interrupted (the computer restarted or the run crashed)' }[j.state] ?? j.state;
  L.push(`${j.label}: ${state}, ${clock(j.elapsed)}${j.state === 'running' ? ' so far' : ''}`);
  if (j.now.scope) L.push(`  ${j.now.scope}`);
  for (const c of j.checks) {
    const what = c.state === 'running' ? (j.now.phase ? `${j.now.phase}${j.now.total ? ` ${j.now.done}/${j.now.total}${j.now.unit ? ` ${j.now.unit}` : ''}` : ''}${j.now.label ? `, now ${j.now.label}` : ''}` : 'running')
      : c.state === 'skipped' || c.state === 'error' ? `${c.state}${c.note ? `: ${c.note}` : ''}`
      : `${c.findings ?? 0} problem${c.findings === 1 ? '' : 's'}${c.blocking ? `, ${c.blocking} blocking` : ''}`;
    L.push(`  ${c.name ?? c.check}: ${what}`);
  }
  if (Object.keys(j.counts).length) L.push(`  so far: ${Object.entries(j.counts).map(([k, v]) => `${v} ${k}`).join(', ')}`);
  if (j.state === 'running' && j.found?.length) for (const f of j.found.slice(-5)) L.push(`    found: ${f.title} (${f.where})`);
  if (j.state === 'stopped' || j.state === 'interrupted') L.push(`  What it learned is kept: wrkr resume ${j.id} goes on from there.`);
  return L.join('\n');
}
