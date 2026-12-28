// Java: which module of a Maven project is built with which other one (Maven, "Introduction to the Dependency Mechanism", "POM
// Reference"). A dependency on a module of the project means that module when it asks for the version that stands there; for
// another version Maven takes a package that was built before.
import { posix } from 'node:path';

/** The entries of an XML text, one inside the other: { name, line, kids, text }. Null when they do not fit together. */
function entries(text) {
  const top = { name: '', line: 1, kids: [], text: '' }, open = [top];
  let line = 1;
  for (const [all, , close, name, own] of text.matchAll(/(<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<[?!][^>]*>)|<(\/?)([\w:.-]+)(?:\s[^>]*?)?(\/?)>|[^<]+/g)) {
    const at = open.at(-1);
    if (close) { if (at.name !== name || open.length === 1) return null; open.pop(); }
    else if (name) { const x = { name, line, kids: [], text: '' }; at.kids.push(x); if (!own) open.push(x); }
    else if (all[0] !== '<') at.text += all;
    line += all.split('\n').length - 1;
  }
  return open.length === 1 ? top : null;
}
const at = (x, ...names) => names.reduce((o, n) => o?.kids.find((k) => k.name === n), x), said = (x, name) => at(x, name)?.text.trim() || null;

export class Maven {
  /** `poms`: the paths of the build files; `text`: what stands in one. */
  constructor(poms, text) { this.text = text; this.read = new Map(); this.all = poms; this.led = new Map(); }
  /** What a build file says of its module: { path, id, version, parent, deps, managed }. Null when it cannot be read. */
  pom(path) {
    if (!this.read.has(path)) {
      this.read.set(path, null);
      const x = at(entries(this.text(path) || '') || { kids: [] }, 'project');
      if (x) {
        const up = at(x, 'parent'), where = up && posix.join(posix.dirname(path), said(up, 'relativePath') ?? '../pom.xml'), above = up && [where, posix.join(where, 'pom.xml')].map((p) => (this.all.includes(p) ? this.pom(p) : null)).find((p) => p?.name === said(up, 'artifactId'));
        const o = { path, name: said(x, 'artifactId'), parent: above || null, values: new Map((at(x, 'properties')?.kids || []).map((k) => [k.name, k.text.trim()])) }, profiles = (at(x, 'profiles')?.kids || []).filter((k) => k.name === 'profile');
        // (a profile can be on or off, and what is given to Maven itself comes before all: such a value is not known)
        for (const k of [...profiles.flatMap((p) => at(p, 'properties')?.kids || []).map((k) => k.name), ...this.told(path)]) o.values.set(k, null);
        o.values.set('project.parent.version', said(up || { kids: [] }, 'version'));
        o.values.set('project.version', said(x, 'version') || said(up || { kids: [] }, 'version')); o.values.set('project.groupId', said(x, 'groupId') || said(up || { kids: [] }, 'groupId'));
        o.version = this.value(o, '${project.version}'); o.id = `${this.value(o, '${project.groupId}')}:${o.name}`;
        const list = (l) => (l?.kids || []).filter((k) => k.name === 'dependency').map((k) => ({ id: `${this.value(o, said(k, 'groupId'))}:${this.value(o, said(k, 'artifactId'))}`, version: said(k, 'version'), line: k.line, of: o }));
        o.deps = list(at(x, 'dependencies')); o.managed = list(at(x, 'dependencyManagement', 'dependencies'));
        o.maybe = profiles.flatMap((p) => [...list(at(p, 'dependencies')), ...list(at(p, 'dependencyManagement', 'dependencies'))]);
        this.read.set(path, o);
      }
    }
    return this.read.get(path);
  }
  /** The names that `.mvn/maven.config` gives a value, in the folder of a build file or one above it. */
  told(path) { const out = []; for (let d = posix.dirname(path); ; d = posix.dirname(d)) { out.push(...[...(this.text(posix.join(d, '.mvn/maven.config')) || '').matchAll(/(?:^|\s)-D\s*([^\s=]+)/g)].map((m) => m[1])); if (d === '.' || d === '/') return out; } }
  /** A text of a build file with what its `${...}` stand for; null where that is not known. What a parent says holds below it. */
  value(o, text) {
    let known = true;
    const out = text?.replace(/\$\{([^}]*)\}/g, (_, name) => { for (let p = o; p; p = p.parent) if (p.values.has(name) && p.values.get(name) === null && !name.startsWith('project.')) break; else if (p.values.get(name)) return p.values.get(name).includes(`\${${name}}`) ? '' : this.value(o, p.values.get(name)) ?? ((known = false), ''); known = false; return ''; });
    return known && out ? out : null;
  }
  /** The version a dependency asks for: its own, or the one that the file or a parent of it says for all. */
  asks(o, d) { if (d.version) return this.value(o, d.version); for (let p = o; p; p = p.parent) { const m = p.managed.find((x) => x.id === d.id); if (m) return this.value(o, m.version); } return null; }
  /** Is the module of `a` certainly built with the module of `b` as it stands in the project? True, or where another one can be meant ({ path, line, what }), or null when no file says so. */
  leads(a, b) { const key = `${a} ${b}`; if (!this.led.has(key)) this.led.set(key, this.way(a, b)); return this.led.get(key); }
  way(a, b) {
    this.by ||= new Map(this.all.map((p) => this.pom(p)).filter(Boolean).map((p) => [p.id, p]));
    const to = this.pom(b), first = this.pom(a);
    if (!to || !first) return null;
    const seen = new Set([first]);
    let found = null;
    const other = (o) => { for (let p = o; p; p = p.parent) { const d = p.maybe.find((x) => x.id === to.id && x.version && this.value(o, x.version) !== to.version); if (d) return d; } return null; };
    for (const o of seen) { const m = other(o); if (m) return { path: m.of.path, line: m.line, what: `a profile can ask for another version of ${m.id}` }; for (const d of [...function* () { for (let p = o; p; p = p.parent) yield* p.deps; }()]) {
      const x = this.by.get(d.id);
      if (!x) continue;
      const same = this.asks(o, d) === x.version && x.version !== null;
      if (x === to && !same) return { path: d.of.path, line: d.line, what: `it does not say that ${d.id} is the one of this project` };
      if (x === to) found = true; else if (same) seen.add(x);
    } }
    return found;
  }
}
