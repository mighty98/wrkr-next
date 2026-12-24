import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeRepo } from './helpers.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(here, 'fake-acp-agent.mjs');
const CLI = path.join(here, '..', 'bin', 'wrkr-review.js');

const BASE = { 'a.py': 'def total(xs):\n    s = 0\n    for i in range(len(xs)):\n        s += xs[i]\n    return s\n' };
const HEAD = { 'a.py': 'def total(xs):\n    s = 0\n    for i in range(len(xs) - 1):\n        s += xs[i]\n    return s\n' };

function env(extra) {
  const e = { ...process.env };
  for (const k of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'WRKR_AGENT', 'WRKR_AI']) delete e[k];
  return { ...e, WRKR_CONFIG_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'wrkr-cfg-')), WRKR_AGENT_CMD: `"${process.execPath}" "${FAKE}"`, FAKE_MODE: 'ok', FAKE_FILE: 'a.py', FAKE_LINE: '3', ...extra };
}
const run = (args, e, cwd) => { const r = spawnSync(process.execPath, [CLI, ...args], { cwd, env: e, encoding: 'utf8' }); return { code: r.status, out: r.stdout, err: r.stderr }; };

const stagesOf = (r) => JSON.parse(r.out).cost.calls.map((c) => c.stage);

const LOG = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'wrkr-log-')), 'agent.jsonl');

test('every part is read once, and its suspicions are settled by a reader who may look things up', () => {
  const repo = makeRepo(BASE, HEAD), log = LOG();
  const r = run(['--base', 'main', '--legacy-json'], env({ FAKE_LOG: log }), repo);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(stagesOf(r).sort(), ['read', 'settle', 'summary']);
  const j = JSON.parse(r.out);
  assert.deepEqual(j.findings.map((x) => [x.line, x.kind, x.status, x.change]), [[3, 'breaks', 'checked', 'Loop to the end of the list.']]);
  assert.equal(j.findings[0].untested, 'Not JavaScript.');
  const prompts = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((l) => l.prompt).map((l) => l.prompt);
  const settle = prompts.filter((p) => p.includes('# THE SUSPICIONS'));
  assert.equal(settle.length, 1);
  assert.match(settle[0], /# THE SUSPICIONS\n1\. a\.py:3 The loop stops[^]*Do: total\(\[1, 2, 3\]\)[^]*# WHAT THE READERS SAW\nFILE a\.py/);
  assert.match(settle[0], /You may read and search the files of this project/);
  assert.equal(prompts.filter((p) => /You may read and search/.test(p)).length, 2, 'the first reader may look up what the part does not show; who tells what the change does need not');
});

test('several parts are put together by one more reader', () => {
  const two = (n) => ({ 'a.py': HEAD['a.py'], 'b.py': `def half(x):\n    return x / ${n}\n` });
  const r = run(['--base', 'main', '--legacy-json'], env({}), makeRepo({ ...BASE, 'b.py': two(2)['b.py'] }, two(3)));
  assert.equal(r.code, 0, r.err);
  assert.equal(stagesOf(r).filter((s) => s === 'read').length, 2);
  assert.equal(stagesOf(r).filter((s) => s === 'join').length, 1);
  assert.equal(JSON.parse(r.out).findings.length, 1, 'both readers named the same mistake: one finding');
});

test('what does not happen, and noise, is shown in no mode, and why is kept', () => {
  for (const [verdict, says] of [['no', 'cleared'], ['noise', 'noise']]) {
    const r = run(['--base', 'main', '--legacy-json', '--show', 'all'], env({ FAKE_VERDICT: verdict }), makeRepo(BASE, HEAD));
    assert.equal(r.code, 0, r.err);
    const j = JSON.parse(r.out);
    assert.deepEqual([j.findings, j.summary.less_important], [[], 0]);
    assert.deepEqual(j.summary.reading.held.map((h) => [h.file, h.line, h.says]), [['a.py', 3, says]]);
  }
});

test('less important: only how many there are, until somebody asks for all; it never trips the gate', () => {
  const repo = makeRepo(BASE, HEAD), less = env({ FAKE_VERDICT: 'less' });
  const got = (...show) => { const j = JSON.parse(run(['--base', 'main', '--legacy-json', ...show], less, repo).out); return [j.findings.map((x) => x.kind), j.summary.less_important, j.summary.headline.includes('show: all')]; };
  assert.deepEqual(got(), [[], 1, true]);
  assert.deepEqual(got('--show', 'all'), [['less'], 1, false]);
  assert.doesNotMatch(run(['--base', 'main'], less, repo).out, /a\.py:3/);
  assert.equal(run(['--base', 'main', '--show', 'all', '--fail-on', 'low'], less, repo).code, 0);
  assert.equal(run(['--base', 'main', '--fail-on', 'high'], env({}), makeRepo(BASE, HEAD)).code, 1, 'another copy: here the answer is kept');
  assert.equal(run(['--base', 'main', '--show', 'everything'], less, repo).code, 2);
});

test('learnings: each unit gets the ones about its files and change; a reworded dismissed finding is filtered', async () => {
  const { relevantLearnings, learningsUnitText, dismissedBy } = await import('../src/check/learnings.js');
  const { parseDiff } = await import('../src/source/diff.js');
  const cfg = { learnings: [
    { check: 'review', pattern: { title: 'Missing await on cache.invalidate()', path: 'src/cache/**' }, reason: 'fire-and-forget on purpose' },
    { check: 'review', pattern: { title: 'Possible None dereference of user.profile', path: '**' }, reason: 'profile is always created with the user' },
    { check: 'security', pattern: { title: 'Hardcoded secret in fixture', path: '**' }, reason: 'test key' },
  ] };
  const files = parseDiff('diff --git a/src/cache/store.ts b/src/cache/store.ts\n--- a/src/cache/store.ts\n+++ b/src/cache/store.ts\n@@ -1,1 +1,2 @@\n x\n+cache.invalidate(key)\n');
  const got = relevantLearnings(cfg, files);
  assert.equal(got.length, 1, JSON.stringify(got));
  assert.match(learningsUnitText(got), /Missing await on cache.invalidate/);
  assert.equal(relevantLearnings(cfg, parseDiff('diff --git a/web/a.py b/web/a.py\n--- a/web/a.py\n+++ b/web/a.py\n@@ -1,1 +1,2 @@\n x\n+print(1)\n')).length, 0);
  assert.ok(dismissedBy({ file: 'src/cache/store.ts', title: 'cache.invalidate() is not awaited (missing await)' }, cfg));
  assert.ok(!dismissedBy({ file: 'lib/other.ts', title: 'cache.invalidate() is not awaited (missing await)' }, cfg), 'outside the dismissed path');
  assert.ok(dismissedBy({ file: 'app/views.py', title: 'user.profile may be None: dereference crashes' }, cfg));
  assert.ok(!dismissedBy({ file: 'app/views.py', title: 'SQL built from request args' }, cfg));
});
