// Where the old and the new code of a line give something else.
//
// The graph gives both as formulas (engine/graph/reaches/formula.mjs): the code as it is written, with holes for what it
// reads. The two are worked out side by side in a window that has nothing of the app in it, by the browser itself, for the
// values the page was seen to have there, those written in the code, and what lies next to them. That is a search: it can
// say where they part, or that they did not for so many values. That they never do it says only when it tried all there are.
//
// What is run there is code of the project, so only what the graph knows to be the language's own is: reading, comparing,
// calculating, and the methods and functions of the language that give something and change nothing (PURE in
// engine/graph/reaches/tables.mjs). Nothing the project wrote is called. A name that is not the language's own (`fetch`,
// `localStorage`, `document`, `location`) stands for nothing in there, and the window is blank, offline, and of a browser
// context of its own, without a cookie or anything stored.
import vm from 'node:vm';
import { LOCAL } from '../../engine/graph/reaches/tables.mjs';
import { keyOf } from './wish.js';

export const THINGS = 400;   // how much of one value is written out, and how long one is made

/** The key a value is asked under as a whole. */
export const wholeOf = (n) => `whole ${keyOf({ ...n, now: false })}`;

let names = null;
/** The names of the language itself, as an empty context of node has them; but for those that run a text or lead out of it. */
export const language = () => (names ??= vm.runInNewContext('Object.getOwnPropertyNames(globalThis)').filter((k) => !['console', 'eval', 'Function', 'globalThis', 'WebAssembly'].includes(k)));
const TIME_MS = 1000;   // for one search; it bounds the work, and how many were tried is said

/** In the page: a value as code that makes the same one anywhere, or null when nothing written can: a function, an element, a thing of a class of the app, and whatever a copy would not have all of (a field that is hidden, has a symbol for a name or is worked out when it is read, a field of a list, one thing that is met twice). `most`: how many things in it are written out. */
export const WRITTEN = (value, most) => {
  let left = most;
  const met = new Set(), of = (v) => {
    if (left-- <= 0) throw 0;
    if (v === undefined) return 'undefined';
    if (v === null || typeof v === 'boolean') return String(v);
    if (typeof v === 'number') return Object.is(v, -0) ? '-0' : String(v);
    if (typeof v === 'bigint') return `${v}n`;
    if (typeof v === 'string') return JSON.stringify(v);
    if (typeof v !== 'object' || met.has(v) || v.length > left) throw 0;
    met.add(v);
    const made = Object.getPrototypeOf(v), list = Array.isArray(v), kind = [Date, Map, Set].find((K) => made === K.prototype);
    if (!list && !kind && made !== null && made !== Object.prototype || (list && made !== Array.prototype)) throw 0;
    for (const k of Reflect.ownKeys(v)) { if (list && k === 'length') continue; const d = Object.getOwnPropertyDescriptor(v, k); if (kind || typeof k === 'symbol' || !d.enumerable || d.get || d.set || (list && !/^\d+$/.test(k))) throw 0; }
    return kind === Date ? `new Date(${+v})` : list ? `[${Array.from(v, (x, i) => { const t = of(x); return i in v ? t : ''; }).join(',')}${v.length && !(v.length - 1 in v) ? ',' : ''}]` : kind === Map ? `new Map([${[...v].map(([k, x]) => `[${of(k)},${of(x)}]`).join(',')}])` : kind === Set ? `new Set([${[...v].map(of).join(',')}])`
      : `{${[...(made ? [] : ['__proto__:null']), ...Object.keys(v).map((k) => `[${JSON.stringify(k)}]:${of(v[k])}`)].join(',')}}`;
  };
  try { return of(value); } catch { return null; }
};

