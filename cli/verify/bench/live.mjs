// Runs a command and says every ten seconds how the machine is while it runs: by the clock, how much of it is at work, the
// memory that is free, and which programs live and work, ours (what the command started) and the busiest of the others.
// A program of its own, so it goes on when what it looks at stands still; how long the look itself took is said as well.
//   node cli/verify/bench/live.mjs node --test cli/verify/small-ways.test.mjs
import { spawn } from 'node:child_process';
import { cpus, freemem, totalmem } from 'node:os';
import { treeOf } from '../../../engine/processes.js';

const EVERY = 10_000, WIN = process.platform === 'win32';
const run = (cmd, args) => new Promise((ok) => { let out = ''; const p = spawn(cmd, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }); p.stdout.on('data', (b) => { out += b; }); p.on('error', () => ok('')); p.on('close', () => ok(out)); });
const ASK = "Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate,KernelModeTime,UserModeTime,WorkingSetSize,Name | % { \"$($_.ProcessId) $($_.ParentProcessId) $($_.CreationDate.Ticks) $($_.KernelModeTime + $_.UserModeTime) $($_.WorkingSetSize) $($_.Name)\" }";
/** Every process: [{ pid, up, since?, worked: seconds of a processor so far, bytes, name }]. */
async function here() {
  if (WIN) return (await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ASK])).split(/\r?\n/).flatMap((l) => { const [pid, up, since, worked, bytes, ...name] = l.trim().split(' '); return name.length ? [{ pid: +pid, up: +up, since: since ? +since : undefined, worked: +worked / 1e7, bytes: +bytes, name: name.join(' ') }] : []; });
  const seconds = (t) => t.split(/[-:]/).reduce((n, x, i, l) => n * (l.length === 4 && i === 1 ? 24 : 60) + +x, 0);
  return (await run('ps', ['-axo', 'pid=,ppid=,time=,rss=,comm='])).split('\n').flatMap((l) => { const [pid, up, time, kb, ...name] = l.trim().split(/\s+/); return name.length ? [{ pid: +pid, up: +up, worked: seconds(time), bytes: +kb * 1024, name: name.join(' ').split('/').pop() }] : []; });
}
const MB = (n) => `${Math.round(n / 1048576)} MB`, clock = () => new Date().toISOString().slice(11, 19), one = (n) => n.toFixed(1);
const spent = () => cpus().reduce((s, { times: t }) => ({ idle: s.idle + t.idle, all: s.all + t.user + t.nice + t.sys + t.idle + t.irq }), { idle: 0, all: 0 });

const [cmd, ...args] = process.argv.slice(2), child = spawn(cmd, args, { stdio: 'inherit' });
let had = null, was = spent(), at = Date.now(), over = false;
async function look() {
  const t = Date.now(), list = await here(), took = Date.now() - t, now = spent(), s = (t - at) / 1000, all = now.all - was.all;
  const own = treeOf(list, child.pid), rate = (p) => (had ? Math.max(0, p.worked - (had.get(`${p.pid} ${p.since}`) ?? 0)) / s : 0), groups = (l) => [...Map.groupBy(l, (p) => p.name)].map(([name, x]) => ({ name, n: x.length, bytes: x.reduce((n, p) => n + p.bytes, 0), rate: x.reduce((n, p) => n + rate(p), 0) })).sort((a, b) => b.rate - a.rate || b.bytes - a.bytes);
  const said = (g) => `${g.n} ${g.name} ${had ? `${one(g.rate)} processors ` : ''}${MB(g.bytes)}`;
  console.log(`LIVE ${clock()}: ${all ? Math.round(100 * (1 - (now.idle - was.idle) / all)) : '?'}% of ${cpus().length} processors at work, ${MB(freemem())} of ${MB(totalmem())} free; ours: ${groups(list.filter((p) => own.has(p.pid))).map(said).join(', ') || 'none'}; others: ${groups(list.filter((p) => !own.has(p.pid) && p.pid !== process.pid)).filter((g) => g.name !== 'System Idle Process').slice(0, 4).map(said).join(', ')}; ${list.length} processes in all; asking took ${one(took / 1000)} s`);
  had = new Map(list.map((p) => [`${p.pid} ${p.since}`, p.worked])); was = now; at = t;
}
child.on('exit', (code) => { over = true; process.exitCode = code ?? 1; });
child.on('error', (e) => { over = true; console.error(e.message); process.exitCode = 1; });
while (!over) { await look(); for (let i = 0; i < EVERY / 200 && !over; i++) await new Promise((ok) => setTimeout(ok, 200)); }
await look();   // what is left of it now
