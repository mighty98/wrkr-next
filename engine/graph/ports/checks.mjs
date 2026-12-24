// The fields a value is checked against where a library does the checking: a serializer class, a schema.
import { CHECKS } from './servers.mjs';
import { OBJECT } from './trace.mjs';
import { empty, unseen, with_ } from './types.mjs';

export class Checks {
  constructor(trace, types) { this.trace = trace; this.r = trace.r; this.types = types; this.kept = new Map(); }

  /** The fields a call takes out of the value it is given as `given`, or null when it is no such check. */
  of(e, given, at) {
    const { lang } = at.env.mod, how = CHECKS[lang];
    if (!how) return null;
    for (const x of this.trace.ends(e, at)) {
      if (x.k === 'object' && x.v.k === 'class' && how.classes) {
        const kind = this.kindOf(x.v.c, how.classes);
        if (!kind || !kind.at.some((a) => argument(e, a) === given)) continue;
        const s = this.serializer(x.v.c, kind);
        return argument(e, kind.partial) ? all(s, { must: false }) : s;
      }
      if (x.k === 'outside' && how.schemas?.[x.from] && how.schemas[x.from].check.includes(x.path.at(-1)) && e.args.indexOf(given) === 0) return this.schema({ ...x, path: x.path.slice(0, -1) }, how.schemas[x.from]);
    }
    return null;
  }

  kindOf(c, classes) {
    const { r, trace } = this;
    for (const b of r.line(r.inst(c))) for (const t of b.c.bases || []) for (const x of trace.ask(() => trace.typed(t, trace.frame(r.classEnv(b.c))))) if (x.k === 'outside' && classes[x.from]?.[x.name]) return classes[x.from][x.name];
    return null;
  }

  serializer(c, how) {
    for (const b of this.r.line(this.r.inst(c))) this.trace.noteCode(b.c);
    if (this.kept.has(c)) return this.kept.get(c);
    const { r, trace } = this, out = empty(), given = how.at.find((a) => a.startsWith('kw.')).slice(3);
    let own = false;
    this.kept.set(c, out);
    for (const b of r.line(r.inst(c)).toReversed()) {
      const { mod } = r.owners.get(b.c), at = trace.frame(r.classEnv(b.c));
      for (const f of b.c.fns || []) if (how.own.includes(f.name) || (f.is?.ctor && f.binds?.some((y) => y.to === given))) { own = true; out.open.push({ why: `its own ${f.name}`, path: mod.path, line: f.start }); }
      for (const t of b.c.bases || []) for (const x of trace.ask(() => trace.typed(t, at))) if (x.k === 'unknown') out.open.push({ why: 'it extends something that is not seen', path: mod.path, line: b.c.start });
      for (const f of b.c.fields || []) {
        const e = f.e?.k === 'expr' ? f.e.e : null;
        if (e?.k !== 'call' || !e.f) continue;
        for (const x of trace.ends(e.f, at)) {
          const name = x.k === 'outside' ? [x.name, ...x.path].at(-1) : null, own = x.k === 'object' && x.v.k === 'class';
          if (!(name && Object.hasOwn(how.kinds, name)) && !own && !(x.k === 'outside' && /^rest_framework/.test(x.from))) continue;
          const kw = e.kw || {}, may = Object.entries(how.optional).some(([k, v]) => kw[k] && (v === null || kw[k].t === v.toLowerCase()));
          if (kw.read_only?.t === 'true') { out.fields.delete(f.n); continue; }
          out.fields.set(f.n, { line: f.line || e.line, path: mod.path, must: !may, is: kw.many ? 'list' : name ? how.kinds[name] : this.kindOf(x.v?.c, { ...CHECKS.python.classes }) ? 'object' : undefined, loose: how.loose });
        }
      }
      // a ModelSerializer names its fields in a list
      const meta = (b.c.classes || []).find((k) => k.name === 'Meta')?.fields.find((f) => f.n === 'fields')?.e?.e;
      if (meta) for (const x of trace.ends(meta, at)) {
        const l = x.k === 'written' && Array.isArray(x.e.e) ? x.e.e : null;
        if (!l || l.some((y) => y?.v === undefined)) out.open.push({ why: 'fields taken from a model', path: mod.path, line: b.c.start });
        else for (const y of l) if (!out.fields.has(y.v)) out.fields.set(y.v, { line: b.c.start, path: mod.path, must: undefined, loose: how.loose });
      }
    }
    // it reads what it is given in its own way: a field can stand there under another name
    if (own) { out.renames = true; for (const [n, f] of out.fields) out.fields.set(n, { ...f, must: undefined }); }
    return out;
  }

