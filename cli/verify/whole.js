// A whole function of the old and of the new code, run by itself, and whether both do the same.
//
// Where more is another than one expression that only reads, what counts is what the function around it (written out by the
// graph, engine/graph/reaches/whole.mjs) gives back, and what it does to the rest of the program. Both are run side by side
// in the empty window (trial.js), with the values the page was seen to have around them. What nobody has a value for, a
// function of the program, a thing the page made, stands there as "that thing": it can be handed on, be asked for a part of
// it, be set and be called. None of that is carried out. It is written down, in its order: which thing was called with what,
// what was put where. A function that is handed out is run at the end as well, since somebody else would run it. And each
// call to the outside may fail: that is tried too.
//
// What nobody has a value for can say nothing about itself. As soon as the code asks whether it holds, compares it or
// calculates with it, or hands it to something of the language, which may do any of that unseen, that run says nothing
// (`lost`), and with it the whole.
//
// That both did the same settles something only where all that a function met was given to it here, and tried: it worked
// something out of its values and gave that back. Known is a value it was given, plain data made of these, and what of the
// language only reads, or changes only what it is called on (PURE and CHANGES in the graph's tables, without LOCAL).
// Everything else is not known, whatever it is: a thing of the program, for it may do anything and change what is read next;
// a function that is handed out, for nobody says how often it runs, on what, and what has changed by then; what waits; the
// time and where somebody is; chance; another function of the language. The first of these is named (`outside`), and nothing
// is settled.
import { THINGS, language } from './trial.js';
import { CHANGES, LOCAL, PURE, TESTS } from '../../engine/graph/reaches/tables.mjs';

