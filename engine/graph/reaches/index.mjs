// What has to be true for a line to run: every way from an event of the page to it, with the conditions on it in code form
// and where the values in them come from. Facts only: nothing is solved, and where something is not known it says so.
//
//   at(path, line) = { inside: [need], ways: [way], unseen: [{ why, path, line }] }, the shortest way first; `inside` is what
//            the function the line is in asks by itself, also when nobody is seen who calls it
//   (`may: true` on a step, an origin or a call in a test: it hangs on a method of something of which nobody knows here what it is)
//   way    = { start: { event, on, keys, path, line, col }, steps: [{ name, by, path, line, col, ... }], needs: [need],
//            within }, `within` the function when the way leads into one that is written whole on the line, not to the line itself
//   need   = { code, place, is, of, plain, in, test }, from the outside in: first what the element itself needs ('shown',
//            'enabled') or whoever listens ('listens'), then what each function on the way asks. `of` says when it is no
//            plain condition: 'list' there has to be something in it, 'loop' it is asked each time around, 'throws' it has
//            to fail, 'missing' it has to be null or undefined
//   test   = { op, name, of: [test or value], code, place, plain }, value = { code, place, plain, from: [origin],
//            means, given }, `means` the test a name stands for, when it is given once, by an expression that only reads; `given`
//            what was handed over for it on this very way, when it is a parameter: a value like this one, with `way` the names
//            still to be taken out of it (`order.total` in `f(order)`, called with `f(state.cart)`: state.cart and ['total'])
//   behind(path, line, was) = [need], what decides what comes of a line once it runs: the conditions that stand on it, and those of
//            the project's functions it calls, each once, whichever way it has to come out (`is` says nothing here).
//            `was`: the text of the file in the other version. A `try` in which the change lets nothing fail that did not fail
//            before, or in another way, and one in what the line calls, `stands`: it asks about the world, not about the change
//   same(path, text, places) = is this new text of the file the same program, but for these places?
//   changed(path, line, text) = { was, now, test, formula, span }, the one expression on that line that is another in this new text of the file, each
//            a test or a value as above, or null when there is not exactly one; `test`, the same two of the widest around it
//            that only reads: the whole condition it is in, or where it is in none the whole expression, or null. `formula`:
//            { was, now, test: is it one? }, the widest of which whoever has values for what it reads can work out what it gives, each
//            { code, reads, constants }, `code` in pieces with the numbers of what it reads between them, `reads` these as values, or { name } for what is
//            the language's own (formula.mjs); or null. `part: true` on a
//            pair: it is only a part of something that may give the same all the same. `whole`: { was, now, given, at, span }, the smallest function around it, each written to
//            be run by itself (whole.mjs), or null; where more than one expression is another there is only this. given: which of its names the file itself gives
// An origin is one of kind field, key, event, address, stored, answer, data, constant, clock, chance, unknown; `set` is the
// place that writes it, `held` where the thing that has it as a field was put after that, `through` what is done to it on the way.
import { languageOf } from '../load.mjs';
import { Checks } from '../ports/checks.mjs';
import { Native } from '../ports/native.mjs';
import { Shapes } from '../ports/shape.mjs';
import { Trace } from '../ports/trace.mjs';
import { Types } from '../ports/types.mjs';
import { callAt, Origins } from './origins.mjs';
import { readers, rows } from './rows.mjs';
import { reader } from './syntax.mjs';
import { PURE, SAYS, SHOWS } from './tables.mjs';
import { placeOf } from './names.mjs';
import { Ways } from './ways.mjs';

const MANY = 300;     // ways of one line: whoever asks takes the shortest first
const HOPS = 20_000;  // places looked at for them

const JOINS = { '&&': 'and', '||': 'or', '!': 'not', '??': 'or' };
const COMPARES = new Set(['===', '!==', '==', '!=', '<', '<=', '>', '>=', 'in', 'instanceof']);

