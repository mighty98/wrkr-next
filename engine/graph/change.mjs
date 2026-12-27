// A change, asked of a git repository: what it breaks between the two sides of a connection, who uses what it changes, and
// the graph of its files in both versions.
//
// The whole project is looked at once, by a process of its own: that takes as much memory as the project is large. Kept of
// it are the pieces of code that decide each connection (ports/look.mjs) and who uses what (who.mjs). A change then opens
// only the files it changed and those a question leads to, once for every question. A file that following a value leads to
// is taken in when it is needed; one that has to be read first is added, and the graphs are opened again.
import { serialize } from 'node:v8';
import { BY_FOLDER, BY_PATH, isConfig, isPage, languageOf, load, prepare, roomNow } from './load.mjs';
import { look } from './ports/look.mjs';
import { LONG, changedBetween, filesWith, oursOf, treeIdOf } from './project.mjs';
import { extractRouteInventory } from './routes/index.mjs';
import { WAIT } from './early.mjs';
import { givenOut } from './roots.mjs';
import { openReaches } from './reaches/index.mjs';
import { REST, changedUnits, pathOf, unit } from './units.mjs';
import { rounds, versionsRead } from './rounds.mjs';
import { differ, ids, read, reads, side } from './version.mjs';
import { FEW, SHORT, lasts, looking, looksOf, wholeLook } from './whole.mjs';
import { Who } from './who.mjs';

const MANY = 'this change leads to more files than there is memory for';

/** Is this file one that others find by the names in it? Then those a name leads to are added, and all is opened again. */
const byName = (p) => { const l = languageOf(p); return !!l && !BY_PATH.has(l) && !BY_FOLDER.has(l); };

export class Change {
  /**
   * @param say (text) => void: told what takes long, and why, before it does
   * @param room () => how much may be open at once: see `roomNow`
   * @param about the changed files that will be asked about, when not all: of a project that is all new, only those are opened
   */
  constructor(root, base, head, { say = () => {}, about = null, room = roomNow } = {}) {
    this.say = say; this.roomOf = room;
    this.root = root; this.base = base; this.head = head; this.first = false; this.opened = 0; this.asked = new Map(); this.alone = this.missed = null; this.room = null;
    this.between = changedBetween(root, base, head);
    const ours = [oursOf(root, base), oursOf(root, head)], theirs = (p) => !!ours[this.between.get(p) ? 1 : 0].not(p);
    this.paths = [...this.between.keys()].filter((p) => languageOf(p) && !theirs(p));
    const store = this.store = looksOf(root), key = this.key = treeIdOf(root, base), same = this.same = read(store, key), texts = new Map();
    const was = side(root, base, same ? new Map(same.ids.map((f) => [f.path, f])) : null, texts), files = new Map(was.files);
    for (const [p, f] of this.between) if (!f) files.delete(p); else if (reads(p) && !theirs(p)) files.set(p, f);
    this.versions = [was, side(root, head, files, texts)];
    // (what was kept is of the older version: there nothing has changed)
    was.changed = new Set(); this.versions[1].changed = new Set(this.paths);
    /** Most of the project is new, or all of it: there is nothing to look back to, and everything is opened. */
    this.whole = this.paths.length * 2 > files.size;
    if (this.whole && about) this.paths = this.paths.filter((p) => about.includes(p));
  }