/**
 * In the empty window: what a value is, and when two are the same. The one place that says so, for an expression (SEARCH) as
 * for a whole function (whole.js). `tell(v)`: a value as plain data. All that is another there is another value: no number,
 * a place in a list with nothing in it, a key with nothing under it, the order of keys, a thing without a prototype, the
 * words something fails with. special(v): what whoever asks knows better, or undefined.
 *
 * Three things are no other value and may matter all the same, to whoever is given it: is it the thing itself or a copy of
 * it (and which of what somebody has are one), has a 0 a sign, and whatever is not plain data. Nothing is settled by such a
 * one: `outside` names the first thing met that nobody here can answer for (`meets`). The same goes for the time, and for what hangs on the language and the time
 * zone of whoever looks (`local`); that is noticed where the language itself is asked (`leave` ends that).
 */
export const VALUES = ({ local, special = () => undefined }) => {
  let outside = null, fine = [];
  const meets = (what) => { outside ??= what; }, back = [];
  const tell = (v, on = []) => {
    const known = special(v, on);
    if (known !== undefined) return known;
    if (v === 0) { fine.push(Object.is(v, -0) ? '-0' : '0'); return 0; }
    if (typeof v === 'function' || typeof v === 'symbol') { meets(`what is done with ${typeof v === 'symbol' ? 'a symbol' : v.name ? `the function \`${v.name}\`` : 'a function it hands out'}`); return [typeof v, v.name]; }
    if (typeof v !== 'object' || v === null) return v;
    const within = on.findIndex((x) => x === v);
    if (within >= 0) return ['itself', within];
    fine.push(v);
    const l = [...on, v], all = (x) => x.map((y) => tell(y, l)), made = Object.getPrototypeOf(v), keys = () => Object.keys(v).flatMap((k) => { if (Object.getOwnPropertyDescriptor(v, k).get) meets(`what \`${k}\` is when it is read`); return [k, tell(v[k], l)]; });
    if (v instanceof Error) return ['error', v.name, v.message];
    if (v instanceof RegExp) return ['pattern', String(v), v.lastIndex];
    if (v instanceof Date) return ['date', +v];
    if (v instanceof Map) return ['map', all([...v].flat())];
    if (v instanceof Set) return ['set', all([...v])];
    if (Array.isArray(v)) return ['list', v.length, keys()];
    if (made === null || made === Object.prototype) return [made ? 'object' : 'bare', keys()];
    meets('what a thing of a class of its own is');
    return ['of a class', made.constructor?.name];
  };
  /** Told without a trace. */
  const aside = (f) => { const o = [outside, fine]; fine = []; const r = f(); [outside, fine] = o; return r; };
  /** The things in what somebody was given, in their order; what was told since the last time, as far as it is no other value: which of these a thing is, or which of the new ones, and the sign of each 0. */
  const things = (given) => aside(() => { given.forEach((v) => tell(v)); return fine.filter((x) => typeof x !== 'string'); });
  const trace = (given) => { const l = fine, at = new WeakMap(); fine = []; given.forEach((v, i) => { if (!at.has(v)) at.set(v, `given ${i}`); }); return l.map((x, i) => (typeof x === 'string' ? x : at.get(x) ?? (at.set(x, `new ${i}`), `new ${i}`))); };
  const equal = Object.is, same = (a, b) => equal(a, b) || (Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => same(v, b[i])));
  /** Are these two results another? Each: { v, fine }. */
  const other = (a, b) => {
    if (!same(a.v, b.v)) return true;
    const i = a.fine.findIndex((x, n) => x !== b.fine[n]);
    if (i >= 0) meets(/^-?0$/.test(a.fine[i]) ? 'whether it matters that a 0 has a sign' : 'whether it matters that one gives a thing itself and the other a copy of it');
    return false;
  };
  const HERE = 'which language and time zone somebody has', ONE = 'which of the things somebody has are one and the same', put = (on, k, how) => { const was = Object.getOwnPropertyDescriptor(on, k); Object.defineProperty(on, k, { ...was, value: new Proxy(was.value, how) }); back.push(() => Object.defineProperty(on, k, was)); };
  const asked = (what, when = () => true) => ({ apply: (f, on, args) => { if (when(args)) meets(what); return Reflect.apply(f, on, args); } }), text = ([v]) => typeof v === 'string', thing = (l) => l.some((v) => typeof v === 'object' && v !== null);
  // (Those ask which thing it is, and what somebody was given stands here in copies.)
  for (const [on, l] of [[Array.prototype, ['includes', 'indexOf', 'lastIndexOf']], [Set.prototype, ['has']], [Map.prototype, ['has', 'get']], [Object, ['is']]]) for (const k of l) put(on, k, asked(ONE, thing));
  for (const [k, of] of Object.entries({ Set: (v) => [...v], Map: (v) => [...v.keys()] })) put(globalThis, k, { construct: (f, args, by) => { const v = Reflect.construct(f, args, by); if (thing(of(v))) meets(ONE); return v; } });
  for (const { prototype: p } of [Object, Array, String, Number, BigInt, Date]) for (const k of local) if (Object.hasOwn(p, k)) put(p, k, asked(HERE));
  put(Date.prototype, 'toString', asked(HERE)); put(Date.prototype, Symbol.toPrimitive, asked(HERE, ([hint]) => hint !== 'number')); put(Date, 'parse', asked(HERE)); put(Date, 'now', asked('what time it is'));
  put(globalThis, 'Date', { ...asked('what time it is'), construct: (f, args, by) => { if (!args.length) meets('what time it is'); else if (args.length > 1 || text(args)) meets(HERE); return Reflect.construct(f, args, by); } });
  return { tell, meets, aside, things, trace, other, outside: () => outside, leave: () => { for (const f of back.splice(0).reverse()) f(); } };
};

