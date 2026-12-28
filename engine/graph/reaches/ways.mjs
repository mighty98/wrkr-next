// Who runs a piece of code, going back: from the function it stands in to whoever calls that, or is given it, until there
// is an event of the page, or the page opening. A function is followed as a value: into an element that listens, a part of
// the page it is handed down to, a library that runs it (tables.mjs), a list that is gone through later.
import { HTML } from '../html.mjs';
import { LISTS, PUTS, WAITS } from '../ports/libraries.mjs';
import { nameOf, placeOf } from './names.mjs';
import { index } from './origins.mjs';
import { Page } from './page.mjs';
import { ACCESS, EMITTERS, LIFE, METHODS, PASSES, RUNS, SAME } from './tables.mjs';

const last = (code) => /([\w$]+)[^\w$]*$/.exec(code)?.[1];

const HANDS = 40;   // places something is handed on through before its way is given up: that is said

export class Ways extends Page {
  /**
   * @param sheetOf (path) => Sheet
   * @param users (function of the facts) => [{ path, line, unsure }], `unsure` a call of that name on something the graph could
   *   not see through
   * @param takers (path) => files that import it
   */
  constructor(trace, sheetOf, users, takers) {
    super();
    Object.assign(this, { trace, r: trace.r, sheetOf, users, takers, busy: new Map(), deep: 0, low: Infinity });
    this.kept = new Map(); this.ended = new Map(); this.widened = new Map(); this.entered = new Map(); this.names = new Map();   // answers, see `once`
  }

  frame(sheet, fn) { const f = this.outer(sheet, fn); return this.trace.frame(this.r.env(f || this.r.mods.get(sheet.path))); }
  /** The function of the facts around a place: one written in the page part of a file has none of its own. */
  outer(sheet, fn) { for (let f = sheet.fns[fn]; f && f.id; f = sheet.fns[f.up]) { const x = sheet.fact(f); if (x) return x; } return null; }
  ends(sheet, fn, e) { return e ? this.once(this.ended, e, () => this.trace.ends(e, this.frame(sheet, fn))) : []; }
  /** The same, and of a parameter what the callers give it: `new Game(Keyboard)` says what `new Input()` makes in there. */
  wide(sheet, fn, e, on = new Set()) {
    if (!e) return [];
    return this.once(this.widened, e, () => this.ends(sheet, fn, e).flatMap((x) => {
      if (x.k !== 'param' || on.has(x.p)) return [x];
      const mod = this.r.owners.get(x.fn)?.mod, s = mod && this.sheetOf(mod.path), f = s?.fns.find((y) => y.id && s.fact(y) === x.fn), more = new Set([...on, x.p]);
      const got = f ? this.callsOf(s, f).flatMap(({ sheet: t, call }) => {
        let l = call.e.a?.[x.i] ? this.wide(t, call.fn, call.e.a[x.i], more) : [];
        for (const p of x.path) l = p.call ? this.trace.ends({ ...p.call, f: { k: 'ends', l } }, p.frame) : l.flatMap((y) => this.trace.member(y, p));
        return l;
      }) : [];
      return got.length ? got : [x];
    }));
  }
  /** Is what is called here the language's own? true, false where it is something else, null where it is not known (ports/native.mjs). */
  own(sheet, fn, e) {
    const f = e?.k === 'call' ? e.f : e;
    if (f?.k === 'attr') return this.trace.native.owns(f.o, f.n, this.frame(sheet, fn));
    if (f?.k !== 'name') return null;
    const l = this.ends(sheet, fn, f);
    return l.every((x) => x.k === 'outside' && x.from === null && !x.path.length && x.name in globalThis) ? true : l.some((x) => x.k === 'function' || x.k === 'object') ? false : null;
  }
  /** Who calls a function of the facts: [{ e, frame }]. */
  callersOf(f) {
    const mod = this.r.owners.get(f)?.mod, s = mod && this.sheetOf(mod.path), g = s?.fns.find((x) => x.id && s.fact(x) === f);
    return g ? this.callsOf(s, g).map(({ sheet, call }) => ({ e: call.e, frame: this.frame(sheet, call.fn) })) : [];
  }
  /** The functions of the project a call runs. */
  into(sheet, call) {
    return this.once(this.entered, call, () => { const l = this.trace.into(call.e, this.frame(sheet, call.fn)); return l.length ? l : this.wide(sheet, call.fn, call.e.f).filter((x) => x.k === 'function' && x.f.params).map((x) => ({ f: x.f })); });
  }
  /** An answer worked out once. One that leads back to itself is empty there, and what was worked out on such a way is not kept. */
  once(m, key, work) {
    if (m.has(key)) return m.get(key);
    let on = this.busy.get(m);
    if (!on) this.busy.set(m, (on = new Map()));
    if (on.has(key)) { this.low = Math.min(this.low, on.get(key)); return []; }
    const deep = this.deep++, before = this.low;
    on.set(key, deep); this.low = Infinity;
    try {
      const l = work(), whole = this.low >= deep;
      if (whole) m.set(key, l);
      this.low = whole ? before : Math.min(before, this.low);
      return l;
    } finally { on.delete(key); this.deep--; }
  }

