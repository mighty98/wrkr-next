// The processes a started command has started in turn, on Windows, and stopping exactly those.
//
// Windows keeps for a process the number of the one that started it, also when that one is long gone, and gives numbers
// out again. So a program of the user can carry the number of a process of ours as its parent's, and what follows these
// numbers alone (taskkill /T) would stop it. A child is no older than its parent: that tells them apart.
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';

const LIST = 'Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate';
// (Until nobody is left: one may be started while the others are being stopped.)
const STOP = `function Stop-Own($roots) { $own = @{}; do { $new = 0; $all = @(${LIST});
  foreach ($p in $all) { if ($roots -contains $p.ProcessId -and -not $own.ContainsKey([int]$p.ProcessId)) { $own[[int]$p.ProcessId] = $p.CreationDate; $new++; Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue } }
  do { $more = 0; foreach ($p in $all) { $up = $own[[int]$p.ParentProcessId]; if ($up -and $p.CreationDate -ge $up -and -not $own.ContainsKey([int]$p.ProcessId)) { $own[[int]$p.ProcessId] = $p.CreationDate; $more++; $new++; Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue } } } while ($more) } while ($new) }`;
const SHELL = ['-NoProfile', '-NonInteractive', '-Command'];

/**
 * Stop a process and all it started, now; for when there is no later. by: when it was started at the latest, for a number
 * that was only written down: whatever has that number and is younger is not what it was.
 */
export const stopNow = (pid, { by = null } = {}) => {
  const stop = `Stop-Own ${Number(pid)}`, last = `[DateTimeOffset]::FromUnixTimeMilliseconds(${Math.ceil(Number(by))}).UtcDateTime`;
  const run = by === null ? stop : `$p = ${LIST} -Filter 'ProcessId=${Number(pid)}'; if ($p -and $p.CreationDate.ToUniversalTime() -le ${last}) { ${stop} }`;
  spawnSync('powershell.exe', [...SHELL, `${STOP}; ${run}`], { windowsHide: true, stdio: 'ignore', timeout: 30_000 });
};

/** Stop all this process has started, now: for when it is told to go in the middle of something. */
export function stopStarted() {
  if (process.platform !== 'win32') { for (const p of treeOf(here(), process.pid)) if (p !== process.pid) { try { process.kill(p, 'SIGKILL'); } catch { /* gone */ } } return; }
  const kids = `$me = ${LIST} -Filter 'ProcessId=${process.pid}'; $kids = @(${LIST} -Filter 'ParentProcessId=${process.pid}' | Where-Object { $_.ProcessId -ne $PID -and $_.CreationDate -ge $me.CreationDate } | ForEach-Object { $_.ProcessId }); if ($kids) { Stop-Own $kids }`;
  spawnSync('powershell.exe', [...SHELL, `${STOP}; ${kids}`], { windowsHide: true, stdio: 'ignore', timeout: 30_000 });
}