/** @param links who uses what, when somebody else knows that than the graph: { users(def), takers(paths) }, as Change.links gives them */
export async function openReaches(graph, links = null) {
  const r = graph.resolver, fnsOf = (p) => { r.file(p); return r.sitesOf(p).map((s) => s.x).filter((x) => x.params && x.start); };
  // starting git for one text takes as long as for a thousand: what is open is read together
  const texts = new Map(), textOf = (p) => { if (!texts.has(p)) for (const [q, t] of graph.texts([...new Set([p, ...r.mods.keys()])].filter((q) => !texts.has(q) && languageOf(q) === 'ecma'))) texts.set(q, t); return texts.get(p); };
  const { sheetOf, changed, same, triesOf } = await reader(textOf, fnsOf);
  const known = new Map(), defOf = (f) => graph.defsIn(r.owners.get(f).mod.path).find((d) => graph.facts.get(d) === f), at = (x, more = {}) => ({ path: x.from.path, line: x.line, ...more });
  const users = (f) => {
    if (!known.has(f)) { const d = defOf(f), u = d ? (links || graph).users(d) : { refs: [], uses: [], unseen: [] }; known.set(f, [...[...u.refs, ...u.uses].map((x) => at(x)), ...u.unseen.map((x) => at(x, { unsure: true }))]); }
    return known.get(f);
  };
  let from = null;   // file -> those that import it
  const takers = (p) => {
    if (links?.takers) return links.takers([p]);
    if (!from) { from = new Map(); for (const q of [...r.mods.keys()]) for (const t of graph.takesFrom(q)) { if (!from.has(t)) from.set(t, []); from.get(t).push(q); } }
    return from.get(p) || [];
  };
  const trace = new Trace(r), types = new Types(trace), ways = new Ways(trace, sheetOf, users, takers);
  trace.native = new Native(trace, new Shapes(trace, types, new Checks(trace, types)), (f) => ways.callersOf(f));
  return new Reaches(ways, graph, changed, triesOf, same);
}

export class Reaches {
  constructor(ways, graph, changed, triesOf, same) { this.differ = changed; this.same = same; this.triesOf = triesOf; this.ways = ways; this.origins = new Origins(ways, graph); this.shown = new Map(); }

  /** @param at the column, for a part of a line: what is asked before that part */
  at(path, line, at = null) {
    const sheet = this.ways.sheetOf(path);
    if (!sheet) return { inside: [], ways: [], unseen: [{ why: 'not a file this reads', path, line }] };
    const pos = sheet.posAt(line, at);
    // a function written whole on the line is part of what it says: `onClick={() => save(order)}`
    const own = at === null ? sheet.fns.filter((f) => f.id && f.line === line && f.endLine === line).map((f) => [f.id, f.to - 1]) : [], home = sheet.fnAt(pos).id;
    const whole = at === null, out = { inside: this.inside(sheet, home, pos, whole), ways: [], unseen: [] };
    for (const [fn, at] of [[home, pos], ...own]) {
      const x = this.up(sheet, fn, at, whole && fn === home), f = sheet.fns[fn];
      out.ways.push(...(fn === home ? x.ways : x.ways.map((w) => ({ ...w, within: { name: f.name, ...placeOf(f.place) } }))));
      out.unseen.push(...x.unseen);
    }
    // the same way by two uses of one thing is one way
    const seen = new Set();
    out.ways = out.ways.filter((w) => { const at = (x) => `${x.path}:${x.line}:${x.col}`, k = [w.start.event, at(w.start), ...w.steps.map(at), '|', ...w.needs.map((n) => `${at(n)} ${n.is} ${n.of || ''}`)].join(' '); return !seen.has(k) && seen.add(k); });
    return out;
  }

  /** The lists written in the code that a place is gone through for, and who reads what a line at the top of a file defines: see rows.mjs. */
  rows(path, line, col = null) { return rows(this, path, line, col); }
  readers(path, line) { return readers(this, path, line); }