  /**
   * What makes a function run: [{ sheet, fn, at, by, ... }], the place that does, or { start } where it is an event. `by`
   * says how when it is no plain call; `call` is that place's call, for what it gives the function; `unseen` why nobody knows.
   */
  runs(sheet, id) {
    return this.once(this.kept, `${sheet.path} ${id}`, () => this.look(sheet, sheet.fns[id]));
  }
  look(sheet, f) {
    if (!f.id) return this.loaded(sheet);
    const to = f.given, out = [];
    // `set size(value) { ... }` runs wherever `box.size = 3` is written
    if (f.sets) return this.settled(f.method ? this.fieldWrites(sheet, f) : to?.in === 'name' && to.name ? this.writesTo(sheet, to.name, f.up, to.names) : [], f);
    // Svelte: `$euros = 5` is `euros.set(5)`, for whatever has a `set` and a `subscribe`
    if (to?.in === 'name' && to.name && to.names.length === 1 && to.names[0] === 'set') out.push(...this.writesTo(sheet, to.name, f.up, [], true));
    if (!to || to.in === 'name' || (to.in === 'store' && !/\bon[a-z]+$/.test(to.on.code))) {
      out.push(...this.byName(sheet, f));
      if (to?.in === 'name' && !out.length && !to.names.length) out.push({ unseen: `nobody is seen who calls ${f.name}`, ...f.place });
      return out;
    }
    if (f.method) return this.byName(sheet, f);
    return this.placed(sheet, to, f.up, f, [f.id]);
  }

  /** What becomes of a function, or of a name for one, that stands at a place. */
  placed(sheet, to, fn, f, on, names = to.names || []) {
    if (on.length > HANDS) return [{ unseen: `it is handed on more than ${HANDS} times`, ...(f?.place || sheet.fns[fn]?.place || { path: sheet.path, line: 1, col: 1 }) }];
    const here = (c, more = {}) => ({ sheet, fn: c.fn, at: c.at, call: c, ...more });
    switch (to.in) {
      case 'called': return [here(sheet.calls[to.call])];
      case 'return': return this.giving(sheet, fn, names, on);
      case 'default': return this.byFile(sheet.path);
      case 'name': if (!f && on.length) return to.name ? this.named(sheet, to.name, fn, on, names) : this.takenAt(sheet, on.at(-1), fn, names, on);
      // falls through
      case 'store': {
        if (to.in === 'store' && /\bon[a-z]+$/.test(to.on.code)) return [this.event(sheet, { event: /\bon([a-z]+)$/.exec(to.on.code)[1], on: this.target(sheet, this.fnOf(sheet, to.on), to.on.e?.o, to.on.code.replace(/\.on[a-z]+$/, '')), fn: this.fnOf(sheet, to.on), at: this.posOf(sheet, to.on), line: to.on.line, col: to.on.col })];
        return [];
      }
      case 'arg': return this.given(sheet, sheet.calls[to.call], to.i, names, f, on);
      case 'bound': return sheet.calls[to.call].name === 'bind' ? this.used(sheet, sheet.calls[to.call], on) : [here(sheet.calls[to.call])];
      case 'on': case 'is': return this.element(sheet, to, names, on);
      default: return [];
    }
  }
  posOf(sheet, v) { return (v.line - 1) * 1e6 + (v.col || 1) - 1; }
  fnOf(sheet, v) { return sheet.fnAt(this.posOf(sheet, v)).id; }

