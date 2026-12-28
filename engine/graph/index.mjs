// The code graph: who calls what, in every language it has a reader for, from source text alone.
import { Sources } from './sources/index.mjs';
import { Uses } from './sources/uses.mjs';
import { field } from './field.mjs';
import { READERS, isConfig, isPage, languageOf, load } from './load.mjs';
import { Ports } from './ports/index.mjs';
import { absent, gave, given, loose, misfit, taken, twice } from './proofs.mjs';
import { Resolver } from './resolver.mjs';
import { alive, broughtIn, readsAfter, takesFrom } from './scope.mjs';
import { Tests } from './tests.mjs';
import { Understood } from './understood/index.mjs';
import { kindsIn, namesIn } from './who.mjs';

export { isConfig, isPage, languageOf };

const POLICIES = Object.fromEntries(Object.entries(READERS).map(([lang, r]) => [lang, r.policy]));

/**
 * Open a project. Nothing is followed until it is asked about, so a question about a few functions is quick in a
 * project of any size.
 *
 * @param files [{ path, text?, id? }] with forward-slash paths from the repository root: source files, and the ones
 *              `isConfig` names. `id` names this exact text (a git blob id).
 * @param options.store a folder where facts are kept between runs, or null
 * @param options.read (paths) => Map path -> text, for files given without their text
 * @param options.limit files longer than this are left out and listed in `failed`
 * @param options.known every file of the project, Map path -> { path, id }, when `files` are only some of them: one that
 *   following a value leads to is taken in from the store; what is not there is in `wanted`
 * @param options.search (word) => paths of the files that have it, when that is quicker than to read them all
 * @param options.rest { paths(), read(paths) }: the files of the project that are not in `files` or `known`, for what has to be certain (understood/)
 * @param options.ignored what git leaves out of the version (ignored.mjs)
 * @param options.around who uses what in the whole project (who.mjs), for what depends on callers and subclasses
 * @param options.room how much may be open (load.mjs)
 * @param options.who the same, for the connections: whoever calls a function is known from there, but for `changed` files
 * @param options.elsewhere its routes, as an earlier look at the whole gave them (ports/look.mjs)
 */
export async function openGraph(files, options = {}) {
  const { mods, failed, read, config, more } = await load(files, options);
  const texts = textOf(files, options.read), pages = { paths: () => [...(options.known?.keys() || files.map((f) => f.path))].filter(isPage), text: (p) => texts([p]).get(p) };
  const resolver = new Resolver(mods, POLICIES, config, options.known, options.known && more, options.around, pages);
  const all = [...options.known?.keys() || files.map((f) => f.path)];
  resolver.tests = options.tests || new Tests(all, texts, (marks) => { const how = new Map(Object.entries(marks).map(([l, x]) => [l, new RegExp(x, 'm')])); return [...texts(all.filter((p) => how.has(languageOf(p))))].filter(([p, t]) => t && how.get(languageOf(p)).test(t)).map(([p]) => p); });
  await Understood.load(new Set(all.map(languageOf)));
  resolver.understood = new Understood({ r: resolver, texts, all, failed, search: options.search, rest: options.rest, ignored: options.ignored, limit: options.limit, changed: options.changed });
  return new Graph(resolver, failed, read, texts, options);
}

/** Text of files again, for what is read only when it is asked for: a graph from facts on disk has none. */
const textOf = (files, read) => {
  const by = new Map(files.map((f) => [f.path, f])), has = (p) => by.get(p)?.text !== undefined;
  return (paths) => { const rest = paths.filter((p) => !has(p)); return new Map([...paths.filter(has).map((p) => [p, by.get(p).text]), ...(rest.length && read ? read(rest) : [])]); };
};

/** Every link of a project at once: { refs, uses, defs, unseen, failed, read }, as Graph gives them. */
export async function codeGraph(files, options = {}) {
  const g = await openGraph(files, options);
  return { ...g.all(), defs: g.defs, failed: g.failed, read: g.read };
}

/**
 * A place is { path, name, start, end }; its name is '' at the top of a file. A link is { from, to, line }, and for a
 * function also `call` and, for the version a subclass puts in place of the one named, `via: 'override'`.
 */
export class Graph {
  constructor(resolver, failed, read, texts = () => new Map(), { elsewhere = null, who = null, around = null, changed = new Set() } = {}) {
    this.around = around; this.changed = changed; this.texts = texts;
    this.resolver = resolver;
    this.http = new Ports(resolver, texts, elsewhere && { routes: elsewhere, changed }, who && { changed, users: (f) => who.usedAt(this.nameOf(f)) });
    this.opened = new Set(resolver.mods.keys());   // the files that were there from the start, not taken in on the way
    this.failed = failed;   // [{ path, reason }]
    this.read = read;       // files parsed this time
    this.facts = new Map(); // a definition -> what the resolver knows it by
    this.titles = new Map();
    this.byFile = new Map();
    this.nameOf = namesIn(resolver);
  }