/**
 * In the empty window. was, now: two formulas as code over $0, $1, ...; test: only whether they hold counts; names: what of
 * these is the language's own, by its number; met: for each other one the values it was seen to have, as code, the last one
 * being there now; constants: what is written in both; asks: what each of the two asks on its way, [{ of, read }], as `$t(n, it)`
 * in its code; language: the names that mean something here; things: how long a list or a text is made at most; until: ms for all of it.
 *
 * What is tried, and `from` where: what the page had ('met'); what the two versions name themselves ('code'): the numbers and
 * texts in them, on each and beside it, as a value and as how many there are, what else is read there, nothing at all where
 * they ask for it; and the smallest step from each of these ('near'). First of all whole inputs somebody named ('named'), as
 * named: [{ number: value as code }]; they are run like every other.
 *
 * Gives { ways: [[[number, how it is said, is it plain?, value]]], tried, over, values: [[number, [[how it is said, from]], how that is said which is there now]], all, one, asked }:
 * the ones with the fewest values that are not there now; over: the time was over before all of them were tried together;
 * all: there are no others; one: the numbers of what had one value only; asked: [version, number, came out as] for whatever
 * they ask that never came out that way, and what they read that never gave anything, [version, number, true, by which key, or null for all of it]; bare: the numbers of what was nothing in every try; none: they failed with everything; each: every one of these values was tried at least once.
 *
 * values: VALUES as code, and local: what it takes. outside: the first thing met that was not given here: then nothing is settled by their being the same.
 *
 * kit: what whole functions are run with (whole.js): { code, tests, pure, waits }. Then the two are what each made of it, and also lost: why nothing can be said of
 * them all the same, and chances: the numbers chance gave. What they leave to chance is part of what is tried: a number between any two of those written in them, and each of these.
 */
