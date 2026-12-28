// Gradle: does the module in one folder take in the one in another? A build file is a program. What is understood of it is what
// Gradle's manual writes in a `dependencies` block ("Declaring dependencies"); a line of another form is not.
import { posix } from 'node:path';
import { above } from './settings.mjs';

/** The same text without comments, each line where it was. */
const bare = (t) => t.replace(/("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')|\/\*[^]*?\*\/|\/\/[^\n]*/g, (m, s) => s || m.replace(/[^\n]/g, ' '));
/** What stands inside the braces that open at `at`: [from, to]. */
function inside(t, at) { let deep = 0; for (let i = at; i < t.length; i++) { if (t[i] === '{') deep++; else if (t[i] === '}' && !--deep) return [at + 1, i]; } return [at + 1, t.length]; }
/** `projects.fooBar.baz` is the folder foo-bar/baz. */
const accessor = (dir) => dir.split('/').map((p) => p.replace(/[-_.](\w)/g, (_, c) => c.toUpperCase())).join('.');
/** What can stand in a build file and change what a dependency means, wherever it does. */
const TURNS = /\b(resolutionStrategy|dependencySubstitution|flatDir|includeBuild|projectDir)\b/;

export class Gradle {
  constructor(paths, text) {
    this.files = new Map(); this.kept = new Map();
    for (const p of paths) if (/\.gradle(\.kts)?$/.test(p)) { const d = posix.dirname(p) === '.' ? '' : posix.dirname(p); this.files.set(d, [...this.files.get(d) || [], { path: p, text: bare(text(p) || ''), settings: posix.basename(p).startsWith('settings') }]); }
  }
  /** The folder with the settings that a module belongs to: those of the nearest, or null. */
  top(dir) { for (const d of [dir, ...(dir ? above(dir) : [])]) if (this.files.get(d)?.some((f) => f.settings)) return d; return null; }
  /** What a module takes in: { to: [folder], stop }, `stop` for a line that is not understood. */
  takes(dir) {
    if (!this.kept.has(dir)) this.kept.set(dir, this.#takes(dir));
    return this.kept.get(dir);
  }
  #takes(dir) {
    const top = this.top(dir), out = { to: [], from: [], stop: null }, closed = (f, at, what) => { out.stop ||= { path: f.path, line: f.text.slice(0, at).split('\n').length, what }; };
    const place = (name) => posix.join(top || '.', name.replace(/^:/, '').replaceAll(':', '/')).replace(/^\.$/, '');
    for (const d of [dir, ...(dir ? above(dir) : [])]) { for (const f of this.files.get(d) || []) { const m = TURNS.exec(f.text); if (m) closed(f, m.index, `what ${m[1]} does is not worked out here`); } if (d === top) break; }
    for (const f of this.files.get(dir) || []) {
      if (f.settings) continue;
      const own = /\bbuildscript\s*\{/.exec(f.text), [a, b] = own ? inside(f.text, own.index + own[0].length - 1) : [0, 0];
      for (const m of f.text.matchAll(/\bdependencies\s*\{/g)) {
        if (m.index >= a && m.index < b) continue;
        const [from, to] = inside(f.text, m.index + m[0].length - 1);
        let deep = 0, at = from;
        for (const row of f.text.slice(from, to).split('\n')) {
          const line = row.trim(), was = deep;
          deep += (line.match(/[{(]/g) || []).length - (line.match(/[})]/g) || []).length;
          if (line && !was && !/^[})]+$/.test(line)) {
            const p = /^[\w"]+\s*\(?\s*(?:testFixtures\s*\(\s*)?project\s*\(\s*(?:path\s*[:=]\s*)?["'](:[\w:.-]*)["']/.exec(line), q = /^[\w"]+\s*\(?\s*(?:testFixtures\s*\(\s*)?projects((?:\.\w+)+)/.exec(line);
            const g = /^[\w"]+\s*\(?\s*(?:(?:platform|enforcedPlatform)\s*\(\s*)?["'][^"':]*:([^"':]+)(?::[^"']*)?["']/.exec(line) || /^[\w"]+\s*\(?\s*group\s*[:=].*\bname\s*[:=]\s*["']([^"']+)["']/.exec(line);
            if (p) out.to.push(place(p[1])); else if (q) out.to.push({ as: q[1].slice(1) }); else if (g) out.from.push({ name: g[1], path: f.path, line: f.text.slice(0, at).split('\n').length });
            else if (!/^[\w"]+\s*\(?\s*((platform|enforcedPlatform)\s*\(\s*)?(libs\.[\w.]+|(kotlin|gradleApi|localGroovy|gradleTestKit|gradleKotlinDsl)\s*\()/.test(line)) closed(f, at, 'this line is not understood');
          }
          at += row.length + 1;
        }
      }
    }
    return out;
  }
  /** Why the module in `from` may not be built with the one in `to`, or null. */
  doubt(from, to) {
    const top = this.top(from), own = this.files.get(from).find((f) => !f.settings).path, seen = new Set([from]), rel = top ? to.slice(top.length + 1) : to;
    if (top === null || this.top(to) !== top) return { path: own, line: 0, what: `it does not lead to ${to || 'the project'}` };
    const told = this.files.get(top).find((f) => f.settings), name = rel.replaceAll('/', ':');
    if (!new RegExp(`["']:?${name.replace(/[^\w]/g, '\\$&')}["']`).test(told.text)) return { path: told.path, line: 0, what: `it does not name :${name}` };
    for (const dir of seen) {
      const { to: l, from: others, stop } = this.takes(dir);
      if (stop) return stop;
      const same = others.find((x) => x.name === posix.basename(to));
      if (same) return { ...same, what: `it asks for a published ${same.name} too` };
      for (const x of l) { const at = typeof x === 'string' ? x : [...this.files.keys()].find((d) => (!top || d.startsWith(`${top}/`)) && accessor(top ? d.slice(top.length + 1) : d) === x.as); if (at === to) return null; if (at !== undefined && this.files.has(at)) seen.add(at); }
    }
    return { path: own, line: 0, what: `it does not lead to ${to}` };
  }
}
