// Go: which folder an import means for the file that has it (modules reference, "Resolving a package to a module"). A module can
// be in the project and in the build come from elsewhere all the same: in the version that go.mod asks for, or as a copy.
import { posix } from 'node:path';

const folder = (p) => (p.includes('#') ? p.slice(0, p.indexOf('#')) : p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
const under = (at, dir) => !dir || at === dir || at.startsWith(`${dir}/`);
const join = (dir, to) => posix.join(dir || '.', to).replace(/^\.$|\/$/g, '');
const begins = (from, name) => from === name || from.startsWith(`${name}/`);

/** The lines of go.mod and go.work, those of a block with the word before it: `use ( ./a )` is [use, ./a]. */
function lines(text) {
  const out = [];
  let block = null;
  for (const row of text.split('\n')) {
    const l = row.replace(/\/\/.*/, '').trim().split(/\s+/).filter(Boolean).map((w) => w.replace(/^["`](.*)["`]$/, '$1'));
    if (!l.length) continue;
    if (block && l[0] === ')') block = null; else if (l[1] === '(') block = l[0]; else out.push(block ? [block, ...l] : l);
  }
  return out;
}
/** What a go.mod and a go.work can say, by the language's own manual (modules reference); all but these is not understood. */
const SAYS = { 'go.mod': new Set(['module', 'go', 'toolchain', 'godebug', 'require', 'exclude', 'replace', 'retract', 'tool', 'ignore']), 'go.work': new Set(['go', 'toolchain', 'godebug', 'use', 'replace']) };
/** `replace a [v1] => b [v2]` */
const replaces = (l, dir) => l.filter((x) => x[0] === 'replace' && x.includes('=>')).map((x) => { const i = x.indexOf('=>'), to = x[i + 1] || ''; return { name: x[1], only: i > 2, at: /^\.\.?(\/|$)/.test(to) ? join(dir, to) : null, to }; });

/** The first line of such a file that is not understood, or null. */
function odd({ path, text }, what) {
  const l = lines(text).find((x) => !SAYS[what].has(x[0]));
  return l ? { path, line: text.split('\n').findIndex((row) => row.trim().startsWith(l[0])) + 1, what: `what ${l[0]} does is not worked out here` } : null;
}

export class GoModules {
  constructor(config) {
    this.near = new Map();
    const read = (what) => config.filter((c) => posix.basename(c.path) === what).map((c) => ({ dir: folder(c.path), l: lines(c.text), odd: odd(c, what) }));
    this.modules = read('go.mod').map(({ dir, l, odd: o }) => ({ dir, odd: o, name: l.find((x) => x[0] === 'module')?.[1], needs: l.filter((x) => x[0] === 'require').map((x) => x[1]), replaces: replaces(l, dir) })).filter((m) => m.name).sort((a, b) => b.name.length - a.name.length);
    this.spaces = read('go.work').map(({ dir, l, odd: o }) => ({ dir, odd: o, uses: l.filter((x) => x[0] === 'use').map((x) => join(dir, x[1])), replaces: replaces(l, dir) }));
  }
  /** The module that a folder is a part of: the nearest above it. */
  around(at) { if (!this.near.has(at)) this.near.set(at, this.modules.filter((m) => under(at, m.dir)).sort((a, b) => b.dir.length - a.dir.length)[0] || null); return this.near.get(at); }
  /**
   * The folders that `from` can mean in the file `path`, the likeliest first: [{ at, unsure }]; none when no module of the
   * project has it. `unsure`: why that folder may not be what is built. `has`: is there Go code in a folder?
   */
  of(from, path, has) {
    const own = this.around(folder(path)), out = [];
    const put = (at, unsure = null) => { if (!out.some((x) => x.at === at)) out.push({ at, unsure }); };
    if (own) {
      const space = this.spaces.filter((s) => under(own.dir, s.dir) && s.uses.includes(own.dir)).sort((a, b) => b.dir.length - a.dir.length)[0];
      const main = space ? this.modules.filter((m) => space.uses.includes(m.dir)) : [own], swaps = [...space?.replaces || [], ...main.flatMap((m) => m.replaces)];
      const ways = [...main.map((m) => ({ name: m.name, at: m.dir, main: true })), ...swaps.map((s) => ({ ...s, main: false }))].filter((w) => begins(from, w.name)).sort((a, b) => b.name.length - a.name.length);
      // (one that is asked for by a longer name can have the package too, in a version from elsewhere)
      const asked = main.flatMap((m) => m.needs).filter((n) => begins(from, n) && !main.some((m) => m.name === n)).sort((a, b) => b.length - a.length)[0] || '';
      for (const w of ways) {
        const rest = from.slice(w.name.length + 1) || '.';
        if (w.at === null) { for (const m of this.modules) if (m.name === w.to) put(join(m.dir, rest), `${w.name} is taken from a version of ${w.to}`); break; }
        const at = join(w.at, rest);
        // (a folder with a go.mod of its own is no part of the module around it)
        if (!has(at) || (this.around(at) && this.around(at).dir !== w.at && under(this.around(at).dir, w.at))) continue;
        const kept = !w.main && [own.dir, space?.dir].filter((d) => d !== undefined).map((d) => join(d, `vendor/${from}`)).find(has);
        put(at, own.odd || space?.odd ? own.odd || space.odd : kept ? `${kept} is a copy of it, and is what is built` : w.only ? `${w.name} is replaced for one version only` : asked.length > w.name.length ? `${asked} is taken from outside` : null);
      }
    }
    for (const m of this.modules) if (begins(from, m.name)) put(join(m.dir, from.slice(m.name.length + 1) || '.'), `go.mod asks for a version of ${m.name}, and nothing says that the one in ${m.dir || 'this project'} is taken`);
    return out;
  }
}
