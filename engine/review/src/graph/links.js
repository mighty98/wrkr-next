// Who uses what in this repository, from the code graph (engine/graph): each link is
// followed through imports, types and values, never matched by name.
// Files in a language the graph has no reader for are not covered: `covers` says so.
import { languageOf } from '../../../graph/index.mjs';

export const bare = (name) => name.split(/[.#]|::/).pop();
const PLACES = new Set(['line', 'start', 'end', 'l']);   // where something stands says nothing about what it is
const idOf = (d) => `${d.path}#${d.name}#${d.start}`;

export class Links {
  /** @param change engine/graph/change.mjs; @param side 'base' or 'head' */
  static async of(change, side) { return new Links(await change.graph(side), await change.links(side)); }

  /** The same before anybody has looked at the whole project (engine/graph/early.mjs). */
  static early(early, side) { return new Links(early.graph(side), early.links(side)); }

  constructor(graph, links) { this.graph = graph; this.links = links; this.known = new Map(); this.answers = new Map(); this.files = new Map(); }

  /** Functions, classes, types and constants of a file. */
  defs(path) { const l = this.graph.defsIn(path); for (const d of l) this.known.set(idOf(d), d); return l; }
  own(d) { this.defs(d.path); return this.known.get(idOf(d)); }

  /** Everything that refers to a definition, asked once. */
  into(def) {
    const id = idOf(def);
    if (!this.answers.has(id)) { const own = this.own(def); this.answers.set(id, own ? this.links.users(own) : { refs: [], uses: [], unseen: [] }); }
    return this.answers.get(id);
  }

  /** Does the graph read this file's language? */
  static reads(file) { return !!file && !!languageOf(file); }
  covers(file) { return Links.reads(file); }

  /** The definition a parsed symbol { name, start, end } of a file is. */
  find(file, s) {
    const near = this.defs(file).filter((d) => bare(d.name) === s.name && d.start <= s.end && d.end >= s.start);
    return near.sort((a, b) => Math.abs(a.start - s.start) - Math.abs(b.start - s.start))[0] || null;
  }

  /** What others see of a definition: its parameters and what it gives, or what it is made from. The same text for the same shape. */
  shape(d) {
    const x = this.graph.facts.get(d), parts = d.kind === 'function' ? [x.params, x.ret] : d.kind === 'type' ? [x.bases, x.tps] : [], seen = new Set();
    return JSON.stringify(parts, (k, v) => { if (PLACES.has(k)) return undefined; if (v && typeof v === 'object') { if (v.q !== undefined || seen.has(v)) return null; seen.add(v); } return v; });
  }

  /** 'type' for a class, an interface or a type; 'function' for the rest. */
  kind(d) { return this.own(d)?.kind || 'function'; }

  /**
   * The places that use a definition, one per caller: code before tests, named directly before
   * reached through a subclass, a guess from the name (Ruby writes no types) last. A class is used where it is named, or where one of its methods is.
   */
  users(def) { return this.using(def, (r) => `${r.from.path}#${r.from.name || r.line}`); }
  /** Every line that uses it, also several in one function. */
  places(def) { return this.using(def, (r) => `${r.from.path}:${r.line}`); }
  using(def, keyOf) {
    const seen = new Set(), out = [], { refs, uses } = this.into(def);
    for (const r of [...refs, ...uses]) {
      if (r.from.path === def.path && r.from.start && r.from.start >= def.start && r.from.end <= def.end) continue;
      const k = keyOf(r);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push({ file: r.from.path, line: r.line, caller: r.from.name ? bare(r.from.name) : null, start: r.from.start || null, end: r.from.end || null, def: r.from.name ? r.from : null, via: r.via || null, test: this.graph.isTest(r.from.path) });
    }
    const sure = (u) => ({ override: 1, likely: 2 }[u.via] || 0);
    return out.sort((a, b) => a.test - b.test || sure(a) - sure(b));
  }

  /** Every reference written in a file, by line; `via: 'override'` for a version in a subclass or behind an interface. */
  written(file) {
    if (!this.files.has(file)) { const { refs, uses } = this.links.inFile(file); this.files.set(file, [...refs, ...uses].sort((a, b) => a.line - b.line)); }
    return this.files.get(file);
  }

  /** What these lines of a file use: definitions, in the order first used. */
  used(file, lines) {
    const want = lines instanceof Set ? lines : null, out = new Map();
    for (const r of this.written(file)) {
      if (r.via || (want ? !want.has(r.line) : r.line < lines[0] || r.line > lines[1])) continue;
      if (!out.has(idOf(r.to))) out.set(idOf(r.to), r.to);
    }
    return [...out.values()];
  }

  /** What is certainly wrong in a file on these lines: calls that cannot fit, methods that do not exist or are written twice. */
  proofs(file, lines) { return this.graph.proofs(file, lines); }

  /** The files that import one of these. */
  takers(paths) { return this.links.takers(paths); }

  /** Calls to a method of this name on something the graph could not see through. */
  unknown(def) { return this.into(def).unseen; }
}
