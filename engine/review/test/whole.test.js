// Review of files as they are (a whole review, --whole), and of a selection (--files).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { inPaths, review } from '../src/core/review.js';
import { EMPTY_TREE } from '../src/source/git.js';

test('inPaths: files and folders, never a prefix of a name', () => {
  assert.equal(inPaths('src/a.js', ['src']), true);
  assert.equal(inPaths('src/a.js', ['./src/']), true);
  assert.equal(inPaths('srcx/a.js', ['src']), false);
  assert.equal(inPaths('lib/b.js', ['lib/b.js']), true);
  assert.equal(inPaths('lib/b.js', ['.']), true);
});

test('a whole review reads every committed file as new; files narrows it', async () => {
  const d = mkdtempSync(join(tmpdir(), 'wrkr-whole-'));
  const git = (...a) => spawnSync('git', a, { cwd: d, encoding: 'utf8' });
  try {
    git('init', '-q', '-b', 'main'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't');
    mkdirSync(join(d, 'src')); mkdirSync(join(d, 'lib'));
    writeFileSync(join(d, 'src', 'a.js'), "export function a(x) { return x + 1; }\n");
    writeFileSync(join(d, 'lib', 'b.js'), "export const b = 2;\n");
    git('add', '.'); git('commit', '-qm', 'one');
    const all = await review({ root: d, base: EMPTY_TREE, head: 'HEAD', config: {}, noLlm: true });
    const some = await review({ root: d, base: EMPTY_TREE, head: 'HEAD', config: {}, noLlm: true, files: ['src'] });
    assert.equal(all.stats.files, 2, 'both files, read as new');
    assert.equal(some.stats.files, 1, 'only src/');
  } finally { rmSync(d, { recursive: true, force: true }); }
});
