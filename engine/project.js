// What of the project may go to an AI that asks for it by name, or that something in a finding names. The same words and
// the same behaviour as in the security patch, which brings the rest of this file: when both are merged, that file counts.
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

const real = (p) => { try { return realpathSync.native(p); } catch { return resolve(p); } };
const inside = (p, dir) => { const r = relative(dir, p); return !isAbsolute(r) && r !== '..' && !r.startsWith(`..${sep}`); };
// The folder on the way to this path that is dir, or null. One folder can have two names (macOS has /var for /private/var, a
// project can be reached through a link), so where the names say nothing, their real ends are compared.
function above(p, dir) {
  if (inside(resolve(p), resolve(dir))) return resolve(dir);
  const it = real(dir);
  for (let d = resolve(p); ; d = dirname(d)) { if (real(d) === it) return d; if (dirname(d) === d) return null; }
}

/** Ask git about a folder: not steered by a GIT_* variable, and never by a bare repository that lies in the project. */
export function askGit(dir, ...args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)));
  return spawnSync('git', ['-c', 'safe.bareRepository=explicit', '-C', dir, ...args], { encoding: 'utf8', windowsHide: true, env, maxBuffer: 64 * 1024 * 1024 });
}

// What git calls this file, or the files in this folder, in any spelling: { at, names } from the top, null without a repository or git.
function gitNames(dir, name, ...which) {
  const where = askGit(dir, 'rev-parse', '--show-prefix');
  if (where.status !== 0) return null;
  const at = where.stdout.replace(/\r?\n$/, '') + name;
  const has = askGit(dir, 'ls-files', '-z', '--full-name', ...which, '--', `:(top,literal,icase)${at}`);
  return has.status === 0 ? { at, names: has.stdout.split('\0').filter(Boolean) } : null;
}

// Does the project's git have this very file or folder, or would it add it? Git may spell it another way (a rename of case
// only), so the disk is asked whether both are the same: where .ENV and .env are two files, having the one says nothing
// about the other. The names count from the project's top: what another repository in its
// folder has is not the project's.
function gitHas(p, top) {
  const git = gitNames(dirname(p), basename(p), '-co', '--exclude-standard'), depth = git?.at.split('/').length;
  const me = lstatSync(p, { bigint: true });
  return !!git && git.names.some((n) => {
    const it = lstatSync(join(top, ...n.split('/').slice(0, depth)), { bigint: true, throwIfNoEntry: false });
    return it?.ino === me.ino && it.dev === me.dev;
  });
}

const topOf = (dir) => { for (let d = resolve(dir); ; d = dirname(d)) { if (existsSync(join(d, '.git'))) return d; if (dirname(d) === d) return null; } };
const told = new Set();
// The outermost link on the way from a folder (null: from the start of the disk) to this path, or null.
const linkOn = (top, p) => { let link = null; for (let d = p; d !== top && d !== dirname(d); d = dirname(d)) if (lstatSync(d, { throwIfNoEntry: false })?.isSymbolicLink()) link = d; return link; };
// Every link on the way to this path, the ones behind another link too.
const linksOf = (p) => { const all = []; for (let l; (l = linkOn(null, p)); p = resolve(dirname(l), readlinkSync(l), relative(l, p))) all.push(l); return all; };

/**
 * The file or folder of the project this path leads to, links followed, or null. A project can bring a link to a file
 * of the person who runs wrkr (a key in their home, the .env that git ignores), and what wrkr reads can go to an AI or
 * into a report. So the way has to end in the project, and at something git has or would add, unless git ignores every
 * link of the project on it: then they were made here (node_modules). Said once for each that is left out.
 */
export function projectFile(root, file) {
  const at = resolve(root, file), top = topOf(real(root)), here = above(at, root), from = above(at, top ?? root) ?? here;
  let to;
  try { to = realpathSync.native(at); } catch { return null; } // not there
  const link = from && linkOn(from, at);
  if (here && !link) return to;
  const madeHere = () => { const all = linksOf(at).filter((l) => above(dirname(l), top)); return all.length > 0 && all.every((l) => askGit(dirname(l), 'check-ignore', '-q', '--', `./${basename(l)}`).status === 0); };
  if (inside(to, real(top ?? root)) && (!top || madeHere() || gitHas(to, top))) return to;
  if (!told.has(at)) { told.add(at); console.error(`wrkr: ${relative(resolve(root), at)} is not read: it leads to a file that does not belong to this project.`); }
  return null;
}

/**
 * What of the project may go to an AI or a coding agent that asks for it by name, or that something in the project names
 * (a Dockerfile, a finding): of what projectFile gives, only what git has or would add. A pull request can talk an AI into
 * asking for the .env that git ignores. The one door for every such tool. Without a repository nobody can tell.
 * -> { file(path): where it is, or null; read(path): its text, or an error }. Git is asked for its list once, at first use.
 */
export function filesForAI(root) {
  const top = topOf(real(root));
  let listed;
  const file = (path) => {
    const p = projectFile(root, path);
    if (!p || !top || p === top) return p;
    listed ??= new Set((askGit(top, 'ls-files', '-z', '-co', '--exclude-standard').stdout ?? '').split('\0'));
    return listed.has(relative(top, p).split(sep).join('/')) || gitHas(p, top) ? p : null;
  };
  return { file, read(path) {
    const p = file(path);
    if (!p) throw new Error(`${path} cannot be read: it is not there, or does not belong to this project (git ignores it, or it lies elsewhere)`);
    return readFileSync(p, 'utf8');
  } };
}
