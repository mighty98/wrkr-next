// The copy of a repository on which a fix is tried and proven: the one place for it, used by the proof
// of code fixes (code.js) and of page fixes (prove.js, index.js). The working tree is never touched.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { askGit, filesForAI } from '../engine/project.js';
import { linkModules, unlinkModules } from '../cli/verify/git.js';
import { isOutputDir } from './source.js';

// Never part of the source: git's own files, installed packages (linked instead), what we write.
const NEVER = new Set(['.git', 'node_modules', '.wrkr', '__pycache__', '.venv', 'venv']);
// Without git nothing says which folders are made by a build: at the top, these are.
const BUILT = new Set(['wrkr-report', 'wrkr-fix', 'dist', 'build', 'out', '.svelte-kit', '.angular', '.next', '.nuxt', '.output', '.cache', 'coverage']);

/**
 * The files of a repository: { files, unseen }. files: what git has and what belongs to the project (engine/project.js), or
 * without git all but the folders a build writes: an AI and a page may be shown them. unseen: single files git does not have,
 * new ones and those it ignores (.env, a local config); the project may not build without them, so a copy to build has
 * them, but nobody is shown them. A folder git ignores is output.
 */
export function filesOf(root) {
  const marked = new Map(), door = filesForAI(root);
  const output = (dir) => { // (this folder, or one it is in, is marked as something we wrote)
    if (!dir || dir === '.') return false;
    if (!marked.has(dir)) marked.set(dir, isOutputDir(path.join(root, dir)) || output(path.posix.dirname(dir)));
    return marked.get(dir);
  };
  const source = (f) => f && !f.split('/').some((p) => NEVER.has(p)) && !output(path.posix.dirname(f)) && fs.existsSync(path.join(root, f));
  const git = (...args) => askGit(root, 'ls-files', '-z', ...args), names = (r) => (r.stdout ?? '').split('\0').filter(source);
  const has = git();
  if (has.status === 0) return {
    files: [...new Set(names(has))].filter((f) => door.file(f)),
    unseen: [...names(git('-o', '--exclude-standard')), ...names(git('-o', '-i', '--exclude-standard', '--directory')).filter((f) => !f.endsWith('/'))],
  };
  const files = [];
  const walk = (rel) => {
    for (const e of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) { if (!NEVER.has(e.name) && !(!rel && BUILT.has(e.name)) && !isOutputDir(path.join(root, r))) walk(r); } else if (e.isFile()) files.push(r);
    }
  };
  walk('');
  return { files, unseen: [] };
}

/**
 * Copy the repository to dest (an empty or new folder); installed packages are linked, not copied. Without a build the
 * pages are the repository's own files, and a page can ask for any of them: then the copy gets only what git has.
 * -> { dir, files, left: what was left out for that }
 */
export function copyRepo(root, dest = fs.mkdtempSync(path.join(os.tmpdir(), 'wrkr-fix-')), build = true) {
  const { files, unseen } = filesOf(root);
  removeCopy(dest);
  fs.mkdirSync(dest, { recursive: true });
  for (const f of build ? [...files, ...unseen] : files) {
    const to = path.join(dest, f);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    // (A submodule, or a tracked link to a folder: its files are not this repository's to change, and the build may need them.)
    if (fs.statSync(path.join(root, f)).isFile()) fs.copyFileSync(path.join(root, f), to);
    else fs.cpSync(fs.realpathSync(path.join(root, f)), to, { recursive: true, filter: (from) => !NEVER.has(path.basename(from)) });
  }
  linkModules(root, dest);
  return { dir: dest, files, left: build ? [] : unseen };
}

/** Remove a copy: the links to packages first, so nothing is deleted through them. */
export function removeCopy(dir) {
  unlinkModules(dir);
  fs.rmSync(dir, { recursive: true, force: true });
}

/** A hash of what copyRepo copies (paths and contents): the same files give the same measurement. */
export function sourceHash(root, build = true) {
  const h = createHash('sha256');
  const { files, unseen } = filesOf(root);
  for (const f of (build ? [...files, ...unseen] : files).sort()) if (fs.statSync(path.join(root, f)).isFile()) h.update(`${f}\0`).update(fs.readFileSync(path.join(root, f))).update('\0');
  return h.digest('hex');
}