  /** What was kept of the project at `base`, looked at now if it never was. */
  async kept() {
    this.look ??= await (this.looked ||= this.lookNow());
    if (!this.look) throw new Error(this.missed || this.alone);
    return this.look;
  }
  async lookNow() {
    const { store, key, root, base, versions: [was] } = this, older = this.older, last = older && read(store, older);
    const got = this.same || (last && await caughtUp(last, was, store, key, read(store, `${older} who`), this.roomOf));
    if (got) return got;
    this.first = true;
    if (this.alone) return null;
    try { return await wholeLook(root, base, key, { heard: this.say, begun: this.begun }); } catch (e) {
      // (who uses what may have been found all the same)
      const why = String(e?.message || e);
      if (looksOf(root).has(`${key} who`)) this.missed = why; else this.alone = why;
      return null;
    }
  }
  /** An earlier look at another commit, to go on from. */
  get older() { return this.same ? null : this.store.keys().filter((k) => !k.endsWith(' who')).at(-1); }
  /**
   * Begins the look at a project nobody has looked at yet, when it takes a while: { seconds }, else null. Meanwhile what the
   * change reaches can be told (early.mjs); `kept` waits for the rest.
   */
  begin() {
    if (this.same || this.older || this.whole || !this.paths.length) return null;
    const seconds = lasts(this.root, this.base, this.versions[0].files);
    if (seconds < SHORT) return null;
    this.begun = true;
    (this.looked ||= this.lookNow()).catch(() => {});
    return { seconds, running: !!looking(this.root) };
  }

  /**
   * Who uses what in the project as it was, or when most of it is new, in each version for itself. Null when every file is
   * opened, and when the project could not be looked at: then `alone` says why, and only the changed files count.
   */
  async who(which = 'base') {
    const own = this.whole ? which : 'base';
    if (this.whole && this.versions.every((v) => v.files.size <= FEW)) return null;
    if (!this.asked.has(own)) this.asked.set(own, await this.orAlone(async () => new Who(own === 'base' ? read(this.store, `${this.key} who`) || await askedAll(this) : await this.askedNew())));
    return this.asked.get(own);
  }
  async askedNew() {
    const { root, head, store } = this, id = treeIdOf(root, head), key = id || `now ${process.pid} ${Date.now()}`, kept = id && read(store, `${key} who`);
    return kept || wholeLook(root, head, `${key} who`, { heard: this.say });
  }
  /** Files that were left out because there was no memory for them. */
  get out() { return this.room?.out || new Set(); }
  /** Why other files than the changed ones were not all looked at, or null. */
  get unseen() { return this.alone || (this.room?.full ? MANY : null); }
  async orAlone(work) {
    if (this.alone) return null;
    try { return await work(); } catch (e) { this.alone = String(e?.message || e); return null; }
  }

  /** Misfits between two sides that this change brought: see Graph.brokenSince. Throws when they could not be compared: the project could not be looked at, or there was no room for all it takes. */
  async broken() {
    const changed = this.paths.filter((p) => !this.versions.some((v) => v.tests.is(p)));
    if (!changed.length || this.whole) return [];
    const kept = await this.kept(), touched = await touchedBy(kept, ...this.versions, changed);
    if (!touched.length) return [];
    this.sayWide(kept, touched, changed);
    const graphs = await this.open([...touched.flatMap((j) => filesOf(kept, j)), ...changed], kept.routes, ([a, b]) => {
      takenIn(a, b, changed);
      this.said = b.brokenSince(a);
    });
    this.opened = graphs[1].resolver.mods.size;
    // a file that is there in one version and was left out in the other is no change: "no route" would be said of one that is there
    if (this.room?.full) { this.said = []; throw new Error(MANY); }
    // where a value could not be followed to its end, connections that hang on it were not compared
    this.short = graphs.flatMap((g) => [...g.http.trace?.short || []]).filter((p, i, l) => p && l.indexOf(p) === i).sort();
    return this.said;
  }

