// The code graph of a git repository: its files at a commit, or as they are on disk now, and the
// facts already read from them, kept beside the project in .wrkr/graph (never in git). A file's facts
// are kept under the id of its text, so only what changed since is read again, on any branch.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { Ignored } from './ignored.mjs';
import { openGraph } from './index.mjs';
import { READERS, isConfig, isPage, languageOf } from './load.mjs';
import { Ours, YARN } from './ours.mjs';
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
/** What is known of a commit, asked once: it is let go when nobody uses it any more, and nobody may change it. */
const known = new Map();
function once(what, root, id, ask) {
  const key = `${what} ${root} ${id}`, had = known.get(key)?.deref();
  if (had) return had;
  const got = ask();
  for (const [k, x] of known) if (!x.deref()) known.delete(k);
  known.set(key, new WeakRef(got));
  return got;
}
/** What git lists of it; nothing is what git says of a commit that is not there yet, so that is asked again. */
const listed = (what, root, ref, ask) => { if (!isCommit(ref)) return ask(); const got = once(what, root, ref, ask); if (!(got.length || got.size)) known.delete(`${what} ${root} ${ref}`); return got; };

/** Every file at `ref` with the id of its content; a file changed on disk has no id yet. */
export function treeOf(root, ref) {
  if (ref !== WORKTREE) return listed('files', root, ref, () => list(root, ['ls-tree', '-r', '-z', ref]).map((l) => /^\d+ blob ([0-9a-f]+)\t([^]*)$/.exec(l)).filter(Boolean).map((m) => ({ path: m[2], id: m[1] })));
  const out = new Map(list(root, ['ls-files', '-s', '-z']).map((l) => /^\d+ ([0-9a-f]+) \d\t([^]*)$/.exec(l)).filter(Boolean).map((m) => [m[2], { path: m[2], id: m[1] }]));
  for (const p of list(root, ['diff', '--name-only', '-z'])) out.set(p, { path: p });
  for (const p of list(root, ['ls-files', '--deleted', '-z'])) out.delete(p);
  for (const p of list(root, ['ls-files', '--others', '--exclude-standard', '-z'])) out.set(p, { path: p });
  return [...out.values()];
}

