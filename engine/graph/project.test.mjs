import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openProject } from './project.mjs';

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