  behind(path, line, was = null) {
    const sheet = this.ways.sheetOf(path), out = new Map(), has = (x) => x.line <= line && line <= x.endLine;
    if (!sheet) return [];
    let old = null;
    /** Can a call on this line fail that is not in the same `try` of the text before, or can one no longer fail there? With another catch every call counts, for what it leads to is another. */
    const fails = ({ calls, after }) => {
      if (was === null) return calls.some(has);
      old ??= this.triesOf(path, was);
      const theirs = old.filter((t) => String(t.after) === String(after)), codes = (t) => t.calls.map((c) => c.code);
      return calls.some((c) => has(c) && !theirs.some((t) => codes(t).includes(c.code))) || (theirs.length === 1 && codes(theirs[0]).some((c) => !calls.some((x) => x.code === c)));
    };
    const put = (g, cx) => { if (g.of === 'part') return; const n = this.need({ ...g, is: true }, cx), k = `${n.path}:${n.line}:${n.col} ${n.of ?? ''}`; if (!out.has(k)) out.set(k, g.tries && !(cx.via === null && fails(g.tries)) ? { ...n, stands: true } : n); }, on = (x) => rowOf(x) === line - 1;
    for (const g of sheet.guards) if (g.tries ? has(g.tries) : g.test?.line === line) put(g, { sheet, fn: g.fn, via: null });
    for (const c of sheet.calls) if (on(c.at)) for (const { f } of this.ways.into(sheet, c)) {
      const mod = this.ways.r.owners.get(f)?.mod, to = mod && this.ways.sheetOf(mod.path), x = to?.fns.find((y) => y.id && to.fact(y) === f), up = { sheet, fn: c.fn, via: null };
      if (x) for (const g of to.guards) if (g.fn === x.id) put(g, { sheet: to, fn: x.id, via: { sheet: to, fn: x.id, how: { sheet, fn: c.fn, at: c.at, call: c }, cx: up, title: `${sheet.path} ${c.at}<` } });
    }
    return [...out.values()];
  }
  /** See the head of this file. What the new text has is looked at from where the old one stands. */
  changed(path, line, text, as = path) {
    const x = this.differ(path, line, text, as);
    if (!x) return null;
    const sheet = this.ways.sheetOf(path), cx = { sheet, fn: sheet.fnAt((line - 1) * 1e6 + (x.was?.col || 1) - 1).id, via: null }, other = (v) => ({ ...v, other: true, ...(v.of ? { of: v.of.map(other) } : {}), ...(v.root ? { root: other(v.root) } : {}) });
    // (What only has a method called and is the language's own, like Math, an empty window has too.)
    const own = (e) => this.ways.ends(sheet, cx.fn, e).every((x) => x.k === 'outside' && x.from === null && !x.path.length);
    const formula = ({ text: written, code, reads, on, constants, asks }) => ({ text: written, code, constants, asks, reads: reads.map((r, i) => (on.includes(i) && own(r.e) ? { name: r.code } : this.test(r, cx))) });
    // (Of a whole function only the values around it are asked for, where they stand: whoever runs it needs no more.)
    const { whole: w } = x, around = (f, now) => ({ code: f.code, names: f.names, asks: f.asks, constants: f.constants, waits: f.waits, reads: f.reads.map(({ root: at, ...v }) => ({ at, code: v.code, ...placeOf(v), ...this.asked(now ? other(v) : v, cx) })) });
    const whole = w && { was: around(w.was, false), now: around(w.now, true), given: w.given, at: [w.was.at, w.now.at], span: w.span };
    if (!x.was) return { whole };
    const said = (v) => ({ ...this.test(v, cx), ...this.asked(v, cx) });
    // the widest that only reads: a test, when it is in one
    const l = x.around.filter(([a, b]) => b.plain && a.plain), wide = l.find(([, , test]) => test) || l[0];
    // (Whose methods these are need not be known for a formula: it is worked out with values, and theirs are the language's.)
    // (A function of the project may have the name of one of the language's: then nobody but the page can work it out.)
    const f = x.formula?.calls.every((n) => own({ k: 'name', n })) ? x.formula : null;
    return { was: said(x.was), now: said(other(x.now)), test: wide ? { was: said(wide[0]), now: said(other(wide[1])), ...(wide[3] ? { part: true } : {}) } : null, formula: f && { was: formula(f.was), now: formula({ ...f.now, reads: f.now.reads.map(other) }), test: f.test, span: f.span, ...(f.part ? { part: true } : {}) }, span: x.span, whole };
  }

