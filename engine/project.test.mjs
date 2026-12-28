// A part of the patch's own test of this file: on the merge the patch's file counts, here as for engine/project.js.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { filesForAI } from './project.js';

const made = [];
after(() => { for (const d of made) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });

function place({ git = true } = {}) {
  const top = mkdtempSync(join(tmpdir(), 'wrkr-read-')); made.push(top);
  const write = (f, t) => { mkdirSync(dirname(join(top, f)), { recursive: true }); writeFileSync(join(top, f), t); };
  write('home/key.txt', 'secret'); write('project/src/a.js', 'code'); write('project/kept/key.txt', 'secret'); write('project/.env', 'secret'); write('project/.gitignore', '.env\nkept/\nnode_modules/\n');
  const root = join(top, 'project');
  if (git) for (const a of [['init', '-q'], ['add', '-A']]) assert.equal(spawnSync('git', a, { cwd: root }).status, 0);
  return { top, root, write };
}

test('an AI gets by name only what git has or would add', () => {
  const p = place(), { file, read } = filesForAI(p.root);
  p.write('project/new.js', 'code'); p.write('project/src/.env', 'secret');
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: join(p.root, 'kept') }).status, 0); // a repository of its own, which this one ignores
  for (const f of ['src/a.js', './src/a.js', 'src/../src/a.js', 'new.js', join(p.root, 'src', 'a.js')]) assert.equal(read(f), 'code', f);
  for (const f of ['.env', './.env', '.ENV', 'src/../.env', 'src/.env', 'SRC/.env', join(p.root, '.env'), 'kept/key.txt', '.git/config', '../home/key.txt', 'not-there.js', ...(process.platform === 'win32' ? ['.env.', '.env::$DATA', 'src\\..\\.env'] : [])]) {
    assert.equal(file(f), null, f); assert.throws(() => read(f), /cannot be read/, f);
  }
  assert.ok(file('src') && file('.'), 'a folder, to search in'); assert.equal(file('kept'), null);
  assert.equal(filesForAI(join(p.root, 'src')).read('a.js'), 'code'); assert.equal(filesForAI(join(p.root, 'src')).file('../.env'), null);
  renameSync(join(p.root, 'src'), join(p.root, 'moved')); renameSync(join(p.root, 'moved'), join(p.root, 'SRC')); // a rename of case only: git still says src
  assert.equal(filesForAI(p.root).read('SRC/a.js'), 'code');
  assert.equal(filesForAI(place({ git: false }).root).read('.env'), 'secret', 'without a repository nobody can tell');
});
