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
import { keyOf } from './wish.js';

export const THINGS = 400;   // how much of one value is written out, and how long one is made

/** The key a value is asked under as a whole. */
export const wholeOf = (n) => `whole ${keyOf({ ...n, now: false })}`;

let names = null;
/** The names of the language itself, as an empty context of node has them; but for those that run a text or lead out of it. */
export const language = () => (names ??= vm.runInNewContext('Object.getOwnPropertyNames(globalThis)').filter((k) => !['console', 'eval', 'Function', 'globalThis', 'WebAssembly'].includes(k)));
const TIME_MS = 1000;   // for one search; it bounds the work, and how many were tried is said

/** In the page: a value as code that makes the same one anywhere, or null when nothing written can (a function, an element, a thing of a class of the app). `most`: how many things in it are written out. */
export const WRITTEN = (value, most) => {
  let left = most;
  const on = [], of = (v) => {
    if (left-- <= 0) throw 0;
    if (v === undefined) return 'undefined';
    if (v === null || typeof v === 'boolean') return String(v);
    if (typeof v === 'number') return Object.is(v, -0) ? '-0' : String(v);
    if (typeof v === 'bigint') return `${v}n`;
    if (typeof v === 'string') return JSON.stringify(v);
    if (typeof v !== 'object' || on.includes(v)) throw 0;
    const made = Object.getPrototypeOf(v);
    on.push(v);
    const said = v instanceof Date ? `new Date(${+v})` : Array.isArray(v) ? `[${Array.from(v, of).join(',')}]` : v instanceof Map ? `new Map([${[...v].map(([k, x]) => `[${of(k)},${of(x)}]`).join(',')}])` : v instanceof Set ? `new Set([${[...v].map(of).join(',')}])`
      : made === null || Object.getPrototypeOf(made) === null ? `{${Object.keys(v).map((k) => `[${JSON.stringify(k)}]:${of(v[k])}`).join(',')}}` : null;
    if (said === null) throw 0;
    on.pop();
    return said;
  };
  try { return of(value); } catch { return null; }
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
 * they ask that never came out that way; each: every one of these values was tried at least once.
 *
 * kit: what whole functions are run with (whole.js): { code, tests, pure, waits }. Then the two are what each made of it, and also lost: why nothing can be said of
 * them all the same, outside: what they met that was not given here, none: they failed with everything, and chances: the numbers chance gave. What they leave to chance is part of what is tried: a number between any two of those written in them, and each of these.
 */
export const SEARCH = async ({ was, now, test, names, met, constants, asks = [[], []], named = [], language, things, until, kit = null }) => {
  const end = performance.now() + until, most = met.length ? Math.max(...met.keys()) + 1 : 0, args = Array.from({ length: Math.max(most, ...Object.keys(names).map((k) => Number(k) + 1), 0) }, (_, i) => `$${i}`);
  // (Whatever else has a name in a window stands for nothing.)
  const none = new Set();
  for (let o = globalThis; o && o !== Object.prototype; o = Object.getPrototypeOf(o)) for (const k of Object.getOwnPropertyNames(o)) if (!language.includes(k) && !args.includes(k) && /^[a-zA-Z_$][\w$]*$/.test(k)) none.add(k);
  const make = (code) => (0, eval)(`(${['$t', ...args, ...none].join(',')}) => (${code}\n)`), value = (code) => (0, eval)(`(${code})`);
  const came = asks.map(() => new Set()), sees = came.map((s, i) => (n, v) => { s.add(`${n} ${asks[i][n].of === 'there' ? v !== null && v !== undefined : !!v}`); return v; });
  const [f, g] = [was, now].map((code, i) => { const fn = make(code); return (...l) => fn(sees[i], ...l); });
  const same = (a, b) => {
    if (a === b || Object.is(a, b)) return true;
    if (typeof a !== 'object' || typeof b !== 'object' || !a || !b || Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false;
    if (a instanceof Date) return same(+a, +b);
    const [x, y] = [a, b].map((v) => (v instanceof Set ? [...v] : v instanceof Map ? [...v].flat() : Array.isArray(v) ? v : Object.entries(v).flat()));
    return x.length === y.length && x.every((v, i) => same(v, y[i]));
  };
  // (A thing is made anew for every try: what one of them did to it is not there for the other.)
  const run = (fn, codes) => { try { const v = fn(...codes.map(value)); return { v: test ? !!v : v }; } catch (e) { return { threw: e.name }; } };
  const alone = kit && (0, eval)(`(${kit.code})`)({ tests: kit.tests, pure: kit.pure, until: end });
  let lost = null, outside = null, went = false, over = false, tried = 0;
  const chances = [...new Set([0, ...constants.filter((c) => typeof c === 'number' && c > 0 && c < 1)])].sort((a, b) => a - b).flatMap((c, i, l) => [c, (c + (l[i + 1] ?? 1)) / 2]), dice = chances.flatMap((c, i) => [[c], [...chances.slice(i), ...chances.slice(0, i)]]);
  /** Do the two do another thing with these? Of whole functions: whatever chance gives, and whichever of their calls to the outside fails. */
  const differ = async (codes, first) => {
    if (!alone) { const a = run(f, codes), b = run(g, codes); return 'v' in a && 'v' in b ? !same(a.v, b.v) : a.threw !== b.threw; }
    const both = async (how) => { tried++; const [a, b] = [await alone.play(f(...codes.map(value)), { ...how, waits: kit.waits }), await alone.play(g(...codes.map(value)), { ...how, waits: kit.waits })]; over ||= !!(a.late || b.late); lost ??= a.lost ?? b.lost ?? null; outside ??= a.outside ?? b.outside ?? null; went ||= !!a.gave && !!b.gave; return { a, other: !!a.v && !!b.v && !same(a.v, b.v) }; };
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
  return { ...(kit ? { ...(lost ? { lost } : {}), ...(outside ? { outside } : {}), ...(went ? {} : { none: true }), ...(alone.chance() ? { chances } : {}) } : {}), ways, tried, over, each, values, all: !kit && !over && own.every((x) => x.all), one: values.filter(([, l]) => l.length < 2).map(([i]) => i), asked: asks.flatMap((l, side) => l.flatMap((x, n) => (x.of === 'runs' ? [true] : [true, false]).filter((is) => !came[side].has(`${n} ${is}`)).map((is) => [side, n, is]))) };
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
  search(arg) { return this.run(SEARCH, { ...arg, language: language(), until: TIME_MS }, 2 * TIME_MS); }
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
    return got && { ...got, one: got.one.map(node), asked: got.asked.map(([side, n, is]) => ({ text: asks[side][n].text, of: asks[side][n].of, is })), values: got.values.map(([i, tried, now]) => ({ node: node(i), tried, now })), ways: got.ways.map((w) => w.map(([i, code, plain, value]) => ({ node: node(i), code, plain, value }))) };
  }
}