  /** The connections (ports/index.mjs) from now on, when it is known who uses what: only files that `keep(path)` count, and those they lead to. */
  among(who, keep) {
    this.resolver.narrow(keep);
    return (this.http = new Ports(this.resolver, this.texts, null, { changed: new Set(), users: (f) => who.usedAt(this.nameOf(f)) }));
  }

  /** Functions, classes, types and constants of a file: places with a `kind`, 'function', 'type' or 'value'. */
  defsIn(path) {
    if (!this.byFile.has(path)) {
      const r = this.resolver, l = [], put = (d, x, title) => { l.push(d); this.facts.set(d, x); this.titles.set(d, title); }, kept = !r.mods.has(path) && !this.changed.has(path) && this.around?.defs.get(path);
      // a file that is not open, of a language whose files say only together what is in each: what was there at the look still is
      if (kept) for (const { title, ...d } of kept) put({ path, ...d }, null, title);
      else { const mod = r.file(path); if (mod) for (const [x, kind] of kindsIn(r, mod)) put({ ...this.place(x), kind }, x, this.nameOf(x)); }
      this.byFile.set(path, l);
    }
    return this.byFile.get(path);
  }
  /** Those of every file that is open. */
  get defs() { return [...this.resolver.mods.keys()].flatMap((p) => this.defsIn(p)); }
  /** What a definition goes by when lines move and files are opened anew (who.mjs). */
  titleOf(def) { return this.titles.get(def) || null; }

  /** Files of the project that following a value led to and that are not here; a folder ends with `/`. */
  get wanted() { return [...this.resolver.wanted || []]; }

  place(f, mod) { return f ? { path: this.resolver.owners.get(f).mod.path, name: f.q, start: f.start, end: f.end } : { path: mod.path, name: '', start: 0, end: 0 }; }

  links({ refs, uses, unseen }) {
    return {
      refs: refs.map((r) => ({ from: this.place(r.from, r.mod), to: this.place(r.to), line: r.line, call: r.call, ...(r.via ? { via: r.via } : {}) })),
      uses: uses.map((u) => ({ from: this.place(u.from, u.mod), to: this.place(u.to), line: u.line })),
      unseen: unseen.map((u) => ({ from: this.place(u.from, u.mod), name: u.name, line: u.line })),
    };
  }

  /**
   * What refers to one of `defs`; `unseen` are calls to that name on a value the graph could not see through. After `ms`
   * milliseconds it stops, and `left` counts the places that write the name and were not looked at.
   */
  users(def, { ms, where } = {}) { const r = this.resolver.users(this.facts.get(def), ms, where && ((site) => where(site.mod.path))); return { ...this.links(r), left: r.left }; }

  /** What a file refers to. */
  inFile(path) { return this.links(this.resolver.inFile(path)); }

  /**
   * What is certainly wrong in a file, on `lines` or anywhere: calls no version of the function can take, methods called
   * that do not exist, names imported from files that do not have them, and methods written twice where only the second
   * counts. `unsure` are imported names of which it is not known whether the file gives them, and `why`.
   */
  proofs(path, lines = null) {
    const r = this.resolver, calls = [], missing = [], taken = loose(r, path, lines);
    for (const site of r.sitesOf(path)) for (const e of site.x.refs || []) { if (lines && !lines.has(e.line)) continue; const m = misfit(r, e, site), a = !m && absent(r, e, site); if (m) calls.push({ ...m, to: this.place(m.to), from: this.place(site.from, site.mod) }); if (a) missing.push({ ...a, on: this.place(a.on), from: this.place(site.from, site.mod) }); }
    return { calls, missing, loose: taken.filter((t) => !t.unsure), unsure: taken.filter((t) => t.unsure), twice: twice(r, path).map((t) => ({ first: this.place(t.first), second: this.place(t.second) })) };
  }

  /** What a file takes from others by name, and the names it gives to them: see proofs.mjs. */
  taken(path) { return taken(this.resolver, path); }
  /** Is the file behind an import, which was `was`, certainly not there any more, and needed? null when it is so, false when not, else why that is not known. */
  nowhere(path, i, was, how = 'ask') { return this.resolver.understood[how](languageOf(path), 'nowhere', path, i.line, i.from, i.name, was); }
  given(path) { return given(this.resolver, path); }
  gives(path, name) { return gave(this.resolver, path, name); }

  /** Does `name`, as written on a line, still mean something there? { why } where it may come from a place that is not seen, null when the line does not use it. */
  alive(path, line, name) { return alive(this.resolver, path, line, name); }

