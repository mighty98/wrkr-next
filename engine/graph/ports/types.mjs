// The fields a declared type has: interfaces and object types, TypedDicts and models, structs with their tags.
//
// Types say more than code does: which fields there are, which may be left out, and what each is. They are asked first;
// what is only written or read counts where there is no type.
import { STARS } from '../units.mjs';
import { MODELS } from './servers.mjs';


/** Names a language has for its plain kinds. */
const PLAIN = {
  str: 'string', int: 'number', float: 'number', bool: 'boolean', dict: 'object', list: 'list', tuple: 'list',
  string: 'string', int8: 'number', int16: 'number', int32: 'number', int64: 'number', uint: 'number', uint8: 'number', uint16: 'number', uint32: 'number', uint64: 'number', float32: 'number', float64: 'number', number: 'number', boolean: 'boolean',
};

export const empty = () => ({ fields: new Map(), open: [], list: false });
export const unseen = (why, at = null) => ({ fields: new Map(), open: [{ why, ...at }], list: false });
export const isClosed = (s) => !!s && !s.open.length;

/** The shapes a value can have, each for itself: an order, or a message why there is none. */
export const each = (s) => s.any || [s];
/** A list of things of this shape. */
export const listOf = (s) => ({ ...s, list: true, any: undefined });
/** Either of two shapes: a field that only one of them has may be missing. */
export function either(a, b) {
  const out = { fields: new Map(), open: [...a.open, ...b.open], list: a.list && b.list, renames: a.renames || b.renames, any: [...each(a), ...each(b)] };
  for (const [n, f] of a.fields) { const g = b.fields.get(n); out.fields.set(n, { ...f, must: g ? f.must === false || g.must === false ? false : f.must && g.must : false, is: g && f.is !== g.is ? undefined : f.is }); }
  for (const [n, g] of b.fields) if (!a.fields.has(n)) out.fields.set(n, { ...g, must: false });
  return out;
}
/** Both of two shapes in one, the second over the first. */
export const with_ = (a, b) => ({ fields: new Map([...a.fields, ...[...b.fields].map(([n, f]) => [n, f.must === false && a.fields.get(n)?.must ? { ...f, must: true } : f])]), open: [...a.open, ...b.open], list: a.list || b.list, renames: a.renames || b.renames });

export class Types {
  constructor(trace) { this.trace = trace; this.r = trace.r; this.kept = new Map(); }

  /** The shape a type says a value has, seen from an environment; null when it says nothing of fields. */
  shape(t, env, on = new Set()) {
    if (!t || on.size > 40) return null;
    const got = this.look(t, env, on);
    return got && t.cut ? t.cut.reduce(cut, got) : got;
  }

  look(t, env, on) {
    switch (t.k) {
      case 'seq': { const s = this.shape(t.t, env, on); return s && listOf(s); }
      case 'wait': return this.shape(t.t, env, on);
      case 'obj': return t.typed ? this.literal(t, env) : null;
      case 'or': {
        const l = t.t.map((x) => this.shape(x, env, on)).filter(Boolean);
        if (!l.length) return null;
        return t.all ? { ...l.reduce(with_), open: [...l.flatMap((x) => x.open), ...(l.length < t.t.length ? [{ why: 'part of a type that cannot be read' }] : [])] } : l.reduce(either);
      }
      case 't': return this.named(t, env, on);
      default: return null;
    }
  }

  literal(t, env) {
    const out = empty();
    for (const [n, x, how] of t.p) out.fields.set(n, { line: how?.line || 0, path: env.mod.path, must: !how?.opt, is: how?.is || this.kindOf(x, env), t: x, env });
    return out;
  }

  named(t, env, on) {
    const key = `${t.n} ${env.id}`;
    if (on.has(key) || PLAIN[t.n]) return null;
    const next = new Set([...on, key]), path = t.n.split('.');
    if (path.length === 1) for (const s of this.entries(path[0], env)) {
      if (s.type) return this.shape(s.type, s.env, next);
      if (s.outside) return unseen(`the type ${t.n} of ${s.outside}`);
    }
    const insts = [...this.r.type(t, env)].filter((v) => v.k === 'inst');
    const l = insts.map((v) => this.ofClass(v) || (v.c.under ? this.shape(v.c.under, this.r.classEnv(v.c), next) : null)).filter(Boolean);
    if (l.length) return l.reduce(either);
    const out = this.trace.ask(() => this.trace.typed(t, this.trace.frame(env)))[0];
    return out?.k === 'outside' ? unseen(`the type ${t.n} of ${out.from}`) : null;
  }