  /** What becomes of the result of a call: `onClick={toggle(open)}`, `const save = useCallback(...)`, `f.bind(this)`. */
  used(sheet, call, on) {
    const { to } = call;
    if (!to) return [];
    if (to.in === 'name' && to.name) return this.named(sheet, to.name, call.fn, on);
    if (to.in === 'return') return this.giving(sheet, call.fn, to.names, on);
    return this.placed(sheet, to, call.fn, null, [...on, call.at]);
  }
  /** The class a function is a method of, or is written in one. */
  classOf(sheet, fn) { const f = this.outer(sheet, fn); return (f && this.r.env(f).self?.c) || null; }
  /** Is a name, seen from a function, the one that belongs to `scope`: a function, or a class? */
  inScope(sheet, fn, scope, name) {
    if (typeof scope === 'object') return this.classOf(sheet, fn) === scope;   // a field of what a class makes
    for (let f = sheet.fns[fn]; f; f = sheet.fns[f.up]) {
      if (f.id === scope) return true;
      if (has(sheet).names.get(f.id)?.has(name)) return false;
    }
    return false;
  }
  /** Every name one thing goes by: where it is given back and taken apart, imported, or handed down to a part of the page or to a function (`handed`: the same thing, in a variable of its own). */
  aliases(sheet, name, fn) { return this.once(this.names, `${sheet.path} ${fn} ${name}`, () => this.others(sheet, name, fn)); }
  others(sheet, name, fn) {
    const out = [], put = (s, n, f, handed) => { if (s && n && !out.some((x) => x.sheet === s && x.name === n && x.fn === f)) out.push({ sheet: s, name: n, fn: f, ...(handed ? { handed } : {}) }); };
    // the parameter of a function of the project that gets it: what it is called there, `way` where it stands in what is given
    const into = (f, i, way) => { const o = f && this.r.owners.get(f)?.mod, t = o && this.sheetOf(o.path), g = t?.fns.find((x) => x.id && t.fact(x) === f); for (const n of g?.names?.[i] || []) if (String(n.way) === String(way) && !n.rest) put(t, n.name, g.id, true); };
    put(sheet, name, fn);
    for (const a of out) {
      const s = a.sheet;
      for (const g of s.gives) {
        if (g.code !== a.name || !this.inScope(s, g.fn, a.fn, a.name)) continue;
        if (g.to.in === 'return' && g.to.names.length) for (const x of this.takenApart(s, g.fn, g.to.names)) put(x.sheet, x.name, x.fn);
        if (g.to.in === 'is' && !g.to.names.length) { const p = this.partOf(s, s.els[g.to.el]); if (p?.page) put(this.sheetOf(p.page), g.to.name, 0); else if (p?.f) into(p.f, 0, [g.to.name]); }
        if (g.to.in === 'arg' && !g.to.names.length) for (const { f } of this.into(s, s.calls[g.to.call])) into(f, g.to.i, []);
      }
      if (a.fn) continue;
      const m = this.r.mods.get(s.path), as = [...[...m?.exports || []].filter(([, n]) => n === a.name).map(([n]) => n), ...(m?.exports.has(a.name) ? [] : [a.name])];
      for (const p of this.takers(s.path)) { const t = this.r.file(p); for (const i of t?.imports || []) if (as.includes(i.name) && this.r.langs[t.lang].module(this.r, i, t).includes(m)) put(this.sheetOf(p), i.as, 0); }
    }
    return out;
  }
  /** The names that callers of a function give what it gives back at `names`: `const { open } = useMenu()`. */
  takenApart(sheet, fn, names) {
    const out = [];
    for (const { sheet: s, call } of sheet.fns[fn].id ? this.callsOf(sheet, sheet.fns[fn]) : []) for (const w of s.writes) if (w.op === 'is' && w.value && w.fn === call.fn && this.covers(s, w.value, call.at)) for (const n of w.names) if (n.way.length === names.length && n.way.every((x, i) => String(names[i]) === String(x))) out.push({ sheet: s, name: n.name, fn: w.fn });
    return out;
  }
  covers(sheet, v, at) { return this.posOf(sheet, v) <= at && at <= (v.endLine - 1) * 1e6 + v.endCol; }
  /** Where a name of a function is used, called or handed on, in the function that has it and those written in it. */
  named(sheet, name, fn, on, names = []) {
    const within = (id) => this.inScope(sheet, id, fn, name), ways = names.map((_, i) => [[name, ...names.slice(0, i)].join('.'), names.slice(i)]), as = [name, ...names].join('.'), out = [];
    for (const c of has(sheet).called.get(as) || []) if (within(c.fn)) out.push({ sheet, fn: c.fn, at: c.at, call: c });
    for (const g of has(sheet).given.get(as) || []) if (within(g.fn) && !on.includes(g.at)) out.push(...this.placed(sheet, g.to, g.fn, null, [...on, g.at]));
    // what has it is handed on: `const Button = (props) => <button {...props} />`, `const [own, others] = splitProps(props)`, `return context`
    for (const [code, rest] of ways) for (const g of has(sheet).given.get(code) || []) {
      if (!within(g.fn) || on.includes(g.at)) continue;
      const seen = [...on, g.at];
      if (g.to.in === 'arg' && !g.to.names.length && this.handsOn(sheet, sheet.calls[g.to.call], g.to.i)) out.push(...this.result(sheet, sheet.calls[g.to.call], [...this.split(sheet, sheet.calls[g.to.call], rest), ...rest], seen));
      else out.push(...this.placed(sheet, g.to, g.fn, null, seen, [...g.to.names || [], ...rest]).filter((x) => !x.unseen));
    }
    // one of a list that is taken: `const Part = parts[i]`
    for (const [code, [i, ...rest]] of ways) if (typeof i === 'number') for (const g of sheet.gives) if (g.e?.k === 'sub' && textOf(g.e.o) === code && (g.e.i ?? i) === i && within(g.fn) && !on.includes(g.at)) out.push(...this.placed(sheet, g.to, g.fn, null, [...on, g.at], [...g.to.names || [], ...rest]).filter((x) => !x.unseen));
    // one of a list that is gone through: `parts.map((Part) => <Part />)`
    for (const [code, [i, ...rest]] of ways) if (typeof i === 'number') {
      for (const f of sheet.fns) { const c = f.given?.in === 'arg' && !f.given.i ? sheet.calls[f.given.call] : null; if (c && LISTS.ecma[c.name] && c.on?.code === code && this.own(sheet, c.fn, c.e) !== false && within(f.up) && !on.includes(c.at)) for (const n of f.names[0] || []) if (n.way.every((x, k) => String(x) === String(rest[k]))) out.push(...this.named(sheet, n.name, f.id, [...on, c.at], rest.slice(n.way.length))); }
      for (const w of sheet.writes) if (w.each && w.value?.code === code && within(w.fn) && !on.includes(w.at)) for (const n of w.names) if (n.way.every((x, k) => String(x) === String(rest[k]))) out.push(...this.named(sheet, n.name, w.fn, [...on, w.at], rest.slice(n.way.length)));
    }
    if (!names.length && /^[A-Z]/.test(name)) for (const el of sheet.els) if (el.tag === name && el.at !== undefined && within(el.fn)) out.push({ sheet, fn: el.fn, at: el.at, by: 'shown', el });
    if (names.length) for (const [i, el] of sheet.els.entries()) if (el.spread?.some((v) => v.code === name) && within(el.fn) && !on.includes(`${el.at} ${names[0]}`)) out.push(...this.element(sheet, { in: 'is', el: i, name: String(names[0]), line: el.line, col: el.col, names: [], spread: true }, names.slice(1), [...on, `${el.at} ${names[0]}`]));
    return out;
  }
  /** Does a function of a library give back what it is given there? */
  handsOn(sheet, call, i) { return this.ends(sheet, call.fn, call.e.f).some((x) => x.k === 'outside' && SAME[x.from]?.[nameOf(x)] === i); }
  /** `splitProps(props, ['kind'])` gives a list: first those named, then the others. */
  split(sheet, call, names) { if (call.name !== 'splitProps') return []; const l = call.args.slice(1), i = l.findIndex((a) => a?.items?.some((x) => x?.e?.v === names[0])); return [i < 0 ? l.length : i]; }
  /** What a function gives back at some names of it, used by whoever calls that function; `made` says by which call it came there. */
  giving(sheet, fn, names, on) {
    const g = sheet.fns[fn], fact = g.id ? sheet.fact(g) : null, out = [];
    if (!fact || on.includes(`${sheet.path} ${fn}`)) return [];
    const put = (call, l) => out.push(...l.map((x) => ({ ...x, made: [...x.made || [], { sheet, fn, call }] })));
    for (const { sheet: s, call } of this.callsOf(sheet, g)) {
      put(call, this.result(s, call, names, [...on, `${sheet.path} ${fn}`]));
    }
    return out;
  }
  /** What becomes of what a call gives back at some names of it. */
  result(sheet, call, names, on) {
    const { to } = call;
    if (!to) return [];
    if (!names.length) return this.used(sheet, call, on);
    if (to.in === 'name' && to.name) return this.named(sheet, to.name, call.fn, on, names);
    if (to.in === 'return' && !to.names.length) return this.giving(sheet, call.fn, names, on);
    return this.takenAt(sheet, call.at, call.fn, names, on);
  }
  /** What becomes of what stands at a place that is taken apart: `const { onClose, ...rest } = props`. */
  takenAt(sheet, at, fn, names, on) {
    return sheet.writes.flatMap((w) => (w.op === 'is' && w.value && w.fn === fn && this.covers(sheet, w.value, at) ? w.names.flatMap((n) => ((n.way.length || n.rest) && n.way.every((x, i) => String(names[i]) === String(x)) ? this.named(sheet, n.name, fn, on, names.slice(n.way.length)) : [])) : []));
  }

