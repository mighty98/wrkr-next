import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { givenTo, jobsOf } from './ci.js';

test('what a project\'s own checks run, in their order, and what they give pytest', () => {
  const root = mkdtempSync(join(tmpdir(), 'wrkr-ci-test-')), at = join(root, '.github', 'workflows');
  try {
    assert.deepEqual(jobsOf(root), []);
    assert.equal(givenTo(root, 'pytest'), null);
    mkdirSync(at, { recursive: true });
    writeFileSync(join(at, 'a-release.yml'), 'on: release\njobs:\n  go:\n    runs-on: ubuntu-latest\n    steps:\n      - run: pytest release\n');
    writeFileSync(join(at, 'broken.yml'), 'on: [push\n  jobs: {');
    writeFileSync(join(at, 'ci.yml'), 'on: [push]\nenv:\n  GROUP: dev\njobs:\n  win:\n    runs-on: windows-latest\n    steps:\n      - run: pytest win\n  test:\n    runs-on: ${{ matrix.os }}\n    strategy:\n      matrix:\n        os: [ubuntu-latest, macos-latest]\n        python: ["3.12", "3.13"]\n    steps:\n      - uses: actions/checkout@v4\n      - run: pip install pytest ${{ env.GROUP }}\n      - run: login ${{ secrets.KEY }}\n      - run: |\n          echo ${{ matrix.python }}\n          uv run pytest -k "not slow" \\\n            tests/unit && echo done\n');
    const [job, ...more] = jobsOf(root);
    assert.equal(more.length, 0);
    assert.deepEqual(job.steps.map((s) => s.run?.split('\n')[0] ?? null), ['pip install pytest dev', null, 'echo 3.12']);
    assert.deepEqual(givenTo(root, 'pytest'), ['-k', 'not slow', 'tests/unit']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