  /** What a name of a type stands for where it is written as another name for a type: [{ type, env } | { outside }]. */
  entries(n, env, seen = new Set()) {
    this.trace.note(env.mod, n);
    for (let e = env; e; e = e.up) { const b = this.r.table(e.fn).get(n); if (b && (e.fn !== e.mod || b.length)) return this.follow(b, e, seen); }
    const b = env.fn === env.mod || !env.mod.lambdas ? null : this.r.table(env.mod).get(n);
    return b ? this.follow(b, this.r.env(env.mod), seen) : [];
  }
  follow(b, env, seen) {
    return b.flatMap((s) => {
      if (s.k === 'type') return [{ type: s.t, env }];
      if (s.k !== 'import' || seen.has(s.i) || s.i.name === '*') return [];
      seen.add(s.i);
      return env.lang.module(this.r, s.i, env.mod).filter((m) => m.path).flatMap((m) => { const home = this.holder(m, s.i.name); return home ? this.follow(this.r.table(home[0]).get(home[1]) || [], this.r.env(home[0]), seen) : []; });
    });
  }
  holder(m, n, seen = new Set()) {
    if (seen.has(m)) return null;
    seen.add(m);
    const own = m.exports?.get(n) ?? n;
    for (const x of [n, own, ...(m.stars?.length ? [STARS] : [])]) this.trace.note(m, x);
    if (this.r.table(m).has(own)) return [m, own];
    for (const s of m.stars || []) for (const t of this.r.langs[m.lang].module(this.r, s, m)) { const x = t.path && this.holder(t, n, seen); if (x) return x; }
    return null;
  }

  /** The fields of a class that stands for data: an interface, a model, a struct. null for a class that does things. */
  ofClass(v) {
    for (const b of this.r.line(v)) this.trace.noteCode(b.c);
    if (this.kept.has(v.c)) return this.kept.get(v.c);
    this.kept.set(v.c, null);
    const { mod } = this.r.owners.get(v.c), out = mod.lang === 'ecma' ? this.interface(v) : mod.lang === 'python' ? this.model(v) : mod.lang === 'go' ? this.struct(v) : null;
    this.kept.set(v.c, out);
    return out;
  }

  interface(v) {
    const { r } = this, out = empty();
    if (v.c.kind === 'enum') return null;
    for (const b of r.line(v).toReversed()) {
      const { mod } = r.owners.get(b.c), env = r.classEnv(b.c, b);
      if (b.c.open) out.open.push({ why: 'any name is a field of it', path: mod.path, line: b.c.start });
      for (const f of b.c.fields || []) if (!f.static && !(f.e && !f.t && !f.is && f.e.e?.k === 'fn')) out.fields.set(f.n, { line: f.line || b.c.start, path: mod.path, must: !f.opt, is: f.is || this.kindOf(f.t, env), t: f.t, env });
      for (const t of b.c.bases || []) if (t && !r.type(t, env).size) {
        // `extends Omit<Base, 'id'>` of a type of the project, or something of a library
        const more = this.shape(t, env); if (more) { for (const [n, f] of more.fields) if (!out.fields.has(n)) out.fields.set(n, f); out.open.push(...more.open); } else out.open.push({ why: `it extends ${t.n || 'something'}`, path: mod.path, line: b.c.start });
      }
    }
    return out;
  }