  /** The calls of a function that has a name, as they are written. */
  callsOf(sheet, f) {
    const fact = sheet.fact(f), out = [];
    if (!fact) return [];
    for (const { path, line, unsure } of this.users(fact)) {
      const s = this.sheetOf(path);
      if (!s) continue;
      const l = s.calls.filter((c) => c.row === line);
      if (unsure) { for (const c of l) if (c.name === fact.name && this.wide(s, c.fn, c.e.f).some((x) => x.k === 'function' && x.f === fact)) out.push({ sheet: s, call: c }); continue; }
      const own = l.filter((c) => c.name === fact.name), meant = own.length ? own : l.filter((c) => c.e?.f && [...this.r.targets(c.e.f, this.frame(s, c.fn).env)].some(([x]) => x === fact)), sure = meant.length || !fact.is?.ctor ? meant : l.filter((c) => c.made || c.name === 'super');
      for (const c of sure) if (!out.some((o) => o.call === c)) out.push({ sheet: s, call: c });
    }
    return out;
  }
  byName(sheet, f) {
    const fact = sheet.fact(f), out = [];
    if (!fact) return f.name ? this.named(sheet, f.name, f.up, [f.id]) : [];
    for (const { sheet: s, call } of this.callsOf(sheet, f)) out.push({ sheet: s, fn: call.fn, at: call.at, call });
    for (const { path, line, unsure } of this.users(fact)) {
      const s = unsure ? null : this.sheetOf(path);
      if (!s) continue;
      for (const g of s.gives) if (g.line === line && this.same(s, g, fact)) out.push(...this.placed(s, g.to, g.fn, null, [f.id, g.at]));
      for (const el of s.els) if (el.line === line && el.at !== undefined && last(el.tag) && this.partOf(s, el)?.f === fact) out.push({ sheet: s, fn: el.fn, at: el.at, by: 'shown', el });
    }
    // a part that is fetched when it is shown, and one that is a class: nobody calls it by its name
    if (!out.some((x) => x.by === 'shown') && (!f.method || LIFE.has(fact.name))) {
      const c = f.method ? this.r.owners.get(fact)?.cls : null, name = c ? c.name : fact.name;
      if (c) for (const { path, line, unsure } of this.users(c)) { const s = unsure ? null : this.sheetOf(path); for (const g of s?.gives || []) if (g.line === line && last(g.code) === c.name) out.push(...this.placed(s, g.to, g.fn, null, [f.id, g.at]).filter((x) => !x.unseen)); }
      if (/^[A-Z]/.test(name || '') || name === 'default') for (const p of new Set([sheet.path, ...this.takers(sheet.path)])) { const s = this.sheetOf(p); for (const el of s?.els || []) { const x = el.at === undefined ? null : this.partOf(s, el); if (x && (c ? x.c === c : x.f === fact)) out.push({ sheet: s, fn: el.fn, at: el.at, by: 'shown', el }); } }
    }
    if (!out.some((x) => x.sheet || x.start) && fact.name && (this.r.mods.get(sheet.path).exports.get('default') ?? 'default') === fact.name) out.push(...this.byFile(sheet.path));
    // written into the page part, where the graph sees a name and not who listens; or a name inside a function
    if (sheet.made || f.up) out.push(...this.named(sheet, f.name, f.up, [f.id]).filter((x) => !out.some((y) => y.sheet === x.sheet && y.at === x.at && y.at !== undefined)));
    const seen = new Set();
    return out.filter((x) => { const k = x.start ? `${x.start.event} ${x.start.path}:${x.start.line}:${x.start.col}` : x.unseen ? `${x.unseen} ${x.path}:${x.line}` : `${x.sheet.path} ${x.at} ${x.by || ''}`; return !seen.has(k) && seen.add(k); });
  }
  same(sheet, g, fact) { return last(g.code) === fact.name || this.ends(sheet, g.fn, g.e).some((x) => x.k === 'function' && x.f === fact); }

