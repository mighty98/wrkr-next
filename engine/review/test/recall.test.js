import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { vote } from '../src/core/review.js';
import { makeRepo } from './helpers.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(here, 'fake-acp-agent.mjs');
const CLI = path.join(here, '..', 'bin', 'wrkr-review.js');

const BASE = { 'a.py': 'def total(xs):\n    s = 0\n    for i in range(len(xs)):\n        s += xs[i]\n    return s\n' };
const HEAD = { 'a.py': 'def total(xs):\n    s = 0\n    for i in range(len(xs) - 1):\n        s += xs[i]\n    return s\n' };

function env(extra) {
  const e = { ...process.env };
  for (const k of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'WRKR_API_KEY', 'WRKR_AGENT', 'WRKR_AI']) delete e[k];
  return { ...e, WRKR_CONFIG_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'wrkr-cfg-')), WRKR_NO_REGISTRY: '1', WRKR_AGENT_CMD: `"${process.execPath}" "${FAKE}"`, FAKE_MODE: 'ok', FAKE_FILE: 'a.py', FAKE_LINE: '3', ...extra };
}
const run = (args, e, cwd) => { const r = spawnSync(process.execPath, [CLI, ...args], { cwd, env: e, encoding: 'utf8' }); return { code: r.status, out: r.stdout, err: r.stderr }; };

test('vote: a finding two passes raise is agreed (most confident copy kept); the rest go to the validator', () => {
  const f = (o) => ({ file: 'a.py', line: 10, title: 'Off-by-one drops the last item', why: 'range stops early', confidence: 0.6, verdict: 'uncertain', ...o });
  const { agreed, single } = vote([
    [f({}), f({ line: 40, title: 'Unrelated null check', why: 'x may be None' })],
    [f({ line: 12, confidence: 0.8 })],
    [f({ file: 'b.py', line: 10 })],
  ]);
  assert.equal(agreed.length, 1);
  assert.equal(agreed[0].confidence, 0.8);
  assert.equal(agreed[0].votes, 2);
  assert.equal(agreed[0].verdict, 'confirmed');
  assert.deepEqual(single.map((x) => `${x.file}:${x.line}`).sort(), ['a.py:40', 'b.py:10']);
  // nearby lines, different issue: not merged when the words differ and the lines are far apart
  const far = vote([[f({ line: 10 })], [f({ line: 22, title: 'Leaks the file handle', why: 'open without close' })]]);
  assert.equal(far.agreed.length, 0);
  // the same pass twice does not count as agreement
  assert.equal(vote([[f({}), f({ line: 11 })]]).agreed.length, 0);
});

test('ensemble: independent passes in their own sessions, agreed findings kept without a validator call', () => {
  const repo = makeRepo(BASE, HEAD);
  const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'wrkr-log-')), 'agent.jsonl');
  fs.writeFileSync(path.join(repo, '.wrkr.yml'), 'ensemble: 3\ncraft: false\n');
  const r = run(['--base', 'main', '--legacy-json'], env({ FAKE_LOG: log }), repo);
  assert.equal(r.code, 0, r.err);
  const j = JSON.parse(r.out);
  const stages = j.cost.calls.map((c) => c.stage);
  assert.ok(stages.includes('ensemble-2') && stages.includes('ensemble-3'), stages.join(','));
  assert.ok(!stages.includes('ensemble-check') && !stages.includes('skeptic'), 'all passes agree: nothing to validate');
  assert.ok(j.findings.some((x) => x.line === 3));
  const sessions = fs.readFileSync(log, 'utf8').split('\n').filter((l) => l.includes('"cwd"')).length;
  assert.ok(sessions >= 3, `one session per pass, got ${sessions}`);
});

test('checker: fresh runs the validator in its own session, not as a turn of the review', () => {
  const repo = makeRepo(BASE, HEAD);
  const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'wrkr-log-')), 'agent.jsonl');
  fs.writeFileSync(path.join(repo, '.wrkr.yml'), 'checker: fresh\nensemble: 1\ncraft: false\n');
  const r = run(['--base', 'main', '--legacy-json'], env({ FAKE_LOG: log }), repo);
  assert.equal(r.code, 0, r.err);
  const stages = JSON.parse(r.out).cost.calls.map((c) => c.stage);
  assert.ok(stages.includes('fresh-check') && !stages.includes('skeptic'), stages.join(','));
  const lines = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(lines.filter((x) => x.cwd).length, 2, 'review session + validator session');
  const check = lines.filter((x) => x.prompt).pop().prompt;
  assert.match(check, /CANDIDATES:/);
  assert.doesNotMatch(check, /YOUR EARLIER ANSWER/, 'the validator never sees the reviewer\'s reasoning');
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

test('hints: missing tools are skipped; hints text only for the unit\'s files', async () => {
  const { collectHints, hintsText } = await import('../src/check/hints.js');
  const old = { ...process.env };
  process.env.WRKR_SECURITY_BIN = 'C:/nowhere/wrkr-security.exe'; process.env.WRKR_RUFF = '/nowhere/ruff'; process.env.WRKR_OXLINT = '/nowhere/oxlint';
  try {
    const r = collectHints({ root: process.cwd(), files: [{ path: 'package.json', status: 'modified', hunks: [] }] });
    assert.deepEqual(r.hints, []);
  } finally { for (const k of ['WRKR_SECURITY_BIN', 'WRKR_RUFF', 'WRKR_OXLINT']) if (old[k] === undefined) delete process.env[k]; else process.env[k] = old[k]; }
  const t = hintsText([{ source: 'ruff', rule: 'F821', file: 'a.py', line: 3, message: 'Undefined name `x`' }, { source: 'oxlint', rule: 'no-unused-vars', file: 'b.ts', line: 1, message: 'unused' }], [{ path: 'a.py' }]);
  assert.match(t, /a\.py:3 \[ruff F821\]/);
  assert.doesNotMatch(t, /b\.ts/);
  assert.equal(hintsText([], [{ path: 'a.py' }]), '');
});
