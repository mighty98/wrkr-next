// The code graph of a git repository: its files at a commit, or as they are on disk now, and the
// facts already read from them, kept beside the project in .wrkr/graph (never in git). A file's facts
// are kept under the id of its text, so only what changed since is read again, on any branch.
// A source file git does not have yet is read too, for its names and places: a function moved into one is not gone. Its
// text is shown to nobody, nor to an AI (filesForAI in engine/project.js).
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cameWithProject, ownPlace, readProject } from '../project.js';
import { openGraph } from './index.mjs';
import { READERS, isConfig, isPage, languageOf } from './load.mjs';
import { Ours } from './ours.mjs';
import { Tests } from './tests.mjs';

const MAX = 1024 * 1024 * 1024;
/** Longer than anything a person wrote: bundles and data. */
export const LONG = 400_000;
/** The working copy, with what is not committed yet, in place of a commit. */
export const WORKTREE = 'WORKTREE';

const git = (root, args, options = {}) => execFileSync('git', ['-c', 'core.quotepath=off', ...args], { cwd: root, maxBuffer: MAX, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], ...options });
const lines = (root, args) => { try { return git(root, args).toString('utf8').split('\n'); } catch { return []; } };
const list = (root, args) => { try { return git(root, args).toString('utf8').split('\0').filter(Boolean); } catch { return []; } };

/** The whole name of a commit always has the same files; a branch, or HEAD, has not. */
const isCommit = (ref) => /^([0-9a-f]{40}|[0-9a-f]{64})$/.test(ref);
/** What git lists of a commit, asked once: it is let go when nobody uses it any more, and nobody may change it. */
const lists = new Map();
function listed(what, root, ref, ask) {
  const key = `${what} ${root} ${ref}`, had = lists.get(key)?.deref();
  if (had) return had;
  const got = ask();
  if (isCommit(ref) && (got.length || got.size)) lists.set(key, new WeakRef(got));
  return got;
}

/** Every file at `ref` with the id of its content; a file changed on disk has no id yet. */
export function treeOf(root, ref) {
  if (ref !== WORKTREE) return listed('files', root, ref, () => list(root, ['ls-tree', '-r', '-z', ref]).map((l) => /^\d+ blob ([0-9a-f]+)\t([^]*)$/.exec(l)).filter(Boolean).map((m) => ({ path: m[2], id: m[1] })));
  const out = new Map(list(root, ['ls-files', '-s', '-z']).map((l) => /^\d+ ([0-9a-f]+) \d\t([^]*)$/.exec(l)).filter(Boolean).map((m) => [m[2], { path: m[2], id: m[1] }]));
  for (const p of list(root, ['diff', '--name-only', '-z'])) out.set(p, { path: p });
  for (const p of list(root, ['ls-files', '--deleted', '-z'])) out.delete(p);
  for (const p of list(root, ['ls-files', '--others', '--exclude-standard', '-z'])) out.set(p, { path: p });
  return [...out.values()];
}

/** How large every file at a commit is: Map path -> { id, size }. */
export const sizesOf = (root, ref) => listed('sizes', root, ref, () => new Map(list(root, ['ls-tree', '-r', '-l', '-z', ref]).map((l) => /^\d+ blob ([0-9a-f]+) +(\d+)\t([^]*)$/.exec(l)).filter(Boolean).map((m) => [m[3], { id: m[1], size: +m[2] }])));

/** The text of many files at a commit, in one git call: Map path -> text; their ids go into `ids`. Without a commit, `paths` are ids. */
export function readMany(root, ref, paths, ids = null) {
  const out = new Map(), ask = paths.filter((p) => !p.includes('\n'));
  if (!ask.length) return out;
  const buf = git(root, ['cat-file', '--batch'], { input: ask.map((p) => `${ref ? `${ref}:` : ''}${p}\n`).join('') });
  let at = 0;
  for (const p of ask) {
    const eol = buf.indexOf(10, at), head = buf.toString('utf8', at, eol);
    at = eol + 1;
    const m = /^([0-9a-f]+) (\w+) (\d+)$/.exec(head);
    if (!m) continue; // "<name> missing"
    if (m[2] === 'blob') { out.set(p, buf.toString('utf8', at, at + +m[3])); ids?.set(p, m[1]); }
    at += +m[3] + 1;
  }
  return out;
}

/** The text of files as they are on disk. */
export const readNow = (root) => (paths) => new Map(paths.map((p) => { try { return [p, readProject(root, p).replace(/\r\n/g, '\n')]; } catch { return null; } }).filter(Boolean));

/** Texts by the id of their content, in one git call: Map id -> text. */
export const readIds = (root, ids) => readMany(root, null, ids);

/** What names a commit's whole content, or null for the working copy. */
export function treeIdOf(root, ref) {
  const key = `${root} ${ref}`;
  if (TREES.has(key)) return TREES.get(key);
  let id = null;
  try { id = git(root, ['rev-parse', `${ref}^{tree}`]).toString('utf8').trim(); } catch { return null; }
  if (isCommit(ref)) TREES.set(key, id);
  return id;
}
const TREES = new Map();

