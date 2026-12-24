// Bundled linters (cli/linters.js): only changed lines, repeats of the review dropped, missing tools listed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { lintChange, addedLines, findLinters } from './linters.js';

const git = (dir, ...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, encoding: 'utf8' });

function repo() {
  const dir = mkdtempSync(join(tmpdir(), 'wrkr-lint-'));
  git(dir, 'init', '-q', '-b', 'main');
  writeFileSync(join(dir, 'a.js'), 'const old = 1;\nexport const x = 2;\n');
  writeFileSync(join(dir, 'm.py'), 'import os\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'base');
  git(dir, 'checkout', '-q', '-b', 'change');
  writeFileSync(join(dir, 'a.js'), 'const old = 1;\nexport const x = 2;\nconst unused = 3;\nlet y = eval("1");\n');
  writeFileSync(join(dir, 'm.py'), 'import os\nimport sys\n');
  writeFileSync(join(dir, 'Dockerfile'), 'FROM node\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'change');
  return dir;
}

// A linter that prints canned JSON: { cmd: node, pre: [script] }.
function fake(dir, name, json) {
  const f = join(dir, '..', `${name}-${Date.now()}-${Math.random().toString(36).slice(2)}.cjs`);
  writeFileSync(f, `process.stdout.write(${JSON.stringify(JSON.stringify(json))});`);
  return { cmd: process.execPath, pre: [f] };
}

test('added lines per file since the base', () => {
  const dir = repo();
  try {
    const { lines } = addedLines(dir, 'main');
    assert.deepEqual([...lines.get('a.js')], [3, 4]);
    assert.deepEqual([...lines.get('m.py')], [2]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('ESLint + Ruff on changed lines only; old debt and lines the review spoke about are dropped; missing tools listed', () => {
  const dir = repo();
  try {
    const abs = (f) => join(dir, f);
    const bins = {
      eslint: fake(dir, 'eslint', [{ filePath: abs('a.js'), messages: [
        { ruleId: 'no-unused-vars', severity: 2, line: 1, message: "'old' is assigned a value but never used." },
        { ruleId: 'no-unused-vars', severity: 2, line: 3, message: "'unused' is assigned a value but never used." },
        { ruleId: 'no-eval', severity: 2, line: 4, message: 'eval can be harmful.' },
      ] }]),
      ruff: fake(dir, 'ruff', [{ code: 'F401', filename: abs('m.py'), location: { row: 1 }, message: '`os` imported but unused' }, { code: 'F401', filename: abs('m.py'), location: { row: 2 }, message: '`sys` imported but unused' }]),
      hadolint: null, gitleaks: null,
    };
    const review = [{ file: 'a.js', line: 4, title: 'eval on input' }];
    const r = lintChange(dir, { base: 'main', review, bins });
    assert.deepEqual(r.findings.map((f) => `${f.rule}@${f.file}:${f.line}`), ['eslint/no-unused-vars@a.js:3', 'ruff/F401@m.py:2']);
    assert.equal(r.findings[0].severity, 'medium');
    assert.match(r.findings[0].id, /^lint-[0-9a-f]{12}$/);
    assert.deepEqual(r.ran.map((x) => [x.tool, x.problems, x.kept]), [['eslint', 3, 2], ['ruff', 2, 1]]);
    assert.deepEqual(r.skipped.map((x) => x.tool), ['hadolint', 'gitleaks']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a linter that prints something else is listed as not run, not a crash', () => {
  const dir = repo();
  try {
    const bad = join(dir, '..', `bad-${Date.now()}.cjs`);
    writeFileSync(bad, 'process.stdout.write("Oops: no config");');
    const r = lintChange(dir, { base: 'main', bins: { eslint: { cmd: process.execPath, pre: [bad] }, ruff: null, hadolint: null, gitleaks: null } });
    assert.equal(r.findings.length, 0);
    assert.match(r.skipped.find((x) => x.tool === 'eslint').why, /not JSON/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('ESLint only with the project\'s own config and install', () => {
  const dir = repo();
  try { assert.equal(findLinters(dir).eslint, null); } finally { rmSync(dir, { recursive: true, force: true }); }
});
