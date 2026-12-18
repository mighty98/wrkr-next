// Thin, synchronous git helpers. Everything the reviewer knows about the repo
// comes from git, so the same code runs locally, in CI and in the cloud runner.
import { execFileSync, execFile } from 'node:child_process';

const MAX = 512 * 1024 * 1024;

export function git(repo, args, { allowFail = false, input } = {}) {
  try {
    return execFileSync('git', args, { cwd: repo, encoding: 'utf8', maxBuffer: MAX, input, stdio: ['pipe', 'pipe', 'pipe'] });
  } catch (e) {
    if (allowFail) return null;
    const msg = (e.stderr || e.message || '').toString().trim().split('\n').slice(0, 3).join(' ');
    throw new Error(`git ${args.slice(0, 3).join(' ')} failed: ${msg}`);
  }
}

export function revParse(repo, ref) {
  const out = git(repo, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { allowFail: true });
  return out ? out.trim() : null;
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
  return out ? out.trim() : null;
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

/** Blob ids for many paths at a ref, used as content-addressed cache keys. */
export function blobIds(repo, ref, paths) {
  const out = new Map();
  if (!paths.length) return out;
  const res = git(repo, ['ls-tree', ref === 'WORKTREE' ? 'HEAD' : ref, '--', ...paths], { allowFail: true }) || '';
  for (const line of res.split('\n')) {
    const m = /^\d+ blob ([0-9a-f]+)\t(.*)$/.exec(line);
    if (m) out.set(m[2], m[1]);
  }
  return out;
}

export function listFiles(repo, ref) {
  const out = ref === 'WORKTREE' ? git(repo, ['ls-files']) : git(repo, ['ls-tree', '-r', '--name-only', ref]);
  return out.split('\n').filter(Boolean);
}

/**
 * Word search across the tree at `ref` (or the working tree). Returns [{file, line, text}].
 * git grep on a commit reads objects directly, so no checkout is needed.
 */
export function grepWord(repo, ref, word, { pathspecs = [], maxHits = 400 } = {}) {
  const args = ['grep', '-n', '-w', '-F', '-I', '--full-name', '-e', word];
  if (ref && ref !== 'WORKTREE') args.push(ref);
  args.push('--', ...(pathspecs.length ? pathspecs : ['.']));
  const out = git(repo, args, { allowFail: true });
  if (!out) return [];
  const hits = [];
  for (const raw of out.split(/\r?\n/)) {
    if (!raw) continue;
    let line = raw.replace(/\r$/, '');
    if (ref && ref !== 'WORKTREE' && line.startsWith(ref + ':')) line = line.slice(ref.length + 1);
    const m = /^(.*?):(\d+):(.*)$/.exec(line);
    if (!m) continue;
    hits.push({ file: m[1], line: +m[2], text: m[3] });
    if (hits.length > maxHits) break;
  }
  return hits;
}

/** One async git grep for many words; returns raw hit lines [{file, line, text}]. */
export function grepMany(repo, ref, words, pathspecs = [], { word = true } = {}) {
  const args = ['grep', '-n', '-F', '-I', '--full-name', ...(word ? ['-w'] : [])];
  for (const w of words) args.push('-e', w);
  if (ref && ref !== 'WORKTREE') args.push(ref);
  args.push('--', ...(pathspecs.length ? pathspecs : ['.']));
  return new Promise((resolve) => {
    execFile('git', args, { cwd: repo, encoding: 'utf8', maxBuffer: MAX }, (err, stdout) => {
      const hits = [];
      for (const raw of (stdout || '').split(/\r?\n/)) {
        if (!raw) continue;
        let line = raw.replace(/\r$/, '');
        if (ref && ref !== 'WORKTREE' && line.startsWith(ref + ':')) line = line.slice(ref.length + 1);
        const m = /^(.*?):(\d+):(.*)$/.exec(line);
        if (m && m[3].length < 2000) hits.push({ file: m[1], line: +m[2], text: m[3] });
      }
      resolve(hits);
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

export function commitSubjects(repo, base, head, max = 20) {
  const out = git(repo, ['log', '--format=%s', `-${max}`, `${base}..${head === 'WORKTREE' ? 'HEAD' : head}`], { allowFail: true });
  return out ? out.split('\n').filter(Boolean) : [];
}