/** What is another file at `head` than at `base`: Map path -> { path, id? }, null for one that is gone. A renamed file is one gone and one new. */
export function changedBetween(root, base, head) {
  const out = new Map(), now = head === WORKTREE, l = list(root, ['diff', '--raw', '--no-renames', '--no-abbrev', '-z', base, ...(now ? [] : [head]), '--']);
  for (let i = 0; i + 1 < l.length; i += 2) { const [, , , id, how] = l[i].split(' '), path = l[i + 1]; out.set(path, how === 'D' ? null : { path, ...(/^0+$/.test(id) ? {} : { id }) }); }
  if (now) for (const path of list(root, ['ls-files', '--others', '--exclude-standard', '-z'])) out.set(path, { path });
  return out;
}

/** Files at a commit, or as they are on disk, that have one of these words somewhere. */
export const filesWith = (root, ref, words, spec = '.') => {
  const now = ref === WORKTREE, l = list(root, ['grep', '-l', '-z', '-w', '-F', '-I', ...(now ? ['--untracked'] : []), ...words.flatMap((w) => ['-e', w]), ...(now ? [] : [ref]), '--', spec]);
  return now ? l : l.map((x) => x.slice(ref.length + 1));
};

/** The same for a line that looks like this, in files of these names. */
const filesLike = (root, ref, line, specs) => {
  const now = ref === WORKTREE, l = list(root, ['grep', '-l', '-z', '-E', '-I', ...(now ? ['--untracked'] : []), '-e', line, ...(now ? [] : [ref]), '--', ...specs]);
  return now ? l : l.map((x) => x.slice(ref.length + 1));
};

/** Which files at a commit, or as they are on disk, write each of these words: Map word -> Set of paths. */
export function writers(root, ref, words) {
  const now = ref === WORKTREE, out = new Map(words.map((w) => [w, new Set()]));
  for (const line of now ? lines(root, ['grep', '-o', '-I', '-z', '-w', '-F', '--untracked', ...words.flatMap((w) => ['-e', w])]) : lines(root, ['grep', '-o', '-I', '-z', '-w', '-F', ...words.flatMap((w) => ['-e', w]), ref])) {
    const at = line.indexOf('\0');
    if (at > 0) out.get(line.slice(at + 1))?.add(line.slice(now ? 0 : ref.length + 1, at));
  }
  return out;
}

/** What git is told of files in .gitattributes, as GitHub reads it too: Map path -> 'generated' or 'vendored'. */
function marksOf(root, ref, paths, read) {
  const out = new Map(), says = [...read(paths.filter((p) => /(^|\/)\.gitattributes$/.test(p))).values()].some((t) => /linguist-(generated|vendored)/.test(t));
  if (!says) return out;
  let l;
  try { l = git(root, ['check-attr', '-z', '--stdin', ...(ref === WORKTREE ? [] : ['--source', ref]), 'linguist-generated', 'linguist-vendored'], { input: `${paths.join('\0')}\0` }).toString('utf8').split('\0'); } catch { return out; }
  for (let i = 0; i + 2 < l.length; i += 3) if (l[i + 2] === 'set' || l[i + 2] === 'true') out.set(l[i], l[i + 1].replace('linguist-', ''));
  return out;
}
const known = new Map();
/** Which files of a project its people did not write, and why: see ours.mjs. */
export function oursOf(root, ref) {
  const id = ref === WORKTREE ? null : treeIdOf(root, ref), key = `${root} ${id}`;
  if (id && known.has(key)) return known.get(key);
  const read = ref === WORKTREE ? readNow(root) : (paths) => readMany(root, ref, paths), ours = new Ours(treeOf(root, ref).map((f) => f.path), read, (paths) => marksOf(root, ref, paths, read));
  if (id) known.set(key, ours);
  return ours;
}

/** The tests of a version of a project, by the tool that runs them: tests.mjs. */
export function testsOf(root, ref) {
  const id = ref === WORKTREE ? null : treeIdOf(root, ref), key = `tests ${root} ${id}`;
  if (id && known.has(key)) return known.get(key);
  const tests = new Tests(treeOf(root, ref).map((f) => f.path), ref === WORKTREE ? readNow(root) : (paths) => readMany(root, ref, paths), (marks) => Object.entries(marks).flatMap(([lang, line]) => filesLike(root, ref, line, READERS[lang].extensions.map((e) => `*${e}`))));
  if (id) known.set(key, tests);
  return tests;
}

const brought = new Map();
/** The folder the facts of a project are kept in; null where git has one, or the way there is a link: those facts came with the project, nobody here read them. */
export function storeOf(root) {
  if (!brought.has(root)) brought.set(root, cameWithProject(root, '.wrkr/graph') === true);
  if (brought.get(root)) return null;
  // (Its own rule, so that it stays out of git where `wrkr init` never ran.)
  try { const dir = ownPlace(root, '.wrkr/graph'); mkdirSync(dir, { recursive: true }); if (!existsSync(join(dir, '.gitignore'))) writeFileSync(join(dir, '.gitignore'), '*\n'); return dir; } catch { return null; /* a read-only checkout: read everything each time */ }
}

/** Open the graph of a repository at a commit, or of the working copy. */
export function openProject(root, ref = WORKTREE) {
  const ours = oursOf(root, ref), files = treeOf(root, ref).filter((f) => !ours.not(f.path)).filter((f) => languageOf(f.path) || isConfig(f.path) || isPage(f.path));
  return openGraph(files, { store: storeOf(root), read: ref === WORKTREE ? readNow(root) : (paths) => readMany(root, ref, paths), limit: LONG, tests: testsOf(root, ref) });
}