// Starting PowerShell takes longer than what it is asked, so one stays, for as long as we do.
let helper = null, batch = null;
const waiting = [];
function start() {
  const p = spawn('powershell.exe', [...SHELL, `${STOP}; while ($null -ne ($l = [Console]::In.ReadLine())) { try { Stop-Own ([int[]]$l.Split(' ')) } catch { }; [Console]::Out.WriteLine('done') }`], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  let text = '';
  p.stdout.on('data', (b) => { text += b; for (let i; (i = text.indexOf('\n')) >= 0; text = text.slice(i + 1)) waiting.shift()?.(true); });
  p.stdin.on('error', () => {});
  const gone = () => { if (helper === p) helper = null; waiting.splice(0).forEach((f) => f(false)); };
  p.once('error', gone).once('exit', gone);
  p.unref(); p.stdout.unref(); p.stdin.unref();
  return p;
}
/** Elsewhere than on Windows: every process here that still does something, [{ pid, up, group }]. (One that has ended and whose end nobody has read yet, Z, holds nothing any more.) */
function here() {
  const of = (pid, up, group, state) => (state[0] === 'Z' ? [] : [{ pid: +pid, up: +up, group: +group }]);
  if (process.platform !== 'linux') return spawnSync('ps', ['-axo', 'pid=,ppid=,pgid=,stat='], { encoding: 'utf8' }).stdout.split('\n').map((l) => l.trim().split(/\s+/)).filter((l) => l.length > 3).flatMap((l) => of(...l));
  // (Its name stands in brackets, and may have any sign in it.)
  return readdirSync('/proc').filter((n) => /^\d+$/.test(n)).flatMap((n) => { try { const s = readFileSync(`/proc/${n}/stat`, 'utf8'), [state, up, group] = s.slice(s.lastIndexOf(')') + 2).split(' '); return of(n, up, group, state); } catch { return []; } });
}
const gone = (child) => !child?.pid || child.exitCode !== null || child.signalCode !== null;
/**
 * Elsewhere than on Windows: who lives of a program we started: itself, its group where it leads one, all it started that has
 * left it, and of those known before (`had`) whoever is left: [{ pid, up, group }].
 */
export function familyOf(child, had = new Set()) {
  const list = here(), { pid } = child, before = list.filter((p) => p.pid !== pid && had.has(p.pid));
  // (A number is given out again when nobody has it any more, as a program or as a group: ours has gone, so whoever has it now is somebody else.)
  if (gone(child) && list.some((p) => p.pid === pid)) return before;
  const tree = treeOf(list, pid); return list.filter((p) => p.group === pid || tree.has(p.pid) || had.has(p.pid));
}

// ---- ending a program we started, with all that came of it. Everybody who starts one ends it here. ----

export const GRACE_MS = 5000;   // to end by itself what it is doing; whoever is still there then is ended, and has as long again to be gone
const pause = (ms) => new Promise((ok) => setTimeout(ok, ms)), lives = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const known = new WeakMap(), ends = new WeakMap();   // while one is being ended: who belongs to it, and how it comes out
/** Tells every one of them, whether the program leads a group or not, and gives who they were. */
export function tellAll(child, how, had = known.get(child)) {
  if (process.platform === 'win32') { if (!gone(child)) stopNow(child.pid); return []; }
  const all = familyOf(child, had), say = (n) => { try { process.kill(n, how); } catch { /* gone, or not ours to stop: who is left is looked at */ } };
  if (all.some((p) => p.group === child.pid)) say(-child.pid);   // (at one go, so that none is started in between)
  for (const p of all) if (p.group !== child.pid) say(p.pid);
  return all;
}
/**
 * Tells them to end, at once, and waits until nobody is left; nothing else has to wait meanwhile. Gone is it when nobody
 * lives of all that came of the program, and not when that has ended itself: a shell goes when it is told to, and what it
 * started may stay and go on serving. Gives the numbers of those that could not be ended.
 */
export function end(child) {
  if (!child?.pid) return Promise.resolve([]);   // it was never there
  if (!ends.has(child)) ends.set(child, ending(child).then((left) => { if (left.length) ends.delete(child); return left; }));
  return ends.get(child);
}
async function ending(child) {
  let left = [];
  const t = Date.now(), late = (ms) => Date.now() - t >= ms;
  if (process.platform === 'win32') {
    if (!gone(child) && lives(child.pid)) await stopTree(child.pid);
    while (!gone(child) && lives(child.pid) && !late(2 * GRACE_MS)) await pause(20);
    if (!gone(child) && lives(child.pid)) left = [child.pid];
  } else {
    const had = new Set(), add = (list) => { for (const p of list) had.add(p.pid); return list; };
    known.set(child, had);
    // (While they have ended, asking for their numbers says so. One that has ended and is not cleared away still has one: the list says that.)
    const rest = () => (lives(-child.pid) || [...had].some(lives) ? add(familyOf(child, had)) : []);
    add(tellAll(child, 'SIGTERM'));
    // (And until we have read its own end: before that nobody runs any more, but the number is still taken.)
    while (((left = rest().map((p) => p.pid)).length || !gone(child)) && !late(2 * GRACE_MS)) { if (late(GRACE_MS)) add(tellAll(child, 'SIGKILL')); await pause(20); }
    if (!left.length) known.delete(child);
  }
  // (Who has left the group may still hold the other end of these: nobody listens any more.)
  child.stdout?.destroy(); child.stderr?.destroy();
  return left;
}
/** The same, also for when there is no later: all are told before this returns, on Windows ended. Who could not be ended is said. */
export async function killTree(child) {
  if (process.platform === 'win32') tellAll(child);
  const left = await end(child);
  if (left.length) process.stderr.write(`wrkr: ${stillThere(child, left)}\n`);
  return left;
}
export const stillThere = (child, left) => `\`${child.spawnargs?.at(-1) ?? child.spawnfile}\` was started here and could not be ended: process ${left.join(', ')} still runs`;

/** The ports of this machine somebody listens on now: a Set. */
export function listening() {
  if (process.platform === 'linux') return new Set(['tcp', 'tcp6'].flatMap((f) => { try { return readFileSync(`/proc/net/${f}`, 'utf8').split('\n').slice(1).map((l) => l.trim().split(/\s+/)).filter((l) => l[3] === '0A').map((l) => parseInt(l[1].split(':')[1], 16)); } catch { return []; } }));
  // (Its words for the states are in the language of the computer: who listens has nobody at the other end.)
  const said = spawnSync('netstat', ['-an'], { encoding: 'utf8', windowsHide: true, maxBuffer: 1 << 26 }).stdout ?? '';
  return new Set([...said.matchAll(/^\s*tcp\S*\s+(?:\d+\s+\d+\s+)?\S*[.:](\d+)\s+\S*[.:](?:0|\*)\s/gim)].map((m) => +m[1]));
}

/** Stop a process and all it started; resolves when they are gone. */
export async function stopTree(pid) {
  if (process.platform !== 'win32') { for (const p of treeOf(here(), Number(pid))) { try { process.kill(p, 'SIGKILL'); } catch { /* gone */ } } return; }
  // (the two versions are stopped together: one look at all processes does for both)
  if (!batch) {
    const pids = [];
    batch = { pids, done: new Promise((done) => setImmediate(() => {
      batch = null; helper ??= start();
      helper.stdout.ref();   // a pipe nobody waits for would let us end before the answer
      waiting.push(done); helper.stdin.write(`${pids.join(' ')}\n`);
    })) };
  }
  batch.pids.push(Number(pid));
  const ok = await batch.done;
  if (!waiting.length) helper?.stdout.unref();
  if (!ok) stopNow(pid);
}

/** Of a list [{ pid, up, since }], the process `root` and all it started: a Set of numbers. since: when it was started, where the system says so. */
export function treeOf(list, root) {
  const at = new Map(list.map((p) => [p.pid, p])), own = new Set([root]);
  for (let n = -1; n !== own.size;) { n = own.size; for (const p of list) if (own.has(p.up) && !(p.since < at.get(p.up)?.since)) own.add(p.pid); }
  return own;
}
