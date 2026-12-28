// What the changed code holds: the values it reads, looked at in the running page.
//
// Two screens that look alike can hold different memory: a declined payment stays in a list, and the next one finds it
// there. What a screen shows cannot tell them apart; the code can. Where the changed lines stand, the browser is asked,
// each time they run, for the values they name. The names are kept, not copies, and looked at again after every
// action, whoever changed what they stand for. So it is known that something new was stored, and that the two versions store
// something different, before a screen shows it.
//
// Values without end are sorted into kinds, or a counter would be new for ever. The kinds come from the code: none, one
// and many; below, at and above each number the changed lines name; and a word that is written in the project's own
// code more than once is itself, while any other text is data.

import { PURE } from '../../engine/graph/reaches/tables.mjs';
import { deskOf } from './questions.js';
import { THINGS, WRITTEN } from './trial.js';

const MOST_RUNS = 200;    // how many runs of one changed place are looked at between two actions; the rest are counted by coverage alone
const MOST_STOPS = 50;    // how many times the page is stopped at one place between two actions, to be asked there
const NODES = THINGS;   // how much of one value is looked at
const ENTRIES = 20;  // how many entries of a table are tried in a field
const LISTED = 500;  // how much of a list is told that something is asked of

/** Of what kind a number is: which of these it is, or between which two it lies. */
export const numbered = (cuts) => (n) => { if (Number.isNaN(n)) return 'NaN'; for (const c of cuts) { if (n < c) return `<${c}`; if (n === c) return `${c}`; } return `>${cuts.at(-1)}`; };

/**
 * In page, before anything of the app: reads as the code there would, one step at a time, and only where a step runs nothing
 * of the app. Else it throws NO, before the step. Only what lies there as a value is read (what has a getter is not), nothing
 * that stands for another thing (a Proxy: each one made here is known from then on), and only the language's own functions are
 * called, as they were before the app came, with what they run nothing of the app by. pure: the names of those that change nothing.
 */