  // ---- written to
  /** Where a name is written to, at `way` of it, under every name it goes by. @param svelte by the name Svelte has for what a store holds */
  writesTo(sheet, name, fn, way, svelte = false) {
    const out = [];
    for (const a of this.aliases(sheet, name, fn)) {
      if (svelte && !a.sheet.svelte) continue;
      for (const { w, way: l } of index(a.sheet).writes.get(a.name) || []) {
        if (w.part || !this.inScope(a.sheet, w.fn, a.fn, a.name) || (svelte && !w.to.code.startsWith('$')) || (a.handed && !l.length)) continue;
        // (a page writes a holder without naming its field: `v-model="all"`)
        if (String(l) === String(way) || (a.sheet.made && !l.length)) out.push(this.sets(a.sheet, w));
      }
    }
    return out;
  }
  sets(sheet, w) { return w.op === 'bind' ? { ...this.typed({ sheet, el: sheet.els[w.el] }), binds: w } : { sheet, fn: w.fn, at: w.at, by: 'sets', sets: w }; }
  /** The same of a field of what a class makes. */
  fieldWrites(sheet, f) {
    const c = this.classOf(sheet, f.id), out = [];
    for (const s of new Set([sheet, ...this.takers(sheet.path).map((p) => this.sheetOf(p)).filter(Boolean)])) for (const w of s.writes) {
      const e = w.op === 'is' ? null : w.to?.e;
      if (e?.k !== 'attr' || e.n !== f.name) continue;
      if (e.o?.k === 'this' ? s === sheet && this.classOf(s, w.fn) === c : this.ends(s, w.fn, e.o).some((x) => x.k === 'object' && x.v.c === c)) out.push(this.sets(s, w));
    }
    return out;
  }
  settled(l, f) { return l.length ? l : [{ unseen: `nobody is seen who writes ${f.name === 'set' ? 'what it sets' : f.name}`, ...f.place }]; }

