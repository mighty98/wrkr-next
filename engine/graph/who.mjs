// Who uses what in a whole project, kept from one look at it: every reference of every file, in a few numbers each.
//
// What a file refers to depends on other files (where an import leads, what a parameter can be), so it is asked with the
// whole project open, once. Of a later version only the files that changed, and those that use what changed on its
// outside, are asked again (change.mjs); for all others the answer still stands.
import { BY_PATH, languageOf } from './load.mjs';
import { givenOut } from './roots.mjs';
import { takesFrom } from './scope.mjs';

const CALL = 1, OVERRIDE = 2, LIKELY = 4, USE = 8;
const LOT = 400;   // files asked before what was worked out on the way is let go

/** A definition by its place among those of the same name in its file: that stays when lines move. */
export const nameOf = (path, q, nth = 0) => `${path}\t${q}\t${nth}`;

/** The names of a resolver's definitions: a function that gives each its own, null for one without a name. */
export function namesIn(r) {
  const of = new Map(), done = new Set();
  return (x) => {
    const { mod } = r.owners.get(x);
    if (!done.has(mod)) {
      done.add(mod);
      const seen = new Map();
      for (const y of inFile(r, mod)) { const n = seen.get(y.q) || 0; seen.set(y.q, n + 1); of.set(y, nameOf(mod.path, y.q, n)); }
    }
    return of.get(x) || null;
  };
}

/** Functions, classes, types and constants of a file, in the order they are written: by the file each stands in, not by what it belongs to. */
export function inFile(r, mod) {
  // (a function comes before the constant that holds it, one that stands around another before that)
  return (r.owners.of.get(mod) || []).filter((x) => x.name && x !== mod).sort((x, y) => x.start - y.start);
}

/** The definitions of a file that have a name of their own, each with its kind: 'function', 'type' or 'value'. */
export function kindsIn(r, mod) {
  return inFile(r, mod).map((x) => [x, r.owners.get(x).kind]).filter(([x, kind]) => kind !== 'fn' || !(x.is?.implied || (x.is?.lambda && !x.named)))
    .map(([x, kind]) => [x, kind === 'class' ? 'type' : kind === 'name' ? x.kind : 'function']);
}

/** What is asked of files, as it is kept. */
export class Who {
  constructor(kept = null) {
    this.names = kept?.names || []; this.at = new Map(this.names.map((n, i) => [n, i]));
    this.files = kept?.files || new Map();    // path -> { from: [q, start, end, ...], refs: [from, to, line, how, ...], unseen: [from, name, line, ...], takes: files it imports }
    this.below = kept?.below || new Map();    // a class or type -> files with a class below it, or an object written for it
    this.declared = kept?.declared || [];      // [name, file]: `declare module 'name'` stands in that file
    this.defs = kept?.defs || new Map();       // the same files -> [{ name, start, end, kind, title }]
    this.titles = kept?.titles || new Set();  // names of constants and type aliases: whether a name can be one is asked before its file is here
    this.functions = kept?.functions || new Set();   // names of functions: a call of one on something not seen through is noted, of another name not
    this.givenOut = kept?.givenOut || [];      // folders that are the root of an address: see roots.mjs
    this.fromRoot = kept?.fromRoot || new Set(); // files that import something by such an address
    this.folders = kept?.folders || new Map(); // a folder of Go files -> the name of the package in it
    this.places = kept?.places || new Map();  // a name, or `.name` of a member -> files that define it, in languages whose files are found by name
  }
  number(n) { if (!this.at.has(n)) { this.at.set(n, this.names.length); this.names.push(n); } return this.at.get(n); }
  data() { return { names: this.names, files: this.files, below: this.below, declared: this.declared, places: this.places, titles: this.titles, functions: this.functions, folders: this.folders, defs: this.defs, givenOut: this.givenOut, fromRoot: this.fromRoot }; }

  /** Lets go of what was kept of these files. */
  without(paths) {
    this.back = null;
    for (const p of paths) { this.files.delete(p); this.defs.delete(p); this.fromRoot.delete(p); }
    for (const m of [this.below, this.places]) for (const l of m.values()) for (const p of paths) l.delete(p);
    return this;
  }

