// What changed: the base the change is compared with, the files and the diff; and a checkout of
// the base in its own git worktree (so base and head run side by side).
import { spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, linkSync, lstatSync, readFileSync, readdirSync, realpathSync, rmSync, unlinkSync, symlinkSync, mkdirSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';

const git = (cwd, args, { max = 64 * 1024 * 1024 } = {}) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, maxBuffer: max });
  return r.status === 0 ? r.stdout : null;
};
const one = (cwd, args) => git(cwd, args)?.trim() || null;

/** The base to compare with: the one given, else origin's default branch, else main or master. */
export function baseRef(root, given, env = process.env) {
  if (given) return given;
  // (CI on a pull request: its target branch, fetched when the checkout is shallow.)
  if (env.GITHUB_BASE_REF || env.CI_MERGE_REQUEST_TARGET_BRANCH_NAME) {
    const b = env.GITHUB_BASE_REF || env.CI_MERGE_REQUEST_TARGET_BRANCH_NAME;
    if (!one(root, ['rev-parse', '--verify', '--quiet', `origin/${b}^{commit}`])) git(root, ['fetch', '--no-tags', '--depth=200', 'origin', `+refs/heads/${b}:refs/remotes/origin/${b}`]);
    if (!one(root, ['merge-base', `origin/${b}`, 'HEAD'])) git(root, ['fetch', '--no-tags', '--unshallow', 'origin']);
    return `origin/${b}`;
  }
  const head = one(root, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD']);
  if (head) return head.replace(/^refs\/remotes\//, '');
  for (const b of ['main', 'master', 'origin/main', 'origin/master']) if (one(root, ['rev-parse', '--verify', '--quiet', `${b}^{commit}`])) return b;
  return null;
}

/**
 * wrkr's own output, never part of the change: .wrkr/ (runs, repros) and wrkr-report/ (the
 * accessibility and agent reports, which `wrkr a11y` writes into the project by default).
 */
export const ownOutput = (p) => p.startsWith('.wrkr/') || p.startsWith('wrkr-report/');

/**
 * The change: { base, mergeBase, head, files: [{ path, status }], diff, message }.
 * Head is the working tree (committed or not); the diff is against where it left the base.
 */
export function changes(root, given, { maxDiff = 80_000 } = {}) {
  if (!one(root, ['rev-parse', '--git-dir'])) throw new Error('not a git repository: verify compares your change with its base');
  const base = baseRef(root, given);
  if (!base) throw new Error('no base branch found: pass --base <branch>');
  if (!one(root, ['rev-parse', '--verify', '--quiet', `${base}^{commit}`])) throw new Error(`no such base: ${base}`);
  const mergeBase = one(root, ['merge-base', base, 'HEAD']);
  if (!mergeBase) throw new Error(`${base} and HEAD share no history`);
  const files = (git(root, ['diff', '--name-status', '--no-renames', mergeBase]) ?? '').split('\n').filter(Boolean).map((l) => { const [status, ...p] = l.split('\t'); return { path: p.join('\t'), status }; });
  for (const p of (git(root, ['ls-files', '--others', '--exclude-standard']) ?? '').split('\n').filter(Boolean)) if (!ownOutput(p)) files.push({ path: p, status: 'A' });
  let diff = git(root, ['diff', '--unified=3', mergeBase, '--', '.', ':(exclude).wrkr', ':(exclude)wrkr-report']) ?? '';
  if (diff.length > maxDiff) diff = `${diff.slice(0, maxDiff)}\n… (diff cut at ${maxDiff} characters)`;
  const message = one(root, ['log', '--format=%s%n%n%b', `${mergeBase}..HEAD`]);
  return { base, mergeBase, head: one(root, ['rev-parse', 'HEAD']), files: files.filter((f) => !ownOutput(f.path)), diff, message };
}

const LOCKS = ['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lockb', 'bun.lock'];
// (git hands the same file out with other line endings when the checkout was made under other settings)
const words = (p) => (/\.lockb$/.test(p) ? readFileSync(p, 'latin1') : readFileSync(p, 'latin1').replace(/\r\n/g, '\n'));
const same = (a, b) => (existsSync(a) && existsSync(b) ? words(a) === words(b) : existsSync(a) === existsSync(b));
const isLink = (p) => { try { return lstatSync(p).isSymbolicLink(); } catch { return false; } };

/** The install command a lockfile calls for. */
export function installCommand(dir) {
  if (existsSync(join(dir, 'pnpm-lock.yaml'))) return 'pnpm install --frozen-lockfile';
  if (existsSync(join(dir, 'yarn.lock'))) return 'yarn install --frozen-lockfile';
  if (existsSync(join(dir, 'bun.lockb')) || existsSync(join(dir, 'bun.lock'))) return 'bun install';
  if (existsSync(join(dir, 'package-lock.json')) || existsSync(join(dir, 'npm-shrinkwrap.json'))) return 'npm ci';
  return existsSync(join(dir, 'package.json')) ? 'npm install' : null;
}

/** Is `p` inside `of`, outside its node_modules? Then it is the project's own code, a package of a workspace. */
const ownCode = (of, p) => { const r = relative(of, p); return r && !r.startsWith('..') && !isAbsolute(r) && !r.split(sep).includes('node_modules'); };
const folders = (d) => { try { return readdirSync(d); } catch { return []; } };
const packages = (nm) => folders(nm).flatMap((n) => (n.startsWith('@') && !isLink(join(nm, n)) ? folders(join(nm, n)).map((m) => join(n, m)) : [n]));
/** Every link in a node_modules folder, and in those of the packages in it. */
const linksIn = (nm) => (isLink(nm) ? [nm] : packages(nm).flatMap((n) => { const p = join(nm, n); return isLink(p) ? [p] : linksIn(join(p, 'node_modules')); }));

/**
 * Give the base head's dependencies, entry by entry: what tools keep for themselves in node_modules (a dev server's
 * cache) must not be shared by two copies that run at once. In a workspace, node_modules also leads to the project's own packages: those
 * must be the base's, or the base would run the change it is compared with.
 */
export function linkModules(root, dir) {
  const real = realpathSync(root), at = (git(root, ['ls-files', '--', 'package.json', '*/package.json']) ?? '').split('\n').filter(Boolean).map((p) => dirname(p)).filter((d) => existsSync(join(root, d, 'node_modules')) && existsSync(join(dir, d)));
  const link = (to, from) => { try { symlinkSync(to, from, lstatSync(realpathSync(to)).isDirectory() ? 'junction' : 'file'); } catch { /* a stale entry, or files cannot be linked here */ } };
  for (const d of new Set(['.', ...at])) {
    const from = join(root, d, 'node_modules'), to = join(dir, d, 'node_modules');
    if (!existsSync(from) || existsSync(to)) continue;
    const entries = folders(from).flatMap((n) => (n.startsWith('@') ? folders(join(from, n)).map((m) => join(n, m)) : /^\.(?!bin$|pnpm$|store$)/.test(n) ? [] : [n]));
    const target = new Map(entries.map((n) => { try { return [n, realpathSync(join(from, n))]; } catch { return [n, null]; } }));
    mkdirSync(to, { recursive: true });
    for (const [n, t] of target) {
      if (!t) continue;
      mkdirSync(dirname(join(to, n)), { recursive: true });
      const mine = ownCode(real, t) ? join(dir, relative(real, t)) : null;
      if (!mine) link(t, join(to, n)); else if (existsSync(mine)) link(mine, join(to, n));
    }
  }
}

/** Every link in the node_modules of `dir`: taken away one by one, so that nothing they lead to is touched. */
export function unlinkModules(dir) {
  const drop = (p) => { try { unlinkSync(p); } catch { rmSync(p, { force: true }); } };
  const look = (d, deep) => { for (const n of folders(d)) {
    const p = join(d, n);
    if (n === 'node_modules') {
      linksIn(p).forEach(drop);
    } else if (deep < 6 && n !== '.git' && !isLink(p) && (() => { try { return lstatSync(p).isDirectory(); } catch { return false; } })()) look(p, deep + 1);
  } };
  look(dir, 0);
}

/**
 * A worktree gets empty folders where the project has submodules. Each is filled from the copy the project already
 * has: the commit the base names when that copy knows it, else its files as they are, which is said.
 */
function fillSubmodules(root, dir, log) {
  const listed = spawnSync('git', ['ls-files', '-s', '-z'], { cwd: dir, encoding: 'utf8', windowsHide: true, maxBuffer: 1 << 28 }).stdout ?? '';
  for (const line of listed.split('\0')) {
    const m = /^160000 ([0-9a-f]+) \d\t([^]*)$/.exec(line);
    if (!m) continue;
    const [, sha, path] = m, from = join(root, path), to = join(dir, path);
    if (!existsSync(from) || !readdirSync(from).length) { log(`  base: the submodule ${path} is not there (git submodule update --init fetches it)`); continue; }
    const git = (cwd, ...a) => spawnSync('git', a, { cwd, encoding: 'utf8', windowsHide: true }).status === 0;
    if (existsSync(join(from, '.git')) && git(from, 'cat-file', '-e', `${sha}^{commit}`) && git(dir, 'clone', '-q', '--shared', '--no-checkout', from, to) && git(to, 'checkout', '-q', '--detach', sha)) { fillSubmodules(from, to, log); continue; }
    rmSync(to, { recursive: true, force: true });
    cpSync(from, to, { recursive: true, filter: (p) => !/[\\/](\.git|node_modules)$/.test(p) });
    log(`  base: the submodule ${path} is as it is now, not as the base had it`);
  }
}

/**
 * Check the base out in `dir` (a detached git worktree). Its dependencies: when the manifest and
 * lockfile are the same as head's, head's node_modules is linked (a junction on Windows), else they
 * are installed with the lockfile's tool (`install` runs a shell command). Returns { dir, linked, installed, remove }.
 */
export function checkoutBase(root, sha, dir, { install = null, log = () => {} } = {}) {
  mkdirSync(join(dir, '..'), { recursive: true });
  const r = spawnSync('git', ['worktree', 'add', '--detach', '--force', dir, sha], { cwd: root, encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) throw new Error(`could not check the base out: ${(r.stderr || r.stdout).trim().split('\n').pop()}`);
  fillSubmodules(root, dir, log);
  const out = { dir, linked: false, installed: null };
  const own = join(root, 'node_modules');
  if (existsSync(own) && existsSync(join(dir, 'package.json'))) {
    if (same(join(root, 'package.json'), join(dir, 'package.json')) && LOCKS.every((l) => same(join(root, l), join(dir, l)))) {
      linkModules(root, dir);
      out.linked = true;
      log('  base: same dependencies as head (linked)');
    } else if (install) {
      const cmd = installCommand(dir);
      if (cmd) { log(`  base: dependencies differ; ${cmd}`); out.installed = install(cmd, dir); }
      if (out.installed === null || out.installed > 0) { removeBase(root, dir); throw new Error(`could not install the dependencies the base asks for: \`${cmd}\` ${out.installed === null ? 'did not finish' : `ended with ${out.installed}`}. Run it in a checkout of the base to see why.`); }
    }
  }
  out.remove = () => removeBase(root, dir);
  return out;
}

/**
 * The project as it is now, what is not committed too, in a folder of its own (`dir`), with its dependencies linked: an
 * app that runs there writes nothing into the user's. Returns { dir, remove }.
 */
export function checkoutNow(root, dir, { log = () => {} } = {}) {
  mkdirSync(join(dir, '..'), { recursive: true });
  const r = spawnSync('git', ['worktree', 'add', '--detach', '--force', dir, 'HEAD'], { cwd: root, encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) throw new Error(`could not copy the project: ${(r.stderr || r.stdout).trim().split('\n').pop()}`);
  fillSubmodules(root, dir, log);
  const list = (...a) => (git(root, a) ?? '').split('\0').filter(Boolean);
  for (const p of new Set([...list('diff', '--name-only', '--no-renames', '-z', 'HEAD'), ...list('ls-files', '-o', '--exclude-standard', '-z')])) {
    const from = join(root, p), to = join(dir, p);
    if (isLink(from) || (existsSync(from) && !lstatSync(from).isFile())) continue;   // a submodule, or a link
    if (existsSync(from)) { mkdirSync(dirname(to), { recursive: true }); cpSync(from, to); } else rmSync(to, { force: true });
  }
  linkModules(root, dir);
  return { dir, remove: () => removeBase(root, dir) };
}

/**
 * Every link (a junction on Windows) that stands for dependencies in `dir`: a node_modules that is one itself, or the
 * packages in it; the root's and its packages' (two levels down).
 */
export function linkedModules(dir) {
  const out = [];
  const look = (d, depth) => {
    const nm = join(d, 'node_modules');
    out.push(...linksIn(nm));
    if (depth >= 2) return;
    let names = [];
    try { names = readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of names) if (e.isDirectory() && e.name !== 'node_modules' && e.name !== '.git') look(join(d, e.name), depth + 1);
  };
  look(dir, 0);
  return out;
}

/**
 * Remove a base worktree. Every linked node_modules in it is unlinked first: removing the worktree
 * would delete through a link into head's own dependencies (and, with npm workspaces, into the
 * sources its node_modules links to). If a link will not go, the worktree stays.
 */
/**
 * A server can refuse the file of a linked package, as it lies outside the folder it serves. The packages these
 * addresses name become files of the copy (hard links where the disk allows, so no room is taken); what they need
 * themselves stays linked. Returns their names.
 */
export function takeIn(dir, addresses) {
  const plain = (p) => p.replace(/\\/g, '/'), asked = addresses.map((a) => { try { return decodeURIComponent(a); } catch { return a; } }), out = [];
  const nm = join(dir, 'node_modules');
  for (const at of linksIn(nm)) {
    const n = plain(at).split('/node_modules/').pop();
    if (n.startsWith('.')) continue;
    let real; try { real = realpathSync(at); } catch { continue; }
    if (!asked.some((a) => a.includes(`${plain(real)}/`))) continue;
    unlinkSync(at);
    // (a published package holds files and folders only; its own node_modules is linked below)
    const copy = (from, to) => {
      mkdirSync(to, { recursive: true });
      for (const e of readdirSync(from, { withFileTypes: true })) {
        const [a, b] = [join(from, e.name), join(to, e.name)];
        if (e.isDirectory() && e.name !== 'node_modules') copy(a, b);
        else if (e.isFile()) try { linkSync(a, b); } catch { copyFileSync(a, b); }
      }
    };
    copy(real, at);
    // what it needs: its own, and (pnpm) what lies beside it and is not in the copy
    const own = join(at, 'node_modules'), beside = plain(real).endsWith(`/node_modules/${n}`) ? real.slice(0, -n.length - 1) : null;
    for (const from of [join(real, 'node_modules'), beside].filter(Boolean)) for (const m of packages(from)) {
      if (plain(m) === n || m.startsWith('.') || existsSync(join(own, m)) || (from === beside && existsSync(join(nm, m)))) continue;
      mkdirSync(dirname(join(own, m)), { recursive: true });
      try { symlinkSync(realpathSync(join(from, m)), join(own, m), 'junction'); } catch { /* leads nowhere */ }
    }
    out.push(n);
  }
  return out;
}

export function removeBase(root, dir) {
  unlinkModules(dir);
  for (const nm of linkedModules(dir)) { try { unlinkSync(nm); } catch { /* checked below */ } }
  if (linkedModules(dir).length) return false;
  // Any other link in it (packages of other languages, data.js) goes as well, before something deletes what it leads to.
  const look = (d) => names(d).every((e) => { const p = join(d, e.name); if (isLink(p)) { try { unlinkSync(p); } catch { return false; } return true; } return !e.isDirectory() || look(p); }), names = (d) => { try { return readdirSync(d, { withFileTypes: true }); } catch { return []; } };
  if (!look(dir)) return false;
  spawnSync('git', ['worktree', 'remove', '--force', dir], { cwd: root, encoding: 'utf8', windowsHide: true });
  if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  spawnSync('git', ['worktree', 'prune'], { cwd: root, encoding: 'utf8', windowsHide: true });
  return true;
}