  // ---- given to somebody
  /** The function is the argument `i` of a call, at `names` in it when that is an object. */
  given(sheet, call, i, names, f, on) {
    const here = (more = {}) => ({ sheet, fn: call.fn, at: call.at, call, ...more }), { lang } = this.r.mods.get(sheet.path) || {}, callee = call.e?.f, out = [];
    if (!callee) return [];
    const ends = this.wide(sheet, call.fn, callee), m = callee.k === 'attr' ? callee.n : null;
    if (m === 'addEventListener' && i === 1) return this.listens(sheet, call, on);
    if (m === 'removeEventListener') return [];
    for (const x of ends) {
      if (x.k === 'outside') {
        const how = RUNS[x.from ?? 'language']?.[nameOf(x)] || (x.path.some((p) => p.call) && METHODS[x.from]?.[x.path.at(-1)]);
        if (how && (how.at ?? 0) === i && !names.length) { out.push(how.start ? { start: { event: how.start, on: null, ...placeOf(call) }, sheet, fn: call.fn, at: call.at } : here({ by: how.by, ...(how.on ? { waits: [{ v: call.on, fn: call.fn }] } : how.waits in call.args ? { waits: this.waits(sheet, call, how.waits) } : {}), ...(how.itself ? { itself: true } : {}), ...(how.later && !/\bimmediate:\s*true\b/.test(call.args[2]?.code || '') ? { later: true } : {}) })); continue; }
        const pair = ACCESS[x.from]?.[nameOf(x)];
        if (pair && !i && names.length === 1 && names[0] === pair.get) return [here({ by: how?.by })];
        if (pair && !i && names.length === 1 && names[0] === pair.set) return this.settled(call.to?.in === 'name' && call.to.name ? this.writesTo(sheet, call.to.name, call.fn, [pair.field]) : [], f);
        if (PASSES[x.from]?.includes(nameOf(x)) && i === 0) return this.used(sheet, call, on);
        if (EMITTERS[x.from] && x.path.some((p) => p.call) && i === 1 && EMITTERS[x.from].on.includes(m)) { out.push(...this.emitted(x, call.args[0], EMITTERS[x.from].emit)); continue; }
      } else if (x.k === 'param' && !x.i && !x.path.length && !names.length && this.itself(x.fn)) { out.push(here({ by: 'now', itself: true })); continue;
      } else if (x.k === 'function' && x.f.params) { out.push(...this.taken(x.f, i, names, call, on)); continue; }
    }
    if (out.length) return out;
    if (m && !ends.some((x) => x.k === 'function')) {
      const known = LISTS[lang]?.[m] || WAITS[lang]?.[m] || m === 'then' ? this.own(sheet, call.fn, call.e) : false, may = known === null ? { may: true } : {};
      if (known !== false && LISTS[lang]?.[m] && i === 0) return [here({ by: 'list', list: this.valueOf(sheet, call), ...may })];
      if (known !== false && !LISTS[lang]?.[m]) return [here({ by: m, ...may, throws: m === 'catch' || (m === 'then' && i === 1) ? this.valueOf(sheet, call) : undefined })];
    }
    if (ends.some((x) => x.k === 'outside' && x.path.at(-1) === 1 && x.path.at(-2)?.call)) return [here({ by: 'set' })];   // `setOrder((order) => ...)`
    const l = [...this.r.targets(callee, this.frame(sheet, call.fn).env)];
    for (const [g] of l) out.push(...this.taken(g, i, names, call, on));
    // (a function of the project that does not call it, and what an effect waits for, do not run it)
    if (out.length || l.length || ends.some((x) => x.k === 'function' || (x.k === 'outside' && (RUNS[x.from ?? 'language']?.[nameOf(x)] || PASSES[x.from]?.includes(nameOf(x)))))) return out;
    return [{ unseen: `${call.name || 'a call'} is given ${f?.name || 'a function'}`, ...placeOf(call) }];
  }
  /** Is a function run by somebody who hands itself to it, as Redux does with a thunk? */
  itself(f) { const mod = this.r.owners.get(f)?.mod, s = mod && this.sheetOf(mod.path), g = s?.fns.find((x) => x.id && s.fact(x) === f); return !!g && this.runs(s, g.id).some((x) => x.itself); }
  /** What an effect looks at: [{ v, fn }], each thing of a list, or what a function there gives back. */
  waits(sheet, call, i) {
    const v = call.args[i], f = v ? null : sheet.fns.find((x) => x.given?.in === 'arg' && x.given.call === call.id && x.given.i === i);
    if (v) return Object.assign((v.items ?? [v]).map((x) => ({ v: x, fn: call.fn })), { listed: !!v.items });
    return f ? sheet.returns.filter((x) => x.fn === f.id).flatMap((x) => (x.value?.items ?? [x.value]).map((y) => ({ v: y, fn: f.id }))) : [];
  }
  /** What a method is called on, as it is written. */
  valueOf(sheet, call) { return call.on || { code: call.code.replace(new RegExp(`\\??\\.${call.name}\\([\\s\\S]*$`), ''), path: sheet.path, line: call.line, col: call.col, endLine: null, endCol: null, e: call.e.f.o, plain: null }; }