  /** `<Show when={open}>`: what a library's part of the page asks for what is in it. */
  part(sheet, g) {
    const el = sheet.els[g.test.el], over = SHOWS[this.ways.libraryOf(sheet, el)?.from]?.[el.tag];
    return [['when', 'shown'], ['list', 'list']].filter(([k]) => over?.[k] && el.is[over[k]]).map(([k, of]) => ({ ...g, test: el.is[over[k]], of }));
  }
  /** What a function asks before a place in it, from the outside in; for a whole `line`, like `if (!order) return`, also what it asks for the rest of it. */
  guards(sheet, fn, at, line = false) { return sheet.guards.filter((g) => g.fn === fn && ((g.from <= at && at < g.to) || (line && g.block && at < g.from && rowOf(at) === rowOf(g.from) && rowOf(g.from) === rowOf(g.to)))).flatMap((g) => (g.of === 'part' ? this.part(sheet, g) : [g])).sort((a, b) => a.from - b.from || b.to - a.to); }

  /** What is asked where the line is written: in its function, and around that where it is only handed to a call. */
  inside(sheet, fn, at, line) {
    const out = [];
    for (let f = fn, pos = at; ;) {
      const cx = { sheet, fn: f, via: null }, l = /^(arg|called|is)$/.test(sheet.fns[f].given?.in) ? this.ways.runs(sheet, f) : [], [x] = l;
      out.unshift(...this.guards(sheet, f, pos, line && f === fn).map((g) => this.need(g, cx)));
      if (l.length !== 1 || !(x.call || x.by === 'shown') || x.sheet !== sheet || x.fn !== sheet.fns[f].up) return out;
      const up = { sheet, fn: x.fn, via: null };
      if (x.list) out.unshift(this.need({ test: x.list, is: true, of: 'list' }, up));
      if (x.throws) out.unshift(this.need({ test: x.throws, is: true, of: 'throws' }, up));
      f = x.fn; pos = x.at;
    }
  }

  up(sheet, fn, at, line) {
    const out = { ways: [], unseen: [] }, seen = new Set();
    const lost = ({ unseen: why, path, line }) => { const k = `${why} ${path}:${line}`; if (!seen.has(k)) { seen.add(k); out.unseen.push({ why, path, line }); } };
    let now = [{ ...hop({ sheet, fn, at }), line }], left = HOPS;
    while (now.length && out.ways.length < MANY && left > 0) {
      const next = [];
      for (const h of now) for (const x of this.runs(h)) {
        if (--left < 0 || out.ways.length >= MANY) break;
        if (x.unseen) lost(x); else if (x.start) out.ways.push(this.way(h, x)); else if (!x.fn || !h.on.has(`${x.sheet.path} ${x.fn}`)) next.push(hop(x, h));
      }
      now = next;
    }
    if (now.length) lost({ unseen: 'there are more ways than were followed', path: sheet.path, line: sheet.fns[fn].line });
    return out;
  }

