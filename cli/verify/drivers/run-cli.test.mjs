import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { touchedCliSurfaces, verifyCliSurfaces } from './run-cli.js';

test('touchedCliSurfaces: only CLI workspaces with a changed file (diff-guided)', () => {
  const root = '/repo';
  const surfaces = [
    { kind: 'cli', workspace: 'a', dir: '/repo/packages/a', entry: 'bin.js' },
    { kind: 'cli', workspace: 'b', dir: '/repo/packages/b', entry: 'bin.js' },
    { kind: 'web', workspace: 'w', dir: '/repo/packages/w' },
  ];
  const touched = touchedCliSurfaces(surfaces, ['packages/a/src/x.js'], root);
  assert.deepEqual(touched.map((s) => s.workspace), ['a']);
});

test('touchedCliSurfaces: a root-level bin is always touched', () => {
  const surfaces = [{ kind: 'cli', workspace: 'root', dir: '/repo', entry: 'cli.js' }];
  assert.equal(touchedCliSurfaces(surfaces, ['anything.js'], '/repo').length, 1);
});

test('verifyCliSurfaces: a bin that breaks on head is caught; base worktree cleaned up', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wrkr-runcli-head-'));
  const wsDir = join(root, 'packages', 'the-cli');
  mkdirSync(join(wsDir, 'bin'), { recursive: true });
  writeFileSync(join(wsDir, 'bin', 'bru.js'), '// head bin'); // existsSync must pass; behaviour is mocked

  let removed = false;
  // mock checkout: populate the base worktree dir so existsSync(baseBin) passes
  const checkout = (_r, _sha, dir) => {
    mkdirSync(join(dir, 'packages', 'the-cli', 'bin'), { recursive: true });
    writeFileSync(join(dir, 'packages', 'the-cli', 'bin', 'bru.js'), '// base bin');
    return { dir, remove: () => { removed = true; rmSync(dir, { recursive: true, force: true }); } };
  };
  // mock run: base clean, head throws on `add --help`
  const run = (dir, _bin, argv) => {
    const isBase = dir.includes('wrkr-verify-cli');
    const a = argv.join(' ');
    if (a === '--help') return { exitCode: 0, stdout: 'Usage\n\nCommands:\n  add\n  list\n', stderr: '' };
    if (a === '--version') return { exitCode: 0, stdout: '1.0.0', stderr: '' };
    if (a === 'add --help') return isBase ? { exitCode: 0, stdout: 'add help', stderr: '' } : { exitCode: 1, stdout: '', stderr: 'Error: boom cannot find module' };
    return { exitCode: 0, stdout: `${a} help`, stderr: '' };
  };

  try {
    const surfaces = [{ kind: 'cli', workspace: '@mono/cli', dir: wsDir, command: 'bru', run: { cmd: 'node', baseArgs: ['bin/bru.js'] } }];
    const change = { files: [{ path: 'packages/the-cli/bin/bru.js' }], mergeBase: 'abc12345' };
    const { findings, notes } = await verifyCliSurfaces({ root, change, surfaces, checkout, run });
    assert.equal(findings.length, 1, JSON.stringify(findings, null, 1));
    assert.equal(findings[0].severity, 'high');
    assert.equal(findings[0].surface, 'cli:@mono/cli');
    assert.match(findings[0].title, /Broken: bru add --help/);
    assert.match(notes[0], /1 regression caught/);
    assert.ok(removed, 'base worktree was cleaned up');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('verifyCliSurfaces: no touched CLI surface → no work, no findings', async () => {
  const surfaces = [{ kind: 'web', workspace: 'w', dir: '/repo/w' }];
  const change = { files: [{ path: 'w/app.js' }], mergeBase: 'abc12345' };
  let checkedOut = false;
  const checkout = () => { checkedOut = true; return { dir: '/x', remove: () => {} }; };
  const r = await verifyCliSurfaces({ root: '/repo', change, surfaces, checkout });
  assert.deepEqual(r.findings, []);
  assert.equal(checkedOut, false, 'must not check out the base when nothing CLI is touched');
});