export const SEARCH = async ({ was, now, test, names, met, constants, asks = [[], []], named = [], language, things, until, values: valuesOf, local, kit = null }) => {
  const end = performance.now() + until, most = met.length ? Math.max(...met.keys()) + 1 : 0, args = Array.from({ length: Math.max(most, ...Object.keys(names).map((k) => Number(k) + 1), 0) }, (_, i) => `$${i}`);
  // (Whatever else has a name in a window stands for nothing.)
  const none = new Set();
  for (let o = globalThis; o && o !== Object.prototype; o = Object.getPrototypeOf(o)) for (const k of Object.getOwnPropertyNames(o)) if (!language.includes(k) && !args.includes(k) && /^[a-zA-Z_$][\w$]*$/.test(k)) none.add(k);
  const make = (code) => (0, eval)(`(${['$t', ...args, ...none].join(',')}) => (${code}\n)`), value = (code) => (0, eval)(`(${code})`);
  const came = asks.map(() => new Set()), nothing = (v) => v === null || v === undefined, got = asks.map(() => new Map());
  // What is read by a key that is worked out is another thing for each key. Which keys there are is said by the values
  // the app had, all of them together: one that somebody else made up has no entry there, and says nothing of the others.
  // (The place in a list is none: there one is as good as another. What the code itself calls by a name counts in every try.)
  let mine = false;
  const keyed = (on, k) => !(['object', 'function', 'symbol'].includes(typeof k) && k !== null) && !((Array.isArray(on) || typeof on === 'string') && (typeof k === 'number' || String(Number(k)) === k));
  const sees = came.map((s, i) => (n, on, at) => {
    const by = typeof at === 'function' ? (nothing(on) ? [] : at()) : at, v = !by ? on : by.length ? on[by[0]] : undefined, { of } = asks[i][n], is = !nothing(v);
    const l = got[i].get(n) ?? got[i].set(n, { place: undefined, had: new Map(), any: new Map() }).get(n);
    if (!by || (by.length && !keyed(on, by[0]))) l.place ||= is;
    else if (by.length) { const k = String(by[0]); l.any.set(k, l.any.get(k) || is); if (mine) l.had.set(k, l.had.get(k) || is); }
    if (of !== 'read') s.add(`${n} ${of === 'there' ? is : !!v}`);
    return v;
  });
  /** What of a place never gave anything: [null] for all of it, or the keys. One that was never read by a key the app had is not known at all. */
  const never = (n, of, { place, had, any } = { had: new Map(), any: new Map() }) => {
    const keys = [...any.keys()].filter((k) => had.get(k) === false || (!any.get(k) && constants.includes(k)));
    return keys.length ? keys : place === false || (place === undefined && !had.size) ? (of === 'read' || any.size ? [null] : []) : [];
  };
  const [f, g] = [was, now].map((code, i) => { const fn = make(code); return (...l) => fn(sees[i], ...l); });
  // (A thing is made anew for every try: what one of them did to it is not there for the other.)
  const run = (fn, codes) => { const l = made(codes), given = is.things(l.filter((_, i) => met[i])); let v; try { const r = fn(...l); v = ['gave', test ? !!r : is.tell(r)]; } catch (e) { v = ['failed', is.tell(e)]; } return { v, fine: is.trace(given) }; };
  const made = (codes) => is.aside(() => codes.map(value));
  let special;
  const is = (0, eval)(`(${valuesOf})`)({ local, special: (...l) => special?.(...l) }), alone = kit && (0, eval)(`(${kit.code})`)({ tests: kit.tests, pure: kit.pure, until: end, is });
  special = alone?.special;
  let lost = null, went = false, over = false, tried = 0;
  const chances = [...new Set([0, ...constants.filter((c) => typeof c === 'number' && c > 0 && c < 1)])].sort((a, b) => a - b).flatMap((c, i, l) => [c, (c + (l[i + 1] ?? 1)) / 2]), dice = chances.flatMap((c, i) => [[c], [...chances.slice(i), ...chances.slice(0, i)]]);
  /** Do the two do another thing with these? Of whole functions: whatever chance gives, and whichever of their calls to the outside fails. */
  const differ = async (codes, first) => {
    if (!alone) { const [a, b] = [run(f, codes), run(g, codes)]; went ||= a.v[0] === 'gave' && b.v[0] === 'gave'; return is.other(a, b); }
    const both = async (how) => { tried++; const [a, b] = [await alone.play(f(...made(codes)), { ...how, waits: kit.waits }), await alone.play(g(...made(codes)), { ...how, waits: kit.waits })]; over ||= !!(a.late || b.late); lost ??= a.lost ?? b.lost ?? null; went ||= !!a.gave && !!b.gave; return { a, other: !!a.v && !!b.v && is.other(a, b) }; };
    const r = await both({ dice: dice[0] });
    if (r.other) return true;
    if (alone.chance()) for (const d of dice.slice(1)) if ((await both({ dice: d })).other) return true;
    if (first) for (let fail = 1; fail <= (r.a.calls ?? 0) && !lost; fail++) if ((await both({ dice: dice[0], fail })).other) return true;
    return false;
  };
  const text = (v) => (typeof v === 'string' ? JSON.stringify(v) : Object.is(v, -0) ? '-0' : String(v));
  const all = met.map((codes) => (codes ?? []).map(value)), beside = (l, n) => [n, n + 1, n - 1, n + 0.5, n - 0.5].forEach((x) => l.push(x));
  /** What is written in the two, and what else is read there than the one of this number: { texts, numbers, many }, on each and beside it. */
  const about = (i) => {
    const of = (kind) => [...new Set([...constants, ...all.filter((_, k) => k !== i).flat()].filter((v) => typeof v === kind))], numbers = [];
    for (const n of of('number')) beside(numbers, n);
    beside(numbers, 0);   // (what a number is asked for when nothing is asked but whether it holds)
    return { texts: of('string'), numbers, many: new Set(numbers.filter((n) => Number.isInteger(n) && n >= 0 && n <= things)) };
  };
  /** Others in the place of one: put(code, from). `code` is that one as code. */
  const others = (v, code, { texts, numbers, many }, put) => {
    if (typeof v === 'boolean') put(text(!v), 'near');
    else if (typeof v === 'number') { for (const n of numbers) put(text(n), 'code'); const l = []; beside(l, v); for (const n of l) put(text(n), 'near'); put('NaN', 'near'); }
    else if (typeof v === 'string') {
      for (const s of texts) put(text(s), 'code');
      put('""', 'near');
      const turned = [...v].map((c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase())).join('');
      for (const s of [v + v, ` ${v} `, turned, v.slice(1), v.slice(0, -1)]) put(text(s), 'near');
      for (const n of many) if (v) put(text(v.repeat(Math.ceil(n / v.length)).slice(0, n)), 'code');
    } else if (v === null || v === undefined) { for (const c of constants) put(text(c), 'code'); }
    else if (v instanceof Set || v instanceof Map) put(`new ${v instanceof Set ? 'Set' : 'Map'}()`, 'near');
    else if (!(v instanceof Date)) {
      if (Array.isArray(v)) {
        put('[]', 'near');
        if (v.length) { put(`${code}.slice(0,1)`, 'near'); put(`[...${code},...${code}]`, 'near'); put(`${code}.reverse()`, 'near'); }
        for (const n of many) if (v.length) put(`((l) => Array.from({ length: ${n} }, (_, i) => l[i % l.length]))(${code})`, 'code');
      }
      // (One thing in it at a time; of a list its first and its last.)
      for (const k of Array.isArray(v) ? [...new Set([0, v.length - 1])].filter((i) => i >= 0 && v.length) : Object.keys(v)) others(v[k], `${code}[${JSON.stringify(k)}]`, { texts, numbers, many }, (c, from) => put(`((o) => { o[${JSON.stringify(k)}] = ${c}; return o; })(${code})`, from));
    }
  };
  const soft = new Set(asks.flat().filter((a) => a.of === 'there').map((a) => a.read));
  const spread = (codes, i) => {   // the values worth a try, and are these all there are?
    const seen = codes.map(value), said = about(i), out = new Map([...codes].reverse().map((c) => [c, 'met'])), put = (c, from) => { if (!out.has(c)) out.set(c, from); };
    for (const x of named) if (x[i] !== undefined) put(x[i], 'named');
    if (soft.has(i)) put('undefined', 'code');
    for (const [k, v] of [...seen.entries()].reverse()) others(v, codes[k], said, put);
    return { l: [...out], all: seen.every((v) => typeof v === 'boolean') };
  };
  const own = met.map((codes, i) => (codes ? { i, now: codes.at(-1), ...spread(codes, i) } : null)).filter(Boolean);
  const base = args.map((_, i) => names[i] ?? own.find((x) => x.i === i)?.now ?? 'undefined');
  let each = false;
  const said = (code) => { const v = value(code), plain = v === null || ['number', 'string', 'boolean'].includes(typeof v); if (!plain) try { return [JSON.stringify(v, (_, x) => (Number.isNaN(x) ? '\u0001NaN' : x))?.replaceAll('"\\u0001NaN"', 'NaN') ?? code, plain, null]; } catch { /* as it is written */ } return [code, plain, plain ? v : null]; };
  const ways = [], used = new Map(own.map((x) => [x.i, new Set()])), put = async (codes, changed) => {
    if (lost) return;
    if (performance.now() > end) { over = true; return; }
    if (!alone) tried++;
    mine = codes.every((c, i) => !met[i] || met[i].includes(c));
    for (const [i, l] of used) l.add(codes[i]);
    if (await differ(codes, !changed.length)) ways.push(changed.map((i) => [i, ...said(codes[i])]));
  };
  const go = async (from, many, codes, changed) => {
    if (!many) return put(codes, changed);
    for (let k = from; k <= own.length - many && !over && !lost; k++) for (const [c] of own[k].l) { if (over || lost) break; if (c !== own[k].now) { const next = [...codes]; next[own[k].i] = c; await go(k + 1, many - 1, next, [...changed, own[k].i]); } }
  };
  for (let many = 0; many <= own.length && !ways.length && !over && !lost; many++) {
    await go(0, many, base, []);
    if (!many && !ways.length) for (const x of named) { const codes = base.map((c, i) => x[i] ?? c); await put(codes, own.map((o) => o.i).filter((i) => codes[i] !== base[i])); }
    if (many === Math.min(1, own.length) && !over) each = true;
  }
  const values = own.map((x) => { const had = new Map(); for (const [c, from] of x.l) if (used.get(x.i).has(c)) { const [t] = said(c); if (!had.has(t)) had.set(t, from); } return [x.i, [...had], said(x.now)[0]]; });
  is.leave();
  const bare = own.filter((x) => [...used.get(x.i)].every((c) => nothing(value(c)))).map((x) => x.i);
  return { ...(is.outside() ? { outside: is.outside() } : {}), ...(went ? {} : { none: true }), ...(kit ? { ...(lost ? { lost } : {}), ...(alone.chance() ? { chances } : {}) } : {}), ways, tried, over, each, values, all: !kit && !over && own.every((x) => x.all), one: values.filter(([, l]) => l.length < 2).map(([i]) => i), bare, asked: asks.flatMap((l, side) => l.flatMap((x, n) => [...(x.of === 'runs' ? [] : never(n, x.of, got[side].get(n)).map((key) => [side, n, true, key])), ...(x.of === 'read' ? [] : (x.of === 'runs' ? [true] : [true, false]).filter((is) => !came[side].has(`${n} ${is}`)).map((is) => [side, n, is]))])) };
};