  /**
   * Asks an open graph what these files refer to. Nothing is written down before all is asked, and nothing at all when `good()`
   * says no then: memory ran short on the way, and a file that an answer leads to was left out. Then null.
   */
  ask(r, paths, good = () => true) {
    const names = namesIn(r), asked = [], fromRoot = [];
    let n = 0;
    for (const path of paths) {
      if (!r.file(path)) continue;
      if (r.mods.get(path).lang === 'ecma' && r.sitesOf(path).some(({ x }) => (x.imports || []).some((i) => i.from?.[0] === '/'))) fromRoot.push(path);
      const from = [], at = new Map(), refs = [], unseen = [], { refs: l, uses, unseen: lost } = r.inFile(path);
      const place = (f) => { if (!f) return -1; if (!at.has(f)) { at.set(f, from.length / 3); from.push(f.q, f.start, f.end); } return at.get(f); };
      const put = (x, how) => { const to = names(x.to); if (to) refs.push(place(x.from), to, x.line, how); };
      for (const x of l) put(x, (x.call ? CALL : 0) | (x.via === 'override' ? OVERRIDE : x.via ? LIKELY : 0));
      for (const x of uses) put(x, USE);
      for (const x of lost) unseen.push(place(x.from), x.name, x.line);
      asked.push([path, { from, refs, unseen, takes: takesFrom(r, path) }]);
      if (++n % LOT === 0) r.forget();
    }
    if (!good()) return null;
    this.back = null;
    const numbered = (l) => Int32Array.from(l, (x) => (typeof x === 'string' ? this.number(x) : x));
    for (const p of fromRoot) this.fromRoot.add(p);
    for (const [path, x] of asked) this.files.set(path, { ...x, refs: numbered(x.refs), unseen: numbered(x.unseen) });
    return this;
  }

  /** Notes what these files have and what stands below what: see `defined` and `beneath`. */
  hierarchy(r, paths = null) { return this.beneath(r, paths).defined(r, paths); }

  /** Notes what stands below each class or type, for these files. null when `good()` says no, as in `ask`. */
  beneath(r, paths = null, good = () => true) {
    const names = namesIn(r), only = paths && new Set(paths), found = [];
    const put = (x, path) => { if (only && !only.has(path)) return; const n = names(x); if (n) found.push([n, path]); };
    if (!r.linked) r.link();
    for (const [c, l] of r.subs) for (const s of l) put(c, r.owners.get(s).mod.path);
    for (const [k, l] of r.objects) { const x = r.owners.has(k) ? k : r.titleOf(k); if (x) for (const s of l) put(x, s.env.mod.path); }
    const given = givenOut(r, only ? [...only].map((p) => r.mods.get(p)).filter(Boolean) : undefined);
    if (!good()) return null;
    for (const [n, path] of found) { const k = this.number(n); if (!this.below.has(k)) this.below.set(k, new Set()); this.below.get(k).add(path); }
    this.givenOut = [...this.givenOut.filter((x) => only && !only.has(x.file)), ...given];
    return this;
  }
  /** Notes what these files define: each says it by itself, no other is taken in for it. */
  defined(r, paths = null) {
    const names = namesIn(r), only = paths && new Set(paths);
    for (const [at, p] of r.folders || []) this.folders.set(at, p.pkg);
    for (const m of r.mods.values()) for (const x of m.names || []) this.titles.add(x.name);
    for (const m of r.mods.values()) if (!only || only.has(m.path)) for (const x of r.owners.of.get(m) || []) if (x.name && r.owners.get(x).kind === 'fn') this.functions.add(x.name);
    for (const m of r.mods.values()) if (!BY_PATH.has(m.lang) && (!only || only.has(m.path))) {
      this.defs.set(m.path, kindsIn(r, m).map(([x, kind]) => ({ name: x.q, start: x.start, end: x.end, kind, title: names(x) })));
      for (const x of inFile(r, m)) this.place(x.q, m.path, r.owners.get(x).kind === 'class', x.on);
    }
    for (const m of r.mods.values()) for (const d of m.declares || []) if (!this.declared.some(([n, p]) => n === d && p === m.path)) this.declared.push([d, m.path]);
    return this;
  }

