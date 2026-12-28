// Python: which file an address like `shop.pay` means for the file that has it (reference, 5.5 "The Path Based Finder"). The
// first folder on the search path that has it is taken, and which folders are on it is only partly written down.
import { posix } from 'node:path';
import { under } from './settings.mjs';

/** In one folder a package is looked for before a file of the same name. */
export const inOrder = (at) => [`${at}/__init__.py`, `${at}.py`];
/** The folder in which the first part of an address stands. */
const rootOf = (path, address) => path.replace(/\.py$/, '').replace(/\/__init__$/, '').split('/').slice(0, -address.split('.').length).join('/') || '.';

/**
 * Of the files that go by an address, the one that the file `asker` takes in: { path, unsure, more }. `unsure`: why it may be
 * another; `more`: another folder has the address too. A folder around the asker is where the program runs, or its parts could
 * not take each other in.
 */
export function which(paths, address, asker, r) {
  // (the same for all files of a folder)
  const folder = posix.dirname(asker), key = `${folder} ${address}`;
  if (!r.meant.has(key)) r.meant.set(key, found(paths, address, folder, r));
  return r.meant.get(key);
}
function found(paths, address, asker, r) {
  const roots = new Map();
  for (const p of paths) { const root = rootOf(p, address); if (!roots.has(root) || p.endsWith('/__init__.py')) roots.set(root, p); }
  const around = [...roots].filter(([root]) => under(root, asker));
  if (around.length === 1) return { path: around[0][1], unsure: null, more: roots.size > 1 };
  if (roots.size === 1) { const [[root, path]] = roots; return { path, unsure: r.built.doubt(root, asker) || (r.built.has(root) ? null : `whether ${address} is the one in ${root === '.' ? 'the project' : root} or a library of that name is not written down`), more: false }; }
  // the likeliest: the one nearest to the file that asks
  const near = (p) => { const a = p.split('/'), b = asker.split('/'); let k = 0; while (k < a.length && a[k] === b[k]) k++; return k; };
  const path = [...roots.values()].reduce((a, b) => (near(b) > near(a) ? b : a));
  return { path, unsure: `${address} is there more than once: ${[...roots.values()].slice(0, 2).join(', ')}`, more: true };
}

/**
 * The tools that build a package and by their manuals take the folder `src` for the one it stands in when nothing else is said:
 * the module that is named as `build-backend`, the part of pyproject.toml that is its own, and what in there has nothing to do
 * with where the files are.
 */
const TOOLS = { setuptools: ['setuptools', 'dynamic package-data exclude-package-data'], hatchling: ['hatch', 'version envs metadata publish'], flit_core: ['flit', ''], pdm: ['pdm', 'version scripts dev-dependencies resolution source'], uv_build: ['uv', 'dev-dependencies sources index workspace'] };

/** The folders `src` that a package is built from: those beside a pyproject.toml. */
export class Built {
  /** `config`: [{ path, text }]; `paths`: every file that is known. */
  constructor(config, paths) {
    const all = new Set(paths);
    this.at = new Map(config.filter((c) => posix.basename(c.path) === 'pyproject.toml').map((c) => {
      const dir = posix.dirname(c.path), beside = ['setup.py', 'setup.cfg'].map((n) => posix.join(dir, n)).find((p) => all.has(p) || config.some((x) => x.path === p));
      return [posix.join(dir, 'src'), { home: dir, why: beside ? { path: beside, line: 0, what: 'where it says that the packages are is not worked out here' } : says(c) }];
    }));
  }
  has(root) { return this.at.has(root); }
  /** Why the folder may not be the one that is built, for a file that belongs to the same package; null when it is, or when nothing is known of it. */
  doubt(root, asker) { const b = this.at.get(root); return b && (under(b.home, asker) ? b.why : `${root} is built for another package`); }
}
/** The first line of a pyproject.toml that may say that the packages are elsewhere, or null. */
function says({ path, text }) {
  const rows = text.split('\n'), tool = /^\s*build-backend\s*=\s*["']([\w.]+)/m.exec(text)?.[1].split('.')[0] || 'setuptools', own = Object.hasOwn(TOOLS, tool) ? TOOLS[tool] : null;
  if (!own) return { path, line: rows.findIndex((l) => l.includes(tool)) + 1, what: `where ${tool} takes the packages from is not worked out here` };
  const [name, others] = own, fine = new Set(others.split(' ').filter(Boolean)), head = new RegExp(`^\\s*\\[+\\s*tool\\.${name}\\s*(?:\\.\\s*["']?([\\w-]+))?`);
  let inside = false;
  for (const [i, l] of rows.entries()) {
    const h = head.exec(l), at = { path, line: i + 1, what: 'what it says about where the packages are is not worked out here' };
    if (h) { if (h[1] && !fine.has(h[1])) return at; inside = !h[1]; } else if (/^\s*\[/.test(l)) inside = false; else if (inside) { const k = /^\s*["']?([\w-]+)["']?\s*[.=]/.exec(l); if (k && !fine.has(k[1])) return at; }
    // (the same written from above: `tool.setuptools.package-dir = ...`, `[tool]`)
    if (new RegExp(`^\\s*(tool\\.)?${name}\\s*[.=]`).test(l)) return at;
  }
  return null;
}

/** What says to a program, a tool or a shell where to look for addresses (library, "sys.path"; "Command line and environment"; pytest, "pythonpath"). */
const PATHS = ['sys.path', 'addsitedir', 'PYTHONPATH', 'pythonpath'];
/** A line of the project that writes where addresses are looked for, whatever kind of file it is in: { path, line, what }, or null. */
export function moved(files) {
  return files.keep('python paths', () => {
    for (const word of PATHS) for (const [path, text] of files.texts(files.having(word))) {
      const i = (text || '').split('\n').findIndex((l) => new RegExp(`(?<!\\w)${word.replace('.', '\\.')}(?!\\w)`).test(l));
      if (i >= 0) return { path, line: i + 1, what: `${word} says where files are looked for, and the address is in more than one folder` };
    }
    return null;
  });
}
