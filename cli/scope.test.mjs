// What a run looks at, decided once for every check (cli/scope.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { resolveScope, prFromEnv, scopeLine } from './scope.js';
import { baseRef } from './verify/git.js';

const git = (cwd, ...a) => spawnSync('git', a, { cwd, encoding: 'utf8' });
function repo() {
  const d = mkdtempSync(join(tmpdir(), 'wrkr-scope-'));
  git(d, 'init', '-q', '-b', 'main');
  git(d, 'config', 'user.email', 't@t'); git(d, 'config', 'user.name', 't');
  writeFileSync(join(d, 'a.js'), 'export const a = 1;\n');
  git(d, 'add', '.'); git(d, 'commit', '-qm', 'one');
  return d;
}
const noCi = {};

test('nothing changed on main: the whole project, and it says how to get the change', () => {
  const d = repo();
  try {
    const s = resolveScope({ root: d, env: noCi, baseRef });
    assert.equal(s.mode, 'whole');
    assert.match(s.why, /nothing changed compared with main/);
    assert.match(scopeLine(s), /^The whole project\. Why: nothing changed .* --scope change/);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('a branch with changes, committed or not: the change, without the files git does not have', () => {
  const d = repo();
  try {
    git(d, 'checkout', '-qb', 'feature');
    writeFileSync(join(d, 'a.js'), 'export const a = 2;\n'); git(d, 'commit', '-qam', 'two');
    writeFileSync(join(d, 'c.js'), 'export const c = 1;\n'); git(d, 'add', 'c.js'); writeFileSync(join(d, 'b.js'), 'new\n');
    const s = resolveScope({ root: d, env: noCi, baseRef });
    assert.equal(s.mode, 'change');
    assert.equal(s.base, 'main');
    assert.deepEqual(s.files.map((f) => f.path).sort(), ['a.js', 'c.js']);
    assert.match(scopeLine(s, '2 files'), /^What changed \(compared with main\): 2 files\. .*--scope whole/);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('the person decides over the moment: --scope, --only, scope in .wrkr.yml', () => {
  const d = repo();
  try {
    git(d, 'checkout', '-qb', 'feature');
    writeFileSync(join(d, 'a.js'), 'x\n');
    assert.equal(resolveScope({ root: d, env: noCi, baseRef, opts: { scope: 'whole' } }).mode, 'whole');
    assert.equal(resolveScope({ root: d, env: noCi, baseRef, opts: { whole: true } }).mode, 'whole');
    assert.equal(resolveScope({ root: d, env: noCi, baseRef, config: { scope: 'whole' } }).mode, 'whole');
    const sel = resolveScope({ root: d, env: noCi, baseRef, opts: { only: 'src, /cart' } });
    assert.equal(sel.mode, 'selected');
    assert.deepEqual(sel.only, ['src', '/cart']);
    assert.throws(() => resolveScope({ root: d, env: noCi, baseRef, opts: { scope: 'diff' } }), /change or whole/);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('the moment decides when nobody said: pull request and hook mean the change; CI on main the whole', () => {
  const d = repo();
  try {
    assert.equal(resolveScope({ root: d, env: { CI: 'true', GITHUB_EVENT_NAME: 'pull_request', GITHUB_REF: 'refs/pull/7/merge' }, baseRef }).mode, 'change');
    assert.equal(resolveScope({ root: d, env: noCi, baseRef, caller: 'hook' }).mode, 'change');
    const ci = resolveScope({ root: d, env: { CI: 'true', GITHUB_EVENT_NAME: 'push' }, baseRef });
    assert.equal(ci.mode, 'whole');
    assert.match(ci.why, /baseline/);
    assert.equal(resolveScope({ root: d, env: noCi, baseRef, opts: { base: 'main' } }).mode, 'change', 'a base given means the change');
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('no git: the whole project; asking for the change says why it cannot', () => {
  const d = mkdtempSync(join(tmpdir(), 'wrkr-scope-nogit-'));
  try {
    const s = resolveScope({ root: d, env: noCi, baseRef });
    assert.equal(s.mode, 'whole');
    assert.match(s.why, /not a git repository/);
    assert.throws(() => resolveScope({ root: d, env: noCi, baseRef, opts: { scope: 'change' } }), /needs git/);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('pull request builds on every supported host', () => {
  assert.equal(prFromEnv({ GITHUB_EVENT_NAME: 'pull_request', GITHUB_REF: 'refs/pull/12/merge' }), '12');
  assert.equal(prFromEnv({ CI_MERGE_REQUEST_IID: '3' }), '3');
  assert.equal(prFromEnv({ BITBUCKET_PR_ID: '4' }), '4');
  assert.equal(prFromEnv({ SYSTEM_PULLREQUEST_PULLREQUESTID: '5' }), '5');
  assert.equal(prFromEnv({ GITHUB_EVENT_NAME: 'push' }), null);
});