const READER = (pure) => {
  const NO = { no: 'wrkr' }, no = () => { throw NO; }, GONE = { gone: 'wrkr' }, { getOwnPropertyDescriptor: lies, getPrototypeOf: over } = Object, { apply, construct, ownKeys } = Reflect, { isArray } = Array;
  // (Windows of one app hand things to each other.)
  const others = (() => { const none = () => new WeakSet(); try { if (!window.top.__wrkrOthers) Object.defineProperty(window.top, '__wrkrOthers', { value: none() }); return window.top.__wrkrOthers; } catch { return none(); } })(), has = WeakSet.prototype.has.bind(others), add = WeakSet.prototype.add.bind(others);
  // (Both are the browser's own with one more thing done, so what an app reads of them is what it always was. Kept weakly: a proxy nobody holds any more is gone.)
  const Own = Proxy;
  Own.revocable = new Own(Own.revocable, { apply: (f, on, l) => { const r = apply(f, on, l); add(r.proxy); return r; } });
  Object.defineProperty(window, 'Proxy', { value: new Own(Own, { construct: (f, l) => { const p = construct(f, l); add(p); return p; } }) });
  const thing = (v) => (typeof v === 'object' && v !== null) || typeof v === 'function', ours = new WeakSet(), flat = (v) => (thing(v) ? no() : v);
  const get = (o, k) => {
    if (o === null || o === undefined) throw new TypeError('nothing');
    for (let x = thing(o) ? o : Object(o); x; x = over(x)) { if (has(x)) no(); const d = lies(x, k); if (d) return 'value' in d ? d.value : no(); }
    return undefined;
  };
  const plain = (l) => l.every((v) => !thing(v)), simple = (v) => !has(v) && [Array.prototype, Map.prototype, Set.prototype, Date.prototype].includes(over(v)) && !lies(v, 'constructor');
  const values = (l) => { for (let i = 0; i < l.length; i++) { const d = lies(l, i); if (d && !('value' in d)) no(); } return l; };
  // What the language itself asks for on the way, as it was before the app came: one that was put in its place is code of the app.
  const first = [RegExp.prototype, Array.prototype, Map.prototype, Set.prototype, Date.prototype, String.prototype].flatMap((o) => ownKeys(o).filter((k) => o === RegExp.prototype || typeof k === 'symbol' || k === 'constructor').map((k) => [o, k, lies(o, k)])), its = [over([].values()), over(new Map().entries()), over(new Set().values()), over(''[Symbol.iterator]())].map((o) => [o, 'next', lies(o, 'next')]);
  const asWas = () => [...first, ...its].every(([o, k, d]) => { const now = lies(o, k); return now && now.value === d.value && now.get === d.get; });
  // (One that looks for all there are begins at 0 and leaves it there; one that goes on from where it was does not.)
  const pattern = (v) => !has(v) && over(v) === RegExp.prototype && !ownKeys(v).some((k) => k !== 'lastIndex'), marks = lies(RegExp.prototype, 'flags').get, goes = (v) => { const f = marks.call(v); return f.includes('y') || (f.includes('g') && v.lastIndex !== 0); };
  // What each of them may be given: whose method it is, and with what.
  const may = new Map(), take = (on, of, but = []) => { for (const k of ownKeys(on)) { const d = typeof k === 'string' && pure.includes(k) && !but.includes(k) && lies(on, k); if (d && typeof d.value === 'function') may.set(d.value, of); } };
  const words = (o, l) => !thing(o) && l.every((v) => !thing(v) || ours.has(v) || (v instanceof RegExp && pattern(v) && !goes(v)));
  take(String.prototype, words); take(Number.prototype, words); take(Boolean.prototype, words);
  const lists = (o, l) => isArray(o) && simple(o) && !!values(o) && l.every((v) => !thing(v) || ours.has(v)), asks = (free) => (o, l) => lists(o, l.map((v, i) => (free(i) && typeof v !== 'function' && !(thing(v) && has(v)) ? 0 : v)));
  take(Array.prototype, lists, ['toString', 'toLocaleString', 'join', 'flat', 'flatMap', 'toSorted', 'entries', 'keys', 'values']);
  for (const k of ['join', 'toSorted', 'toString']) if (Array.prototype[k]) may.set(Array.prototype[k], (o, l) => lists(o, l) && plain(o));
  // (These take a thing as what it is, and look for nothing in it.)
  for (const k of ['includes', 'indexOf', 'lastIndexOf']) may.set(Array.prototype[k], asks((i) => i === 0)); for (const k of ['reduce', 'reduceRight']) may.set(Array.prototype[k], asks((i) => i === 1));
  const holds = (o, l) => simple(o) && plain(l.filter((v) => typeof v === 'function'));
  for (const on of [Map.prototype, Set.prototype]) take(on, (o, l) => (o instanceof Map || o instanceof Set) && holds(o, l), ['entries', 'keys', 'values', 'toString']);
  take(Date.prototype, (o, l) => o instanceof Date && simple(o) && plain(l), ['toString', 'valueOf']); may.set(Date.prototype.getTime, (o) => o instanceof Date && simple(o));
  may.set(RegExp.prototype.test, (o, [t]) => o instanceof RegExp && pattern(o) && !marks.call(o).includes('g') && !goes(o) && !thing(t));
  take(Math, (o, l) => plain(l)); take(Number, (o, l) => plain(l)); take(String, (o, l) => plain(l));
  for (const f of [Number, String, Boolean, parseInt, parseFloat, isNaN, isFinite, encodeURIComponent, decodeURIComponent, encodeURI, decodeURI]) may.set(f, (o, l) => plain(l));
  may.set(isArray, () => true); may.set(Object.is, () => true); may.set(Object.keys, (o, [v]) => !thing(v) || !has(v));
  const call = (o, k, l) => { const f = o === null && typeof k === 'function' ? k : get(o, k), of = may.get(f); return of && asWas() && of(o, l) ? apply(f, o, of === words ? l.map((v) => (ours.has(v) ? (...a) => flat(v(...a)) : v)) : l) : no(); };
  /** What is spread out: a text, or a list, map or set as the language makes them. */
  const each = (v) => (asWas() && (typeof v === 'string' || (isArray(v) && simple(v) && !lies(v, Symbol.iterator) && values(v)) || (thing(v) && (over(v) === Map.prototype || over(v) === Set.prototype) && simple(v) && !lies(v, Symbol.iterator))) ? v : no());
  /** `v instanceof k`, as the language works it out for one that has no say of its own in it. */
  const asked = Function.prototype[Symbol.hasInstance], kind = (v, k) => {
    if (typeof k !== 'function' || has(k) || get(k, Symbol.hasInstance) !== asked) no();
    if (!thing(v)) return false;
    const of = lies(k, 'prototype')?.value; if (!thing(of)) no();   // (a bound one asks the one behind it)
    for (let x = v; ;) { if (has(x)) no(); x = over(x); if (x === null) return false; if (x === of) return true; }
  };
  /** Can this thing be looked into: itself; or, with `most`, all there is in it, as far as somebody writes it out? */
  const seen = (v, most = 0) => {
    if (!asWas()) no();
    let left = most;
    const on = new Set(), of = (x) => {
      if (typeof x !== 'object' || x === null || on.has(x)) return;
      if (has(x)) no();
      on.add(x);
      if (!most) { if (!isArray(x) && !(over(x) === Map.prototype || over(x) === Set.prototype)) { get(x, 'length'); get(x, 'size'); } else values(isArray(x) ? x : []); return; }
      if (left-- <= 0) return;
      const from = over(x);
      if ([Array, Map, Set, Date].some((k) => x instanceof k && from !== k.prototype)) no();   // (one of the app's own making)
      if (from === Map.prototype) for (const [k, y] of x) { of(k); of(y); } else if (from === Set.prototype) for (const y of x) of(y);
      else if (from !== null && from !== Array.prototype && from !== Date.prototype && (has(from) || over(from) !== null)) return;   // (a thing of the app's own kind is not written out)
      else for (const k of ownKeys(x)) { const d = lies(x, k); if (!('value' in d)) no(); of(d.value); }
    };
    of(v);
  };
  return { NO, get, flat, call, each, kind, seen, own: (f) => { ours.add(f); return f; }, there: (v) => { if (v === null || v === undefined) throw GONE; return v; }, maybe: (f) => { try { return f(); } catch (e) { if (e === GONE) return undefined; throw e; } } };
};

