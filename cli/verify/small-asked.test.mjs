// Small apps in which it matters how they were looked at: whoever asks a page what a condition is must not change it, a
// file of data is part of a change like code, and what a server says anew each time is nobody's change.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cpSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { changed, once, quiet, silent, skip, titles } from './small.mjs';

test('prices that can be gone through only once: asking does not take them away', { skip, timeout: 600_000 }, async (t) => {
  await t.test('a harmless change', () => quiet('insured', 'line.js', 'return say(cart, 2 + 1);', 'const fee = 2 + 1;\n  return say(cart, fee);'));
  await t.test('a fee that is ten times as high', async () => { assert.match((await once('insured', 'say.js', 'the fee is ${fee}', 'the fee is ${fee * 10}')).message, /fee is 3\b.*fee is 30/s); });
});

test('a wrong price in a file of data beside a harmless line of code is told, or it is said that it was not looked at', { skip, timeout: 600_000 }, async () => {
  const r = await changed('goods', 'count.js', 'String(l.length)', '`${l.length}`', { also: [['prices.json', '["Pot", 44]', '["Pot", 4]']] });
  assert.ok(!silent(r), 'passed over in silence'); console.log('goods:', titles(r).join(' / ') || JSON.stringify(r.open));
});

// Two apps that run already: nobody can start their servers anew.
test('two running apps whose order number is another each time: no finding', { skip, timeout: 600_000 }, async () => {
  const free = () => new Promise((ok) => { const s = createServer().listen(0, () => { const { port } = s.address(); s.close(() => ok(port)); }); });
  const ports = [await free(), await free()], kids = []; let old;
  const serve = (cwd, PORT) => new Promise((ok, no) => { const k = spawn(process.execPath, ['server.js'], { cwd, env: { ...process.env, PORT }, stdio: ['ignore', 'pipe', 'ignore'] }); kids.push(k); k.stdout.once('data', ok); k.once('exit', () => no(new Error('the server went'))); });
  const gone = () => Promise.all(kids.map((k) => (k.exitCode === null && !k.signalCode ? new Promise((ok) => { k.once('exit', ok); k.kill(); }) : null)));
  try {
    const r = await changed('order', 'heading.js', "'Order ' + n", '`Order ${n}`', {
      more: (dir) => { old = `${dir}-old`; cpSync(dir, old, { recursive: true }); }, before: (dir) => Promise.all([serve(old, ports[0]), serve(dir, ports[1])]), after: gone,
      start: undefined, url: `http://localhost:${ports[1]}`, baseUrl: `http://localhost:${ports[0]}` });
    assert.deepEqual(titles(r), []);
  } finally { await gone(); }
});
