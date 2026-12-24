'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const cli = require('../src/cli');
const m = require('../src/model');

const FAKE = path.join(__dirname, 'fixtures', 'fake-wrkr.js');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wrkr-vsc-'));
const withLog = () => { const d = tmp(); const log = path.join(d, 'log'); return { d, log, env: { ...process.env, WRKR_FAKE_LOG: log }, calls: () => fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) }; };

test('locate: a .js setting runs with node; a missing one says so', () => {
  assert.deepEqual(cli.locate({ setting: FAKE }), { cmd: 'node', prefix: [FAKE] });
  assert.throws(() => cli.locate({ setting: path.join(tmp(), 'nope') }), /not there/);
});

test('locate: finds node_modules/.bin in the folder, then PATH, else explains how to install', () => {
  const root = tmp();
  assert.throws(() => cli.locate({ root, env: { PATH: '' }, platform: 'linux' }), /npm i -g thewrkr/);
  fs.mkdirSync(path.join(root, 'node_modules', '.bin'), { recursive: true });
  const bin = path.join(root, 'node_modules', '.bin', 'wrkr');
  fs.writeFileSync(bin, '#!/usr/bin/env node\n');
  assert.equal(cli.locate({ root, env: { PATH: '' }, platform: 'linux' }).cmd, bin);
});

test('locate: a Windows npm shim is read for the script it starts, so no shell is needed', () => {
  const root = tmp();
  const js = path.join(root, 'node_modules', 'thewrkr', 'cli', 'wrkr.js');
  fs.mkdirSync(path.dirname(js), { recursive: true }); fs.writeFileSync(js, '');
  fs.mkdirSync(path.join(root, 'node_modules', '.bin'), { recursive: true });
  fs.writeFileSync(path.join(root, 'node_modules', '.bin', 'wrkr.cmd'), '@ECHO off\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\..\\thewrkr\\cli\\wrkr.js" %*\r\n');
  const c = cli.locate({ root, env: { PATH: '' }, platform: 'win32' });
  assert.equal(c.cmd, 'node');
  assert.equal(path.normalize(c.prefix[0]), path.normalize(js));
});

test('run: exit 1 (blocking findings) still returns the JSON; the model parses it', async () => {
  const l = withLog();
  const r = await cli.run(cli.locate({ setting: FAKE }), m.checkArgs({ checks: ['review', 'security'] }), { cwd: l.d, env: l.env });
  assert.equal(r.code, 1);
  const p = m.parseCheck(r.stdout);
  assert.equal(p.findings.length, 3);
  assert.equal(p.findings[0].id, 'security:ccc333', 'critical first');
});

test('run: exit 2 is an error with the message the CLI printed', async () => {
  const l = withLog();
  const r = await cli.run(cli.locate({ setting: FAKE }), ['check', '--json'], { cwd: l.d, env: { ...l.env, WRKR_FAKE_FAIL: 'no git repository here' } });
  assert.equal(r.code, 2);
  assert.match(cli.failure(r).message, /no git repository here/);
});

test('the AI policy is the CLI\'s: a source that ai.allow rules out comes back as the CLI\'s error, not a silent fallback', async () => {
  const l = withLog();
  const r = await cli.run(cli.locate({ setting: FAKE }), m.checkArgs({ checks: ['review'], ai: 'key' }), { cwd: l.d, env: { ...l.env, WRKR_FAKE_POLICY: 'agent-only' } });
  assert.equal(r.code, 2);
  assert.match(cli.failure(r).message, /ai\.allow only allows agent/);
  assert.deepEqual(l.calls()[0].args.slice(-2), ['--ai', 'key']);
});

test('arguments reach the process unchanged: a dismiss reason is never run as a shell command', async () => {
  const l = withLog();
  const nasty = 'safe"; echo pwned > pwned.txt; "$(touch pwned2.txt)" & rem';
  await cli.run(cli.locate({ setting: FAKE }), ['dismiss', 'review:aaa111', nasty], { cwd: l.d, env: l.env });
  assert.deepEqual(l.calls()[0].args, ['dismiss', 'review:aaa111', nasty]);
  assert.ok(!fs.existsSync(path.join(l.d, 'pwned.txt')) && !fs.existsSync(path.join(l.d, 'pwned2.txt')));
});

test('run: can be stopped', async () => {
  const slow = path.join(tmp(), 'slow.js'); fs.writeFileSync(slow, 'setTimeout(() => {}, 60000)');
  const ac = new AbortController();
  const p = cli.run({ cmd: 'node', prefix: [slow] }, [], { signal: ac.signal });
  setTimeout(() => ac.abort(), 100);
  await assert.rejects(p, /stopped/);
});

test('run: a command that does not exist is an error with a plain message', async () => {
  await assert.rejects(cli.run({ cmd: path.join(tmp(), 'missing'), prefix: [] }, []), /could not start the wrkr/);
});

test('parseFix reads `wrkr fix --json`', () => {
  assert.equal(cli.parseFix('nope'), null);
  assert.equal(cli.parseFix(JSON.stringify({ fixes: [{ id: 'x', diff: 'd' }] })).fixes.length, 1);
});

test('applyPatch: applies the diff `wrkr fix` produces (a/ b/ paths), refuses a stale one, touches nothing then', async () => {
  const root = tmp();
  execFileSync('git', ['init', '-q'], { cwd: root });
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src', 'sync.js'), 'function sync() {\n  while (true) retry();\n}\nmodule.exports = sync;\n');
  // The same way fix/code.js makes it: git diff --no-index --no-prefix between a/<rel> and b/<rel>.
  const work = tmp();
  fs.mkdirSync(path.join(work, 'a', 'src'), { recursive: true }); fs.mkdirSync(path.join(work, 'b', 'src'), { recursive: true });
  fs.copyFileSync(path.join(root, 'src', 'sync.js'), path.join(work, 'a', 'src', 'sync.js'));
  fs.writeFileSync(path.join(work, 'b', 'src', 'sync.js'), 'function sync() {\n  for (let i = 0; i < 5; i++) retry();\n}\nmodule.exports = sync;\n');
  let diff;
  try { execFileSync('git', ['-c', 'core.autocrlf=false', 'diff', '--no-index', '--no-color', '--no-prefix', '--', 'a/src/sync.js', 'b/src/sync.js'], { cwd: work, encoding: 'utf8' }); } catch (e) { diff = e.stdout; }
  assert.match(diff, /^--- a\/src\/sync\.js/m);
  assert.deepEqual(cli.filesOf(diff), ['src/sync.js']);
  const ok = await cli.applyPatch(root, diff);
  assert.equal(ok.ok, true);
  assert.match(fs.readFileSync(path.join(root, 'src', 'sync.js'), 'utf8'), /i < 5/);
  const again = await cli.applyPatch(root, diff);
  assert.equal(again.ok, false, 'applying twice is refused');
  assert.match(fs.readFileSync(path.join(root, 'src', 'sync.js'), 'utf8'), /i < 5/);
});