/** What git keeps at `ref` as a link to another place, or as another repository (modes 120000 and 160000): its text is not that of a file of the project. */
function linksOf(root, ref) {
  const kept = (l) => l.map((x) => /^(?:120000|160000) [^\t]*\t([^]*)$/.exec(x)?.[1]).filter(Boolean);
  if (ref !== WORKTREE) return listed('links', root, ref, () => kept(list(root, ['ls-tree', '-r', '-z', ref])));
  const link = (p) => { try { return lstatSync(join(root, p)).isSymbolicLink(); } catch { return false; } };
  return [...new Set([...kept(list(root, ['ls-files', '-s', '-z'])), ...[...list(root, ['diff', '--name-only', '-z']), ...list(root, ['ls-files', '--others', '--exclude-standard', '-z'])].filter(link)])];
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
export const readNow = (root) => (paths) => new Map(paths.map((p) => { try { return [p, readFileSync(join(root, p), 'utf8').replace(/\r\n/g, '\n')]; } catch { return null; } }).filter(Boolean));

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

/** The files of a project that its graph leaves out: of another kind, or not written by its people. Whoever wants to be certain has to know of them. */
export function restOf(root, ref, has) {
  let paths = null;
  return { paths: () => (paths ||= treeOf(root, ref).map((f) => f.path).filter((p) => !has(p) && !YARN.test(p))), links: () => linksOf(root, ref), read: ref === WORKTREE ? readNow(root) : (l) => readMany(root, ref, l) };
}
/** What git leaves out of a version, by the .gitignore files it has (ignored.mjs). */
export function ignored(root, ref) {
  let texts = null;
  const read = () => { const l = treeOf(root, ref).map((f) => f.path).filter((p) => /(^|\/)\.gitignore$/.test(p)); return texts ||= !l.length ? new Map() : ref === WORKTREE ? readNow(root)(l) : readMany(root, ref, l); };
  return new Ignored(() => [...read().values()], (paths) => leftOut(root, read(), paths));
}
/** Which of these paths git would not take in, by these .gitignore files, and by which line: Map path -> { path, line, text }; null when git cannot say it. They are put into a folder of their own, so that it does not matter what lies on disk now. */
function leftOut(root, rules, paths) {
  if (!rules.size || !paths.length) return new Map();
  const at = mkdtempSync(join(tmpdir(), 'wrkr-ignored-'));
  try {
    // (an address in a tree that somebody made by hand can lead out of the folder)
    for (const [p, text] of rules) if (!relative(at, resolve(at, p)).startsWith('..') && !isAbsolute(relative(at, resolve(at, p)))) { mkdirSync(dirname(join(at, p)), { recursive: true }); writeFileSync(join(at, p), text); }
    const own = git(root, ['rev-parse', '--absolute-git-dir']).toString('utf8').trim();
    let said;
    try { said = git(at, [`--git-dir=${own}`, `--work-tree=${at}`, 'check-ignore', '--no-index', '-v', '-z', '--stdin'], { input: `${paths.join('\0')}\0` }).toString('utf8').split('\0'); } catch (e) { return e.status === 1 ? new Map() : null; }
    const out = new Map();
    // (a line that takes a file in again is said too, and so is one that only this computer has)
    for (let i = 0; i + 3 < said.length; i += 4) if (rules.has(said[i]) && !said[i + 2].startsWith('!')) out.set(said[i + 3], { path: said[i], line: Number(said[i + 1]), text: said[i + 2] });
    return out;
  } catch { return null; } finally { rmSync(at, { recursive: true, force: true }); }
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
/** Which files of a project its people did not write, and why: see ours.mjs. */
export function oursOf(root, ref) {
  const id = ref === WORKTREE ? null : treeIdOf(root, ref), read = ref === WORKTREE ? readNow(root) : (paths) => readMany(root, ref, paths);
  const ask = () => new Ours(treeOf(root, ref).map((f) => f.path), read, (paths) => marksOf(root, ref, paths, read));
  return id ? once('ours', root, id, ask) : ask();
}

/** The tests of a version of a project, by the tool that runs them: tests.mjs. */
export function testsOf(root, ref) {
  const id = ref === WORKTREE ? null : treeIdOf(root, ref);
  const ask = () => new Tests(treeOf(root, ref).map((f) => f.path), ref === WORKTREE ? readNow(root) : (paths) => readMany(root, ref, paths), (marks) => Object.entries(marks).flatMap(([lang, line]) => filesLike(root, ref, line, READERS[lang].extensions.map((e) => `*${e}`))));
  return id ? once('tests', root, id, ask) : ask();
}

/** The folder the facts of a project are kept in. A file that an answer leads to is taken in from there, so there is one also where nothing can be written into the project: then only as long as this process, and those it starts, are at it. */
export function storeOf(root) {
  const dir = join(root, '.wrkr', 'graph');
  // (Its own rule, so that it stays out of git where `wrkr init` never ran.)
  try { mkdirSync(dir, { recursive: true }); if (!existsSync(join(dir, '.gitignore'))) writeFileSync(join(dir, '.gitignore'), '*\n'); return dir; } catch { /* a checkout that can only be read */ }
  try { const at = join(process.env[MEANWHILE] ||= forNow(), createHash('sha1').update(root).digest('hex')); mkdirSync(at, { recursive: true }); return at; } catch { return null; }
}
const MEANWHILE = 'WRKR_GRAPH_MEANWHILE';
function forNow() { const dir = mkdtempSync(join(tmpdir(), 'wrkr-graph-')); process.on('exit', () => rmSync(dir, { recursive: true, force: true })); return dir; }

/** Open the graph of a repository at a commit, or of the working copy. */
export function openProject(root, ref = WORKTREE) {
  const ours = oursOf(root, ref), files = treeOf(root, ref).filter((f) => !ours.not(f.path)).filter((f) => languageOf(f.path) || isConfig(f.path) || isPage(f.path));
  const has = new Set(files.map((f) => f.path));
  return openGraph(files, { rest: restOf(root, ref, (p) => has.has(p)), ignored: ignored(root, ref), store: storeOf(root), read: ref === WORKTREE ? readNow(root) : (paths) => readMany(root, ref, paths), limit: LONG, tests: testsOf(root, ref), search: (word) => filesWith(root, ref, [word]) });
}
