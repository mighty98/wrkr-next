// Names a project gives its own folders for imports: `import { score } from '$lib/game'`. The settings of TypeScript are read
// with the project (ecma.mjs); here is what the tools say that bundle it: the names in their settings, which are code, and
// those they give by themselves.
import { posix } from 'node:path';
import { place } from './roots.mjs';
import { Trace } from './ports/trace.mjs';

/** Where the settings of a tool have the names, by the file they stand in. */
const SETTINGS = {
  'vite.config': [['resolve', 'alias']], 'vitest.config': [['resolve', 'alias']], 'astro.config': [['vite', 'resolve', 'alias']], 'electron.vite.config': [['renderer', 'resolve', 'alias']],
  'svelte.config': [['kit', 'alias']], 'webpack.config': [['resolve', 'alias']], 'vue.config': [['configureWebpack', 'resolve', 'alias']], 'rsbuild.config': [['source', 'alias'], ['resolve', 'alias']], 'nuxt.config': [['alias']],
};
const ENDINGS = ['ts', 'mts', 'js', 'mjs', 'cjs'];
/** The names a tool gives without being told, as its manual has them: by the package that is it. */
const GIVEN = { '@sveltejs/kit': { $lib: 'src/lib' }, '@vue/cli-service': { '@': 'src' }, nuxt: { '~': '.', '@': '.', '~~': '.', '@@': '.' } };

const inside = (dir, path) => dir === '.' || path.startsWith(`${dir}/`);

export class Aliases {
  constructor(r) { this.r = r; this.kept = new Map(); this.busy = false; }

  /** The file an import names by one of these, or null. @param file (path) => the file there, with any ending */
  of(from, s, file) {
    if (this.busy) { this.r.cuts++; return null; }
    for (const { dir, needs } of (this.r.homes || []).filter((h) => inside(h.dir, from)).sort((a, b) => b.dir.length - a.dir.length)) {
      for (const { name, to } of this.at(dir, needs)) {
        if (s !== name && !s.startsWith(`${name}/`)) continue;
        const hit = file(posix.join(to, s.slice(name.length)));
        if (hit || this.r.lack) return hit;
      }
    }
    return null;
  }
  at(dir, needs) {
    if (!this.kept.has(dir)) {
      this.busy = true;   // reading the settings asks where their own imports lead
      try {
        const written = this.written(dir);
        if (!written) return [];   // the settings are not open yet
        this.kept.set(dir, [...written, ...Object.entries(GIVEN).filter(([p]) => needs.has(p)).flatMap(([, l]) => Object.entries(l).map(([name, to]) => ({ name, to: posix.join(dir, to) })))].sort((a, b) => b.name.length - a.name.length));
      } finally { this.busy = false; }
    }
    return this.kept.get(dir);
  }
  written(dir) {
    const { r } = this, trace = new Trace(r), out = [];
    let lack = null;
    for (const [base, ways] of Object.entries(SETTINGS)) for (const end of ENDINGS) {
      const path = posix.join(dir, `${base}.${end}`), m = r.known?.has(path) || r.mods.has(path) ? r.file(path) : null;
      if (!m) { if (r.known?.has(path)) lack = path; continue; }
      const settings = this.settings(trace, trace.ends({ k: 'name', n: m.exports.get('default') ?? 'default' }, trace.home(m)));
      for (const way of ways) for (const x of way.reduce((l, n) => l.flatMap((y) => trace.member(y, n)), settings)) if (x.k === 'written') {
        const put = (name, e) => { const p = typeof name === 'string' && e && (typeof e.v === 'string' && e.v[0] === '/' ? { rest: `.${e.v}` } : place(trace, e, x.frame)); if (p) out.push({ name: name.replace(/\/\*$|\$$/, ''), to: (p.whole ?? posix.join(dir, p.rest)).replace(/\/\*?$/, '') }); };
        for (const [name, e] of x.e.p || []) put(name, e);
        // `[{ find: '@', replacement: '/src' }]`
        for (const y of x.e.k === 'seq' || x.e.k === 'tup' ? x.e.e : []) if (y?.k === 'obj') put(y.p.find(([k]) => k === 'find')?.[1]?.v, y.p.find(([k]) => k === 'replacement')?.[1]);
      }
    }
    if (lack) r.lack = lack;
    return lack ? null : out;
  }
  /** The settings themselves: `defineConfig({ ... })` hands them on, and a function there gives them. */
  settings(trace, ends) {
    return ends.flatMap((x) => {
      const call = x.k === 'outside' ? x.path.find((p) => p.call) : null;
      if (call) return this.settings(trace, trace.ends((call.call.a || call.call.args || [])[0], call.frame));
      return x.k === 'function' ? (x.f.returns || []).flatMap((e) => trace.ends(e, trace.home(x.f))) : [x];
    });
  }
}