  /** A TypedDict or a pydantic model: a class whose line ends in one of those. */
  model(v) {
    const { r, trace } = this, line = r.line(v), ends = line.flatMap(({ c }) => (c.bases || []).map((t) => [c, trace.ask(() => trace.typed(t, trace.frame(r.classEnv(c))))[0]])).filter(([, x]) => x?.k === 'outside');
    const kind = ends.map(([, x]) => MODELS.python[x.from]?.[x.name]).find(Boolean);
    if (!kind) return null;
    const out = empty();
    for (const b of line.toReversed()) {
      const { mod } = r.owners.get(b.c), env = r.classEnv(b.c, b), partial = b.c.kw?.total === 'False';
      for (const f of b.c.fields || []) {
        const t = f.e?.k === 'join' ? f.e.of.find((x) => x.k === 'type')?.t : null, given = f.e?.k === 'join' ? f.e.of.some((x) => x.k === 'fallback') : !!f.e;
        if (f.e?.k !== 'join' || f.n.startsWith('_')) continue;
        out.fields.set(f.n, { line: f.line || t?.l || b.c.start, path: mod.path, must: !(partial || t?.opt || given), is: this.kindOf(t, env), t, env });
      }
    }
    if (ends.some(([, x]) => !MODELS.python[x.from]?.[x.name] && x.from !== 'typing')) out.open.push({ why: 'it extends something of a library' });
    return out;
  }

  struct(v) {
    const { r } = this, out = empty();
    if (v.c.kind !== 'struct') return null;
    // one that writes its own text says nothing of it
    if (r.held(v, 'MarshalJSON').length || r.held(v, 'MarshalText').length) return unseen(`what ${v.c.name} makes of itself`);
    for (const b of r.line(v).toReversed()) {
      const { mod } = r.owners.get(b.c), env = r.classEnv(b.c, b), embedded = new Set((b.c.bases || []).map((t) => t?.n?.split('.').pop()));
      for (const f of b.c.fields || []) {
        const said = /\bjson:"([^"]*)"/.exec(f.tag || '')?.[1]?.split(',');
        if (!/^[A-Z]/.test(f.n) || said?.[0] === '-' || (embedded.has(f.n) && !said?.[0])) continue;
        out.fields.set(said?.[0] || f.n, { line: f.line || b.c.start, path: mod.path, must: undefined, given: !said?.includes('omitempty'), is: this.kindOf(f.t, env), t: f.t, env, any: !said?.[0], as: f.n });
      }
    }
    return out;
  }

  /** Is it a map, by its own name or another? What is in one says no type. */
  isMap(t, env) { return t.k === 'map' || (t.k === 't' && !PLAIN[t.n] && [...this.r.type(t, env)].some((v) => v.k === 'inst' && v.c.under && this.isMap(v.c.under, this.r.classEnv(v.c)))); }

  /** The plain kind of a type: 'string', 'number', 'boolean', 'list', 'object', or undefined. */
  kindOf(t, env) {
    if (!t) return undefined;
    if (t.k === 'seq' || t.k === 'tup') return 'list';
    if (t.k === 'map' || t.k === 'obj') return 'object';
    if (t.k === 'wait') return this.kindOf(t.t, env);
    if (t.k === 'or') { const l = new Set(t.t.filter(Boolean).map((x) => this.kindOf(x, env))); return l.size === 1 ? [...l][0] : undefined; }
    if (t.k !== 't') return undefined;
    if (PLAIN[t.n]) return PLAIN[t.n];
    for (const s of t.n.includes('.') ? [] : this.entries(t.n, env)) if (s.type && s.type !== t) return s.type.k === 't' && s.type.n === t.n ? undefined : this.kindOf(s.type, s.env);
    const v = [...this.r.type(t, env)].find((x) => x.k === 'inst');
    if (!v) return undefined;
    if (v.c.under) return this.kindOf(v.c.under, this.r.classEnv(v.c));
    // (one that writes its own text can be a text itself)
    const s = v.c.kind === 'enum' ? null : this.ofClass(v);
    return s && (isClosed(s) || s.fields.size) ? 'object' : undefined;
  }
}

/** `Partial<T>`, `Omit<T, 'id'>` over the fields of T. */
function cut(shape, by) {
  const { how, keys } = by;
  const fields = new Map([...shape.fields].filter(([n]) => (how === 'Omit' ? !keys.includes(n) : how === 'Pick' ? keys.includes(n) : true)).map(([n, f]) => [n, how === 'Partial' ? { ...f, must: false } : how === 'Required' ? { ...f, must: true } : f]));
  // which names are left out may be worked out by another type
  return { ...shape, any: shape.any?.map((s) => cut(s, by)), fields, open: (how === 'Omit' || how === 'Pick') && !keys.length ? [...shape.open, { why: `fields left out by ${how}` }] : shape.open };
}