  /** Where what these lines set is read further on in the same function: [{ name, line }]. */
  readsAfter(path, lines) { return readsAfter(this.resolver, path, lines); }

  /** Where names a file takes from other files are defined: [{ name, to }]. */
  broughtIn(path, names) { return broughtIn(this.resolver, path, names).map((x) => ({ name: x.name, to: this.place(x.to) })); }

  /** Every file it has read. */
  paths() { return [...this.resolver.mods.keys()]; }

  /** The files of the project a file imports, requires or passes on from. */
  takesFrom(path) { return takesFrom(this.resolver, path); }

  /**
   * Where a value comes from, whoever brings it: the ends of an argument of a call, or of a `field` written on a line, as
   * sources/index.mjs has them; null when there is no such place. { path, line, call, arg, field }.
   */
  origins(place) { return (this.sources ||= new Sources(this)).of(place); }

  /** Where a text that is written on a line ends up, or the setting on a line of a settings file, whose `text` is given along: { text, uses }, as sources/uses.mjs has them; null when there is no such file. */
  uses(place) { const source = place.text ?? this.texts([place.path]).get(place.path); return source === undefined ? null : (this.used ||= new Uses(this.sources ||= new Sources(this))).of(place, source); }

  /** Is this file one of the project's tests? See tests.mjs. */
  isTest(path) { return this.resolver.isTest(path); }

  /** The routes the project answers: [{ title, at: { path, line }, handler: place or null }]. */
  routes() { return this.http.routes(); }

  /**
   * Where a field, a property or a key of this name is given a value, and where one is read: { set, read }, each
   * [{ path, line, in, sure }]. `sure` says it is certainly of the same thing as at the place it is asked from ({ path,
   * line }); the others only share the name. For a reader to look on, never for a finding.
   */
  field(name, at, options) { return field(this.resolver, name, at, options); }

  /**
   * The ends of the project's connections of one kind; 'http' is the one read today. A port is { kind, side: 'gives' or
   * 'takes', title, method, name: [text or { hole }], shape, at, handler, how }. A route's shape is what its handler takes
   * out of the request and what it answers; a request's is what it sends and what is taken out of the answer.
   */
  ports(kind = 'http') { return this.http.of(kind).map((p) => this.http.view(p)); }

  /** The other side of a port: [{ port, how }], how: 'named' for the only one that fits its name, 'likely' for one of several or behind a start that is not known. */
  connections(port) { const p = this.http.of(port.kind).find((x) => this.http.view(x) === port); return p ? this.http.across(p).map((x) => ({ port: this.http.view(x.port), how: x.how })) : []; }

  /**
   * Where two sides certainly do not fit: [{ kind, from, to, field, line, path }], on some lines (Map path -> Set of line
   * numbers) of either side or anywhere. kind: 'no route', 'no method', 'not read' (sent, never taken), 'not given' (taken
   * out of an answer that never has it), 'not sent' (always asked for, never sent), 'other kind'.
   * Of one version alone this also has what is only not used; to judge a change, ask `brokenSince`.
   */
  misfits(lines = null) {
    const on = (path, line) => lines.get(path)?.has(line), within = (x) => x && [...lines.get(x.path) || []].some((l) => x.start <= l && l <= x.end);
    const whole = (m) => ({ ...m, from: this.http.view(m.from), to: m.to && this.http.view(m.to), path: m.path || m.from.at.path, line: m.line || m.from.at.line });
    const touched = (m) => on(m.path, m.line) || [m.from, m.to].some((p) => p && (on(p.at.path, p.at.line) || within(p.handler)));
    return lines ? this.http.misfits((m) => touched(whole(m))).map(whole).filter(touched) : this.http.misfits().map(whole);
  }

  /**
   * What fitted together in `before`, the graph of the version before a change, and certainly does not here: misfits as
   * above. A field that is gone is seen where the rest of a shape is not known. More on each: ports/since.mjs.
   */
  brokenSince(before) { return this.http.brokenSince(before.http).map((m) => ({ ...m, from: this.http.view(m.from), to: m.to && this.http.view(m.to) })); }

  /**
   * What changed lines (Map path -> Set of line numbers) touch: { functions: [place + far, way], ports: [{ port, way, across }],
   * unseen: { calls, left, requests, libraries } }. Callers are followed to the end, or for `ms` milliseconds.
   * `way`: how it gets there, [{ name, by, path, line }] down to the change: `by` 'calls' or 'reads' the next on that line, 'changed' for the last; with `may` it only may be reached.
   */
  impact(lines, options) { return this.http.impact(lines, options); }

  all() { return this.links(this.resolver.references()); }
}
