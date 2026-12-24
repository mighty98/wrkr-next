// The processes a started command has started in turn, on Windows, and stopping exactly those.
//
// Windows keeps for a process the number of the one that started it, also when that one is long gone, and gives numbers
// out again. So a program of the user can carry the number of a process of ours as its parent's, and what follows these
// numbers alone (taskkill /T) would stop it. A child is no older than its parent: that tells them apart.
import { spawn, spawnSync } from 'node:child_process';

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
/** Stop a process and all it started; resolves when they are gone. */
export async function stopTree(pid) {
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