/** In the empty window: what gives the written functions their meaning. tests: the language's methods that ask a function given to them only whether it holds; pure: those that only read, or change only what they are called on; until: as performance.now(). Gives play(made, how) => { v } what came of it, outside: the first thing it met that was not given here, { lost: why }, or { late } when the time was over; chance(): did it ask for chance? */
export const KIT = ({ tests, pure, until }) => {
  const MARK = '\u2063', names = new WeakMap(), later = setTimeout, native = (f) => /\{\s*\[native code\]\s*\}$/.test(Function.prototype.toString.call(f)), IDLE = {};
  let lost = null, told = [], calls = 0, fails = 0, handed = [], ids = new Map(), promises = [], dice = [0], thrown = 0, chance = false, outside = null;
  const meets = (what) => { outside ??= what; }, plain = (l) => JSON.stringify(l, (_, x) => (typeof x === 'bigint' ? `${x}n` : x));
  const lose = (why) => { lost ??= why; throw new Error('nobody knows'); }, unknown = (v) => (typeof v === 'function' || (typeof v === 'object' && v !== null)) && names.has(v), marked = (v) => typeof v === 'string' && v.includes(MARK), dark = (v) => unknown(v) || marked(v);
  const nameOf = (v) => (unknown(v) ? names.get(v) : 'a text made of something unknown');
  const holds = (v) => { try { return Array.isArray(v) || v instanceof Set ? [...v].some(dark) : v instanceof Map ? [...v].flat().some(dark) : false; } catch { return true; } };
  /** Something of the program that nobody has here. known: [[names of the way to a part of it, value]], what is known of it all the same. */
  const thing = (name, known = [], waited = false) => {
    const kept = new Map(known.filter(([w]) => w.length === 1).map(([[k], v]) => [k, v]));
    const part = (k) => { if (!kept.has(k)) kept.set(k, thing(`${name}.${k}`, known.filter(([w]) => w.length > 1 && w[0] === k).map(([w, v]) => [w.slice(1), v]))); return kept.get(k); }, no = () => lose(`what \`${name}\` is`);
    const p = new Proxy(() => {}, {
      get: (_, k) => {
        if (k === Symbol.toPrimitive) return (hint) => { if (hint !== 'string') no(); meets(`what \`${name}\` is`); return `${MARK}${name}${MARK}`; };
        if (k === Symbol.iterator) return function* () { for (let i = 0; ; i++) yield part(String(i)); };
        return typeof k === 'symbol' ? no() : waited && k === 'then' ? undefined : part(k);
      },
      set: (_, k, v) => { if (typeof k === 'symbol') no(); meets(`what comes of setting \`${name}.${k}\``); told.push(['put', `${name}.${k}`, said(v)]); kept.set(k, v); return true; },
      deleteProperty: (_, k) => { meets(`what comes of taking \`${name}.${String(k)}\` away`); told.push(['took', `${name}.${String(k)}`]); kept.set(k, undefined); return true; },
      apply: no, construct: no, has: no, ownKeys: no, getOwnPropertyDescriptor: no, defineProperty: no, getPrototypeOf: no, setPrototypeOf: no, isExtensible: no, preventExtensions: no,
    });
    names.set(p, name);
    return p;
  };
  /** A value as plain data, as it is now. A function is a number: it is run later (`handed`). */
  const said = (v, on = []) => {
    if (unknown(v)) { meets(`what \`${names.get(v)}\` is`); return ['thing', names.get(v)]; }
    if (typeof v === 'symbol') return lose('what a symbol is');
    if (typeof v === 'function') { meets(`what is done with ${v.name ? `the function \`${v.name}\`` : 'a function it hands out'}`); if (native(v)) return ['of the language', v.name]; if (!ids.has(v)) { ids.set(v, ids.size); handed.push(v); } return ['function', ids.get(v), v.name]; }
    if (typeof v !== 'object' || v === null) return v;
    if (on.includes(v)) return ['itself', on.indexOf(v)];
    const l = [...on, v], all = (x) => x.map((y) => said(y, l));
    if (v instanceof Promise) { meets('what happens while it waits'); promises.push(v); return ['later', promises.length]; }
    if (v instanceof Error) return ['error', v.name, v.message];
    if (v instanceof RegExp) return ['pattern', String(v), v.lastIndex];
    if (v instanceof Date) { meets('in which time zone it is'); return ['date', +v]; }
    if (v instanceof Map) return ['map', all([...v].flat())];
    if (v instanceof Set) return ['set', all([...v])];
    if (Array.isArray(v)) return ['list', all(Array.from(v)), v.length - Object.keys(v).length];
    if (ArrayBuffer.isView(v)) return ['numbers', v.constructor.name, ...v];
    if (![null, Object.prototype].includes(Object.getPrototypeOf(v))) return lose('what a thing of a class of its own is');
    return ['object', Object.keys(v).flatMap((k) => [k, said(v[k], l)])];
  };
  const out = (what, name, args) => {
    meets(`what \`${name}\` does`);
    if (args.some((a) => typeof a === 'function' && !unknown(a) && native(a) && /^$/.test(a.name))) lose('what a promise of the program does');   // (the language itself is at work here)
    told.push([what, name, args.map((a) => said(a))]);
    if (++calls === fails) throw thing(`what ${name} failed with`);
    return `${name}()#${calls}`;
  };
  /** The language's own is called: with what somebody has. It may look at all it gets. */
  const own = (f, on, args, key, make = false) => {
    if (f === Date.now || (f === Date && !(make && args.length))) return thing('the time');
    if (!pure.includes(f.name)) meets(`what \`${f.name}\` of the language does`);
    if (args.some(dark) || (make && args.some(holds)) || marked(on)) lose(`what \`${nameOf(args.find(dark) ?? on)}\` is`);
    if (holds(on) && (/^(to)?sort(ed)?$/i.test(key) ? !args.length : args.some((a) => typeof a !== 'function' || native(a)))) lose('what is in a list');
    // (Each of a list that is waited for as a whole is waited for by itself.)
    const given = on === Promise ? args.map((a) => (Array.isArray(a) ? a.map((x) => (unknown(x) ? wait(x) : x)) : a)) : args.map((a) => (typeof a === 'function' && !native(a) && (tests.includes(key) || key === 'flatMap') ? (...l) => help.$k(a(...l)) : a));
    return make ? new f(...given) : f.apply(on, given);
  };
  const wait = (v) => (unknown(v) ? thing(out('waits for', names.get(v), []), [], true) : v);
  const help = {
    // (What a function is called on, where nobody here called it on something.)
    $h: (v) => (v === undefined || v === globalThis ? thing('this') : v),
    $k: (v) => (dark(v) ? lose(`what \`${nameOf(v)}\` is`) : v),
    $o: (v) => (marked(v) ? lose(nameOf(v)) : v),
    $z: (v) => (unknown(v) ? lose(`whether \`${nameOf(v)}\` has all of it`) : v),
    $p: (a, b) => ((unknown(a) && typeof b !== 'string') || (unknown(b) && typeof a !== 'string') ? lose(`what \`${nameOf(unknown(a) ? a : b)}\` is`) : unknown(a) || unknown(b) ? `${a}${b}` : a + b),
    $f: (f, args) => (unknown(f) ? thing(out('called', names.get(f), args)) : typeof f === 'function' && native(f) ? own(f, undefined, args, f.name) : f(...args)),
    $c: (on, key, args) => {
      if (unknown(on)) { const f = on[key]; return unknown(f) ? thing(out('called', names.get(f), args)) : typeof f === 'function' ? f.apply(on, args) : lose(`what \`${names.get(on)}.${key}\` does`); }
      const f = on[key];
      return unknown(f) ? thing(out('called', names.get(f), args)) : typeof f === 'function' && native(f) ? own(f, on, args, key) : f === undefined || f === null ? on[key]() : f.apply(on, args);
    },
    $n: (f, args) => (unknown(f) ? thing(out('made', names.get(f), args)) : native(f) ? own(f, undefined, args, f.name, true) : lose('what is made there')),
    $s: (v, asks) => { if (dark(v)) lose(`what is in \`${nameOf(v)}\``); asks?.((v?.length ?? v?.size ?? (v && typeof v === 'object' ? Object.keys(v).length : 0)) > 0); return v; },
    $w: (v) => wait(v),
    $e: (tag, props, parts) => ({ tag: unknown(tag) ? names.get(tag) : tag, props, parts }),
  };
  // What the language itself leaves to chance: here it is what the run says, so that both get the same.
  Math.random = () => { chance = true; meets('what chance gives'); return dice[thrown++ % dice.length]; };
  const soon = (v) => (v instanceof Promise ? Promise.race([v, new Promise((ok) => { later(ok, 0, IDLE); })]) : v);
  /** made: { env: [[name, value, known parts, has it a value?]], make } as the code gives it. fail: which call to the outside fails. */
  const play = async (made, { fail = 0, dice: d = [0], waits = false } = {}) => {
    lost = null; outside = null; told = []; calls = 0; fails = fail; handed = []; ids = new Map(); promises = []; dice = d; thrown = 0;
    const got = {};
    const all = async (f, args) => { try { const r = f(...args); if (!unknown(r) && r instanceof Promise) meets('what happens while it waits'); const v = unknown(r) ? r : await soon(r); return v === IDLE ? ['still waits'] : ['gave', said(v)]; } catch (e) { return ['failed', said(e)]; } };
    try {
      const env = made.env.map(([name, v, known, has]) => (has ? v : thing(name, known))), [run, after] = made.make(help, ...env);
      const now = (l) => { const given = made.env.map(([, v, known, has]) => (has ? said(v) : known.map(([, x]) => said(x)))), o = outside, s = [said(l), given]; outside = o; return s; }, before = plain(now(env));
      got.gave = await all(run, []);
      if (waits) await new Promise((ok) => { later(ok, 0); });
      for (let i = 0, k = 0; i < handed.length || k < promises.length;) {
        if (performance.now() > until || lost) break;
        if (k < promises.length) { const p = promises[k++]; told.push(['came', k, await all(() => p, [])]); continue; }
        const f = handed[i++]; told.push(['then', i, await all(f, Array.from({ length: f.length }, (_, j) => thing(`what function ${i} is given, ${j + 1}`)))]);
      }
      // (What its names stand for now, and what became of the things it had, also of those that are only a part of something.)
      got.after = now(after());
      if (plain(got.after) !== before) meets('who else has what it changes');
    } catch (e) { lost ??= String(e?.message ?? e); }
    // (A name that has no meaning here has one there.)
    if (/"(ReferenceError|SyntaxError)"/.test(JSON.stringify([got.gave, told]))) lost ??= 'a name in it';
    if (performance.now() > until) return { late: true };
    return lost ? { lost } : { v: [got.gave, got.after, told], calls, outside, gave: got.gave[0] !== 'failed' };
  };
  return { play, chance: () => chance };
};

