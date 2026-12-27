// The copy of a repository on which a fix is tried and proven: the one place for it, used by the proof
// of code fixes (code.js) and of page fixes (prove.js, index.js). The working tree is never touched.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { linkModules, unlinkModules } from '../cli/verify/git.js';
import { isOutputDir } from './source.js';

// Never part of the source: git's own files, installed packages (linked instead), what we write.
const NEVER = new Set(['.git', 'node_modules', '.wrkr', '__pycache__', '.venv', 'venv']);
// Without git nothing says which folders are made by a build: at the top, these are.
const BUILT = new Set(['wrkr-report', 'wrkr-fix', 'dist', 'build', 'out', '.svelte-kit', '.angular', '.next', '.nuxt', '.output', '.cache', 'coverage']);

/**
 * The files of a repository: { files, settings }. files: what git tracks or would (without git, all but
 * the folders a build writes). settings: single files git ignores (.env, a local config); the project may
 * not run without them, so a copy has them, but nobody is shown them. A folder git ignores is output.
 */
export function filesOf(root) {
  const marked = new Map();
  const output = (dir) => { // (this folder, or one it is in, is marked as something we wrote)
    if (!dir || dir === '.') return false;
    if (!marked.has(dir)) marked.set(dir, isOutputDir(path.join(root, dir)) || output(path.posix.dirname(dir)));
    return marked.get(dir);
  };
  const source = (f) => f && !f.split('/').some((p) => NEVER.has(p)) && !output(path.posix.dirname(f)) && fs.existsSync(path.join(root, f));
  const git = (...args) => spawnSync('git', ['ls-files', '--exclude-standard', '-z', ...args], { cwd: root, encoding: 'utf8', windowsHide: true, maxBuffer: 256 * 1024 * 1024 });
  const g = git('-c', '-o');
  if (g.status === 0 && g.stdout) return {
    files: [...new Set(g.stdout.split('\0'))].filter(source),
    settings: (git('-o', '-i', '--directory').stdout ?? '').split('\0').filter((f) => source(f) && !f.endsWith('/')),
  };
  const files = [];
  const walk = (rel) => {
    for (const e of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) { if (!NEVER.has(e.name) && !(!rel && BUILT.has(e.name)) && !isOutputDir(path.join(root, r))) walk(r); } else if (e.isFile()) files.push(r);
    }
  };
  walk('');
  return { files, settings: [] };
}

/** Copy the repository to dest (an empty or new folder); installed packages are linked, not copied. */
export function copyRepo(root, dest = fs.mkdtempSync(path.join(os.tmpdir(), 'wrkr-fix-'))) {
  const { files, settings } = filesOf(root);
  removeCopy(dest);
  fs.mkdirSync(dest, { recursive: true });
  for (const f of [...files, ...settings]) {
    const to = path.join(dest, f);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    // (A submodule, or a tracked link to a folder: its files are not this repository's to change, and the build may need them.)
    if (fs.statSync(path.join(root, f)).isFile()) fs.copyFileSync(path.join(root, f), to);
    else fs.cpSync(fs.realpathSync(path.join(root, f)), to, { recursive: true, filter: (from) => !NEVER.has(path.basename(from)) });
  }
  linkModules(root, dest);
  return { dir: dest, files };
}

/** Remove a copy: the links to packages first, so nothing is deleted through them. */
export function removeCopy(dir) {
  unlinkModules(dir);
  fs.rmSync(dir, { recursive: true, force: true });
}

/** A hash of what copyRepo copies (paths and contents): the same files give the same measurement. */
export function sourceHash(root) {
  const h = createHash('sha256');
  const { files, settings } = filesOf(root);
  for (const f of [...files, ...settings].sort()) if (fs.statSync(path.join(root, f)).isFile()) h.update(`${f}\0`).update(fs.readFileSync(path.join(root, f))).update('\0');
  return h.digest('hex');
}