  /**
   * What makes the function of a hop run on this way. `pins` hold what the way below already says: a function that was
   * handed to another one is called there because of that very call.
   */
  runs({ sheet, fn, pins }) {
    const all = this.ways.runs(sheet, fn), mine = pins.find((p) => p.sheet === sheet && (p.cls ? all.some((x) => x.by === 'shown') && this.ways.classOf(sheet, fn) === p.cls : p.fn === fn)), rest = pins.filter((p) => p !== mine), out = [];
    const l = mine?.back ? [mine.back] : all.filter((x) => { const a = mine?.only && x.call?.args[mine.only.i]; return !a || a.op || a.code === mine.only.is; });
    for (const x of l) {
      // what `useAsync(save)` gave back runs `save`, what `useAsync(load)` gave back does not
      if (x.made?.some((m) => pins.some((p) => p.sheet === m.sheet && p.fn === m.fn && p.back?.call && p.back.call !== m.call))) continue;
      const more = [...rest, ...x.pins || []];
      if (x.through) more.push(x.through);
      if (x.only?.name) { let f = x.sheet.fns[x.fn]; while (f && !f.params.includes(x.only.name)) f = x.sheet.fns[f.up]; if (f?.id) more.push({ sheet: x.sheet, fn: f.id, only: { i: f.params.indexOf(x.only.name), is: x.only.is } }); }
      // an effect runs when that part of the page is put up, but for one that waits, and again when what it looks at changes
      if (x.by !== 'effect' || !x.later) out.push({ ...x, pins: more });
      if (x.by === 'effect') for (const { v, fn: f } of x.waits || []) for (const w of v ? this.origins.written(v, { sheet: x.sheet, fn: f, via: null }) : []) out.push(w.el ? { ...this.ways.typed(w), pins: more, effect: x } : { sheet: w.sheet, fn: w.fn, at: w.at, by: 'set', pins: more, effect: x });
    }
    return out.length ? out : [{ unseen: 'nobody is seen who runs it', path: sheet.path, line: sheet.fns[fn].line }];
  }

  // ---- one way, written out
  way(last, x) {
    const hops = [], steps = [], needs = [];
    for (let h = last; h; h = h.below) hops.push(h);   // from the event to the line
    if (x.el || x.registered) needs.push(...this.before(hop({ sheet: x.sheet, fn: x.fn, at: x.at, pins: x.pins }), x.registered ? 'listens' : 'shown'));
    for (const { sheet, el } of [...(x.el ? [x] : []), ...x.around || []]) if (el.is.disabled) needs.push(this.need({ test: el.is.disabled, is: false, of: 'enabled' }, { sheet, fn: el.fn, via: null }));
    let how = x, up = { sheet: x.sheet, fn: Math.max(x.fn, 0), via: null };
    for (const h of hops) {
      const cx = { sheet: h.sheet, fn: h.fn, via: { sheet: h.sheet, fn: h.fn, how, cx: up, title: `${how.sheet.path} ${how.at}<${up.via?.title ?? ''}` } }, f = h.sheet.fns[h.fn];
      if (how.list) needs.push(this.need({ test: how.list, is: true, of: 'list' }, up));
      if (how.throws) needs.push(this.need({ test: how.throws, is: true, of: 'throws' }, up));
      steps.push({ name: f.id ? f.name : 'the file', by: how.by || (how.start ? 'event' : 'calls'), ...(how.may ? { may: true } : {}), ...(f.id ? placeOf(f.place) : { path: h.sheet.path, line: 1, col: 1 }) });
      for (const g of this.guards(h.sheet, h.fn, h.at, h.line)) needs.push(this.need(g, cx));
      how = h.how; up = cx;
    }
    return { start: { event: x.start.event, on: x.start.on, ...(x.start.keys ? { keys: x.start.keys } : {}), ...placeOf(x.start) }, steps, needs };
  }
  /** What has to be true for a piece of the page to be there: the shortest way from its opening. */
  before(first, of) {
    const key = `${first.sheet.path} ${first.fn} ${first.at} ${of} ${first.pins.map((p) => `${p.sheet.path} ${p.fn} ${p.back?.at}`)}`;
    if (this.shown.has(key)) return this.shown.get(key);
    let now = [first], got = null, end = null;
    for (let n = 0; now.length && !got && n < HOPS;) {
      const next = [];
      for (const h of now) for (const x of got ? [] : this.runs(h)) {
        n++;
        if (x.start?.event === 'load') { got = h; break; }
        if (x.unseen) end ||= h;
        if (!x.start && !x.unseen && (!x.fn || !h.on.has(`${x.sheet.path} ${x.fn}`))) next.push(hop(x, h));
      }
      now = next;
    }
    const out = [];
    for (let h = got || end || first; h; h = h.below) {
      const cx = { sheet: h.sheet, fn: h.fn, via: null };
      for (const g of this.guards(h.sheet, h.fn, h.at)) out.push(this.need({ ...g, of: g.of || of }, cx));
      if (h.how?.list) out.push(this.need({ test: h.how.list, is: true, of: 'list' }, cx));
    }
    this.shown.set(key, out);
    return out;
  }

