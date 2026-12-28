// Where a value in a condition comes from: a field of the page, a key, the address, what is stored, an answer, a constant,
// the clock. It is followed through names, parameters, fields, functions that give it back and whatever holds it; each
// place that writes it counts, with that place, so that whoever wants to know what makes it so can ask for that line.
//
// A place to look from is { sheet, fn, via }: `via` is how the way led here (index.mjs), { sheet, fn, how, cx } from the
// inside out, so that a parameter is what this way gives it. Without one, whatever anybody gives it.
import { isScript } from '../ecma.mjs';
import { GIVES, KEEPS, LIBRARIES, LISTS, SURROUNDINGS } from '../ports/libraries.mjs';
import { ADDRESS, BEGINS, CHANCE, CHANGES, CLOCK, CONTEXTS, HOLDS, KEPT, KEYS, NAMED, PROPS, PURE, PUT_IN, ROUTERS, SAME, SETS, STORED, WORKED } from './tables.mjs';
import { nameOf, placeOf } from './names.mjs';

const ONE = '[]';     // any one of what is in a list
const STEPS = 2000;   // values looked at for one question; what is behind more than that is not known
const mark = (o, more) => Object.assign({ ...o }, more);
/**
 * An origin with the place that writes it. `into`: the fields that are written there, `rest`: those the value is still inside
 * of. Where a field itself was written stays its place (`there`), whatever the thing that has it was put into later:
 * `p.checked = true` is written there, and not where `p` was put into a list; so is `checked` in `list = [{ checked: false }]`
 * (`own`: it stands in an object written there). That other place is `held`.
 */
const wrote = (o, into, rest, more) => (o.there && rest.length ? mark(o, { held: more.set, ...(more.may ? { may: more.may } : {}) }) : mark(o, { ...more, own: false, there: rest.length ? !!o.own : into.length > 0 }));
/** A value taken over into another place is written there: `{ checked: p.checked }`. */
const copied = (l) => l.map((o) => mark(o, { there: false, own: true }));

export class Origins {
  constructor(ways, graph) {
    this.ways = ways; this.r = ways.r; this.graph = graph;
    this.kept = new Map();   // a value -> its answers: [{ need, l }], each for every way that has the steps it was asked of
    this.need = null; this.mine = null;
  }

