// Thin, synchronous git helpers. Everything the reviewer knows about the repo
// comes from git, so the same code runs locally and in CI.
import { execFileSync, execFile } from 'node:child_process';
import { ours } from '../../../secrets/index.js';

const MAX = 512 * 1024 * 1024;

export function git(repo, args, { allowFail = false, input } = {}) {
  try {
    return execFileSync('git', args, { cwd: repo, encoding: 'utf8', maxBuffer: MAX, input, stdio: ['pipe', 'pipe', 'pipe'] });
  } catch (e) {
    if (allowFail) return null;
    const msg = (e.stderr || e.message || '').toString().trim().split('\n').slice(0, 3).join(' ');
    throw new Error(ours`git ${args.slice(0, 3).join(' ')} failed: ${msg}`);
  }
}

// The empty tree: a review against it reads every file as new (a whole review, not a change).
export const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

export function revParse(repo, ref) {
  if (ref === EMPTY_TREE) return EMPTY_TREE;
  const out = git(repo, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { allowFail: true });
  return out ? ours(out.trim()) : null;   // (what git computed: no text of the project)
}

export function repoRoot(dir) {
  return git(dir, ['rev-parse', '--show-toplevel']).trim();
}

export function currentBranch(repo) {
  const b = git(repo, ['rev-parse', '--abbrev-ref', 'HEAD'], { allowFail: true });
  return b ? b.trim() : null;
}

/** Pick a sensible base when the user gave none: origin/HEAD, then main/master. */
export function defaultBase(repo) {
  const sym = git(repo, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'], { allowFail: true });
  const cands = [];
  if (sym) cands.push(sym.trim().replace('refs/remotes/', ''));
  cands.push('origin/main', 'origin/master', 'main', 'master');
  for (const c of cands) if (revParse(repo, c)) return c;
  return null;
}

export function mergeBase(repo, a, b) {
  const out = git(repo, ['merge-base', a, b], { allowFail: true });
  return out ? ours(out.trim()) : null;
}

export function diffText(repo, base, head, { context = 3 } = {}) {
  const args = ['diff', '--no-color', '--no-ext-diff', `-U${context}`, '--find-renames'];
  if (head === 'WORKTREE') args.push(base);
  else args.push(base, head);
  args.push('--', '.', ':(exclude).wrkr'); // the wrkr's own folder is never part of a change
  return git(repo, args);
}

export function showFile(repo, ref, path) {
  if (ref === 'WORKTREE') return null;
  return git(repo, ['show', `${ref}:${path}`], { allowFail: true });
}

export function listFiles(repo, ref) {
  const out = ref === 'WORKTREE' ? git(repo, ['ls-files']) : git(repo, ['ls-tree', '-r', '--name-only', ref]);
  return out.split('\n').filter(Boolean);
}

/** One async git grep for many words: { hits: [{ file, line, text }], broke }. `broke` says why a search ended before its end: there may be more. */
export function grepMany(repo, ref, words, pathspecs = [], { word = true } = {}) {
  const args = ['grep', '-n', '-F', '-I', '--full-name', ...(word ? ['-w'] : [])];
  for (const w of words) args.push('-e', w);
  if (ref && ref !== 'WORKTREE') args.push(ref);
  args.push('--', ...(pathspecs.length ? pathspecs : ['.']));
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd: repo, encoding: 'utf8', maxBuffer: MAX }, (err, stdout) => {
      // (1 is that nothing was found)
      const broke = err && err.code !== 1 ? String(err.message).trim().split('\n').pop().slice(0, 200) : null;
      if (broke && !stdout) { reject(new Error(`the project could not be searched: ${broke}`)); return; }
      const hits = [];
      for (const raw of (stdout || '').split(/\r?\n/)) {
        if (!raw) continue;
        let line = raw.replace(/\r$/, '');
        if (ref && ref !== 'WORKTREE' && line.startsWith(ref + ':')) line = line.slice(ref.length + 1);
        const m = /^(.*?):(\d+):(.*)$/.exec(line);
        if (m) hits.push({ file: m[1], line: +m[2], text: m[3].slice(0, 2000) });
      }
      resolve({ hits, broke });
    });
  });
}

/** Files that historically change together with `files` (co-change, scoped to the PR). */
export function coChange(repo, ref, files, { commits = 400, minCount = 2, limit = 12 } = {}) {
  const want = new Set(files);
  const out = git(repo, ['log', ref === 'WORKTREE' ? 'HEAD' : ref, '--no-merges', '--no-renames', `-${commits}`, '--name-only', '--format=@@%H'], { allowFail: true });
  if (!out) return [];
  const counts = new Map();
  let cur = [];
  const flush = () => {
    const touched = cur.filter((f) => want.has(f));
    if (touched.length && cur.length <= 40) {
      for (const t of touched) for (const o of cur) {
        if (o === t || want.has(o)) continue;
        const k = `${t}\u0000${o}`;
        counts.set(k, (counts.get(k) || 0) + 1);
      }
    }
    cur = [];
  };
  for (const line of out.split('\n')) {
    if (line.startsWith('@@')) { flush(); continue; }
    if (line.trim()) cur.push(line.trim());
  }
  flush();
  return [...counts.entries()]
    .filter(([, c]) => c >= minCount)
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([k, c]) => { const [file, other] = k.split('\u0000'); return { file, with: other, count: c }; });
}

/** What the commits say below their first line, the oldest first. */
export function commitBodies(repo, base, head) {
  return (git(repo, ['log', '--reverse', '--format=%b', `${base}..${head === 'WORKTREE' ? 'HEAD' : head}`], { allowFail: true }) || '').trim();
}

export function commitSubjects(repo, base, head, max = 20) {
  const out = git(repo, ['log', '--format=%s', `-${max}`, `${base}..${head === 'WORKTREE' ? 'HEAD' : head}`], { allowFail: true });
  return out ? out.split('\n').filter(Boolean) : [];
}