/** In page: keeps what the changed lines name, and says what kind of values they are. */
const HOLD = ([cuts, words, values, pure], written, at, reader) => {
  if (window.__wrkrHold) return;
  const calmly = reader(pure);
  const known = new Set(words), own = new Set(values), last = new Map(), runs = new Map(), answers = new Map(), mine = new Map(), round = new Map(), fresh = new Map(), halts = new Map(), many = new Set(), live = new Set(), whole = new Map(), deep = new Map();
  let given = [], met = {}, waiting = null;
  const dated = (v) => (v instanceof Date && !Number.isNaN(+v) ? v.toISOString() : null);
  // A value as it is said to a person: numbers, words of the code itself, how many of something; other texts are data, and stay here.
  const spoken = (v) => (v === null || v === undefined || ['boolean', 'number', 'bigint'].includes(typeof v) ? String(v) : typeof v === 'string' ? (v === '' || own.has(v) ? JSON.stringify(v) : 'a text') : dated(v) ?? (Array.isArray(v) || v instanceof Set || v instanceof Map ? ((n) => `${n} ${n === 1 ? 'entry' : 'entries'}`)(v.length ?? v.size) : null));
  const text = (t) => (t === '' || own.has(t) ? JSON.stringify(t) : 'text');
  const opaque = (v) => typeof v === 'function' || v instanceof Node || v instanceof Event || v === window || v instanceof Promise;
  const entries = (v) => {
    if (v instanceof Map) return [...v];
    const out = [];
    for (const k of Object.keys(v)) { const d = Object.getOwnPropertyDescriptor(v, k); if (d) out.push([k, 'value' in d ? d.value : undefined]); }
    return out;
  };
  /** { parts, exact, sizes }: the kinds of what it holds, each by its place; and its numbers and lengths, for seeing one grow. */
  const look = (value, texts = null) => {
    let left = NODES, most = 0;
    const seen = new Set(), sizes = {}, exact = [], parts = new Set();
    const say = (place, kind) => { parts.add(`${place} ${kind}`); };
    const of = (v, place) => {
      if (left-- <= 0) { most = NODES; return; }
      if (v === null || v === undefined || typeof v === 'boolean') { exact.push(String(v)); return say(place, String(v)); }
      if (typeof v === 'number' || typeof v === 'bigint') { exact.push(String(v)); sizes[place] = Number(v); return say(place, at(Number(v))); }
      if (typeof v === 'string') { exact.push(JSON.stringify(window.__wrkrOwn?.(v) ?? v)); if (texts && place === '[]') texts.add(v); return say(place, text(v)); }
      if (typeof v !== 'object' || opaque(v)) { exact.push(typeof v); return say(place, typeof v); }
      if (seen.has(v)) { exact.push('again'); return; }
      seen.add(v);
      if (v instanceof Date) { exact.push(String(+v)); return say(place, 'date'); }
      if (Array.isArray(v) || v instanceof Set) {
        const l = [...v]; sizes[`${place}#`] = l.length; exact.push(`[${l.length}`); say(`${place}#`, at(l.length));
        for (const x of l) of(x, `${place}[]`);
        return;
      }
      // a name written in the code is a field; any other is data that happens to be a name, and then this is a list
      let n = 0;
      for (const [k, x] of entries(v)) { const field = typeof k === 'string' && known.has(k); exact.push(typeof k === 'string' ? k : ''); if (texts && place === '' && typeof k === 'string') texts.add(k); if (!field) n++; of(x, field ? `${place}.${k}` : `${place}{}`); }
      if (n) { sizes[`${place}{}#`] = n; say(`${place}{}#`, at(n)); }
    };
    try { of(value, ''); } catch (e) { exact.push(e.name); }
    return { parts: [...parts].sort(), exact: exact.join(' '), sizes, ...(most ? { most } : {}) };
  };
  /** A place was run once more; false when that was too often: then the question is taken away (questions.js). */
  const often = (place) => { const n = (runs.get(place) ?? 0) + 1; runs.set(place, n); return n > MOST_RUNS && { stop: n === MOST_RUNS + 1 && enough(place) }; };
  /** It is asked there no longer: true, for the page is to stop, and what asks is taken away while it stands (questions.js). */
  const enough = (place) => { window.__wrkrEnough?.(place); return true; };
  /** A value as it can be told: itself, a list as what is in it (of a map: its keys), any other thing as one that is there. */
  const plain = (v) => { const one = (x) => (x === null || (typeof x !== 'object' && typeof x !== 'function' && typeof x !== 'symbol') ? x : {}), l = v instanceof Map ? [...v.keys()] : v instanceof Set ? [...v] : Array.isArray(v) ? v : null; return l ? l.slice(0, LISTED).map(one) : one(v); };
  const thing = (v) => typeof v === 'object' && v !== null;
  /** What is told of an answer: { is, long: is it a list longer than what is told of it }. */
  const said = (v) => {
    const n = thing(v) || typeof v === 'string' ? v.length ?? v.size ?? (thing(v) && !(Symbol.iterator in v) ? Object.keys(v).length : null) : null;
    return { is: plain(v), long: thing(v) && n > LISTED };
  };
  /** What is told of it, where that can be seen without running anything of the app. */
  const quiet = (v) => { if (thing(v)) calmly.seen(v); return said(v); };
  /** An answer has come. calm: the page itself read it, and can again. get: what gives it again when somebody looks, or null; wait: only the browser may ask for it; around: see `ask`. */
  const put = (k, get, wait, around, now, calm = false) => {
    const x = { get, wait, was: now, ...(calm ? { calm } : {}) };
    if (around) { (round.get(k) ?? round.set(k, []).get(k)).push(x); if (!many.has(k)) answers.set(k, { ...x, around: true }); return; }
    const had = mine.get(k);
    mine.set(k, Object.assign(x, { anew: true, old: had?.anew ? had.old : had && { get: had.get, wait: had.wait, was: had.was, calm: had.calm } })); answers.set(k, x);
  };
  // While the browser asks, `Reflect.get` is this one, which reads the same and does nothing else. The engine does not count its own
  // among what changes nothing, and what a page keeps in a proxy, as Vue and Svelte do, is read through it. It is so only while the page
  // stands still. Who puts it back is the page: where it stopped at a question, with the first thing that is done with the answer, and at the
  // latest when what it was at is done; at rest, in the function that stops it. So it is put back too when nobody is there any more to ask.
  const getter = (o, k) => { for (let x = o; x; x = Object.getPrototypeOf(x)) { const d = Object.getOwnPropertyDescriptor(x, k); if (d) return d.get; } return undefined; };
  const reads = (o, k, ...on) => { const g = on.length && on[0] !== o ? getter(o, k) : null; return g ? Reflect.apply(g, on[0], []) : o[k]; };
  const { then } = Promise.prototype, soon = Promise.resolve();   // (the browser's own, before the app has put another there)
  let theirs = null;   // (and a question that was broken off is followed by one that wants to hear that it is put back: questions.js, `own`)
  const open = () => { if (!theirs) { theirs = Reflect.get; Reflect.get = reads; } }, shut = () => { if (theirs) { Reflect.get = theirs; theirs = null; } return Reflect.get !== reads; };
  const all = (k, code) => { (whole.get(k) ?? whole.set(k, new Set()).get(k)).add(code); };
  /** What it is now: as the browser asked for it just before this look, or as it was. */
  const nowOf = (x) => { if (!x.get) return x.was; if (x.calm) try { return quiet(x.get()); } catch { return x.was; } if (fresh.has(x.get)) return fresh.get(x.get); if (x.wait) return x.was; try { const v = x.get(); return thing(v) ? x.was : said(v); } catch { return x.was; } };   // (gone: as it was)
  /** All that is asked for again when somebody looks. */
  const kept = () => [...[...deep].flatMap(([k, l]) => [...l].map((get) => [k, get])), ...[...[...answers].flatMap(([k, x]) => [x, x.old].map((y) => [k, y])), ...[...round].flatMap(([k, l]) => l.map((x) => [k, x]))].flatMap(([k, x]) => (x?.get && !x.calm ? [[k, x.get]] : []))];
  /** What the browser would not read as a whole where it stood is read when somebody looks, once for each time it was asked for: that is a value it has as well. */
  const hangs = (k, get) => (deep.get(k) ?? deep.set(k, new Set()).get(k)).add(get);
  window.__wrkrHold = {
    r: calmly,
    /**
     * The answers to what is asked here. One that cannot be given here, the name being another function's, is left to where
     * it can. around: those asked in a function around their own. That may run once for every row of a list, and then each row
     * has an answer of its own. What can be read right here is, and the page does not stop: calm has it as the page's own reader
     * takes it, for what is no bare name. wait: what does more than that may change
     * something, as a getter that counts does, and so may looking into a thing. true says that the page is to stop for these,
     * and be asked by the browser, which runs only what changes nothing (questions.js). once: what is not asked again later.
     * later: what the browser broke off in this place, so what it is here is not known; it is asked for when somebody looks.
     */
    ask(place, get, around, wait = [], once = [], later = [], calm = {}) {
      const over = often(place); if (over) return over.stop;
      const rest = [];
      for (const k in get) {
        const read = calm[k] ?? (wait.includes(k) ? null : get[k]);
        if (read) try {
          const v = read();
          if (k.startsWith('whole ')) { calmly.seen(v, NODES); all(k, written(v, NODES)); } else put(k, once.includes(k) ? null : read, false, around.includes(k), quiet(v), true);
          continue;
        } catch (e) { if (e !== calmly.NO) continue; }   // (else it is not here)
        if (later.includes(k) && k.startsWith('whole ')) hangs(k, get[k]); else if (later.includes(k)) put(k, get[k], true, around.includes(k), null); else rest.push(k);
      }
      if (!rest.length) return false;
      const n = (halts.get(place) ?? 0) + 1; halts.set(place, n);
      if (n === MOST_STOPS + 1 && Object.keys(get).every((k) => wait.includes(k) && !later.includes(k))) return enough(place);
      if (n > MOST_STOPS) return false;
      waiting = { get, keys: rest, around, wait, once }; open(); then.call(soon, shut);
      return true;
    },
    // What the browser runs where it lets nothing be changed, and what is done with that afterwards. only: some of them.
    shut,
    /** At rest the page stops itself, and is asked then: nothing of the app runs in between. */
    stand: function __wrkrStands(must = false) { if (!must && !kept().length) return true; open(); try { debugger; } finally { shut(); } return shut(); },   // eslint-disable-line no-debugger
    waits: () => waiting?.keys ?? [],
    read(only = null) {
      const { get, keys, around, wait, once } = waiting ?? { keys: [] };
      return keys.filter((k) => !only || only.includes(k)).flatMap((k) => { try { const v = get[k](); return [[k, once.includes(k) ? null : get[k], wait.includes(k), around.includes(k), k.startsWith('whole ') ? written(v, NODES) : said(v)]]; } catch { return []; } });
    },
    got(list, not = []) { shut(); const { get, around, once } = waiting ?? {}; for (const k of not) if (!once.includes(k)) { if (k.startsWith('whole ')) hangs(k, get[k]); else put(k, get[k], true, around.includes(k), null); } waiting = null; for (const [k, ...x] of list) if (k.startsWith('whole ')) all(k, x.at(-1)); else put(k, ...x); },
    known: () => [...new Set(kept().map(([k]) => k))],
    again: (only = null) => kept().filter(([k]) => !only || only.includes(k)).flatMap(([k, get]) => { try { return [[get, k.startsWith('whole ') ? written(get(), NODES) : said(get()), k]]; } catch { return []; } }),
    now(list, not = []) { for (const [get, x, k] of list) if (k.startsWith('whole ')) all(k, x); else fresh.set(get, x); for (const k of not) deep.delete(k); for (const k of not) for (const x of [answers.get(k), mine.get(k), ...round.get(k) ?? []]) if (x) x.get = null; },
    /** Is this text a value of its own? */
    own: (t) => t === '' || own.has(t),
    hit(place, get) {
      const over = often(place); if (over) return over.stop;
      const now = {};
      for (const k in get) try { now[k] = get[k](); last.set(`${place.slice(0, place.lastIndexOf('|'))} ${k}`, { was: now[k], get: get[k] }); } catch { /* not there, or not yet */ }
      given.push(now);
      const at = (met[place.replace(/\|(\d+):\d+$/, ':$1')] ??= {});
      for (const [k, v] of Object.entries(now)) { const p = spoken(v); if (p !== null && !(at[k] ??= []).includes(p)) at[k].push(p); }
    },
    /**
     * What is held now, by file and name, and the kinds of values the code was given since the last look; and what the
     * app has stored in the browser. met: with which values each changed line ran since then.
     * told: what was asked for (`ask`), by its key; whether that is known without its own function being run; and if its function ran since then, { was: as what it was read, old: what the thing read before has now }: another row of a list is another thing. whole: of what was asked for as a whole, every value since the last look, as code, or null for one that cannot be written. entries: the keys of a table, the texts of a list: what a field may be asked for.
     */
    look(stored = []) {
      const held = {}, kinds = new Set(), cut = new Set();   // cut: what was only looked at in part
      // (asked for again by its name: the app may have put another thing in its place since)
      for (const [k, { was, get }] of last) { let v = was; try { v = get(); } catch { /* gone: as it was */ } if (!opaque(v)) { const t = new Set(); held[k] = { ...look(v, t), entries: [...t].slice(0, ENTRIES) }; if (held[k].most) cut.add(`${k}: the first ${held[k].most} parts of it`); if (t.size > ENTRIES) cut.add(`${k}: ENTRIES of its entries were tried in fields`); } }
      for (const [k, v] of stored) { let x = v; try { x = JSON.parse(v); } catch { /* a text */ } held[`stored ${k}`] = look(x); }
      for (const g of given) for (const [k, v] of Object.entries(g)) if (!opaque(v)) for (const p of look(v).parts) kinds.add(`${k}${p}`);
      for (const [place, n] of runs) if (n > MOST_RUNS) cut.add(`${place.replace(/^ask .*|\|/, (x) => (x === '|' ? ':' : 'a condition')).replace(/:\d+$/, '')}: the first MOST_RUNS times it ran after a step`);
      for (const n of halts.values()) if (n > MOST_STOPS) cut.add(`a condition: the first MOST_STOPS times something was asked there after a step`);
      const values = met; given = []; met = {}; runs.clear(); halts.clear();
      const told = [];
      // (Asked around its own function, for several rows that do not say the same: that is an answer for none of them.)
      for (const [k, l] of round) if (new Set(l.map((x) => JSON.stringify(nowOf(x)?.is))).size > 1) { many.add(k); if (mine.has(k)) answers.set(k, mine.get(k)); else answers.delete(k); }
      round.clear();
      for (const [k, x] of answers) {
        const is = nowOf(x), before = x.old && nowOf(x.old); if (!is) continue;   // (nobody could say)
        const { is: now, long } = is, was = (x.was ??= is).is, old = before?.is;
        if (long) cut.add(`${k.replace(/-.*/, '')}: the first LISTED entries of the list`);
        if (before && JSON.stringify(old) !== JSON.stringify(now)) many.add(k);
        if (x.around || JSON.stringify(now) !== JSON.stringify(was)) live.add(k);
        if (many.has(k)) live.delete(k);
        told.push([k, now, live.has(k), ...(x.anew ? [{ was, ...(before ? { old } : {}) }] : [])]);
        x.anew = false; x.old = undefined;
      }
      fresh.clear();
      const texts = [...whole].map(([k, l]) => [k, [...l]]); whole.clear();
      for (const [k, l] of deep) deep.set(k, new Set([...l].slice(-1)));   // (the last one goes on being asked: its place may have another value next time)
      return { held, given: [...kinds], told, whole: texts, met: values, cut: [...cut] };
    },
  };
};
export const HOLD_SCRIPT = ({ cuts, words, values }) => `(${String(HOLD).replaceAll('MOST_RUNS', MOST_RUNS).replaceAll('MOST_STOPS', MOST_STOPS).replaceAll('NODES', NODES).replaceAll('ENTRIES', ENTRIES).replaceAll('LISTED', LISTED)})(${JSON.stringify([cuts, words, [...values], [...PURE]])}, ${WRITTEN}, (${numbered})(${JSON.stringify(cuts)}), ${READER})`;