  // ---- questions
  /** The same without some files: `left(path)` says which nobody is to be led to. */
  leaving(left) {
    const out = Object.create(this), rest = (l) => new Set([...l].filter((p) => !left(p)));
    out.heirs = (path, q) => rest(this.heirs(path, q)); out.callers = (path, q) => rest(this.callers(path, q)); out.named = (name) => rest(this.named(name));
    return out;
  }
  heirs(path, q) { const out = new Set(); for (const k of this.numbers(path, q)) for (const p of this.below.get(k) || []) out.add(p); return out; }
  /** Every number of a name in a file. */
  numbers(path, q) { const out = []; for (let n = 0; this.at.has(nameOf(path, q, n)); n++) out.push(this.at.get(nameOf(path, q, n))); return out; }
  /** Files that define this name: see `places`. */
  named(name) { return this.places.get(name) || []; }
  /** Files with something this file refers to. */
  leads(path) { return new Set([...(this.files.get(path)?.refs || [])].flatMap((n, i) => (i % 4 === 1 ? [this.names[n].slice(0, this.names[n].indexOf('\t'))] : []))); }
  place(q, path, type, on = null) {
    const parts = q.split(/[.#]|::/), last = parts.pop(), at = (n) => { if (!this.places.has(n)) this.places.set(n, new Set()); this.places.get(n).add(path); };
    at(parts.length ? `.${last}` : last);
    if (type) at(last);
    // (`fun Shelf.far()` is written outside of every class, and asked for as a method)
    if (on) at(`.${last}`);
    // `Store.open` may stand in another file than Store: whoever needs Store needs that one too
    parts.forEach(at);
  }
  callers(path, q) { return this.referring(this.numbers(path, q), CALL); }
  /** Files that refer to one of these. */
  referring(numbers, how = 0) {
    const out = new Set();
    for (const n of new Set(numbers)) for (const [path, i] of this.to(n)) if (!how || this.files.get(path).refs[i + 3] & how) out.add(path);
    return out;
  }
  /** Where a name is referred to: [path, place in its `refs`], in the order of the files. Going back from a line asks this a thousand times. */
  * to(number) {
    if (!this.back) {
      const paths = [...this.files.keys()], from = new Int32Array(this.names.length + 1);
      for (const { refs } of this.files.values()) for (let i = 1; i < refs.length; i += 4) from[refs[i] + 1]++;
      for (let n = 0; n < this.names.length; n++) from[n + 1] += from[n];
      const next = from.slice(), file = new Int32Array(from.at(-1)), at = new Int32Array(from.at(-1));
      paths.forEach((p, f) => { const { refs } = this.files.get(p); for (let i = 0; i < refs.length; i += 4) { const k = next[refs[i + 1]]++; file[k] = f; at[k] = i; } });
      this.back = { paths, from, file, at };
    }
    const { paths, from, file, at } = this.back;
    if (number + 1 < from.length) for (let k = from[number]; k < from[number + 1]; k++) yield [paths[file[k]], at[k]];
  }

  /** Every reference to a definition, as Graph.users gives them, but for files in `not`. */
  users(path, q, nth, to, not) {
    const k = this.at.get(nameOf(path, q, nth)), out = { refs: [], uses: [] };
    if (k !== undefined) for (const [p, i] of this.to(k)) if (!not?.has(p)) { const { from, refs } = this.files.get(p); out[refs[i + 3] & USE ? 'uses' : 'refs'].push(linkOf(p, from, refs, i, to)); }
    return out;
  }
  /** What a file refers to, as Graph.inFile gives it; `find(path, name)` gives the definition of that name. */
  inFile(path, find) {
    const { from, refs } = this.files.get(path) || { from: [], refs: [] }, out = { refs: [], uses: [] };
    for (let i = 0; i < refs.length; i += 4) {
      const name = this.names[refs[i + 1]], to = find(name.slice(0, name.indexOf('\t')), name);
      if (to) out[refs[i + 3] & USE ? 'uses' : 'refs'].push(linkOf(path, from, refs, i, to));
    }
    return out;
  }

  /** Files that import one of these. */
  takers(paths) { const want = new Set(paths); return [...this.files].filter(([, { takes }]) => takes.some((p) => want.has(p))).map(([p]) => p); }
  /** Where a definition is used: Map path -> { calls: Set of lines, others: is it named there without being called? }. */
  usedAt(name) {
    const k = this.at.get(name), out = new Map();
    if (k !== undefined) for (const [p, i] of this.to(k)) {
      const { refs } = this.files.get(p);
      if (!out.has(p)) out.set(p, { calls: new Set(), others: false });
      if (refs[i + 3] & CALL) out.get(p).calls.add(refs[i + 2]); else out.get(p).others = true;
    }
    return out;
  }
  /** Calls to something of this name that could not be followed. */
  unseen(name, not) {
    const k = this.at.get(name), out = [];
    if (k !== undefined) for (const [p, { from, unseen }] of this.files) if (!not?.has(p)) for (let i = 0; i < unseen.length; i += 3) if (unseen[i + 1] === k) out.push({ from: placeIn(p, from, unseen[i]), name, line: unseen[i + 2] });
    return out;
  }
}
const linkOf = (path, from, refs, i, to) => { const how = refs[i + 3], x = { from: placeIn(path, from, refs[i]), to, line: refs[i + 2] }; return how & USE ? x : { ...x, call: !!(how & CALL), ...(how & OVERRIDE ? { via: 'override' } : how & LIKELY ? { via: 'likely' } : {}) }; };
const placeIn = (path, from, i) => (i < 0 ? { path, name: '', start: 0, end: 0 } : { path, name: from[i * 3], start: from[i * 3 + 1], end: from[i * 3 + 2] });

/** The whole look: a graph with every file of the project in it. */
export const askAll = (graph) => new Who().hierarchy(graph.resolver).ask(graph.resolver, [...graph.resolver.mods.keys()]);
