import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseFailures, driveLibrary, libraryDifferences } from './library.js';

test('parseFailures: TAP not-ok lines and a fail count', () => {
  const tap = 'ok 1 - sends headers\nnot ok 2 - request body is sent\nnot ok 3 - query is encoded\n# fail 2\n';
  const f = parseFailures(tap);
  assert.deepEqual(f.names, ['request body is sent', 'query is encoded']);
  assert.equal(f.count, 2);
});

test('parseFailures: a green suite has no failures', () => {
  assert.deepEqual(parseFailures('ok 1 - a\nok 2 - b\n# pass 2\n').names, []);
});

// Injected `run`: base passes, head fails a request test.
function runner({ baseExit, headExit, baseOut = '', headOut = '' }) {
  return (dir) => dir.includes('BASE')
    ? { exitCode: baseExit, stdout: baseOut, stderr: '' }
    : { exitCode: headExit, stdout: headOut, stderr: '' };
}

test('libraryDifferences: suite green on base, red on head → high finding', () => {
  const run = runner({ baseExit: 0, headExit: 1, baseOut: 'ok 1 - a\nok 2 - b\n', headOut: 'ok 1 - a\nnot ok 2 - request body is sent\n# fail 1\n' });
  const obs = driveLibrary('/repo-BASE/bruno-js', '/repo/bruno-js', 'npm test', { run });
  const f = libraryDifferences(obs, { workspace: 'bruno-js', file: 'packages/bruno-js/src/request.js' });
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'high');
  assert.equal(f[0].surface, 'library:bruno-js');
  assert.match(f[0].message, /request body is sent/);
});

test('libraryDifferences: both green → no finding (0 false alarm)', () => {
  const run = runner({ baseExit: 0, headExit: 0, baseOut: 'ok 1\n', headOut: 'ok 1\n' });
  assert.deepEqual(libraryDifferences(driveLibrary('/x-BASE', '/x', 'npm test', { run }), { workspace: 'lib' }), []);
});

test('libraryDifferences: base already red, head adds a NEW failure → flagged', () => {
  const run = runner({ baseExit: 1, headExit: 1,
    baseOut: 'not ok 1 - flaky preexisting\n', headOut: 'not ok 1 - flaky preexisting\nnot ok 2 - scripting eval broke\n' });
  const f = libraryDifferences(driveLibrary('/x-BASE', '/x', 'npm test', { run }), { workspace: 'bruno-js' });
  assert.equal(f.length, 1);
  assert.match(f[0].message, /scripting eval broke/);
});

test('libraryDifferences: base red, head SAME reds → not flagged (0 false alarm on a red base)', () => {
  const run = runner({ baseExit: 1, headExit: 1, baseOut: 'not ok 1 - preexisting\n', headOut: 'not ok 1 - preexisting\n' });
  assert.deepEqual(libraryDifferences(driveLibrary('/x-BASE', '/x', 'npm test', { run }), { workspace: 'lib' }), []);
});

test('driveLibrary: a suite that prints a lot is heard to its end', async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs'), { tmpdir } = await import('node:os'), { join } = await import('node:path');
  const dirs = ['0', '1'].map((code) => { const d = mkdtempSync(join(tmpdir(), 'wrkr-lib-long-')); writeFileSync(join(d, 't.js'), `process.stdout.write('word '.repeat(400000) + '\\n${code === '1' ? 'not ok 1 - the last one' : 'ok 1 - the last one'}\\n', () => process.exit(${code}));`); return d; });
  try { assert.match(libraryDifferences(driveLibrary(...dirs, 'node t.js'))[0].message, /its tests fail \(exit 1\) where the base passed, e\.g\. "the last one"/); } finally { for (const d of dirs) rmSync(d, { recursive: true, force: true }); }
});
