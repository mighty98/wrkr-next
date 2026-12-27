// Maven: does the module in one folder take in the one in another, in the version that stands there (Maven's manual, "Introduction
// to the POM" and "... to the Dependency Mechanism")?
import { posix } from 'node:path';

/** What a dependency can say, and what is understood of it. */
const SAYS = new Set(['groupId', 'artifactId', 'version', 'scope', 'type', 'optional', 'exclusions']);

/** A pom as a tree: { name, kids, text, line }. */
export function xml(text) {
  const top = { name: '', kids: [], text: '', line: 0 };
  let here = top, line = 1;
  const up = new Map();
  for (const m of text.matchAll(/<!--[^]*?-->|<\?[^]*?\?>|<!\[CDATA\[([^]*?)\]\]>|<![^>]*>|<(\/?)([\w:.-]+)(?:"[^"]*"|'[^']*'|[^>"'])*?(\/?)>|[^<]+/g)) {
    const [all, data, end, name, alone] = m;
    if (name && end) here = up.get(here) || top;
    else if (name) { const n = { name, kids: [], text: '', line }; up.set(n, here); here.kids.push(n); if (!alone) here = n; } else if (data !== undefined || all[0] !== '<') here.text += data ?? all;
    line += all.split('\n').length - 1;
  }
  return top;
}
const kid = (n, name) => n?.kids.find((k) => k.name === name) || null, word = (n, name) => kid(n, name)?.text.trim() || null;
const every = (n, name) => (n ? [...(n.name === name ? [n] : []), ...n.kids.flatMap((k) => every(k, name))] : []);

export class Maven {
  constructor(paths, text) {
    this.poms = new Map();
    for (const path of paths) if (posix.basename(path) === 'pom.xml') { const dir = posix.dirname(path) === '.' ? '' : posix.dirname(path); this.poms.set(dir, { path, dir, root: kid(xml(text(path) || ''), 'project') }); }
  }
  /** The pom that this one takes over from, when it is one of the project. */
  parent(pom) {
    const p = kid(pom.root, 'parent');
    if (!p) return null;
    const said = kid(p, 'relativePath'), at = said ? said.text.trim() : '../pom.xml', dir = at && posix.join(pom.dir || '.', at.endsWith('.xml') ? posix.dirname(at) : at), near = at && this.poms.get(dir === '.' ? '' : dir.replace(/\/$/, ''));
    const fits = (x) => x && x !== pom && word(x.root, 'artifactId') === word(p, 'artifactId');
    return fits(near) ? near : [...this.poms.values()].find((x) => fits(x) && this.value(x, 'groupId') === word(p, 'groupId')) || null;
  }
  /** The poms whose words hold for this one: itself, what it takes over from, and so on. */
  chain(pom) { const out = []; for (let x = pom; x && !out.includes(x); x = this.parent(x)) out.push(x); return out; }
  /** `groupId`, `artifactId` or `version` of a pom: its own, or else that of its parent. */
  value(pom, name) { return this.fill(pom, word(pom.root, name) || word(kid(pom.root, 'parent'), name)); }
  /** A text with its `${...}` worked out; null where one is not known. */
  fill(pom, text, busy = []) {
    let lost = text === null;
    const out = (text || '').replace(/\$\{([^}]*)\}/g, (_, name) => {
      const own = /^(?:project|pom)\.(?:(parent)\.)?(groupId|artifactId|version)$/.exec(name);
      const v = busy.includes(name) ? null : own ? (own[1] ? word(kid(pom.root, 'parent'), own[2]) : word(pom.root, own[2]) || word(kid(pom.root, 'parent'), own[2])) : this.chain(pom).map((x) => word(kid(x.root, 'properties'), name)).find((x) => x !== null) ?? null, full = v === null ? null : this.fill(pom, v, [...busy, name]);
      if (full === null) lost = true;
      return full;
    });
    return lost ? null : out;
  }
  /** The version that is written down for a dependency that names none, or null. */
  managed(pom, id, seen = new Set()) {
    if (seen.has(pom)) return null;
    seen.add(pom);
    const lists = this.chain(pom).map((x) => [x, kid(kid(kid(x.root, 'dependencyManagement'), 'dependencies'), '') || kid(kid(x.root, 'dependencyManagement'), 'dependencies')]);
    for (const [x, l] of lists) for (const d of l?.kids || []) if (this.id(pom, d) === id && word(d, 'version')) return this.fill(pom, word(d, 'version')) ?? this.fill(x, word(d, 'version'));
    for (const [, l] of lists) for (const d of l?.kids || []) if (word(d, 'scope') === 'import') { const other = [...this.poms.values()].find((x) => this.idOf(x) === this.id(pom, d)), v = other && this.managed(other, id, seen); if (v) return v; }
    return null;
  }
  idOf(pom) { return `${this.value(pom, 'groupId')}:${this.value(pom, 'artifactId')}`; }
  id(pom, d) { return `${this.fill(pom, word(d, 'groupId'))}:${this.fill(pom, word(d, 'artifactId'))}`; }

  /** Why the module in `from` may not be built with the one in `to`, or null. The nearest one that is asked for is the one that is taken. */
  doubt(from, to) {
    const goal = this.poms.get(to), first = this.poms.get(from);
    if (!goal) return { path: first.path, line: 0, what: `${to || 'the project'} is built in another way` };
    const want = this.idOf(goal), version = this.value(goal, 'version'), seen = new Set([first]);
    for (let level = [first]; level.length;) {
      const next = [];
      for (const pom of level) {
        const own = this.chain(pom), lists = own.flatMap((x) => (kid(x.root, 'dependencies')?.kids || []).map((d) => ({ d, x })));
        // (what only holds in a profile may hold or not)
        for (const x of own) for (const p of every(kid(x.root, 'profiles'), 'dependency')) if (this.id(pom, p) === want) return { path: x.path, line: p.line, what: `it asks for ${want} in a profile` };
        for (const { d, x } of lists) {
          const id = this.id(pom, d);
          if (id === want) {
            const odd = d.kids.find((k) => !SAYS.has(k.name)), asked = word(d, 'version') ? this.fill(pom, word(d, 'version')) : this.managed(pom, id);
            if (odd) return { path: x.path, line: odd.line, what: `what ${odd.name} does is not worked out here` };
            return version && asked === version ? null : { path: x.path, line: d.line, what: `it asks for ${want} ${asked || 'in a version that is not known'}, and the one in ${to || 'the project'} is ${version || 'not known'}` };
          }
          const other = [...this.poms.values()].find((y) => !seen.has(y) && this.idOf(y) === id);
          if (other && !every(d, 'exclusion').some((e) => ['*', want.split(':')[1]].includes(word(e, 'artifactId')))) { seen.add(other); next.push(other); }
        }
      }
      level = next;
    }
    return { path: first.path, line: 0, what: `it does not lead to ${want}` };
  }
}
