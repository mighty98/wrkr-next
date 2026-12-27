// Both ends of every connection of a project, and what follows from them.
import { Callers } from './callers.mjs';
import { Checks } from './checks.mjs';
import { Native } from './native.mjs';
import { alone, misfits } from './compare.mjs';
import { connect, nameOf } from './connect.mjs';
import { homeOf, impact } from './impact.mjs';
import { Reach } from './reach.mjs';
import { Routers } from './routers.mjs';
import { Served } from './served.mjs';
import { Shapes, spelled } from './shape.mjs';
import { brokenSince } from './since.mjs';
import { Trace } from './trace.mjs';
import { Types } from './types.mjs';
import { Uses } from './uses.mjs';

const single = (l) => [...new Map(l.map((x) => [`${x.field} ${x.path}:${x.line}`, x])).values()];

export class Ports {
  /** @param read (paths) => Map path -> text of files of the project; @param before see served.mjs; @param known see callers.mjs */
  constructor(resolver, read, before = null, known = null) { this.r = resolver; this.read = read; this.before = before; this.known = known; }

  /** The ends of one kind: [{ kind, side, method, name, at, ... }]. Only 'http' is read today. */
  of(kind = 'http') {
    if (kind !== 'http') return [];
    if (!this.http) {
      const gives = this.gives(), { callers } = this;
      this.http = [...gives, ...callers.all(gives)];
      this.unknown = callers.unknown(gives);
    }
    return this.http;
  }

  /** What the project itself answers. Who asks takes longer to find, and is not looked for here. */
  gives() {
    if (!this.answers) {
      const trace = this.trace = new Trace(this.r), reach = this.reach = this.r.quiet(() => new Reach(this.r));
      const types = new Types(trace), shapes = this.shapes = new Shapes(trace, types, new Checks(trace, types));
      const callers = this.callers = new Callers(trace, reach, this.known, !!this.before);
      this.served = new Served(trace, reach, this.read, shapes, this.before, new Routers(trace, (f) => callers.callsOf(f))); this.uses = new Uses(trace, shapes, callers);
      trace.native = new Native(trace, shapes, (f) => callers.callsOf(f).filter((c) => c.e).map(({ e, site }) => ({ e, frame: trace.frame(site.env()) })));
      this.answers = this.served.all();
    }
    return this.answers;
  }

  /** The same for others: [{ title, at, handler: place or null }]. A route that is what it was names its handler without opening that file. */
  routes() {
    return this.gives().map((p) => {
      const at = { path: p.at.path, line: p.at.line }, title = nameOf(p);
      if (p.kept) return { title, at, handler: p.kept.span ? { path: p.kept.handler, name: p.kept.called.split(' ').slice(1).join(' ') || title, start: p.kept.span[0], end: p.kept.span[1] } : null };
      return { title, at, handler: p.handler ? this.place(p.handler, title) : null };
    });
  }

  links() {
    if (!this.linked) { const all = this.of('http'); this.linked = connect(all.filter((p) => p.side === 'takes'), all.filter((p) => p.side === 'gives')); }
    return this.linked;
  }

  /** A port as others see it. Its shapes are worked out when they are looked at. */
  view(p) {
    const kept = (this.views ||= new Map()), { r } = this;
    if (kept.has(p)) return kept.get(p);
    const gives = p.side === 'gives', f = gives ? p.handler : homeOf(r, p.at.from.x, new Map()), name = nameOf(p);
    const v = {
      kind: p.kind, side: p.side, title: name, method: p.method, name: p.name.map((x) => (typeof x === 'string' ? x : { hole: typeof x.param === 'string' ? x.param : x.param?.n ?? null })),
      at: { path: p.at.path, line: p.at.line }, handler: f ? this.place(f, gives ? name : '') : null, how: 'read',
    };
    let shape;
    Object.defineProperty(v, 'shape', { enumerable: true, get: () => (shape ||= this.shapeOf(p)) });
    kept.set(p, v);
    return v;
  }
  /** A function written into a call has no name; one that handles a route goes by the route's. */
  place(f, title = '') { return { path: this.r.owners.get(f).mod.path, name: f.name ? f.q : title, start: f.start, end: f.end }; }

  /** The other side of a port: [{ port, how }]. */
  across(p) { return this.links().filter((c) => (p.side === 'gives' ? c.to : c.from) === p && c.from && c.to).map((c) => ({ port: p.side === 'gives' ? c.from : c.to, how: c.how })); }

  impact(lines, options) {
    const got = impact(this, lines, options), names = new Map(this.of('http').filter((p) => p.handler).map((p) => [p.handler, nameOf(p)]));
    // each step in the words of the code: who, what it does with the next one, and on which line
    const told = (way) => way.map(({ f, by, path, line, may }) => ({ name: f ? names.get(f) && !f.name ? names.get(f) : f.q : '', by, path, line, ...(may ? { may } : {}) }));
    return {
      functions: got.functions.map(({ f, far, way }) => ({ ...this.place(f, names.get(f)), far, way: told(way) })),
      ports: got.ports.map(({ port: p, way }) => ({ port: this.view(p), way: told(way), across: this.across(p).map((x) => ({ port: this.view(x.port), how: x.how })) })),
      unseen: { calls: got.unseen.map((u) => ({ path: u.mod.path, line: u.line, name: u.name })), left: got.left, ...this.blind() },
    };
  }