  /** The origins of a value as it is written, each once. */
  from(v, cx, way = []) {
    const key = `${v.path}:${v.line}:${v.col}:${v.code}|${way.join('.')}`, steps = new Map();
    for (let x = cx.via; x; x = x.cx?.via) { const k = hopOf(x.sheet, x.fn); if (!steps.has(k)) steps.set(k, x); }
    if (!this.kept.has(key)) this.kept.set(key, []);
    const kept = this.kept.get(key), had = kept.find((k) => [...k.need].every(([hop, how]) => how === howOf(steps.get(hop))));
    if (had) return had.l;
    const { need, mine } = this;
    this.left = STEPS; this.need = new Map(); this.mine = new Set(steps.values());
    try {
      const l = once(this.of(v, cx, way, { seen: new Set(), active: new Set(), rows: new Set(), inner: false })).map(({ there: _, own: __, none: ___, ...o }) => o);
      kept.push({ need: this.need, l });
      return l;
    } finally { this.need = need; this.mine = mine; }
  }
  /**
   * What a name stands for, when it is given once: the expression, and where that is looked at from: { value, cx }, or null.
   * `const ready = a > 0 && b > 0`, `computed(() => a.value > 0)`, `$: ready = a > 0`, a getter, a function that is one expression.
   */
  meaning(v, cx) {
    if (v.op && v.op !== 'call') return null;
    if (v.op === 'call') {
      const c = callAt(cx.sheet, v), l = c ? this.ways.into(cx.sheet, c) : [];
      if (l.length === 1) return this.only(l[0].f, { how: { sheet: cx.sheet, fn: c.fn, at: c.at, call: c }, cx, title: `${v.path}:${v.line}:${v.col}<${cx.via?.title ?? ''}` });
      return c?.callee && !l.length ? this.meaning(c.callee, cx) : null;   // a value that is asked for by calling its name
    }
    const [root, fields] = v.e ? chain(v.e) : [];
    if (root?.k === 'this' && fields.length === 1) { const c = this.classAt(cx), f = c && cx.sheet.fns.find((x) => x.id && x.name === fields[0] && cx.sheet.fact(x)?.is?.prop && this.classAt({ sheet: cx.sheet, fn: x.id }) === c); return f ? this.only(cx.sheet.fact(f), null) : null; }
    if (root?.k !== 'name' || !(fields.length === 0 || (fields.length === 1 && fields[0] === 'value'))) return null;
    const { sheet } = cx;
    for (let f = sheet.fns[cx.fn]; f; f = sheet.fns[f.up]) {
      const i = (f.names || []).findIndex((l) => l.some((n) => n.name === root.n));
      if (i >= 0) {
        let x = cx.via;
        while (x && !(x.sheet === sheet && x.fn === f.id)) x = x.cx?.via;
        const arg = x?.how.call && !['list', 'then', 'effect', 'emit', 'set'].includes(x.how.by) && !f.names[i][0].way.length ? x.how.call.args[i] : null;
        return arg?.op ? { value: arg, cx: x.cx } : null;
      }
      const w = sheet.writes.filter((x) => x.op === 'is' && x.fn === f.id && x.names.some((n) => n.name === root.n));
      if (w.length) return w.length === 1 ? this.once(sheet, w[0], root.n, { ...cx, fn: f.id }) : null;
    }
    const m = this.r.mods.get(sheet.path), i = m?.imports.find((x) => x.as === root.n), [t] = i ? this.r.langs[m.lang].module(this.r, i, m) : [], s = t && this.ways.sheetOf(t.path), name = t?.exports?.get(i.name) ?? i?.name;
    const w = s ? s.writes.filter((x) => x.op === 'is' && !x.fn && x.names.some((n) => n.name === name)) : [];
    if (w.length === 1) return this.once(s, w[0], name, { sheet: s, fn: 0, via: null });
    const said = sheet.svelte ? index(sheet).writes.get(root.n) : null;
    return said?.length === 1 && !said[0].w.fn && said[0].w.op === '=' && said[0].w.value?.op ? { value: said[0].w.value, cx: { sheet, fn: 0, via: null } } : null;
  }
  /**
   * What was handed over for a value that is a parameter, or taken out of one, on the way that led here: { value, cx, way }
   * with the names still to be taken out of it, or null. `order.total` in `f(order)`, called with `f(state.cart)`: state.cart, ['total'].
   */
  over(v, cx) {
    const [root, fields] = v.e && !v.op ? chain(v.e) : [];
    if (root?.k !== 'name' || !cx.via) return null;
    const { sheet } = cx;
    for (let f = sheet.fns[cx.fn]; f; f = sheet.fns[f.up]) {
      const i = (f.names || []).findIndex((l) => l.some((n) => n.name === root.n));
      if (i < 0) { if (sheet.writes.some((x) => x.op === 'is' && x.fn === f.id && x.names.some((n) => n.name === root.n))) return null; continue; }
      let x = cx.via;
      while (x && !(x.sheet === sheet && x.fn === f.id)) x = x.cx?.via;
      if (!x || x.how.effect) return null;
      const way = [...f.names[i].find((n) => n.name === root.n).way, ...fields], { how } = x, el = how.el, at = x.cx.sheet === how.sheet ? x.cx : { sheet: how.sheet, fn: how.fn, via: null };
      if (el) return typeof way[0] === 'string' && el.is[way[0]] ? { value: el.is[way[0]], cx: { ...at, fn: el.fn ?? at.fn }, way: way.slice(1) } : null;
      if (how.by === 'sets') return i || !how.sets.value ? null : { value: how.sets.value, cx: at, way };
      const value = how.call && !['list', 'then', 'catch', 'effect', 'set', 'timer', 'shown', 'gone'].includes(how.by) ? how.call.args[how.by === 'emit' ? i + 1 : i] : null;
      return value ? { value, cx: at, way } : null;
    }
    return null;
  }
  /** The expression of a declaration nobody writes to afterwards. */
  once(sheet, w, name, cx) {
    if (!w.value?.op || w.each || w.names.find((n) => n.name === name).way.length) return null;
    const { value } = w, c = value.op === 'call' ? callAt(sheet, value) : null;
    if (c && this.ways.ends(sheet, c.fn, c.e.f).some((x) => x.k === 'outside' && WORKED[x.from]?.includes(nameOf(x)))) { const f = sheet.fns.find((x) => x.given?.in === 'arg' && x.given.call === c.id && !x.given.names.length); return f ? this.single(sheet, f, cx.via) : null; }
    if (c && sheet.svelte && /^\$derived\(/.test(c.code)) return c.args[0]?.op ? { value: c.args[0], cx } : null;
    const set = this.ways.aliases(sheet, name, w.fn).some((a) => { const { writes, calls } = index(a.sheet); return [...writes.get(a.name) || [], ...calls.get(a.name) || []].some((x) => this.ways.inScope(a.sheet, (x.w || x.c).fn, a.fn, a.name) && !(a.handed && x.w && !x.way.length)); });
    return set ? null : { value, cx: { ...cx, fn: w.fn } };
  }
  /** What a function gives back when that is one expression, on no condition. */
  only(f, via) { const mod = this.r.owners.get(f)?.mod, sheet = mod && this.ways.sheetOf(mod.path), g = sheet?.fns.find((x) => x.id && sheet.fact(x) === f); return g ? this.single(sheet, g, via && { sheet, fn: g.id, ...via }) : null; }
  single(sheet, g, via) { const l = sheet.returns.filter((x) => x.fn === g.id); return l.length === 1 && l[0].value?.op && !sheet.guards.some((x) => x.fn === g.id && x.block) ? { value: l[0].value, cx: { sheet, fn: g.id, via } } : null; }

  /** The places that write what this value is read from, but for the first: [{ sheet, fn, at, el }], `el` for a field of the page. */
  written(v, cx) {
    const out = new Map();
    for (const { wrote: w } of this.from(v, cx)) if (w && !w.first) out.set(`${w.sheet.path} ${w.at}`, w);
    return [...out.values()];
  }

  /** `on.seen`: what was looked at for this answer, each once; within what a place writes (`on.inner`) no other place counts. */
  of(v, cx, way, on) {
    if (!v) return [{ kind: 'constant', value: 'a function' }];
    const key = `${v.path}:${v.line}:${v.col}:${v.code}|${way.join('.')}|${cx.via?.title ?? ''}|${v.by ? 'by' : ''}`;
    if (on.seen.has(key)) return [];
    if (--this.left < 0) return on.seen.has('') ? [] : (on.seen.add(''), [unknown('too much leads there', v)]);
    on.seen.add(key);
    // the same words inside themselves: `node = node.next`
    const place = key.replace(/\|[^|]*\|/, '|');
    if (on.active.has(place)) return [];
    on.active.add(place);
    try { return this.look(v, cx, way, on); } finally { on.active.delete(place); }
  }
  look(v, cx, way, on) {
    const here = placeOf(v);
    if (v.pattern) return [{ kind: 'constant', value: v.code, ...here }];
    if (v.op === 'await') return this.of(v.of[0], cx, way, on);
    // `...(late && { note })`: what stands behind it, or nothing
    if (v.op === '&&' && way.length) return [...this.of(v.of.at(-1), cx, way, on), none(v)];
    if (v.op === '?' || v.op === '||' || v.op === '??') return (v.op === '?' ? v.of.slice(1) : v.of).flatMap((x) => this.of(x, cx, way, on));
    if (v.op === 'call') return this.call(v, cx, way, on);
    // (what is only compared with, or added, is nothing it comes from)
    if (v.op) { const l = v.of.flatMap((x) => this.of(x, cx, [], on)), from = l.filter((o) => o.kind !== 'constant'); return from.length ? from.map((o) => through(o, v)) : [{ kind: 'constant', value: v.code, ...here }]; }
    if (v.fields) return this.taken(v, cx, way, on);
    if (v.items) {
      const more = v.items.filter((x) => x?.spreads);   // `[...first, last]`: what is in one is in the other
      if (!way.length) return [{ kind: 'data', names: [], row: v, ...here }, ...more.flatMap((x) => this.of(x, cx, [], on))];
      if (typeof way[0] === 'string' && way[0] !== ONE) return [unknown(`${way[0]} of a list`, v)];
      return v.items.length ? (way[0] === ONE || more.length ? v.items : [v.items[way[0]]]).flatMap((x) => this.of(x, cx, x?.spreads ? way : way.slice(1), on)) : [{ kind: 'data', names: [], row: v, ...here }];
    }
    // `keys[event.which]`: one of these, and which one that says
    if (v.by) return [...this.of({ ...v, by: null }, cx, way, on), ...v.by.flatMap((x) => this.of(x, cx, [], on)).map((o) => through(o, v))];
    const { e } = v;
    if (!e || e.k === 'lit') return [{ kind: 'constant', value: e?.v ?? v.code, ...here }];
    const [root, fields] = chain(e);
    if (root?.k === 'name') return this.named(root.n, [...fields, ...way], cx, v, on);
    if (v.root) return this.of(v.root, cx, [...fields, ...way], on);
    if (root?.k === 'this' && fields.length) return this.ofObject([...fields, ...way], cx.sheet, this.classAt(cx), v, on) ?? this.outside(v, cx, way, on);
    return this.outside(v, cx, way, on);
  }
  /** Out of an object as it is written. */
  taken(v, cx, way, on) {
    // a store of one's own: `return { subscribe, add }`
    if (!way.length && v.fields.subscribe) return this.of(v.fields.subscribe, cx, way, on);
    if (!way.length) return [{ kind: 'data', names: [], row: v, ...placeOf(v) }];
    const [name, ...rest] = way;
    if (!Object.hasOwn(v.fields, name) && v.fields.subscribe) return this.of(v.fields.subscribe, cx, way, on);
    return this.merged(v.parts, v, cx, way, on);
  }
  /** A field out of what is put into one object, one after the other: the last one of its name goes over those before, and what may have it counts beside them. */
  merged(parts, v, cx, [name, ...rest], on) {
    const out = [], put = (x) => { const l = this.of(x, cx, rest, on); out.push(...(rest.length ? l : copied(l))); };
    for (const p of parts.toReversed()) {
      if (p.spread) { out.push(...this.of(p.spread, cx, [name, ...rest], on)); continue; }
      if (p.lost) { out.push(unknown('what is put in there', p.lost)); continue; }
      if ('any' in p) { put(p.any); continue; }
      if (name === ONE) put(p.value);
      else if (p.name === String(name)) { put(p.value); return out.filter((o) => !o.none); }
    }
    if (parts.some((p) => p.spread || p.lost)) return out;
    return name !== ONE ? [...out, none(v)] : out.length ? out : [{ kind: 'data', names: [], ...placeOf(v) }];
  }

  // ---- names
  named(name, way, cx, v, on) {
    const { sheet } = cx;
    for (let f = sheet.fns[cx.fn]; f; f = sheet.fns[f.up]) {
      for (const [i, l] of (f.names || []).entries()) for (const n of l) if (n.name === name) return this.param(sheet, f, i, [...n.way, ...way], cx, v, on);
      const w = sheet.writes.filter((x) => x.op === 'is' && x.fn === f.id && x.names.some((n) => n.name === name));
      if (w.length) return w.flatMap((x) => this.state(sheet, x, x.names.find((n) => n.name === name), way, { ...cx, fn: f.id }, on));
    }
    const m = this.r.mods.get(sheet.path), i = m?.imports.find((x) => x.as === name);
    if (i) return this.imported(m, i, way, v, on);
    if (sheet.made) {
      // `$: open = count > 0` declares its name; Vue's page part writes what it is given by its bare name
      const got = sheet.svelte ? this.puts(sheet, name, 0, way, null, on) : sheet.calls.some((c) => c.name === 'defineProps') ? this.prop(sheet, name, way, on) : [];
      if (got.length) return got;
    }
    if (sheet.fns.some((f) => f.name === name)) return [{ kind: 'constant', value: name, path: sheet.path }];
    // another script of the same page
    if (m && isScript(m)) for (const p of this.r.rooted.beside(sheet.path)) { const s = this.r.file(p) && this.ways.sheetOf(p), got = s ? this.top(s, name, way, v, on) : []; if (got.length) return got; }
    return this.library(null, name, way, v);
  }
  imported(m, i, way, v, on) {
    const files = this.r.langs[m.lang].module(this.r, i, m);
    if (!files.length) return this.library(i.from, i.name, way, v);
    const out = files.flatMap((x) => {
      const s = this.ways.sheetOf(x.path), [name, rest] = i.name === '*' ? [way[0], way.slice(1)] : [i.name, way];
      return s && name !== undefined ? this.top(s, x.exports?.get(name) ?? name, rest, v, on) : [];
    });
    return out.length ? out : [unknown(`${i.name} is not found in ${i.from}`, v)];
  }
  /** A name at the top of a file, or what that file hands on. */
  top(s, name, way, v, on) {
    const m = this.r.mods.get(s.path);
    if (s.writes.some((x) => x.op === 'is' && !x.fn && x.names.some((n) => n.name === name)) || m?.imports.some((x) => x.as === name) || s.fns.some((f) => f.name === name)) return this.named(name, way, { sheet: s, fn: 0, via: null }, v, on);
    for (const i of m?.stars || []) for (const t of this.r.langs[m.lang].module(this.r, i, m)) { const x = this.ways.sheetOf(t.path), got = x ? this.top(x, name, way, v, on) : []; if (got.length) return got; }
    return [];
  }

  /** A declared name: what it is declared with, and all that is written to it later. */
  state(sheet, w, n, way, cx, on) {
    // `{#each rows as row, i}`, `v-for="(row, i) in rows"`
    if (w.each && sheet.made && n.way[0] === 1) return [unknown('a place in a list', w)];
    const scope = { sheet, fn: w.fn, via: cx.via }, whole = [...(w.each && sheet.made ? n.way.slice(1) : n.way), ...way], begins = (l) => l.map((o) => mark(o, { set: o.set || placeOf(w), wrote: o.wrote || { sheet, fn: w.fn, at: w.at, first: true } }));
    const made = w.value?.op === 'call' ? sheet.calls.find((c) => c.line === w.value.line && c.col === w.value.col) : null, holds = made && this.holder(made, sheet);
    if (holds?.set) {
      if (whole[0] !== 0) return [{ kind: 'constant', value: n.name, ...placeOf(w) }];
      const setter = w.names.find((x) => x.way[0] === 1)?.name;
      return [...begins(this.begin(sheet, made, whole.slice(1), scope, on)), ...(setter ? this.puts(sheet, setter, w.fn, whole.slice(1), { set: holds.set }, on) : []), ...this.inRows(sheet, n.name, w.fn, whole.slice(1), null, on)];
    }
    if (holds) {
      const { field } = holds, reads = whole[0] === field ? whole[1] : whole[0];
      // `<input ref={box}>`, `<input ref="box">`, then `box.current.value`
      if (field && PUT_IN.has(reads) && whole.length > 1) { const l = sheet.els.filter((el) => el.is.ref?.code === n.name || el.attrs.ref === n.name); if (l.length) return l.map((el) => ({ kind: 'field', on: elementOf(el), reads, ...placeOf(w) })); }
      const parts = !field && ['subscribe', 'set', 'update'].includes(n.way[0]), rest = (field && whole[0] === field) || parts ? whole.slice(1) : whole;
      // `const { subscribe, set, update } = writable(0)`
      if (parts) return [...begins(this.begin(sheet, made, rest, scope, on)), ...w.names.filter((x) => x.way[0] === 'set' || x.way[0] === 'update').flatMap((x) => this.puts(sheet, x.name, w.fn, rest, { set: {} }, on))];
      return [...begins(this.begin(sheet, made, rest, scope, on)), ...this.puts(sheet, n.name, w.fn, rest, field, on)];
    }
    const later = n.way.length ? [] : this.puts(sheet, n.name, w.fn, way, null, on);
    if (sheet.svelte && w.out) later.push(...this.prop(sheet, n.name, way, on));
    if (!w.value) return later.length ? later : [{ kind: 'constant', value: undefined, ...placeOf(w) }];
    const begin = this.of(w.value, scope, w.each ? [ONE, ...whole] : whole, on);
    return later.length ? [...begins(begin), ...later] : begin;
  }
  /** Is this call one that makes a holder of a value? { field } where it stands, or { set } where a function comes with it. */
  holder(call, sheet) {
    for (const x of this.ways.ends(sheet, call.fn, call.e.f)) if (x.k === 'outside') {
      const n = nameOf(x);
      if (HOLDS[x.from]?.[n] !== undefined) return { field: HOLDS[x.from][n] };
      if (SETS[x.from]?.[n]) return { set: SETS[x.from][n] };
    }
    return sheet.svelte && /^\$(state|derived)\b/.test(call.code) ? { field: '' } : null;
  }
  /** What a holder begins with: its argument, or what a function there gives. */
  begin(sheet, call, way, cx, on) {
    const own = (i) => sheet.fns.find((f) => f.given?.in === 'arg' && f.given.call === call.id && f.given.i === i && !f.given.names.length);
    const from = this.ways.ends(sheet, call.fn, call.e.f).filter((x) => x.k === 'outside'), kept = from.map((x) => KEPT[x.from]?.[nameOf(x)]).find(Boolean);
    // `useReducer(reducer, given, load)`: the last one makes it
    const l = from.map((x) => BEGINS[x.from]?.[nameOf(x)]).find(Boolean), i = kept ? kept.first : l ? l.find((k) => k < call.e.a.length) ?? l.at(-1) : 0;
    if (kept) return [{ kind: 'stored', where: kept.where, key: this.said(call.args[kept.key], cx), ...placeOf(call) }, ...(i in call.args ? this.of(call.args[i], cx, way, on) : [])];
    if (!(i in call.args)) return [{ kind: 'constant', value: undefined, ...placeOf(call) }];
    const f = own(i);
    if (f) return sheet.returns.filter((x) => x.fn === f.id).flatMap((x) => this.of(x.value, { ...cx, fn: f.id }, way, on));
    const given = call.e.a?.[i], got = given?.k === 'name' ? this.ways.ends(sheet, cx.fn, given).flatMap((x) => (x.k === 'function' ? this.gives(x.f, null, way, on) : [])) : [];
    return got.length ? got : this.of(call.args[i], cx, way, on);
  }
  /** What a function gives back; `via` how it is called. */
  gives(f, via, way, on) {
    const mod = this.r.owners.get(f)?.mod, sheet = mod && this.ways.sheetOf(mod.path), g = sheet?.fns.find((x) => x.id && sheet.fact(x) === f);
    return g ? sheet.returns.filter((x) => x.fn === g.id).flatMap((x) => this.of(x.value, { sheet, fn: g.id, via: via && { sheet, fn: g.id, ...via } }, way, on)) : [];
  }

  /** All that writes to a name, under every name it goes by. `field`: where it stands in what holds it, or { set } when the name is a function that sets it. */
  puts(sheet, name, fn, way, field, on) {
    const out = [], put = (s, x, value, rest, el, fn = x.fn, may = false, into = []) => {
      const more = { ...(may ? { may } : {}), set: placeOf(x), wrote: { sheet: s, fn: x.fn, at: x.at, el } };
      if (el) out.push({ kind: 'field', on: elementOf(el), reads: x.reads, ...more });
      else out.push(...this.writes(value, { sheet: s, fn, via: null }, rest, on, x).map((o) => wrote(o, into, rest, more)));
    };
    for (const a of this.ways.aliases(sheet, name, fn)) {
      const s = a.sheet;
      if (field?.set) {
        for (const c of this.ways.named(s, a.name, a.fn, [])) {
          if (c.start) out.push({ kind: 'event', reads: '', on: c.start.on, set: placeOf(c.start), wrote: { sheet: c.sheet, fn: c.fn, at: c.at, el: c.el } });
          else if (c.call) {
            const l = c.call.args, i = field.set.last ? l.length - 1 : 0, at = l.slice(0, i).map((x) => x?.e?.v ?? ONE), given = c.sheet.fns.find((f) => f.given?.in === 'arg' && f.given.call === c.call.id && f.given.i === i);
            if (!at.every((x, k) => k >= way.length || x === way[k] || x === ONE)) continue;
            // `setOpen((open) => !open)`: what the function gives back
            for (const v of given && !l[i] ? c.sheet.returns.filter((x) => x.fn === given.id).map((x) => x.value) : [l[i]]) put(c.sheet, c.call, v, way.slice(at.length), null, given?.id);
          }
        }
        continue;
      }
      const { writes, calls } = index(s), own = (l) => (field && l[0] === field ? l.slice(1) : l), mine = (x) => this.ways.inScope(s, x.fn, a.fn, a.name);
      // the same field, one around it, or one inside it
      const meets = (l) => l.every((x, i) => i >= way.length || x === way[i] || x === ONE || way[i] === ONE);
      for (const { w, way: l } of writes.get(a.name) || []) if (meets(own(l)) && mine(w) && !(a.handed && !l.length)) {
        if (w.part) out.push(...(w.value === undefined ? [none(w)] : this.writes(w.value, { sheet: s, fn: w.fn, via: null }, way.slice(own(l).length), on, w).filter((o) => !o.none)).map((o) => wrote(o, own(l), way.slice(own(l).length), { set: placeOf(w), wrote: { sheet: s, fn: w.fn, at: w.at } })));
        else if (w.reads !== 'this') put(s, w, w.value, way.slice(own(l).length), w.op === 'bind' ? s.els[w.el] : null, w.fn, false, own(l));
        else if (PUT_IN.has(way[0])) out.push({ kind: 'field', on: elementOf(s.els[w.el]), reads: way[0], ...placeOf(w) });
      }
      for (const { c, way: l } of calls.get(a.name) || []) if (meets(own(l)) && mine(c)) {
        // of a holder of a library (`count.set(1)`) its table says it; of anything else it has to be the language's own list, Map or Set
        const known = field !== null && !own(l).length ? true : this.ways.own(s, c.fn, c.e);
        if (known === false) continue;
        // `count.update((n) => n + 1)`: what the function gives back
        const last = c.args.length - 1, f = c.args[last] ? null : s.fns.find((x) => x.given?.in === 'arg' && x.given.call === c.id && x.given.i === last);
        for (const v of f ? s.returns.filter((x) => x.fn === f.id).map((x) => x.value) : [c.args[last]]) put(s, c, v, c.name === 'set' || c.name === 'update' || c.name === 'next' ? way.slice(own(l).length) : [], null, f?.id, known === null);
      }
    }
    if (!field?.set) out.push(...this.inRows(sheet, name, fn, way, field, on));
    return out;
  }
  /** What is written to a field of one thing of a list, by whatever name that thing has there: `orders.map((order) => ... order.done = true)`. */
  inRows(sheet, name, fn, way, field, on) {
    const out = [], been = on.rows;   // each once in a question: rows are handed from list to list, and the ways between them would multiply
    for (const a of this.ways.aliases(sheet, name, fn)) for (const r of rows(a.sheet, this.ways).get(a.name) || []) {
      const at = field && r.way[0] === field ? r.way.slice(1) : r.way, one = way[at.length], rest = way.slice(at.length + 1), key = `${a.sheet.path} ${a.name} ${r.fn} ${r.names[0].name} ${way.join('.')}`;
      if (!rest.length || !(one === ONE || typeof one === 'number') || !at.every((x, i) => x === way[i]) || been.has(key) || !this.ways.inScope(a.sheet, r.fn, a.fn, a.name)) continue;
      been.add(key);
      for (const n of r.names) if (n.way.length < rest.length && n.way.every((x, i) => x === rest[i])) out.push(...this.puts(a.sheet, n.name, r.fn, rest.slice(n.way.length), null, on));
    }
    return out;
  }

  /** What a place puts there; each place that writes the value asked for answers for itself. */
  writes(value, cx, way, on, x) {
    const l = value ? once(this.of(value, cx, way, on.inner ? on : { seen: new Set(on.seen), active: on.active, rows: on.rows, inner: true })) : [];
    // `{ ...form, note }`: what is taken from the one before is not written here
    return l.length || on.inner || (value && way.length) ? l : [unknown(value ? 'set from what it was' : 'worked out where it is set', x)];
  }
  classAt({ sheet, fn }) { return this.ways.classOf(sheet, fn); }
  /** A field of an object: whatever its class `c` writes there, or null when that writes nothing. */
  ofObject(way, sheet, c, v, on) {
    const out = [];
    // of a part of the page that is a class: what it is given, and what it sets by itself
    if (way[0] === 'props' && c && way.length > 1) { const f = sheet.fns.find((x) => x.id && sheet.fact(x)?.name === 'render' && this.classAt({ sheet, fn: x.id }) === c); for (const x of f ? this.ways.runs(sheet, f.id) : []) if (x.el) out.push(...this.attr(x.sheet, x.el, way[1], way.slice(2), on)); }
    if (way[0] === 'state') for (const x of sheet.calls) if (x.name === 'setState' && x.on?.code === 'this' && this.classAt({ sheet, fn: x.fn }) === c) {
      const f = x.args[0] ? null : sheet.fns.find((y) => y.given?.in === 'arg' && y.given.call === x.id && !y.given.i), given = f ? sheet.returns.filter((y) => y.fn === f.id).map((y) => y.value) : [x.args[0]];
      for (const y of given) out.push(...this.writes(y, { sheet, fn: f?.id ?? x.fn, via: null }, way.slice(1), on, x).filter((o) => !o.none).map((o) => mark(o, { set: placeOf(x), wrote: { sheet, fn: x.fn, at: x.at } })));
    }
    for (const w of index(sheet).writes.get('this') || []) {
      if (!w.way.every((x, i) => i >= way.length || x === way[i]) || (c && (w.w.field ? w.w.line < c.start || w.w.line > c.end : this.classAt({ sheet, fn: w.w.fn }) !== c))) continue;
      const { w: x } = w;
      out.push(...(x.part && x.value === undefined ? [none(x)] : this.writes(x.value, { sheet, fn: x.fn, via: null }, way.slice(w.way.length), on, x)).filter((o) => !x.part || x.value === undefined || !o.none).map((o) => wrote(o, w.way, way.slice(w.way.length), { set: placeOf(x), wrote: { sheet, fn: x.fn, at: x.at, ...(x.field ? { first: true } : {}) } })));
    }
    return out.length ? out : null;
  }

  // ---- parameters
  param(sheet, f, i, way, cx, v, on) {
    let known = null;
    for (let x = cx.via; x && !known; x = x.cx?.via) if (x.sheet === sheet && x.fn === f.id) known = x;
    // the answer hangs on this step of the way; what a call on the way back brings in is the same on each
    if (this.need && (!known || this.mine.has(known))) this.need.set(hopOf(sheet, f.id), howOf(known));
    const out = (known ? [known.how.effect ?? known.how] : this.ways.runs(sheet, f.id)).flatMap((x) => this.handed(x, i, way, known?.how.effect ? null : known?.cx, v, on));
    return out.length ? out : [unknown(`nobody is seen who gives ${v.code}`, v)];
  }
  /** What the one that runs a function hands it. */
  handed(x, i, way, cx, v, on) {
    if (x.unseen) return [unknown(x.unseen, x)];
    if (x.binds) return i ? [] : [{ kind: 'field', on: elementOf(x.el), reads: x.binds.reads, ...placeOf(x.binds) }];
    if (x.start) return [this.event(x.start, way)];
    const at = cx?.sheet === x.sheet ? cx : { sheet: x.sheet, fn: x.fn, via: null }, { call } = x;
    if (x.el) return way.length ? this.attr(x.sheet, x.el, way[0], way.slice(1), on) : [];
    if (x.by === 'sets') return i ? [] : this.of(x.sets.value, at, way, on);   // `all.value = false` runs its setter with false
    if (!call) return [];
    const given = (n, rest) => (n in call.args ? this.of(call.args[n], at, rest, on) : [{ kind: 'constant', value: undefined, ...placeOf(call) }]);
    switch (x.by) {
      case 'list': { const reduce = LISTS.ecma[call.name] === 'all'; return i === (reduce ? 1 : 0) ? this.of(x.list, at, [ONE, ...way], on) : reduce && !i ? given(1, way) : [unknown('a place in a list', v)]; }
      case 'then': return x.throws ? [unknown('what went wrong', v)] : this.of(call.on, at, way, on);
      case 'catch': return [unknown('what went wrong', v)];
      case 'effect': return x.waits?.length && !i ? (x.waits.listed ? [x.waits[way[0]]] : x.waits).flatMap((w) => (w ? this.of(w.v, { ...at, fn: w.fn }, x.waits.listed ? way.slice(1) : way, on) : [])) : [unknown('what it was before', v)];
      case 'emit': return given(i + 1, way);
      case 'set': return [unknown('what it was before', v)];
      case 'timer': case 'shown': case 'gone': return [unknown('nothing is given', v)];
      default: return given(i, way);
    }
  }
  /** What an element of the project is given under a name. */
  attr(sheet, el, name, rest, on) {
    const dashed = String(name).replace(/([A-Z])/g, (c) => `-${c.toLowerCase()}`), got = el.is[name] || el.is[dashed];
    return got ? this.of(got, { sheet, fn: el.fn, via: null }, rest, on) : [{ kind: 'constant', value: el.attrs[name] ?? el.attrs[dashed], path: sheet.path, line: el.line, col: el.col }];
  }
  /** What a page file is given under a name by those that show it. */
  prop(sheet, name, way, on) { return this.ways.loaded(sheet).flatMap((x) => (x.el ? this.attr(x.sheet, x.el, name, way, on) : [])); }

  event({ event, on, path, line, col }, way) {
    const l = way.filter((x) => x !== 'nativeEvent' && x !== 'originalEvent'), at = { path, line, col };
    if (KEYS.has(l[0]) && /^key/.test(event || '')) return { kind: 'key', reads: l[0], on, ...at };
    if (/^(target|currentTarget|srcElement)$/.test(l[0]) && PUT_IN.has(l[1])) return { kind: 'field', on, reads: l[1], ...at };
    return { kind: 'event', reads: l.join('.'), on, ...at };
  }

  // ---- calls, and what is no part of the project
  call(v, cx, way, on) {
    const { sheet } = cx, c = callAt(sheet, v);
    if (!c) return v.of?.length ? v.of.flatMap((x) => this.of(x, cx, [], on)).map((o) => through(o, v)) : [unknown('not followed', v)];
    const targets = this.ways.into(sheet, c);
    if (targets.length) {
      const how = { sheet, fn: c.fn, at: c.at, call: c }, title = `${v.path}:${v.line}:${v.col}<${cx.via?.title ?? ''}`, out = title.split('<').indexOf(`${v.path}:${v.line}:${v.col}`, 1) > 0 ? [] : targets.flatMap(({ f }) => this.gives(f, { how, cx, title }, way, on));
      return out.length ? out.map((o) => through(o, v)) : [unknown(`what ${c.name} gives`, v)];
    }
    for (const x of this.ways.ends(sheet, c.fn, c.e.f)) if (x.k === 'outside') { const got = this.known(x, c, v, cx, way, on) || this.above(x, c, way, cx, on); if (got) return [got].flat(); }
    // a field of an object that is made here
    if (c.made && way.length) { const got = this.ends(cx, c.e, way, v, on); if (got) return got; }
    const form = c.on && ['get', 'getAll'].includes(c.name) ? this.formOf(c.on, cx, on) : null;
    if (form) return [{ ...form, on: { ...form.on, looked: { by: 'name', text: this.said(c.args[0], cx) } }, ...placeOf(v) }];
    if (c.made && c.name === 'FormData' && way.length) return [{ kind: 'field', on: { looked: { by: 'name', text: way[0] }, form: this.shownBy(c.args[0], cx, on) }, reads: 'value', ...placeOf(v) }];
    const holds = this.holder(c, sheet);
    if (c.callee && this.ways.ends(sheet, c.fn, c.e.f).some((x) => x.k === 'outside' && x.path.at(-1) === 0 && SETS[x.from]?.[x.name]?.called)) return this.of(c.callee, cx, way, on);
    if (holds && !holds.set) return this.begin(sheet, c, holds.field && way[0] === holds.field ? way.slice(1) : way, cx, on);
    // `request.then((answer) => answer.data)`: what the function gives
    const f = c.name === 'then' && sheet.fns.find((y) => y.given?.in === 'arg' && y.given.call === c.id && !y.given.i);
    if (f) return sheet.returns.filter((y) => y.fn === f.id).flatMap((y) => this.of(y.value, { ...cx, fn: f.id }, way, on));
    // a method of a value gives something of that value; a function of the language, something of what it is given
    const ends = c.on ? this.ways.ends(sheet, c.fn, c.on.e) : [], own = c.on && !ends.some((x) => x.k === 'outside' && !x.path.some((p) => p.call) && (x.from !== null || /^[A-Z]/.test(x.name))), inside = own && ['find', 'findLast', 'at', 'pop', 'shift'].includes(c.name) ? [ONE, ...way] : way;
    // what a library's thing gives (`schema.parse(text)`) is made of both
    const given = () => c.args.flatMap((y) => (y ? this.of(y, cx, way, on) : [])), from = own ? this.of(c.on, cx, inside, on) : [], theirs = own && ends.length && ends.every((x) => x.k === 'outside' && x.from !== null) ? given() : [];
    const got = own ? [...theirs, ...(theirs.length ? from.filter((o) => o.kind !== 'unknown') : from)] : PURE.has(c.name) || c.on ? given() : [];
    return got.length ? got.map((o) => (o.kind === 'address' && c.name === 'get' ? mark(o, { name: this.said(c.args[0], cx) }) : through(o, v))) : this.outside(v, cx, way, on);
  }
  /** Is this what a form had in it when it was read, `new FormData(form)`? */
  formOf(v, cx, on) {
    for (const x of this.ways.ends(cx.sheet, cx.fn, v.e)) if (x.k === 'outside' && x.from === null && nameOf(x) === 'FormData.()') {
      const { frame, call } = x.path[0], s = this.ways.sheetOf(frame.env.mod.path), c = s?.calls.find((y) => y.name === 'FormData' && y.row === call.line);
      return { kind: 'field', on: { form: c ? this.shownBy(c.args[0], { sheet: s, fn: c.fn, via: s === cx.sheet ? cx.via : null }, on) : null }, reads: 'value' };
    }
    return null;
  }
  /** The element a value is, when that is seen. */
  shownBy(v, cx, on) { return v ? this.of(v, cx, [], { ...on, seen: new Set() }).find((o) => o.on)?.on ?? null : null; }
  /** A field of an object of the project, as its class writes it; null when no object is seen, or nobody writes it. */
  ends({ sheet, fn }, e, way, v, on) {
    for (const x of this.ways.wide(sheet, fn, e)) if (x.k === 'object' && x.v.c) { const p = this.r.owners.get(x.v.c)?.mod.path, s = p && this.ways.sheetOf(p), got = s && this.ofObject(way, s, x.v.c, v, on); if (got) return got; }
    return null;
  }
  /** What a part of the page further up gives to all below it; null when that is not what this asks for. */
  above(x, c, way, { sheet }, on) {
    const n = nameOf(x), make = CONTEXTS[x.from]?.[n], give = NAMED[x.from]?.[n], out = [];
    if (make) for (const y of this.ways.ends(sheet, c.fn, c.e.a?.[0])) {
      const made = y.k === 'outside' && nameOf(y) === `${make}.()` && y.path.find((p) => p.call), s = made && this.ways.sheetOf(made.frame.env.mod.path), w = s?.writes.find((z) => z.op === 'is' && !z.fn && z.value && z.value.line === made.call.line);
      if (!w) continue;
      for (const a of this.ways.aliases(s, w.names[0].name, 0)) for (const el of a.sheet.els) if (el.tag === `${a.name}.Provider` || el.tag === a.name) out.push(...this.attr(a.sheet, el, 'value', way, on));
      if (!out.length) out.push(...this.begin(s, s.calls.find((z) => z.line === w.value.line && z.col === w.value.col), way, { sheet: s, fn: 0, via: null }, on));
    }
    if (give) for (const m of this.r.modules()) if ((m.imports || []).some((i) => i.from === x.from && i.name === give)) {
      const s = this.ways.sheetOf(m.path);
      for (const d of s?.calls || []) if (d.name === give && d.args[0]?.code === c.args[0]?.code && d.args.length > 1) out.push(...this.of(d.args[1], { sheet: s, fn: d.fn, via: null }, way, on));
    }
    return make || give ? (out.length ? out : null) : null;
  }
  /** A function of the browser or of a library that a table says something of. */
  known(x, c, v, cx, way, on) {
    const n = nameOf(x), here = placeOf(v);
    if (request(x)) return this.answer(v, way);
    if (x.from === null && way.length && n === 'Object.assign') return this.merged(c.args.map((y) => (y ? { spread: y } : { lost: c })), v, cx, way, on);
    if (x.from === null && way.length && n === 'Object.fromEntries') { const l = c.args[0]?.items; return l?.every((y) => y?.items?.length === 2) ? this.merged(l.map(({ items: [k, value] }) => (typeof k?.e?.v === 'string' ? { name: k.e.v, value } : { any: value })), v, cx, way, on) : [unknown('an object made of a list', v)]; }
    // a function that gives back what it is given, or what the function it is given gives back
    const same = KEEPS.ecma[x.from]?.[n] ?? SAME[x.from ?? 'language']?.[n], by = GIVES.ecma[x.from]?.[n];
    if (same !== undefined && c.args[same]) return this.of(c.args[same], cx, way, on);
    if (by !== undefined) { const f = cx.sheet.fns.find((y) => y.given?.in === 'arg' && y.given.call === c.id && y.given.i === by); if (f) return cx.sheet.returns.filter((y) => y.fn === f.id).flatMap((y) => this.of(y.value, { ...cx, fn: f.id }, way, on)); }
    if (x.from === null && PROPS.has(n)) return way.length ? this.prop(cx.sheet, way[0], way.slice(1), on) : [unknown('all this part of the page is given', v)];
    if (ROUTERS[x.from]?.[n]) return address(ROUTERS[x.from][n], way, here);
    if (x.from !== null) return null;
    if (STORED[n]) return { kind: 'stored', where: STORED[n], key: this.said(c.args[0], cx), ...here };
    if (CLOCK.includes(n)) return { kind: 'clock', ...here };
    if (CHANCE.includes(n)) return { kind: 'chance', ...here };
    if (/^document\.(querySelector|getElementById|getElementsBy)/.test(n)) return { kind: PUT_IN.has(way[0]) ? 'field' : 'unknown', ...(PUT_IN.has(way[0]) ? { reads: way[0] } : { why: 'how the page is' }), on: { looked: { by: n.split('.')[1], text: this.said(c.args[0], cx) } }, ...here };
    return null;
  }
  /** The text an argument is, or its code when it is not one. */
  said(v, cx) {
    if (!v) return null;
    const l = this.ways.ends(cx.sheet, cx.fn, v.e), [x, ...more] = l.length === 1 && l[0].k === 'param' ? this.of(v, cx, [], { seen: new Set(), active: new Set(), rows: new Set(), inner: true }) : [];
    if (x?.kind === 'constant' && !more.length) return typeof x.value === 'string' ? x.value.replace(/^(['"`])(.*)\1$/, '$2') : x.value;
    return l.length === 1 && l[0].k === 'written' && l[0].e.v !== undefined ? l[0].e.v : v.code;
  }

  answer(v, way) {
    this.ports ||= new Map(this.graph.ports().filter((p) => p.side === 'takes').map((p) => [`${p.at.path}:${p.at.line}`, p]));
    let p = null;
    for (let l = v.line; l <= (v.endLine ?? v.line) && !p; l++) p = this.ports.get(`${v.path}:${l}`);
    return { kind: 'answer', method: p?.method ?? null, route: p?.title ?? null, names: way.filter((x) => typeof x === 'string'), ...placeOf(v) };
  }
  library(from, name, way, v) {
    const here = placeOf(v), l = from === null && /^(window|globalThis|self)$/.test(name) ? way : [name, ...way];
    if (from !== null) return [ROUTERS[from]?.[name] ? address(ROUTERS[from][name], way, here) : unknown(`${name === 'default' || name === '*' ? '' : `${name} of `}${from}`, v)];
    if (['undefined', 'NaN', 'Infinity'].includes(l[0])) return [{ kind: 'constant', value: l[0], ...here }];
    const i = l[0] === 'location' ? 0 : l[0] === 'document' && l[1] === 'location' ? 1 : -1;
    if (i >= 0) return [{ kind: 'address', part: ADDRESS[l[i + 1]] || 'whole', name: null, ...here }];
    if (STORED[`${l[0]}.getItem`]) return [{ kind: 'stored', where: l[0], key: l[1] ?? null, ...here }];
    return [unknown(`${l.join('.')} of the browser`, v)];
  }
  /** Whatever the trace says of it, when nothing written in the files does. */
  outside(v, cx, way, on) {
    const field = way.length ? this.ends(cx, v.e, way, v, on) : null;
    return field || this.ways.ends(cx.sheet, cx.fn, v.e).map((x) => {
      if (x.k === 'written') return x.e.k === 'lit' && x.e.v !== undefined ? { kind: 'constant', value: x.e.v, ...placeOf(v) } : x.e.k === 'lit' ? unknown('worked out', v) : { kind: 'data', names: way, path: x.frame?.env.mod.path ?? v.path, line: x.e.line ?? null };
      if (x.k === 'nothing') return { kind: 'constant', value: undefined, ...placeOf(v) };
      if (x.k === 'function') return { kind: 'constant', value: x.f.name || 'a function', ...placeOf(v) };
      const asked = x.k === 'outside' && x.path.find((p, i) => p.call && request({ ...x, path: x.path.slice(0, i) }));
      if (asked) return this.answer({ path: asked.frame.env.mod.path, line: asked.call.line }, x.path.slice(x.path.indexOf(asked) + 1));
      if (x.k === 'outside') return unknown(`${nameOf(x) || x.name}${x.from ? ` of ${x.from}` : ' of the browser'}`, v);
      return unknown(x.k === 'param' ? `nobody is seen who gives ${v.code}` : 'not followed', v);
    });
  }
}

/** Each origin once, whatever was done to it on the way. */
function once(l) {
  const seen = new Set();
  return l.length < 2 ? l : l.filter((o) => { const k = [o.kind, o.path, o.line, o.col, o.reads, o.part, o.name, o.key, String(o.value), o.names?.join('.'), o.why, o.on?.line, o.on?.col, o.set?.path, o.set?.line, o.set?.col].join('|'); return !seen.has(k) && seen.add(k); });
}
/** What a field that is not there gives: `none` where another part of the object may have it. */
const none = ({ path, line, col }) => ({ kind: 'constant', value: undefined, none: true, path, line, col });
const unknown = (why, { path, line, col }) => ({ kind: 'unknown', why, path, line, col });
const through = (o, v) => mark(o, { through: [...o.through || [], { path: v.path, line: v.line, col: v.col, code: v.code }] });
export const elementOf = ({ tag, attrs, text, path, line, col }) => ({ tag, attrs, ...(text ? { text } : {}), path, line, col });
/** The call a value is. */
export const callAt = (sheet, v) => (v.other ? sheet.calls.find((x) => x.code === v.code.split('\n')[0]) : sheet.calls.find((x) => x.line === v.line && x.col === v.col && x.endLine === v.endLine && x.endCol === v.endCol));   // `other`: written in another version of the file
/** A part of the address, as a router gives it: `route.params.id`, `useParams().id`. */
function address(part, way, here) {
  const l = way.filter((y) => y !== 0 && y !== 'value');
  if (part !== 'whole') return { kind: 'address', part, name: l[0] ?? null, ...here };
  return { kind: 'address', part: { params: 'path', query: 'query', name: 'path' }[l[0]] || ADDRESS[l[0]] || 'whole', name: l[1] ?? null, ...here };
}
/** What is written to in a file, and which lists and stores are changed, by the name it starts from; `this` for a field of an object. */
const hopOf = (sheet, fn) => `${sheet.path} ${fn}`;
/** How a function is run on a way, or null when it is not on it. */
const howOf = (x) => (x ? `${x.how.sheet?.path} ${x.how.at} ${x.how.by || ''}` : null);
/** What a function of the language puts into the object it is given: `Object.assign(order, more)`, `Reflect.set(order, key, value)`, `Object.defineProperty(order, key, { value })`. */
function partsPut(c) {
  const { path, line, col, endLine, endCol, fn, at } = c, [to, key, value] = c.args, place = { path, line, col, endLine, endCol, fn, at }, under = (v) => [{ ...place, to: { e: { k: 'sub', o: to.e, i: null, ...(typeof key?.e?.v === 'string' ? { key: key.e.v } : {}) } }, value: v }];
  if (!to?.e || !['Object', 'Reflect'].includes(c.on?.code)) return [];
  if (c.name === 'assign') return c.args.slice(1).map((v) => ({ ...place, to, value: v }));
  if (c.name === 'defineProperty') return under(value?.fields?.value ?? null);
  return c.name === 'set' && c.on.code === 'Reflect' ? under(value ?? null) : [];
}
export function index(sheet) {
  if (sheet.roots) return sheet.roots;
  const writes = new Map(), calls = new Map(), put = (m, e, x) => { const [root, way] = chain(e), n = root?.k === 'name' ? root.n : root?.k === 'this' && way.length ? 'this' : null; if (!n) return; if (!m.has(n)) m.set(n, []); m.get(n).push({ ...x, way }); };
  for (const w of sheet.writes) if (w.op !== 'is' && w.to.e) put(writes, w.to.e, { w });
  for (const w of [...sheet.drops, ...sheet.calls.flatMap(partsPut)]) if (w.to.e) put(writes, w.to.e, { w: { ...w, part: true } });
  for (const c of sheet.calls) if (CHANGES.has(c.name) && c.on?.e) for (const e of either(c.on.e)) put(calls, e, { c });
  return (sheet.roots = { writes, calls });
}
/** The names one thing of a list goes by, by the name of the list: Map name -> [{ way, names, fn }]: `orders.filter(open).map((order) => ...)`, `for (const order of orders)`, `const first = orders.find(...)`. */
function rows(sheet, ways) {
  if (sheet.rowNames) return sheet.rowNames;
  const out = new Map(), kind = (e) => (e?.k === 'call' && e.f?.k === 'attr' ? LISTS.ecma[e.f.n] : null);
  const put = (e, names, fn) => {
    let x = e;
    while (kind(x) === 'same') x = x.f.o;
    const [root, way] = chain(x);
    if (root?.k !== 'name' || !names?.length) return;
    if (!out.has(root.n)) out.set(root.n, []);
    out.get(root.n).push({ way, names, fn });
  };
  for (const f of sheet.fns) { const c = f.given?.in === 'arg' && !f.given.i && !f.given.names.length ? sheet.calls[f.given.call] : null, how = c?.on?.e && LISTS.ecma[c.name]; if (how && ways.own(sheet, c.fn, c.e) !== false) put(c.on.e, f.names?.[how === 'all' ? 1 : 0], f.id); }
  // (Vue: `(order, i) in orders`)
  for (const w of sheet.writes) if (w.op === 'is' && w.value?.e) { if (w.each) put(w.value.e, sheet.made ? w.names.filter((n) => n.way[0] !== 1).map((n) => (n.way[0] === 0 ? { ...n, way: n.way.slice(1) } : n)) : w.names, w.fn); else if (kind(w.value.e) === 'one') put(w.value.e.f.o, w.names, w.fn); }
  return (sheet.rowNames = out);
}
/** Is this a function that asks a server? */
function request(x) {
  let y = x.from === null ? SURROUNDINGS.ecma[x.name] : LIBRARIES.ecma[x.from]?.[x.name];
  for (const p of x.path) y = p.call ? y?.makes : y?.has?.[p];
  return !!y?.request;
}
/** `(daily ? one : other)`: each it can be. */
const either = (e) => (e?.k === 'any' ? e.e.flatMap(either) : e?.k === 'cast' ? either(e.e) : [e]);
/** What an expression starts from, and the fields taken out of it: `a.b[0].c` is a, [b, 0, c]. */
function chain(e) {
  const l = [];
  let x = e;
  for (; x?.k === 'attr' || x?.k === 'sub'; x = x.o) l.unshift(x.k === 'attr' ? x.n : x.key ?? (typeof x.i === 'number' ? x.i : ONE));
  return [x, l];
}
