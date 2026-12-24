// Fixes that were written and are waiting for a yes: .wrkr/fixes/<finding>.json. `wrkr fix` writes one
// here with what proved it; the local page (wrkr ui) shows it, and only a yes puts it into the files.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const fileOf = (root, id) => join(root, '.wrkr', 'fixes', `${createHash('sha1').update(id).digest('hex').slice(0, 16)}.json`);

/** Keep a fix as fix/code.js made it, or a patch of the accessibility fixer ({ patch: text }). */
export function keepFix(root, fix) {
  mkdirSync(join(root, '.wrkr', 'fixes'), { recursive: true });
  writeFileSync(fileOf(root, fix.id), JSON.stringify({ ...fix, written: new Date().toISOString() }));
}
export function readFix(root, id) {
  const file = fileOf(root, id);
  try { return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null; } catch { return null; }
}

/** Put a kept fix into the files here. Refuses when they changed since. Returns the files it changed. */
export async function takeFix(root, id) {
  const fix = readFix(root, id);
  if (!fix) throw new Error('there is no fix for this finding yet');
  if (fix.taken) throw new Error('this fix is in your files already');
  let files;
  if (fix.changed) {
    const r = (await import('../fix/code.js')).applyFix(root, fix);
    if (!r.ok) throw new Error(r.why);
    files = r.files;
  } else if (fix.patch) {
    const apply = (args) => spawnSync('git', ['apply', ...args, '-'], { cwd: root, input: fix.patch, encoding: 'utf8', windowsHide: true });
    const r = apply(['--check']);
    if (r.status !== 0) throw new Error(`it does not fit your files any more: ${r.stderr.trim()}`);
    apply([]);
    files = [...fix.patch.matchAll(/^\+\+\+ b\/(.+)$/gmu)].map((m) => m[1]);
  } else throw new Error('there is nothing to put into the files');
  keepFix(root, { ...fix, taken: new Date().toISOString() });
  return files;
}
