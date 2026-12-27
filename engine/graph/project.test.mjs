import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openProject, oursOf, sizesOf, testsOf, treeIdOf, treeOf } from './project.mjs';

test('the graph of a repository: read once, then only what changed, and never in git', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wrkr-project-'));
  const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd: root, encoding: 'utf8' });
  try {
    git('init', '-q', '-b', 'main');
    writeFileSync(join(root, 'a.js'), "import { sum } from './b.js';\nexport const total = (l) => sum(l);\n");
    writeFileSync(join(root, 'b.js'), 'export const sum = (l) => l.length;\n');
    git('add', '-A'); git('commit', '-qm', 'one');
    const first = await openProject(root);
    assert.equal(first.read, 2);
    assert.equal(first.users(first.defs.find((d) => d.name === 'sum')).refs[0].from.name, 'total');
    writeFileSync(join(root, 'b.js'), 'export const sum = (l) => l.length + 0;\n');
    writeFileSync(join(root, 'c.js'), 'export const more = 1;\n');
    const second = await openProject(root);
    assert.equal(second.read, 2, 'the changed file and the new one');
    assert.ok(second.defs.some((d) => d.name === 'more'));
    assert.equal((await openProject(root, 'HEAD')).read, 0, 'the commit was read before');
    assert.equal(git('status', '--short').trim(), 'M b.js\n?? c.js');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('what is known of a commit is not told of the next one: HEAD moves while a program runs', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wrkr-project-')), git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd: root, encoding: 'utf8' }).trim();
  const told = (ref) => [treeIdOf(root, ref), treeOf(root, ref).map((f) => f.path), [...sizesOf(root, ref).keys()], testsOf(root, ref).is('b.test.js'), !!oursOf(root, ref).not('made.js')];
  try {
    git('init', '-q', '-b', 'main');
    writeFileSync(join(root, 'a.js'), 'export const a = 1;\n');
    git('add', '-A'); git('commit', '-qm', 'one');
    const one = git('rev-parse', 'HEAD'), was = told('HEAD');
    assert.deepEqual(was, [git('rev-parse', 'HEAD^{tree}'), ['a.js'], ['a.js'], false, false]);
    assert.deepEqual(told(one), was);
    writeFileSync(join(root, 'b.test.js'), "import { test } from 'node:test';\ntest('b', () => {});\n");
    writeFileSync(join(root, 'made.js'), 'export const made = 1;\n');
    writeFileSync(join(root, '.gitattributes'), 'made.js linguist-generated\n');
    git('add', '-A'); git('commit', '-qm', 'two');
    const now = [git('rev-parse', 'HEAD^{tree}'), ['.gitattributes', 'a.js', 'b.test.js', 'made.js'], ['.gitattributes', 'a.js', 'b.test.js', 'made.js'], true, true];
    for (const ref of ['HEAD', 'main', git('rev-parse', 'HEAD')]) assert.deepEqual(told(ref), now, ref);
    assert.deepEqual(told(one), was, 'and the old one is what it was');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