  /** `button.addEventListener('click', save)`: an event of whatever that is. */
  listens(sheet, call) {
    const types = [...new Set(this.ends(sheet, call.fn, call.e.a[0]).map((x) => (x.k === 'written' && typeof x.e.v === 'string' ? x.e.v : null)))].filter(Boolean), code = this.valueOf(sheet, call).code;
    return (types.length ? types : [null]).map((event) => this.event(sheet, { event, on: this.target(sheet, call.fn, call.e.f.o, code), fn: call.fn, at: call.at, line: call.line, col: call.col, registered: true, call }));
  }
  /** Which element a listener is put on: the text it is looked for with, where that is written. */
  target(sheet, fn, e, code) {
    if (/^(window|document|globalThis|self)$/.test(code)) return { code };
    for (const x of this.ends(sheet, fn, e)) { const c = x.path?.find((p) => p.call), s = c?.call.a?.[0], by = x.path?.slice(0, x.path.indexOf(c)).filter((p) => typeof p === 'string').at(-1); const text = s && this.trace.ends(s, c.frame).map((y) => (y.k === 'written' ? y.e.v : undefined)); if (text?.length === 1 && typeof text[0] === 'string' && /^(querySelector(All)?|getElementById|getElementsByClassName|getElementsByName|getElementsByTagName|closest)$/.test(by)) return { code, looked: { by, text: text[0] }, ...this.onPage(sheet, by, text[0]) }; }
    return { code };
  }
  /** The element of a page of html that a script of it looks for by its id: `{ tag, attrs, text, path, line, col }`, or nothing when that is not one. */
  onPage(sheet, by, text) {
    const id = by === 'getElementById' ? text : by.startsWith('querySelector') ? /^#([\w-]+)$/.exec(text)?.[1] : null, l = [];
    if (!id) return {};
    for (const p of new Set([sheet.path, ...this.r.rooted.beside(sheet.path), ...this.takers(sheet.path)])) if (HTML.test(p)) for (const el of this.sheetOf(p)?.els || []) if (el.attrs.id === id) l.push(el);
    if (l.length !== 1) return {};
    const { tag, attrs, text: says, path, line, col } = l[0];
    return { tag, attrs, ...(says ? { text: says } : {}), path, line, col };
  }
  event(sheet, x) { return { start: { event: x.event, on: x.on, path: sheet.path, line: x.line, col: x.col, ...(x.keys ? { keys: x.keys } : {}) }, sheet, fn: x.fn, at: x.at, registered: x.registered, el: x.el, call: x.call, ...(x.spread ? { spread: true, around: [] } : {}) }; }

  /** What was put on by `x.on(name, f)` is called by `x.emit(name)`, for the same x and the same name. */
  emitted(x, type, emit) {
    const made = x.path.find((p) => p.call), out = [], name = type && !type.op ? type.code : null, home = made.frame.env.mod;
    for (const m of new Set([home, ...this.takers(home.path).map((p) => this.r.file(p)).filter(Boolean), ...this.r.modules().filter((y) => y.lang === 'ecma')])) {
      if (!this.r.sitesOf(m.path).some((s) => (s.x.refs || []).some((e) => e.call && emit.includes(e.n)))) continue;
      const s = this.sheetOf(m.path);
      for (const c of s?.calls || []) if (emit.includes(c.name) && c.args[0]?.code === name && this.ends(s, c.fn, c.e.f.o).some((y) => y.path?.some((p) => p.call === made.call))) out.push({ sheet: s, fn: c.fn, at: c.at, call: c, by: 'emit' });
    }
    return out;
  }