  /** A function that every request goes through leads to a large part of the project: that is said, not waited for in silence. */
  sayWide(kept, touched, changed) {
    const mine = new Set(changed), files = new Map();
    for (const j of touched) for (const n of j.by) { const [path] = kept.units[n].split('\t'); if (mine.has(path)) { if (!files.has(n)) files.set(n, new Set()); for (const f of filesOf(kept, j)) files.get(n).add(f); } }
    // (of a class and its method, the method)
    const [n, l] = [...files].sort(([m, a], [n, b]) => b.size - a.size || kept.units[n].length - kept.units[m].length)[0] || [];
    if (!(l?.size > WAIT)) return;
    const [path, name] = kept.units[n].split('\t');
    this.say(`${name === REST ? path : `\`${name}\``} is part of the requests of ${l.size.toLocaleString('en')} files. All of them are compared, which takes a while.`);
  }

  /** Both graphs, with these files and all this change touched. `ask(graphs)` is asked again while it leads to files that have to be read first. */
  async open(paths, routes, ask) {
    const [was, now] = this.versions, start = new Set([...this.paths, ...paths]);
    was.around = await this.who('base'); now.around = await this.who('head');
    if (!this.alone) for (const v of this.versions) if (!v.around) for (const p of v.files.keys()) start.add(p);
    // what a question leads to is taken in from what was read before: all of it has to be there
    for (const v of this.versions) await prepare([...v.files.values()].filter((f) => f.id), { store: v.store, read: v.read, limit: LONG });
    // (what a connection is does not hang on who else calls: the look did not ask that either)
    const named = this.paths.filter(byName);
    if (now.around) for (const p of named) for (const x of now.around.leads(p)) start.add(x);
    const got = await rounds(this.versions, [...start], routes, (graphs) => {
      graphs[0].resolver.alone(() => graphs[1].resolver.alone(() => ask?.(graphs)));
      if (!named.length || !now.around) return;
      this.graphs = graphs;
      // everything that will be asked of these files later: what is missing for it is opened in the next round
      for (const p of this.again(graphs[1], now.around)) if (byName(p) && graphs[1].opened.has(p)) { graphs[1].inFile(p); graphs[1].proofs(p); }
    }, this.roomOf, this.paths);
    this.graphs = got.graphs; this.room = got.room;
    return this.graphs;
  }

  /** The graph of one version, 'base' or 'head'. */
  async graph(which) {
    if (!this.graphs) await this.open([], this.look?.routes || []);
    return this.graphs[which === 'base' ? 0 : 1];
  }

  /**
   * One version's links: { users(def), inFile(path) }, as Graph gives them, and { takers(paths) }, the files that import one of these. Files that did not change answer from what was
   * kept; the changed ones, and those that use what is another thing on its outside now, are asked.
   */
  async links(which) {
    const graph = await this.graph(which), who = await this.who(which);
    if (!who) return { users: (def) => graph.users(def), inFile: (path) => graph.inFile(path), takers: (paths) => graph.paths().filter((p) => graph.takesFrom(p).some((x) => paths.includes(x))) };
    const asked = which === 'base' || this.whole ? new Set() : this.again(graph, who);
    // (asked by file, not by name: a class can be used under any name another file gives it)
    const fresh = this.fresh = new Who().ask(graph.resolver, asked);
    const names = new Map(), find = (path, name) => { if (!names.has(path)) names.set(path, new Map(graph.defsIn(path).map((d) => [graph.titleOf(d), d]))); return names.get(path).get(name); };
    const users = (def) => {
      const [path, q, nth] = (graph.titleOf(def) || '\t\t0').split('\t'), name = q.split(/[.#]|::/).pop();
      const from = [[who, asked], [fresh, null]].map(([w, not]) => ({ ...w.users(path, q, +nth, def, not), unseen: w.unseen(name, not) }));
      const inOrder = (l) => l.map((x, i) => [x, i]).sort(([x, i], [y, j]) => (x.from.path < y.from.path ? -1 : x.from.path > y.from.path ? 1 : i - j)).map(([x]) => x);
      return Object.fromEntries(['refs', 'uses', 'unseen'].map((k) => [k, inOrder(from.flatMap((x) => x[k]))]));
    };
    return { users, inFile: (path) => (asked.has(path) ? fresh : who).inFile(path, find), takers: (paths) => [...who.takers(paths).filter((p) => !asked.has(p)), ...fresh.takers(paths)].sort() };
  }

  /** What has to be true for a line of one version to run (reaches/index.mjs). */
  async reaches(which) { return openReaches(await this.graph(which), await this.links(which)); }

  /** What was kept of one commit, for another one; null when there is too much between them, or no room for it here. */
  static async onwards(then, now, who, roomOf = roomNow) {
    const c = Object.create(Change.prototype), paths = differ(then, now);
    if (paths.length * 2 > now.files.size) return null;
    Object.assign(c, { versions: [then, now], paths, whole: false, alone: null, roomOf, asked: new Map([['base', who]]), between: new Map(differ(then, now, () => true).map((p) => [p, null])) });
    now.changed = new Set(paths); then.changed = new Set();
    const graph = await c.graph('head'), asked = c.again(graph, who), next = who.without([...paths, ...asked]).hierarchy(graph.resolver, asked).ask(graph.resolver, asked);
    // (what was answered while a file had to be left out is not kept)
    return c.room.full ? null : next.data();
  }

  /** Both ends of a field in one version: see Graph.field. Looked for in the files that have its name in them: `paths`, also those that could not be opened. */
  async field(which, name, at, options) {
    const graph = await this.graph(which), v = this.versions[which === 'base' ? 0 : 1], ref = which === 'base' ? this.base : this.head;
    const paths = filesWith(this.root, ref, [name]).filter((p) => v.files.has(p) && languageOf(p));
    return { ...graph.field(name, at, { ...options, paths }), paths };
  }

  /** Files whose references have to be asked for again in the new version. */
  again(graph, who) {
    const r = graph.resolver, out = new Set(), numbers = [];
    for (const p of this.paths) {
      out.add(p);
      for (const n of this.outside(p)) numbers.push(...who.numbers(p, n));
      // a method that stands in the place of an older one is reached by whoever calls that
      const old = new Set(this.graphs[0].defsIn(p).map((d) => d.name));
      for (const d of graph.defsIn(p)) {
        const f = graph.facts.get(d), c = !old.has(d.name) && r.owners.get(f)?.cls;
        if (c) for (const b of r.line(r.inst(c)).slice(1)) for (const g of b.c.fns || []) if (g.name === f.name) numbers.push(...who.numbers(r.owners.get(g).mod.path, g.q));
      }
    }
    // when another folder is given out as the root, whoever imports from there is asked again
    const roots = (l) => JSON.stringify(l.filter((x) => out.has(x.file)));
    if ([...this.between.keys()].some((p) => isPage(p) || isConfig(p)) || roots(who.givenOut) !== roots(givenOut(r, this.paths.map((p) => r.mods.get(p)).filter(Boolean)))) for (const p of who.fromRoot) if (this.versions[1].files.has(p)) out.add(p);
    for (const p of who.referring(numbers)) if (this.versions[1].files.has(p)) out.add(p);
    for (const p of out) r.need(p);
    return out;
  }
  /** Names in a changed file that are another thing for whoever uses them: what a function takes and gives, not how it does it. */
  outside(path) { const [a, b] = this.graphs.map((g) => g.resolver.more?.(path) || null); return changedUnits(a, b, true); }
}

/** What a change breaks between two sides: { broken, first, files }. `first`: the project was looked at as a whole for it. */
export async function brokenBetween(root, base, head) {
  const c = new Change(root, base, head), broken = await c.broken();
  return { broken, first: c.first, files: c.opened };
}

const filesOf = (kept, j) => [...new Set([...j.by.map((n) => pathOf(kept.units[n])), ...j.laid])];

/** The connections these changed files can touch: by the pieces of code that are other ones now, and by the route each reaches. */
async function touchedBy(kept, was, now, changed) {
  const facts = async (v) => new Map((await load(changed.filter((p) => v.files.has(p)).map((p) => v.files.get(p)), { store: v.store, read: v.read, limit: LONG })).mods.map((m) => [m.path, m]));
  versionsRead([was, now], changed);
  const a = await facts(was), b = await facts(now), other = new Set(changed.flatMap((p) => changedUnits(a.get(p), b.get(p)).map((n) => unit(p, n))));
  const hit = new Set(kept.units.flatMap((u, n) => (other.has(u) ? [n] : []))), laid = routesChanged(kept, was, now, changed);
  return kept.joins.filter((j) => j.by.some((n) => hit.has(n)) || laid(j));
}
/** Is the route of a connection declared in another way now? A file with a thousand routes changes for the sake of one. */
function routesChanged(kept, was, now, changed) {
  const mine = new Set(changed), groups = kept.routes.map((r) => r.through).filter((l) => l.some((f) => mine.has(f)));
  if (!groups.length) return () => false;
  const files = [...new Set([...groups.flat(), ...changed])];
  versionsRead([was, now], files);
  const list = (v) => {
    const out = new Map(), texts = v.read(files.filter((p) => v.files.has(p)));
    for (const r of extractRouteInventory([...texts].map(([path, content]) => ({ path, content }))).routes) out.set(r.path, [...out.get(r.path) || [], `${r.method} ${r.handler}`].sort());
    return out;
  };
  const a = list(was), b = list(now);
  return (j) => j.laid.some((f) => mine.has(f)) && String(a.get(j.route)) !== String(b.get(j.route));
}
/** Asks for the files a change newly imports: a route can be under another address by one that did not change itself. */
function takenIn(a, b, changed) {
  const [was, now] = [a, b].map((g) => g.resolver), name = (i) => `${i.from} ${i.name}`;
  for (const p of changed) {
    const m = now.mods.get(p), had = new Set((was.mods.get(p)?.imports || []).map(name));
    for (const i of m?.imports || []) if (i.from && !had.has(name(i))) now.langs[m.lang].module?.(now, i, m);
  }
}

/** The same when only this part is missing, or is of an older commit: then what lies between them is asked again. */
async function askedAll({ root, base, versions: [was], store, key, say }) {
  const name = `${key} who`, last = store.keys().filter((k) => k.endsWith(' who')).at(-1), old = last && read(store, last);
  if (old?.ids) {
    const then = new Map(old.ids.map((f) => [f.path, f]));
    const data = await Change.onwards({ ...was, files: then, known: then }, was, new Who(old));
    if (data) { data.ids = ids(was); store.put(new Map([[name, serialize(data)]])); return data; }
  }
  return wholeLook(root, base, name, { heard: say });
}

/** A kept look, brought from its commit to this one: what the files between them decide is looked at again. null when there is too much between them, or no room for it here: then it is looked at as a whole, in a process of its own. */
export async function caughtUp(kept, now, store, key, who, roomOf = roomNow) {
  const v = { ...now }, then = { ...v, files: new Map(kept.ids.map((f) => [f.path, f])) }, between = differ(then, v);
  // most of it is another project now
  if (between.length * 2 > v.files.size) return null;
  if (who) { v.around = new Who(who); v.changed = new Set(between); }
  const old = await touchedBy(kept, then, v, between.filter((p) => !v.tests.is(p))), gone = new Set(old), stay = kept.joins.filter((j) => !gone.has(j)), had = new Set(stay.map((j) => j.key));
  const always = [...between.filter((p) => !v.tests.is(p)), ...kept.joins.flatMap((j) => j.inner)], found = [[kept, stay]], tried = new Set();
  let routes = kept.routes;
  for (let start = old.flatMap((j) => filesOf(kept, j)); start;) {
    for (const p of start) tried.add(p);
    const { value, room, graphs: [{ resolver }] } = await rounds([v], [...start, ...always], routes, ([g]) => g.resolver.alone(() => look(g.http, had)), roomOf);
    if (room?.full) return null;
    // a new request can reach a route whose handler is not here yet: that one is asked again, with it
    const missing = (j) => filesOf(value, j).filter((p) => v.known.has(p) && languageOf(p) && !tried.has(p) && !resolver.mods.has(p)), whole = value.joins.filter((j) => !missing(j).length), rest = value.joins.filter((j) => missing(j).length);
    found.push([value, whole]);
    for (const j of whole) had.add(j.key);
    ({ routes } = value);
    start = rest.length ? rest.flatMap((j) => filesOf(value, j)) : null;
  }
  // the look at a part numbers its pieces for itself
  const units = new Map(), number = (u) => { if (!units.has(u)) units.set(u, units.size); return units.get(u); };
  const joins = found.flatMap(([of, l]) => l.map((j) => ({ ...j, by: j.by.map((n) => number(of.units[n])) })));
  const next = { units: [...units.keys()], joins, routes, ids: ids(v) };
  store.put(new Map([[key, serialize(next)]]));
  return next;
}
