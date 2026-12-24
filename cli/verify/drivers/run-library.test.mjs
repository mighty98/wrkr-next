import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { touchedLibrarySurfaces, verifyLibrarySurfaces } from './run-library.js';

const pkg = (dir, obj) => { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'package.json'), JSON.stringify(obj)); };

test('touchedLibrarySurfaces: needs a changed file AND a testCmd', () => {
  const root = '/repo';
  const surfaces = [
    { kind: 'library', workspace: 'has-test', dir: '/repo/packages/has-test', testCmd: 'npm test' },
    { kind: 'library', workspace: 'no-test', dir: '/repo/packages/no-test' }, // no testCmd
    { kind: 'library', workspace: 'untouched', dir: '/repo/packages/untouched', testCmd: 'cargo test' },
  ];
  const touched = touchedLibrarySurfaces(surfaces, ['packages/has-test/src/x.js', 'packages/no-test/src/y.js'], root);
  assert.deepEqual(touched.map((s) => s.workspace), ['has-test']); // no-test has no testCmd; untouched unchanged
});

test('verifyLibrarySurfaces: suite green on base, red on head → caught; base cleaned up', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wrkr-runlib-head-'));
  const wsDir = join(root, 'packages', 'bruno-js');
  pkg(wsDir, { name: 'bruno-js', scripts: { test: 'node --test' } });

  let removed = false;
  const checkout = (_r, _sha, dir) => {
    pkg(join(dir, 'packages', 'bruno-js'), { name: 'bruno-js', scripts: { test: 'node --test' } });
    return { dir, remove: () => { removed = true; rmSync(dir, { recursive: true, force: true }); } };
  };
  const run = (dir) => dir.includes('wrkr-verify-lib')
    ? { exitCode: 0, stdout: 'ok 1 - sends request\n', stderr: '' }               // base green
    : { exitCode: 1, stdout: 'ok 1 - sends request\nnot ok 2 - scripting eval\n# fail 1\n', stderr: '' }; // head red

  try {
    const surfaces = [{ kind: 'library', workspace: 'bruno-js', dir: wsDir, testCmd: 'npm test' }];
    const change = { files: [{ path: 'packages/bruno-js/src/scripting.js' }], mergeBase: 'abc12345' };
    const { findings, notes } = await verifyLibrarySurfaces({ root, change, surfaces, checkout, run });
    assert.equal(findings.length, 1, JSON.stringify(findings, null, 1));
    assert.equal(findings[0].surface, 'library:bruno-js');
    assert.match(findings[0].message, /scripting eval/);
    assert.match(notes[0], /1 regression caught/);
    assert.ok(removed, 'base worktree cleaned up');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('verifyLibrarySurfaces: no touched library → no checkout, no findings', async () => {
  const surfaces = [{ kind: 'web', workspace: 'w', dir: '/repo/w' }];
  let checkedOut = false;
  const checkout = () => { checkedOut = true; return { dir: '/x', remove: () => {} }; };
  const r = await verifyLibrarySurfaces({ root: '/repo', change: { files: [{ path: 'w/app.js' }], mergeBase: 'abc12345' }, surfaces, checkout });
  assert.deepEqual(r.findings, []);
  assert.equal(checkedOut, false);
});
