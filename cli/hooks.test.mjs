// wrkr hook: the secret scanner, and real git commits and pushes through the installed hooks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { secretsInDiff, install, uninstall, status, runHook, hooksDir } from './hooks.js';

// (Token shapes built at run time: this file holds no secret-looking literal.)
const GH = `ghp_${'a1B2'.repeat(9)}`;
const AWS = `AKIA${'ABCD2345'.repeat(2)}`;

const git = (dir, ...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, encoding: 'utf8', env: { ...process.env, WRKR_HOOK_CHECKS: '' } });

function repo() {
  const root = mkdtempSync(join(tmpdir(), 'wrkr-hook-'));
  const remote = join(root, 'remote.git');
  const dir = join(root, 'work');
  spawnSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  spawnSync('git', ['clone', '-q', remote, dir]);
  writeFileSync(join(dir, 'a.js'), 'export const a = 1;\n');
  assert.equal(git(dir, 'add', '-A').status, 0);
  assert.equal(git(dir, 'commit', '-q', '-m', 'first').status, 0);
  assert.equal(git(dir, 'push', '-q', 'origin', 'main').status, 0);
  return { root, dir };
}

test('secrets in a diff: known shapes, .env values, allow comments; masked', () => {
  const diff = ['+++ b/src/x.js', '@@ -0,0 +1,4 @@', `+const t = "${GH}";`, `+const ok = "${GH}"; // wrkr:allow-secret`, '+const n = 1;', `+aws = "${AWS}"`, '+++ b/.env', '@@ -0,0 +1,2 @@', '+API_TOKEN=abcdefgh12345678', '+EMPTY=', '+++ b/.env.example', '@@ -0,0 +1 @@', '+API_TOKEN=abcdefgh12345678'].join('\n');
  const s = secretsInDiff(diff);
  assert.deepEqual(s.map((x) => `${x.file}:${x.line}:${x.rule}`), ['src/x.js:1:github-token', 'src/x.js:4:aws-access-key', '.env:1:env-file-value']);
  assert.ok(!s.some((x) => x.match.includes(GH.slice(8))), 'never printed in full');
});

test('pre-commit stops a staged secret; your own hook is kept, runs first, and comes back on uninstall', () => {
  const { root, dir } = repo();
  try {
    const hooks = hooksDir(dir);
    writeFileSync(join(hooks, 'pre-commit'), '#!/bin/sh\necho mine >> "$(git rev-parse --show-toplevel)/../mine.log"\n');
    try { chmodSync(join(hooks, 'pre-commit'), 0o755); } catch { /* windows */ }
    const r = install(dir);
    assert.ok(r.hooks.find((h) => h.hook === 'pre-commit').kept);
    assert.deepEqual(status(dir).hooks.map((h) => h.installed), [true, true]);
    writeFileSync(join(dir, 'b.js'), `export const token = "${GH}";\n`);
    git(dir, 'add', 'b.js');
    const c = git(dir, 'commit', '-q', '-m', 'leak');
    assert.notEqual(c.status, 0, 'the commit is stopped');
    assert.match(c.stderr, /secret.*b\.js:1\s+github-token/s);
    assert.ok(existsSync(join(root, 'mine.log')), 'your own hook ran first');
    writeFileSync(join(dir, 'b.js'), 'export const token = process.env.TOKEN;\n');
    git(dir, 'add', 'b.js');
    assert.equal(git(dir, 'commit', '-q', '-m', 'clean').status, 0);
    uninstall(dir);
    assert.deepEqual(status(dir).hooks.map((h) => h.installed), [false, false]);
    assert.match(readFileSync(join(hooks, 'pre-commit'), 'utf8'), /mine\.log/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('pre-push stops a secret in any pushed commit, even one removed later', () => {
  const { root, dir } = repo();
  try {
    install(dir, { hooks: ['pre-push'] });
    writeFileSync(join(dir, 'c.js'), `const k = "${AWS}";\n`);
    git(dir, 'add', 'c.js');
    git(dir, 'commit', '-q', '-m', 'leak');
    writeFileSync(join(dir, 'c.js'), 'const k = process.env.K;\n');
    git(dir, 'commit', '-q', '-am', 'remove it');
    const p = git(dir, 'push', 'origin', 'main');
    assert.notEqual(p.status, 0, 'the push is stopped');
    assert.match(p.stderr, /c\.js:1\s+aws-access-key.*commit/s);
    assert.match(p.stderr, /stays in history/);
    git(dir, 'reset', '-q', '--hard', 'origin/main');
    writeFileSync(join(dir, 'd.js'), 'export const d = 4;\n');
    git(dir, 'add', 'd.js');
    git(dir, 'commit', '-q', '-m', 'fine');
    assert.equal(git(dir, 'push', '-q', 'origin', 'main').status, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('pre-push runs review + security on the pushed range; blocking findings stop the push', async () => {
  const { root, dir } = repo();
  try {
    writeFileSync(join(dir, 'e.js'), 'export const e = 5;\n');
    git(dir, 'add', 'e.js');
    git(dir, 'commit', '-q', '-m', 'e');
    const head = git(dir, 'rev-parse', 'HEAD').stdout.trim();
    const remote = git(dir, 'rev-parse', 'origin/main').stdout.trim();
    const stdin = `refs/heads/main ${head} refs/heads/main ${remote}\n`;
    const asked = [];
    const blocked = await runHook('pre-push', { cwd: dir, stdin, env: {}, runChecks: async (o) => { asked.push(o); return 1; } });
    assert.equal(blocked.code, 1);
    assert.deepEqual(asked, [{ base: remote, checks: 'review,security' }]);
    const failed = await runHook('pre-push', { cwd: dir, stdin, env: {}, runChecks: async () => 2 });
    assert.equal(failed.code, 0, 'checks that could not run do not stop the push');
    const off = await runHook('pre-push', { cwd: dir, stdin, env: { WRKR_HOOK_CHECKS: '' }, runChecks: async () => 1 });
    assert.equal(off.code, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
