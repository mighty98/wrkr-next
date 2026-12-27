// Python: which file an address like `shop.pay` means for the file that has it (reference, 5.5 "The Path Based Finder"). The
// first folder on the search path that has it is taken, and which folders are on it is only partly written down.
import { posix } from 'node:path';

/** In one folder a package is looked for before a file of the same name. */
export const inOrder = (at) => [`${at}/__init__.py`, `${at}.py`];
/** The folder in which the first part of an address stands. */
const rootOf = (path, address) => path.replace(/\.py$/, '').replace(/\/__init__$/, '').split('/').slice(0, -address.split('.').length).join('/');
const above = (root, path) => !root || path.startsWith(`${root}/`);

/**
 * Of the files that go by an address, the one that the file `asker` takes in: { path, unsure }. `unsure`: why it may be another.
 * A folder around the asker is where the program runs, or its parts could not take each other in.
 */
export function which(paths, address, asker, r) {
  const roots = new Map();
  for (const p of paths) { const root = rootOf(p, address); if (!roots.has(root) || p.endsWith('/__init__.py')) roots.set(root, p); }
  const around = [...roots].filter(([root]) => above(root, asker));
  if (around.length === 1) return { path: around[0][1], unsure: null };
  if (roots.size === 1) { const [[root, path]] = roots; return { path, unsure: installed(root, asker, r) ? null : `whether ${address} is the one in ${root} or a library of that name is not written down` }; }
  // the likeliest: the one nearest to the file that asks
  const near = (p) => { const a = p.split('/'), b = asker.split('/'); let k = 0; while (k < a.length && a[k] === b[k]) k++; return k; };
  const path = [...roots.values()].reduce((a, b) => (near(b) > near(a) ? b : a));
  return { path, unsure: `${address} is there more than once: ${[...roots.values()].slice(0, 2).join(', ')}` };
}
/** Is this the folder `src` beside the settings of a package that the asker is a part of? From there the package is built (setuptools, "Automatic discovery"). */
const installed = (root, asker, r) => { const home = posix.dirname(root); return posix.basename(root) === 'src' && above(home === '.' ? '' : home, asker) && (r.settings.has(home) || !!r.dotted.get('setup')?.includes(home === '.' ? 'setup.py' : `${home}/setup.py`)); };
