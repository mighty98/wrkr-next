// Stopping what we started, and only that (Windows; elsewhere a process group does it).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { stopNow } from './processes.js';

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('a number that was written down stops only the program that had it then', { skip: process.platform !== 'win32' }, async () => {
  // a program that starts another, as a dev server does
  const child = spawn(process.execPath, ['-e', "const c = require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']); console.log(c.pid); setInterval(() => {}, 1000)"], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  const inner = Number(String(await new Promise((ok) => child.stdout.once('data', ok)))), started = Date.now();
  try {
    stopNow(child.pid, { by: started - 60_000 }); // the one we knew was there a minute ago: this is another
    assert.ok(alive(child.pid) && alive(inner), 'somebody else has the number now, and is left alone');
    stopNow(child.pid, { by: started + 10_000 });
    assert.ok(!alive(child.pid) && !alive(inner), 'ours is stopped, with what it started');
  } finally { child.kill(); try { process.kill(inner); } catch { /* gone */ } }
});