/** A window with nothing in it, made when it is first asked for. It goes with the browser. */
export class Empty {
  constructor(browser) { this.browser = browser; this.cdp = null; }
  async #open() { const c = await this.browser.newContext({ offline: true }), page = await c.newPage(); return c.newCDPSession(page); }
  /** What this gives there, or null when it took too long or could not be worked out. */
  async run(fn, arg, ms) {
    this.cdp ??= this.#open();
    // (What goes on after a wait the browser does not measure: that is broken off from here.)
    const cdp = await this.cdp, late = setTimeout(() => { this.cdp = null; cdp.send('Runtime.terminateExecution').catch(() => {}); }, 2 * ms);
    const r = await cdp.send('Runtime.evaluate', { expression: `(${fn})(${JSON.stringify(arg)})`, returnByValue: true, awaitPromise: true, timeout: ms }).catch(() => null);
    clearTimeout(late);
    return !r || r.exceptionDetails ? null : r.result.value;
  }
  /** What SEARCH gives for these, in the time one search has. */
  search(arg) { return this.run(SEARCH, { ...arg, language: language(), values: String(VALUES), local: [...LOCAL], until: TIME_MS }, 2 * TIME_MS); }
}

/**
 * Both formulas of a changed line, ready to be tried. pair: { was, now, test } of the graph. `reads`: what has to be known
 * for it, as places in the code ({ now } on what only the new version has); null when nothing can be said: each version
 * reads something the other does not, and nobody knows how the two belong together.
 */
