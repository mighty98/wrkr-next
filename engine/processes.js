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
/** Elsewhere than on Windows: who lives of what was started as a group of its own: its group, what it started that has left it, and of those known before (`had`) whoever is left: [{ pid, up, group }]. */
export function familyOf(pid, had = new Set()) { const list = here(), tree = treeOf(list, pid); return list.filter((p) => p.group === pid || tree.has(p.pid) || had.has(p.pid)); }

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