const RESERVED = new Set('arguments async await break case catch class const continue debugger default delete do else enum eval export extends false finally for from function get if implements import in instanceof interface let new null of package private protected public return set static super switch throw true try typeof undefined var void while with yield window document globalThis console Math JSON Object Array String Number Boolean Date Promise Map Set Symbol React Error RegExp parseInt parseFloat isNaN'.split(' '));
/** The names some code uses, as they stand in it: not what follows a dot, nor words of the language or of the browser. */
export function namesIn(code) {
  const bare = code.replace(/'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|\/\/[^\n]*|\/\*[^]*?\*\//g, ' ').replace(/`((?:[^`\\]|\\.)*)`/g, (m, t) => [...t.matchAll(/\$\{([^}]*)\}/g)].map((x) => ` ${x[1]} `).join(' '));
  return [...new Set([...bare.matchAll(/(?<![\w$.#])([A-Za-z_$][\w$]*)(?![\w$])(?!\s*:(?!:))/g), ...bare.matchAll(/\.\.\.([A-Za-z_$][\w$]*)/g), ...bare.matchAll(/\?[^:?.]*?([A-Za-z_$][\w$]*)\s*:/g)].map((m) => m[1]))].filter((n) => !RESERVED.has(n) && !n.startsWith('__wrkr'));
}

/**
 * Ask the browser for these values whenever a changed place runs. places: what ran.js found in one script. The question
 * stays for every document this page opens (questions.js).
 * functions: the script's, as the browser counts them. Only inside one is there something to ask: a line outside of all
 * runs once, when the file is read, and a question to a module just then brings the browser down.
 */
export async function ask(cdp, meta, places, functions) {
  const inner = functions.map((x) => x.ranges[0]).filter((r) => r.startOffset > 0 || r.endOffset < meta.length);
  const desk = deskOf(cdp);
  for (const f of places) {
    const names = [...new Set(f.lines.flatMap((l) => namesIn(l.text)))], get = [...names.map((n) => `${JSON.stringify(n)}:()=>${n}`), 'this:()=>this'].join(',');
    for (const l of f.lines) {
      const at = inner.some((r) => r.startOffset < l.at && l.at < r.endOffset) ? [l.at] : inner.filter((r) => r.startOffset >= l.at && r.startOffset < l.at + l.text.length).map((r) => r.startOffset + 1);
      for (const from of at) {
        const place = `${f.path}|${l.line}:${from}`;
        if (desk.at.has(place)) continue;
        const start = { scriptId: meta.scriptId, ...f.where(from) }, end = { scriptId: meta.scriptId, ...f.where(Math.min(meta.length, l.at + Math.max(l.text.length, 1))) };
        const spot = (await cdp.send('Debugger.getPossibleBreakpoints', { start, end, restrictToFunction: true }).catch(() => null))?.locations?.[0];
        if (!spot) continue;
        desk.put(meta.hash, spot, place, () => `__wrkrHold.hit(${JSON.stringify(place)},{${get}})`);
      }
    }
  }
  await desk.flush();
}
