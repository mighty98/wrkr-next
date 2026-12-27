// JavaScript: which files are programs of their own. A class, a prototype and the global object belong to one running program: a
// file of another one changes nothing in it, whatever it does, and does not have to be read.
import { posix } from 'node:path';
import YAML from 'yaml';

/**
 * The files that yarn's settings name as yarn itself (`yarnPath`) and as what it takes in (`plugins`): yarn starts them, in a
 * process of its own (yarn's manual, "Settings"). Only where nothing else in the project writes the name of such a file: else
 * it is not known who loads it, and it counts like every other one.
 */
export const started = (files) => files.keep('started', () => {
  const by = files.paths.filter((p) => /(^|\/)\.yarnrc(\.yml)?$/.test(p)), out = new Map();
  files.fetch(by);
  for (const p of by) {
    const text = files.text(p) || '', at = (x) => typeof x === 'string' && out.set(posix.join(posix.dirname(p), x), p);
    if (!p.endsWith('.yml')) { at(/^\s*yarn-path\s+"?([^"\n]+?)"?\s*$/m.exec(text)?.[1]); continue; }
    let y = null;
    try { y = YAML.parse(text); } catch { continue; }
    at(y?.yarnPath);
    for (const g of [y?.plugins || []].flat()) at(g?.path || g);
  }
  // (its name without the ending: `require('./yarn')` means it too)
  for (const [p, own] of out) if (files.having(posix.parse(p).name).some((q) => q !== own && q !== p && !out.has(q))) out.delete(p);
  return new Set(out.keys());
});