  need({ test, is, of }, cx) {
    const f = cx.sheet.fns[cx.fn];
    return { code: test.code, ...placeOf(test), is, ...(of ? { of } : {}), ...this.asked(test, cx), in: f.id ? { name: f.name, ...placeOf(f.place) } : null, test: this.test(test, cx) };
  }
  test(v, cx, on = new Set()) {
    const own = { code: v.code, ...placeOf(v), ...this.asked(v, cx), ...this.given(v, cx, on) }, sure = v.op === 'call' && v.of.length && PURE.has(v.name) ? this.ways.own(cx.sheet, cx.fn, v.e) : false, op = JOINS[v.op] || (COMPARES.has(v.op) ? v.op : sure !== false ? 'call' : null);
    // (A call of which nobody knows here whose it is stands there by its parts: whoever has their values sees what it is.)
    if (op) return { op, ...(op === 'call' ? { name: v.name, ...(sure ? {} : { may: true }) } : {}), of: v.of.filter((x) => op !== 'call' || !/^[A-Z]\w*$/.test(x.code) || this.ways.ends(cx.sheet, cx.fn, x.e).some((y) => y.k !== 'outside')).map((x) => this.test(x, cx, on)), ...own };
    const from = this.origins.from(v, cx).map(({ wrote: _, row: __, ...o }) => o), m = this.origins.meaning(v, cx), key = m && `${m.value.path}:${m.value.line}:${m.value.col}`;
    if (!m || on.has(key) || !m.value.plain || (m.value.op === 'call' && !SAYS.has(m.value.name) && !this.ours(m.value, m.cx))) return { ...own, from };
    return { ...own, from, means: this.test(m.value, m.cx, new Set([...on, key])) };
  }
  /** { given }: what was handed over for a parameter on this way, a value like any other; `way` the names still to be taken out of it. */
  given(v, cx, on) {
    const got = this.origins.over(v, cx);
    if (!got) return {};
    const bare = ({ wrote: _, row: __, ...o }) => o, { value, way } = got;
    return { given: { ...this.test(value, got.cx, on), ...(way.length ? { way, from: this.origins.from(value, got.cx, way).map(bare) } : {}) } };
  }
  /** Does this call run something of the project, as far as anybody sees? */
  ours(v, cx) { const c = callAt(cx.sheet, v); return !!c && this.ways.into(cx.sheet, c).length > 0; }
  /**
   * What whoever wants to know it from the running page has to know: { plain, runs }. plain: as it is written it only reads,
   * compares and calls. (What a call changes nobody can say from the code; the browser stops it.) runs: it may run code of
   * the project, for not all it calls, or gives to be called, is known to be the language's own.
   */
  asked(v, cx) {
    const theirs = ({ e, at, gives }) => { const here = v.other ? cx : { ...cx, fn: cx.sheet.fnAt(at).id }; return this.ways.own(here.sheet, here.fn, e) !== true || gives.some((x) => this.ways.ends(here.sheet, here.fn, x).some((y) => y.k === 'function')); };
    return { plain: !!v.plain, ...((v.runs ?? []).some(theirs) ? { runs: true } : {}) };
  }
}

const rowOf = (at) => Math.floor(at / 1e6);
const hop = ({ sheet, fn, at, pins = [], ...how }, below = null) => ({ sheet, fn, at, pins, below, how: below && { sheet, fn, at, ...how }, on: new Set([...below?.on || [], `${sheet.path} ${fn}`]) });