  /** A schema as it is put together: `z.object({ ... }).partial().extend({ ... })`. */
  schema(x, how) {
    let out = null;
    const names = [x.name, ...x.path];
    for (let i = 0; i < x.path.length; i++) {
      const p = x.path[i], next = x.path[i + 1];
      if (p === OBJECT || p.call) continue;
      const call = next?.call;
      if (how.make.includes(p) && call && !(out && how.more.includes(p))) { out = this.fields(call, next.frame, how); if (how.open.includes(p)) out.open.push({ why: 'it lets other fields through' }); }
      else if (!out) { if (how.list.includes(p) && call) { const inner = this.trace.ends(argument(call, '0'), next.frame).find((y) => y.k === 'outside' && y.from === x.from); out = inner && this.schema(inner, how); if (out) out = { ...out, list: true }; } }
      else if (how.partial.includes(p)) out = all(out, { must: false });
      else if (how.open.includes(p)) out = { ...out, open: [...out.open, { why: 'it lets other fields through' }] };
      else if (how.more.includes(p) && call) {
        const arg = argument(call, '0'), inner = this.trace.ends(arg, next.frame).find((y) => y.k === 'outside' && y.from === x.from);
        out = with_(out, inner ? this.schema(inner, how) || unseen('another schema') : this.fields(call, next.frame, how));
      } else if (!how.same.includes(p)) out = { ...out, open: [...out.open, { why: `${p}` }] };
    }
    return out || unseen(`${names.filter((n) => typeof n === 'string').join('.')} is not read`);
  }

  fields(call, frame, how) {
    const out = empty();
    for (const x of this.trace.ends(argument(call, '0'), frame)) {
      if (x.k === 'nothing') continue;
      if (x.k !== 'written' || x.e.k !== 'obj') { out.open.push({ why: 'its fields are not written there', path: frame.env.mod.path, line: call.line }); continue; }
      if (x.e.spread?.length) out.open.push({ why: 'fields taken in from elsewhere', path: x.frame.env.mod.path, line: call.line });
      for (const [n, e] of x.e.p) {
        const ends = this.trace.ends(e, x.frame).filter((y) => y.k === 'outside'), steps = ends.flatMap((y) => [y.name, ...y.path].filter((p) => typeof p === 'string'));
        const kind = steps.find((p) => Object.hasOwn(how.kinds, p)), less = how.needs ? !steps.some((p) => how.needs.includes(p)) : steps.some((p) => how.less.includes(p));
        out.fields.set(n, { line: lineOf(e) || call.line, path: x.frame.env.mod.path, must: ends.length ? !less : undefined, is: kind && how.kinds[kind], loose: how.loose || steps.includes('coerce') });
      }
    }
    return out;
  }
}

const all = (s, how) => ({ ...s, fields: new Map([...s.fields].map(([n, f]) => [n, { ...f, ...how }])) });
export function argument(call, at) {
  const [first, ...rest] = at.split('.'), args = call.args || call.a || [];
  let e = first === 'kw' ? call.kw?.[rest.shift()] : args[+first];
  if (e) for (const n of rest) e = { k: 'attr', o: e, n };
  return e || null;
}
/** The line something is written on: its own, or that of the first thing in it. */
export function lineOf(v, deep = 0) {
  if (!v || typeof v !== 'object' || deep > 5) return 0;
  if (v.line) return v.line;
  for (const k in v) { const l = typeof v[k] === 'object' ? lineOf(v[k], deep + 1) : 0; if (l) return l; }
  return 0;
}