  /** What the ports of this project do not show: requests whose address is not written, those nobody here serves when they are too many to be mistakes, and libraries the table does not know. */
  blind() { const { unserved } = this.compared(), sure = new Set(alone(unserved, this)); return { elsewhere: unserved.filter((m) => !sure.has(m)).map((m) => ({ title: nameOf(m.from), path: m.from.at.path, line: m.from.at.line })), requests: this.links().filter((c) => c.how === 'unknown').map((c) => ({ path: c.from.at.path, line: c.from.at.line })), libraries: this.unknown }; }

  /** What does not fit; `changed(m)` says which are on the lines asked about. */
  misfits(changed) { const { out, unserved } = this.compared(); return [...out, ...alone(unserved, this, changed)]; }
  packageOf(path) { return (this.r.packages || []).filter((p) => p.dir === '.' || path.startsWith(`${p.dir}/`)).sort((a, b) => b.dir.length - a.dir.length)[0]?.dir ?? ''; }

  /** What fitted in another version of the project and does not in this one. */
  brokenSince(before) { return brokenSince(before.version(), this.version()); }
  version() {
    const { r } = this;
    return { links: this.links(), sides: this.sides(), homeOf: (p, link = p.chain[0]) => homeOf(r, link.site.x, new Map())?.q || '', nameOfHandler: (p) => this.served.called(p), fileOfHandler: (p) => (p.kept ? p.kept.handler : p.handler && r.owners.get(p.handler).mod.path) };
  }

  compared() { return this.wrong ||= misfits(this.links(), this.sides()); }

  /** What is known of either side of a connection, each worked out once. */
  sides() {
    if (this.both) return this.both;
    const once = (f) => { const kept = new Map(); return (p, method = '') => { if (!kept.has(p)) kept.set(p, new Map()); const m = kept.get(p); if (!m.has(method)) m.set(method, f(p, method || undefined)); return m.get(method); }; }, { served, uses, shapes } = (this.links(), this);
    return (this.both = {
      sends: once((p) => uses.sends(p)), expects: once((p) => uses.expects(p)), takes: once((p, method) => served.takes(p, method)), answers: once((p, method) => served.answers(p, method)), kindOf: (f) => shapes.kindOf(f), at: (s, names) => shapes.at(s, names), mentioned: (n, files) => this.mentioned(n, files),
      mayAnswer: (p, method) => served.mayAnswer(p, method), unread: served.unread, packageOf: (path) => this.packageOf(path),
    });
  }

  /** Is a name written anywhere in these files: as a field, a key or a text? */
  mentioned(n, files) {
    const kept = (this.words ||= new Map());
    for (const path of files) {
      if (!kept.has(path)) {
        const all = new Set(), seen = new Set();
        const walk = (v) => { if (!v || typeof v !== 'object' || seen.has(v)) return; seen.add(v); if (typeof v.n === 'string') all.add(v.n); if (typeof v.v === 'string') all.add(v.v); if (v.key) all.add(v.key); if (Array.isArray(v.p)) for (const x of v.p) if (Array.isArray(x)) all.add(x[0]); if (Array.isArray(v.keys)) for (const k of v.keys) all.add(k); if (v instanceof Map || v instanceof Set) return; for (const k in v) walk(v[k]); };
        walk(this.r.mods.get(path));
        kept.set(path, all);
      }
      if (kept.get(path).has(n)) return true;
    }
    return false;
  }

  /**
   * The shapes of a port in plain data: { fields: { name: { line, path, must, is } }, unknown: [{ why, path, line }], list }
   * or null when nothing is known. `unknown` says what could bring more fields.
   */
  shapeOf(p) {
    const s = this.sides(), plain = (x) => x && { fields: Object.fromEntries([...x.fields].map(([n, f]) => { const is = s.kindOf(f); return [n, { line: f.line, path: f.path, ...(f.must === undefined ? {} : { must: f.must }), ...(is ? { is } : {}) }]; })), unknown: x.open, ...(x.list ? { list: true } : {}) };
    if (p.side === 'gives') return { takes: plain(s.takes(p)), answers: plain(s.answers(p)) };
    const e = s.expects(p);
    return { sends: plain(s.sends(p)), expects: e && { ...plain(e), read: single(e.read.map(({ names, line, path }) => ({ field: spelled(names), line, path }))), ...(e.on?.length ? { on: e.on.map(({ names, ...x }) => ({ field: spelled(names), ...x })) } : {}) } };
  }
}
