import { test } from 'node:test';
import assert from 'node:assert/strict';
import { driveGui, guiDifferences, drivableGuiFrameworks, normalize } from './gui.js';

const obs = (o = {}) => ({ launched: true, windows: 1, title: 't', text: 'Hello', controls: 3, pageErrors: [], ...o });

test('drivableGuiFrameworks includes electron', () => {
  assert.ok(drivableGuiFrameworks().includes('electron'));
});

test('driveGui uses an injected launcher and never loads Playwright', async () => {
  const r = await driveGui('/app', 'main.js', { launch: async (dir, entry) => obs({ title: `${dir}:${entry}` }) });
  assert.equal(r.launched, true);
  assert.equal(r.title, '/app:main.js');
});

test('driveGui turns a launcher throw into launched:false (never throws)', async () => {
  const r = await driveGui('/app', 'main.js', { launch: async () => { throw new Error('electron missing'); } });
  assert.equal(r.launched, false);
  assert.match(r.error, /electron missing/);
});

test('driveGui: unknown framework, no launcher AND no run → unsupported, not a crash', async () => {
  const r = await driveGui('/app', 'main.js', { framework: 'qt' });
  assert.equal(r.launched, false);
  assert.equal(r.unsupported, true);
});

test('driveGui generic tier: any framework with a run command gets a crash-smoke', async () => {
  const spawn = async () => ({ exited: false, exitCode: null, stderr: '' }); // stayed alive to the window
  const r = await driveGui('/app', null, { framework: 'qt', run: './app', spawn });
  assert.equal(r.launched, true);
  assert.equal(r.tier, 'process');
});

test('driveGui generic tier: a crash confirmed on TWO runs → launched:false', async () => {
  let calls = 0;
  const spawn = async () => { calls++; return { exited: true, exitCode: 1, stderr: 'thread panicked' }; };
  const r = await driveGui('/app', null, { framework: 'tauri', run: 'npm run tauri dev', spawn });
  assert.equal(r.launched, false);
  assert.equal(calls, 2); // confirmed, not flagged on the first failure
  assert.match(r.error, /panicked/);
});

test('driveGui generic tier: a one-off crash (flake) is NOT flagged (0 false alarm)', async () => {
  let calls = 0;
  const spawn = async () => { calls++; return calls === 1 ? { exited: true, exitCode: 1, stderr: 'flake' } : { exited: false, exitCode: null, stderr: '' }; };
  const r = await driveGui('/app', null, { framework: 'tauri', run: 'npm run dev', spawn });
  assert.equal(r.launched, true); // second run stayed alive → treated as launched
});

test('guiDifferences: launches on base, fails on head → high', () => {
  const f = guiDifferences(obs(), obs({ launched: false, error: 'boom' }), { workspace: 'bruno' });
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'high');
  assert.match(f[0].title, /fails to launch/);
});

test('guiDifferences: base renders, head blank → high', () => {
  const f = guiDifferences(obs(), obs({ text: '', controls: 0 }), { workspace: 'bruno' });
  assert.equal(f.length, 1);
  assert.match(f[0].title, /renders blank/);
});

test('guiDifferences: base has a window, head opens none → high', () => {
  const f = guiDifferences(obs({ windows: 1 }), obs({ windows: 0, text: '', controls: 0 }), { workspace: 'bruno' });
  assert.equal(f.length, 1);
  assert.match(f[0].title, /opens no window/);
});

test('guiDifferences: a renderer error new on head → high', () => {
  const f = guiDifferences(obs({ pageErrors: [] }), obs({ pageErrors: ['TypeError: x is not a function'] }), { workspace: 'bruno' });
  assert.equal(f.length, 1);
  assert.match(f[0].title, /runtime error/);
});

test('guiDifferences: identical observations → no finding (0 false alarm)', () => {
  assert.deepEqual(guiDifferences(obs(), obs(), { workspace: 'bruno' }), []);
});

test('guiDifferences: cosmetic text change, both render → no finding', () => {
  assert.deepEqual(guiDifferences(obs({ text: 'Welcome' }), obs({ text: 'Welcome back', controls: 4 }), { workspace: 'bruno' }), []);
});

test('guiDifferences: an error already present on the base is not re-flagged', () => {
  const e = ['Warning: deprecated API'];
  assert.deepEqual(guiDifferences(obs({ pageErrors: e }), obs({ pageErrors: e }), { workspace: 'bruno' }), []);
});

test('guiDifferences: base never launched → no finding (cannot attribute)', () => {
  assert.deepEqual(guiDifferences(obs({ launched: false }), obs({ launched: false }), { workspace: 'bruno' }), []);
});

test('normalize masks timestamps, timings, paths and addresses', () => {
  const s = normalize('crash at 2026-12-16T08:30:00Z after 1200ms in C:\\app\\main.js @0xdeadBEEF');
  assert.ok(!/2026-12-16/.test(s) && !/1200ms/.test(s) && !/main\.js/.test(s) && !/0xdead/i.test(s), s);
});

test('GUI crash-smoke leaves nothing running: the server its command started is stopped too', async () => {
  const { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } = await import('node:fs'), { tmpdir } = await import('node:os'), { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'wrkr-gui-'));
  writeFileSync(join(dir, 'app.js'), "require('fs').writeFileSync('pid', String(process.pid)); setInterval(() => {}, 1000);\n");
  try {
    const r = await driveGui(dir, null, { framework: 'none', run: 'node app.js', timeout: 2500 });
    assert.equal(r.launched, true);
    assert.ok(existsSync(join(dir, 'pid')));
    await new Promise((ok) => setTimeout(ok, 500));
    assert.throws(() => process.kill(Number(readFileSync(join(dir, 'pid'), 'utf8')), 0), 'the process is gone');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