/** Both versions of a function, ready to be run. whole: { was, now, given, at, span } of the graph. */
export class Play {
  static of(whole) { return whole ? new Play(whole) : null; }
  constructor(whole) {
    this.whole = whole; this.span = whole.span; this.at = whole.at;
    const news = new Map(whole.now.reads.map((r) => [r.at, { ...r, now: true }]));
    for (const r of whole.was.reads) news.set(r.at, r);
    this.reads = [...news.values()].map((r) => ({ ...r, whole: true }));
    // (A name of the language that the file gives to something of its own is that.)
    this.names = [...new Set([...whole.was.names, ...whole.now.names])].filter((k) => whole.given.includes(k) || !language().includes(k));
  }
  /** As Trial's run (trial.js): the same search, and what differs is what the two did. `lost`: why nothing can be said; `outside`: what they met that was not given here. */
  async run(empty, met, named = []) {
    const known = [], has = new Map();
    for (const r of [...this.reads].sort((a, b) => a.at.split('.').length - b.at.split('.').length)) {
      const way = r.at.split('.');
      if (!this.names.includes(way[0]) || way.some((_, i) => has.has(way.slice(0, i + 1).join('.')))) continue;
      const l = met(r);
      if (l?.length && l.every((x) => x !== null)) { has.set(r.at, known.length); known.push({ ...r, met: l }); }
    }
    const env = this.names.map((k) => (has.has(k) ? `[${JSON.stringify(k)}, $${has.get(k)}, [], true]` : `[${JSON.stringify(k)}, undefined, [${[...has].filter(([at]) => at.startsWith(`${k}.`)).map(([at, i]) => `[${JSON.stringify(at.split('.').slice(1))}, $${i}]`).join(', ')}], false]`)).join(', ');
    const helpers = '{ $k, $o, $p, $c, $f, $n, $s, $w, $e, $z, $h }', code = (f) => `{ env: [${env}], make: (${[helpers, ...this.names].join(', ')}) => [${f.code}, () => [${this.names.join(', ')}]] }`;
    const { was, now } = this.whole, got = await empty.search({ was: code(was), now: code(now), names: {}, met: known.map((k) => k.met), constants: [...new Set([...was.constants, ...now.constants])], asks: [was.asks, now.asks], named: named.map((x) => Object.fromEntries(known.flatMap((k, i) => (x[k.code] === undefined ? [] : [[i, x[k.code]]])))), things: THINGS, kit: { code: String(KIT), tests: [...TESTS], pure: [...PURE, ...CHANGES].filter((k) => !LOCAL.has(k)), waits: was.waits || now.waits } });
    return got && { ...got, one: got.one.map((i) => known[i]), asked: got.asked.map(([side, n, is]) => ({ text: [was, now][side].asks[n].text, of: [was, now][side].asks[n].of, is })), values: got.values.map(([i, tried, here]) => ({ node: known[i], tried, now: here })), ways: got.ways.map((w) => w.map(([i, c, plain, value]) => ({ node: known[i], code: c, plain, value }))) };
  }
}