export class Trial {
  static of(pair) {
    if (!pair) return null;
    const [a, b] = [pair.was, pair.now].map((f) => new Map(f.reads.map((r) => [r.name ?? r.code, r]))), less = a.size <= b.size ? a : b, more = less === a ? b : a;
    return [...less.keys()].every((k) => more.has(k)) && [...a.values(), ...b.values()].every((r) => !r.name || language().includes(r.name)) ? new Trial(pair, a, b) : null;
  }
  constructor(pair, a, b) {
    const all = this.all = [...new Set([...a.keys(), ...b.keys()])], of = (f) => f.code.map((x) => (typeof x === 'number' ? `$${all.indexOf(f.reads[x].name ?? f.reads[x].code)}` : x)).join('');
    this.said = { was: pair.was.text, now: pair.now.text };
    this.was = of(pair.was); this.now = of(pair.now); this.test = !!pair.test; this.part = !!pair.part;
    this.constants = [...new Set([...pair.was.constants, ...pair.now.constants])];
    // (What is asked, with what is read for it by its number here.)
    this.asks = [pair.was, pair.now].map((f) => (f.asks ?? []).map((x) => ({ ...x, read: x.read >= 0 ? all.indexOf(f.reads[x.read].name ?? f.reads[x.read].code) : -1 })));
    this.names = Object.fromEntries(all.flatMap((k, i) => ((a.get(k) ?? b.get(k)).name ? [[i, k]] : [])));
    this.reads = all.map((k) => (a.has(k) ? a.get(k) : { ...b.get(k), now: true })).filter((r) => !r.name).map((r) => ({ ...r, whole: true }));
  }
  /**
   * named: [{ [what is read]: value as code }], inputs to be run first (ai.js, apart).
   * met(read): the values something was seen to have, as code. { ways: [[{ node, code, plain, value }]], tried, over, each, values: [{ node, tried: [[text, from]], now }], all, one: [node], asked: [{ text, of, is }] },
   * or null when one was never seen or cannot be written down.
   */
  async run(empty, met, named = []) {
    const node = (i) => this.reads.find((r) => r.code === this.all[i]), l = this.all.map((k, i) => (this.names[i] ? null : met(node(i))));
    if (l.some((x, i) => !this.names[i] && !(x?.length && x.every((t) => t !== null)))) return null;
    const { was, now, test, names, constants, asks } = this, got = await empty.search({ was, now, test, names, met: l, constants, asks, named: named.map((x) => Object.fromEntries(Object.entries(x).flatMap(([k, c]) => (this.reads.some((r) => r.code === k) ? [[this.all.indexOf(k), c]] : [])))), things: THINGS });
    return got && { ...got, one: got.one.map(node), bare: got.bare.map(node), asked: got.asked.map(([side, n, is, key]) => ({ text: asks[side][n].text, of: asks[side][n].of, is, key })), values: got.values.map(([i, tried, now]) => ({ node: node(i), tried, now })), ways: got.ways.map((w) => w.map(([i, code, plain, value]) => ({ node: node(i), code, plain, value }))) };
  }
}
