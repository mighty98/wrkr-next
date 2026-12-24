// WRKR_WORLD_TRACE=1: log every child process the world engine starts that takes 0.5 s or more (command, first
// arguments, seconds) to stderr, so a slow gate shows where its time went. Imported first by run.mjs, before the
// engine binds node:child_process.
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';

if (process.env.WRKR_WORLD_TRACE === '1') {
  const t00 = Date.now();
  const label = (cmd, args) => `${String(cmd).split('/').pop()} ${(args ?? []).filter((a) => typeof a === 'string').slice(0, 4).join(' ')}`.slice(0, 140);
  const note = (what, t0) => { const ms = Date.now() - t0; if (ms >= 500) process.stderr.write(`trace +${Math.round((t0 - t00) / 1000)}s ${(ms / 1000).toFixed(1)}s ${what}\n`); };
  const { spawn, execFile, spawnSync, execFileSync } = cp;
  cp.spawn = function (cmd, args, ...rest) { const t0 = Date.now(), child = spawn.call(this, cmd, args, ...rest); child.once('close', () => note(label(cmd, args), t0)); return child; };
  cp.execFile = function (cmd, args, ...rest) { const t0 = Date.now(), child = execFile.call(this, cmd, args, ...rest); child.once('close', () => note(label(cmd, args), t0)); return child; };
  cp.spawnSync = function (cmd, args, ...rest) { const t0 = Date.now(); try { return spawnSync.call(this, cmd, args, ...rest); } finally { note(label(cmd, args), t0); } };
  cp.execFileSync = function (cmd, args, ...rest) { const t0 = Date.now(); try { return execFileSync.call(this, cmd, args, ...rest); } finally { note(label(cmd, args), t0); } };
  syncBuiltinESMExports();
}
