import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { craftSuggestions } from '../src/core/review.js';
import { parseDiff } from '../src/source/diff.js';
import { makeRepo } from './helpers.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(here, 'fake-acp-agent.mjs');
const CLI = path.join(here, '..', 'bin', 'wrkr-review.js');

const BASE = { 'a.py': 'def total(xs):\n    s = 0\n    for i in range(len(xs)):\n        s += xs[i]\n    return s\n', 'b.py': 'def money(x):\n    return f"${x:.2f}"\n' };
const HEAD = { 'a.py': 'def total(xs):\n    s = 0\n    for i in range(len(xs) - 1):\n        s += xs[i]\n    return s\n\ndef fmt(x):\n    return f"${x:.2f}"\n', 'b.py': BASE['b.py'] };

function env(extra) {
  const e = { ...process.env };
  for (const k of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'WRKR_API_KEY', 'WRKR_AGENT', 'WRKR_AI']) delete e[k];
  return { ...e, WRKR_CONFIG_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'wrkr-cfg-')), WRKR_NO_REGISTRY: '1', WRKR_AGENT_CMD: `"${process.execPath}" "${FAKE}"`, FAKE_MODE: 'ok', FAKE_FILE: 'a.py', FAKE_LINE: '3', ...extra };
}
const run = (args, e, cwd) => { const r = spawnSync(process.execPath, [CLI, ...args], { cwd, env: e, encoding: 'utf8' }); return { code: r.status, out: r.stdout, err: r.stderr }; };

const diffOf = (n) => parseDiff(`diff --git a/a.py b/a.py\n--- a/a.py\n+++ b/a.py\n@@ -1,1 +1,${n} @@\n${Array.from({ length: n }, (_, i) => `+line ${i + 1}`).join('\n')}\n`);

test('craft filter: needs evidence and a rewrite, a changed line, enough confidence; never restates a bug; capped', () => {
  const byPath = new Map(diffOf(30).map((f) => [f.path, f]));
  const s = (o) => ({ kind: 'naming', file: 'a.py', line: 5, title: 'Misleading name', why: 'w', evidence: ['a.py:5'], rewrite: 'x', confidence: 0.9, ...o });
  const keep = craftSuggestions([s({})], byPath, []);
  assert.equal(keep.length, 1);
  assert.equal(keep[0].category, 'craft');
  assert.match(keep[0].id, /^craft:/);
  assert.equal(craftSuggestions([s({ evidence: [] })], byPath, []).length, 0, 'no evidence, no suggestion');
  assert.equal(craftSuggestions([s({ rewrite: '  ' })], byPath, []).length, 0, 'no rewrite, no suggestion');
  assert.equal(craftSuggestions([s({ confidence: 0.5 })], byPath, []).length, 0, 'below craftMinConfidence');
  assert.equal(craftSuggestions([s({ file: 'other.py' })], byPath, []).length, 0, 'only files in the change');
  assert.equal(craftSuggestions([s({ kind: 'duplication', evidence: ['it repeats code'] })], byPath, []).length, 0, 'duplication must name the existing code by file:line');
  assert.equal(craftSuggestions([s({})], byPath, [{ file: 'a.py', line: 6 }]).length, 0, 'a bug at the same place wins');
  const many = Array.from({ length: 9 }, (_, i) => s({ line: 1 + i * 3, title: `Name ${i}`, confidence: 0.7 + i / 100 }));
  const capped = craftSuggestions(many, byPath, []);
  assert.equal(capped.length, 5, 'craftMax defaults to 5');
  assert.equal(capped[0].confidence, 0.78, 'most confident first');
  assert.equal(craftSuggestions(many, byPath, [], { craft: false }).length, 0, 'switchable off');
  assert.equal(craftSuggestions(many, byPath, [], { craftMax: 2 }).length, 2);
});

test('review over an agent: craft suggestions come separately, under the bugs, filtered; craft: false turns them off', () => {
  const repo = makeRepo(BASE, HEAD);
  const e = env({ FAKE_CRAFT: '8' });
  const r = run(['--base', 'main', '--legacy-json'], e, repo);
  assert.equal(r.code, 0, r.err);
  const j = JSON.parse(r.out);
  assert.ok(j.findings.every((f) => !f.kind), 'no craft item among the bug findings');
  assert.ok(j.findings.some((f) => /Off-by-one/.test(f.title)));
  assert.equal(j.suggestions.length, 1, JSON.stringify(j.suggestions));
  assert.equal(j.suggestions[0].kind, 'duplication');
  assert.deepEqual(j.suggestions[0].evidence, ['b.py:1']);
  assert.ok(j.cost.calls.some((c) => c.stage === 'craft'));
  const text = run(['--base', 'main'], e, repo);
  assert.match(text.out, /Suggestions \(not bugs\):[\s\S]*duplication a\.py:8 Re-implements money\(\) from b\.py[\s\S]*from b import money/);
  fs.writeFileSync(path.join(repo, '.wrkr.yml'), 'craft: false\n');
  const off = JSON.parse(run(['--base', 'main', '--legacy-json'], e, repo).out);
  assert.equal(off.suggestions.length, 0);
  assert.ok(!off.cost.calls.some((c) => c.stage === 'craft'), 'no craft turn when switched off');
});
