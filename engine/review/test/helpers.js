import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export function makeRepo(baseFiles, headFiles, { remove = [] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wrkr-test-'));
  const g = (...a) => execFileSync('git', a, { cwd: dir, stdio: 'pipe', encoding: 'utf8' });
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@t'); g('config', 'user.name', 't'); g('config', 'core.autocrlf', 'false');
  write(dir, baseFiles);
  g('add', '-A'); g('commit', '-qm', 'base');
  g('checkout', '-qb', 'feature');
  write(dir, headFiles);
  for (const r of remove) fs.rmSync(path.join(dir, r));
  g('add', '-A'); g('commit', '-qm', 'change');
  return dir;
}

function write(dir, files) {
  for (const [p, c] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
    fs.writeFileSync(path.join(dir, p), c);
  }
}
