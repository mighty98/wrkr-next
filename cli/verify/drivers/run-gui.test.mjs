import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { touchedGuiSurfaces, verifyGuiSurfaces } from './run-gui.js';

test('touchedGuiSurfaces: rich (Electron+entry) or generic (run command), diff-guided', () => {
  const root = '/repo';
  const surfaces = [
    { kind: 'gui', framework: 'electron', entry: 'main.js', workspace: 'app', dir: '/repo/packages/app' },            // rich
    { kind: 'gui', framework: 'electron', entry: null, run: null, workspace: 'noentry', dir: '/repo/packages/noentry' }, // neither → not drivable
    { kind: 'gui', framework: 'tauri', entry: null, run: 'npm run dev', workspace: 'tau', dir: '/repo/packages/tau' },  // generic
    { kind: 'gui', framework: 'electron', entry: 'm.js', workspace: 'untouched', dir: '/repo/packages/untouched' },     // not changed
  ];
  const touched = touchedGuiSurfaces(surfaces, ['packages/app/x.js', 'packages/tau/y.js'], root);
  assert.deepEqual(touched.map((s) => s.workspace).sort(), ['app', 'tau']);
});

test('verifyGuiSurfaces: rich tier: Electron renders on base, blank on head → finding; cleaned up', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wrkr-gui-root-'));
  try {
    const wsDir = join(root, 'packages', 'gui');
    mkdirSync(wsDir, { recursive: true });
    let removed = false;
    const checkout = async (_r, _b, dir) => { mkdirSync(join(dir, 'packages', 'gui'), { recursive: true }); return { dir, remove: async () => { removed = true; } }; };
    const launch = async (appDir) => appDir.includes('wrkr-verify-gui')
      ? { launched: true, windows: 1, title: 't', text: 'Hello', controls: 3, pageErrors: [] }
      : { launched: true, windows: 1, title: 't', text: '', controls: 0, pageErrors: [] };
    const res = await verifyGuiSurfaces({
      root,
      change: { base: 'HEAD~1', files: ['packages/gui/src/x.js'] },
      surfaces: [{ kind: 'gui', framework: 'electron', entry: 'main.js', workspace: 'gui', dir: wsDir }],
      checkout, launch,
    });
    assert.equal(res.findings.length, 1);
    assert.match(res.findings[0].title, /renders blank/);
    assert.equal(removed, true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('verifyGuiSurfaces: generic tier: a Tauri app that crashes on head → finding', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wrkr-gui-root-'));
  try {
    const wsDir = join(root, 'packages', 'tau');
    mkdirSync(wsDir, { recursive: true });
    const checkout = async (_r, _b, dir) => { mkdirSync(join(dir, 'packages', 'tau'), { recursive: true }); return { dir, remove: async () => {} }; };
    // base (checkout path carries 'wrkr-verify-gui') stays alive; head crashes on both runs.
    const spawn = async (appDir) => appDir.includes('wrkr-verify-gui')
      ? { exited: false, exitCode: null, stderr: '' }
      : { exited: true, exitCode: 101, stderr: 'thread main panicked' };
    const res = await verifyGuiSurfaces({
      root,
      change: { base: 'b', files: ['packages/tau/src/main.rs'] },
      surfaces: [{ kind: 'gui', framework: 'tauri', entry: null, run: 'npm run tauri dev', workspace: 'tau', dir: wsDir }],
      checkout, spawn,
    });
    assert.equal(res.findings.length, 1);
    assert.match(res.findings[0].title, /fails to launch/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('verifyGuiSurfaces: no touched GUI → no checkout, no findings; truly-undrivable frameworks noted', async () => {
  let checkoutCalled = false;
  const checkout = async () => { checkoutCalled = true; return { dir: 'x', remove: async () => {} }; };
  const res = await verifyGuiSurfaces({
    root: '/repo',
    change: { base: 'b', files: ['src/unrelated.js'] },
    surfaces: [{ kind: 'gui', framework: 'qt', entry: null, run: null, workspace: 'q', dir: '/repo' }], // no launcher, no run
    checkout,
  });
  assert.equal(checkoutCalled, false);
  assert.deepEqual(res.findings, []);
  assert.ok(res.notes.some((n) => /qt/.test(n) && /not driven/.test(n)), res.notes.join(' | '));
});
