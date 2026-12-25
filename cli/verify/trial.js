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

/** The key a value is asked under as a whole. */
export const wholeOf = (n) => `whole ${keyOf({ ...n, now: false })}`;

let names = null;
/** The names of the language itself, as an empty context of node has them; but for those that run a text or lead out of it. */
const language = () => (names ??= vm.runInNewContext('Object.getOwnPropertyNames(globalThis)').filter((k) => !['console', 'eval', 'Function', 'globalThis', 'WebAssembly'].includes(k)));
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
 * being there now; constants: what is written in both; language: the names
 * that mean something here; until: ms for all of it.
 * Gives { ways: [[[number, how it is said, is it plain?, value]]], tried, over, values: [[number, [how it is said], how that is said which is there now]], all }:
 * the ones with the fewest values that are not there now; over: the time was over before all of them were tried together.
 */
export const SEARCH = ({ was, now, test, names, met, constants, language, until }) => {
  const end = performance.now() + until, most = met.length ? Math.max(...met.keys()) + 1 : 0, args = Array.from({ length: Math.max(most, ...Object.keys(names).map((k) => Number(k) + 1), 0) }, (_, i) => `$${i}`);
  // (Whatever else has a name in a window stands for nothing.)
  const none = new Set();
  for (let o = globalThis; o && o !== Object.prototype; o = Object.getPrototypeOf(o)) for (const k of Object.getOwnPropertyNames(o)) if (!language.includes(k) && !args.includes(k) && /^[a-zA-Z_$][\w$]*$/.test(k)) none.add(k);
  const make = (code) => (0, eval)(`(${[...args, ...none].join(',')}) => (${code}\n)`), value = (code) => (0, eval)(`(${code})`);
  const [f, g] = [was, now].map(make);
  const same = (a, b) => {
    if (a === b || Object.is(a, b)) return true;
    if (typeof a !== 'object' || typeof b !== 'object' || !a || !b || Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false;
    if (a instanceof Date) return same(+a, +b);
    const [x, y] = [a, b].map((v) => (v instanceof Set ? [...v] : v instanceof Map ? [...v].flat() : Array.isArray(v) ? v : Object.entries(v).flat()));
    return x.length === y.length && x.every((v, i) => same(v, y[i]));
  };
  // (A thing is made anew for every try: what one of them did to it is not there for the other.)
  const run = (fn, codes) => { try { const v = fn(...codes.map(value)); return { v: test ? !!v : v }; } catch (e) { return { threw: e.name }; } };
  const differ = (codes) => { const a = run(f, codes), b = run(g, codes); return 'v' in a && 'v' in b ? !same(a.v, b.v) : a.threw !== b.threw; };
  const text = (v) => (typeof v === 'string' ? JSON.stringify(v) : Object.is(v, -0) ? '-0' : String(v));
  const spread = (codes) => {   // the values worth a try, and are these all there are?
    const seen = codes.map(value), kinds = new Set(seen.map((v) => (v === null ? 'null' : Array.isArray(v) ? 'list' : typeof v))), out = new Set([...codes].reverse());
    const near = (n) => { for (const x of [n, n + 1, n - 1]) out.add(text(x)); };
    if (kinds.has('boolean')) { out.add('true'); out.add('false'); }
    if (kinds.has('number')) for (const n of [...constants, ...seen]) if (typeof n === 'number') near(n);
    if (kinds.has('string')) { for (const s of constants) if (typeof s === 'string') out.add(text(s)); out.add('""'); }
    if (kinds.has('list')) for (const l of seen.filter(Array.isArray)) { const at = codes[seen.indexOf(l)]; out.add('[]'); out.add(`${at}.slice(0,1)`); out.add(`[...${at},...${at}]`); }
    if ([...kinds].some((k) => k === 'null' || k === 'undefined')) for (const c of constants) out.add(text(c));
    return { l: [...out], all: [...kinds].every((k) => k === 'boolean') };
  };
  const own = met.map((codes, i) => (codes ? { i, now: codes.at(-1), ...spread(codes) } : null)).filter(Boolean);
  const base = args.map((_, i) => names[i] ?? own.find((x) => x.i === i)?.now ?? 'undefined');
  let tried = 0, over = false;
  const said = (code) => { const v = value(code), plain = v === null || ['number', 'string', 'boolean'].includes(typeof v); if (!plain) try { return [JSON.stringify(v) ?? code, plain, null]; } catch { /* as it is written */ } return [code, plain, plain ? v : null]; };
  const ways = [], used = new Map(own.map((x) => [x.i, new Set()])), put = (codes, changed) => {
    if (performance.now() > end) { over = true; return; }
    tried++;
    for (const [i, l] of used) l.add(codes[i]);
    if (differ(codes)) ways.push(changed.map((i) => [i, ...said(codes[i])]));
  };
  const go = (from, many, codes, changed) => {
    if (!many) return put(codes, changed);
    for (let k = from; k <= own.length - many && !over; k++) for (const c of own[k].l) { if (over) break; if (c !== own[k].now) { const next = [...codes]; next[own[k].i] = c; go(k + 1, many - 1, next, [...changed, own[k].i]); } }
  };
  for (let many = 0; many <= own.length && !ways.length && !over; many++) go(0, many, base, []);
  return { ways, tried, over, values: own.map((x) => [x.i, [...used.get(x.i)].map((c) => said(c)[0]), said(x.now)[0]]), all: !over && own.every((x) => x.all) };
};

/** A window with nothing in it, made when it is first asked for. It goes with the browser. */
export class Empty {
  constructor(browser) { this.browser = browser; this.cdp = null; }
  async #open() { const c = await this.browser.newContext({ offline: true }), page = await c.newPage(); return c.newCDPSession(page); }
  /** What this gives there, or null when it took too long or could not be worked out. */
  async run(fn, arg, ms) {
    this.cdp ??= this.#open();
    const r = await (await this.cdp).send('Runtime.evaluate', { expression: `(${fn})(${JSON.stringify(arg)})`, returnByValue: true, timeout: ms }).catch(() => null);
    return !r || r.exceptionDetails ? null : r.result.value;
  }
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
    this.was = of(pair.was); this.now = of(pair.now); this.test = !!pair.test; this.part = !!pair.part;
    this.constants = [...new Set([...pair.was.constants, ...pair.now.constants])];
    this.names = Object.fromEntries(all.flatMap((k, i) => ((a.get(k) ?? b.get(k)).name ? [[i, k]] : [])));
    this.reads = all.map((k) => (a.has(k) ? a.get(k) : { ...b.get(k), now: true })).filter((r) => !r.name).map((r) => ({ ...r, whole: true }));
  }
  /**
   * met(read): the values something was seen to have, as code. { ways: [[{ node, code, plain, value }]], tried, over, values: [{ node, tried, now }], all },
   * or null when one was never seen or cannot be written down.
   */
  async run(empty, met) {
    const node = (i) => this.reads.find((r) => r.code === this.all[i]), l = this.all.map((k, i) => (this.names[i] ? null : met(node(i))));
    if (l.some((x, i) => !this.names[i] && !(x?.length && x.every((t) => t !== null)))) return null;
    const { was, now, test, names, constants } = this, got = await empty.run(SEARCH, { was, now, test, names, met: l, constants, language: language(), until: TIME_MS }, 2 * TIME_MS);
    return got && { ...got, values: got.values.map(([i, tried, now]) => ({ node: node(i), tried, now })), ways: got.ways.map((w) => w.map(([i, code, plain, value]) => ({ node: node(i), code, plain, value }))) };
  }
}