  /** A function of the project gets it as a parameter: where that is called there, handed on, or kept for later. */
  taken(g, i, names, call, on) {
    const { mod } = this.r.owners.get(g) || {}, s = mod && this.sheetOf(mod.path), f = s?.fns.find((x) => x.id && s.fact(x) === g);
    if (!f || on.includes(`${mod.path} ${f.id} ${i}`)) return [];
    const p = g.params.filter((q) => !q.self)[i] || (g.params.at(-1)?.rest ? g.params.at(-1) : null), seen = [...on, `${mod.path} ${f.id} ${i}`];
    if (!p) return [];
    const as = this.partsOf(p.n, names);
    const out = as.flatMap(([n, rest]) => { const l = this.stored(s, n, f, call); return [...l, ...this.named(s, n, f.id, seen, rest).filter((x) => !l.length || !x.unseen)]; });
    const from = this.sheetOf(call.path), through = { sheet: s, fn: f.id, back: { sheet: from, fn: call.fn, at: call.at, call } };
    return out.map((x) => (x.sheet && !x.start && !x.through ? { ...x, through } : x));
  }
  /** The names a pattern gives for what is at `names` of the value: [[name, names still to go]]. */
  partsOf(to, names) {
    if (typeof to === 'string') return [[to, names]];
    return (Array.isArray(to) ? to : []).flatMap((t, i) => { if (!t) return []; if (t.rest) return [[t.rest, names]]; const key = t.key ?? i; return names.length && String(key) === String(names[0]) ? this.partsOf(t.key !== undefined ? t.to : t, names.slice(1)) : []; });
  }
  /**
   * It is kept in a field, by itself or in a list, `this.events[word].push(callback)`: whoever calls what is kept there calls
   * this. Where both sides name what they mean by a word, only the same word.
   */
  stored(s, name, f, call) {
    const kept = [], out = [];
    for (const c of s.calls) if (c.fn === f.id && KEEPS_IN.has(c.name) && c.on?.e && c.args.at(-1)?.code === name && this.own(s, c.fn, c.e) !== false) kept.push(c.name === 'set' ? { field: textOf(c.on.e), key: wordOf(c.e.a?.[0]) } : slotOf(c.on.e));
    for (const w of s.writes) if (w.fn === f.id && w.value?.code === name && w.to.e) kept.push(slotOf(w.to.e));
    for (const { field, key } of kept) {
      if (!field || field === name) continue;
      // what a name stands for where it is read: `const l = this.events[word]`, `l.forEach((callback) => ...)`, `for (const callback of l)`
      const from = (e, fn, on = []) => {
        const x = slotOf(e);
        if (x.field === field || e?.k !== 'name' || on.includes(e.n)) return x;
        const g = s.fns[fn], each = g.params[0] === e.n && g.given?.in === 'arg' ? s.calls[g.given.call] : null;
        if (each) return LISTS.ecma[each.name] && each.on?.e && this.own(s, each.fn, each.e) !== false ? from(each.on.e, each.fn, [...on, e.n]) : x;
        const w = s.writes.find((y) => y.op === 'is' && y.value?.e && y.names[0]?.name === e.n && !y.names[0].way.length && this.inScope(s, fn, y.fn, e.n));
        return w ? from(w.value.e, w.fn, [...on, e.n]) : x;
      };
      const i = key ? f.params.indexOf(key) : -1;
      for (const c of s.calls) if (c.e?.f) { const x = from(c.e.f, c.fn); if (x.field === field) out.push({ sheet: s, fn: c.fn, at: c.at, call: c, by: 'kept', ...(i >= 0 && call.args[i] ? { only: { is: call.args[i].code, name: x.key } } : {}) }); }
    }
    return out;
  }
}

/** What a file has by name, for whoever asks it a thousand times: names a function has of its own, calls and what is given by their code. */
function has(sheet) {
  if (sheet.has) return sheet.has;
  const names = new Map(), called = new Map(), given = new Map(), put = (m, k, x) => { if (!m.has(k)) m.set(k, []); m.get(k).push(x); }, own = (f, n) => { if (!names.has(f)) names.set(f, new Set()); names.get(f).add(n); };
  for (const f of sheet.fns) for (const l of f.names || []) for (const n of l) own(f.id, n.name);
  for (const w of sheet.writes) if (w.op === 'is') for (const n of w.names) own(w.fn, n.name);
  for (const c of sheet.calls) { const t = c.e?.f && textOf(c.e.f); if (t) put(called, t, c); }
  for (const g of sheet.gives) put(given, g.code.replace(/\?\./g, '.'), g);
  return (sheet.has = { names, called, given });
}
/** Methods that keep what they are given last in the list or the map they are called on. */
const KEEPS_IN = new Set([...Object.keys(PUTS.ecma), 'add', 'set']);
const wordOf = (e) => (e?.k === 'lit' && typeof e.v === 'string' ? `'${e.v}'` : textOf(e));
/** Where something is kept: `this.events[word]` and `events.get(word)` are field `this.events` at `word`. */
function slotOf(e) {
  if (e?.k === 'any') return slotOf(e.e[0]);
  if (e?.k === 'sub') return { field: textOf(e.o), key: e.by ? wordOf(e.by) : null };
  if (e?.k === 'call' && e.f?.k === 'attr') return e.f.n === 'get' ? { field: textOf(e.f.o), key: wordOf(e.a?.[0]) } : slotOf(e.f.o);
  return { field: textOf(e), key: null };
}
/** `a.b.c` of an expression that is only names. */
const textOf = (e) => (e?.k === 'name' ? e.n : e?.k === 'this' ? 'this' : e?.k === 'attr' && textOf(e.o) ? `${textOf(e.o)}.${e.n}` : null);
