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

import { deskOf } from './questions.js';
import { WRITTEN } from './trial.js';

const MOST = 200;    // how many runs of one changed place are looked at between two actions; the rest are counted by coverage alone
const NODES = 400;   // how much of one value is looked at
const ENTRIES = 20;  // how many entries of a table are tried in a field
const LISTED = 500;  // how much of a list is told that something is asked of

/** Of what kind a number is: which of these it is, or between which two it lies. */
export const numbered = (cuts) => (n) => { if (Number.isNaN(n)) return 'NaN'; for (const c of cuts) { if (n < c) return `<${c}`; if (n === c) return `${c}`; } return `>${cuts.at(-1)}`; };

/** In page: keeps what the changed lines name, and says what kind of values they are. */
const HOLD = ([cuts, words, values], written, at) => {
  if (window.__wrkrHold) return;
  const known = new Set(words), own = new Set(values), last = new Map(), runs = new Map(), before = new Map(), answers = new Map(), mine = new Map(), round = new Map(), many = new Set(), came = new Map(), live = new Set(), whole = new Map();
  let given = [], met = {};
  // (A date is said as such, whatever library made it: it gives the text of a date to JSON.)
  const dated = (v) => { try { const t = v instanceof Date ? v : new Date(typeof v.toJSON === 'function' ? v.toJSON() : NaN); return Number.isNaN(+t) || (!(v instanceof Date) && t.toJSON() !== v.toJSON()) ? null : t.toJSON(); } catch { return null; } };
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
  const often = (place) => { const n = (runs.get(place) ?? 0) + 1; runs.set(place, n); if (n === MOST_RUNS + 1) window.__wrkrEnough?.(place); return n > MOST_RUNS; };
  /** A value as it can be told: itself, a list as what is in it (of a map: its keys), any other thing as one that is there. */
  const plain = (v) => { const one = (x) => (x === null || (typeof x !== 'object' && typeof x !== 'function' && typeof x !== 'symbol') ? x : {}), l = v instanceof Map ? [...v.keys()] : v instanceof Set ? [...v] : Array.isArray(v) ? v : null; return l ? l.slice(0, LISTED).map(one) : one(v); };
  /** How a value comes out as a condition, in every way one can be asked (wish.js, outcomeOf). A loop asks again each time it has gone round: false after no true is one that did not. */
  const outs = (k, v) => {
    const o = typeof v === 'object' && v !== null, n = o || typeof v === 'string' ? v.length ?? v.size ?? (o && !(Symbol.iterator in v) ? Object.keys(v).length : null) : null, went = before.get(k);
    before.set(k, !!v);
    return [!!v, v === null || v === undefined ? 'missing' : 'there', ...(typeof n === 'number' ? [n ? 'some' : 'none'] : []), ...(!v && !went ? ['at once'] : [])];
  };
  const asked = (get, was) => { try { return get(); } catch { return was; } };   // (gone: as it was)
  window.__wrkrHold = {
    /** The answers to what is asked here. One that cannot be given here, the name being another function's, is left to where it can. around: those asked in a function around their own. That may run once for every row of a list, and then each row has an answer of its own. */
    ask(place, get, around) {
      if (often(place)) return;
      for (const k in get) try {
        const was = get[k](), own = !around.includes(k);
        if (k.startsWith('whole ')) { const t = written(was, NODES); (whole.get(k) ?? whole.set(k, new Set()).get(k)).add(t); continue; }
        if (own) { const had = mine.get(k); mine.set(k, { was, get: get[k], anew: true, old: had?.anew ? had.old : had?.get }); for (const x of outs(k, was)) (came.get(k) ?? came.set(k, new Set()).get(k)).add(x); } else (round.get(k) ?? round.set(k, []).get(k)).push(get[k]);
        if (own || !many.has(k)) answers.set(k, own ? mine.get(k) : { was, get: get[k], around: true });
      } catch { /* not here */ }
    },
    /** Is this text a value of its own? */
    own: (t) => t === '' || own.has(t),
    hit(place, get) {
      if (often(place)) return;
      const now = {};
      for (const k in get) try { now[k] = get[k](); last.set(`${place.slice(0, place.lastIndexOf('|'))} ${k}`, { was: now[k], get: get[k] }); } catch { /* not there, or not yet */ }
      given.push(now);
      const at = (met[place.replace(/\|(\d+):\d+$/, ':$1')] ??= {});
      for (const [k, v] of Object.entries(now)) { const p = spoken(v); if (p !== null && !(at[k] ??= []).includes(p)) at[k].push(p); }
    },
    /**
     * What is held now, by file and name, and the kinds of values the code was given since the last look; and what the
     * app has stored in the browser. met: with which values each changed line ran since then.
     * told: what was asked for (`ask`), by its key; whether that is known without its own function being run; as what it came out since then (outs); and if its function ran since then, { was: as what it was read, old: what the thing read before has now }: another row of a list is another thing. whole: of what was asked for as a whole, every value since the last look, as code, or null for one that cannot be written. entries: the keys of a table, the texts of a list: what a field may be asked for.
     */
    look(stored = []) {
      const held = {}, kinds = new Set(), cut = new Set();   // cut: what was only looked at in part
      // (asked for again by its name: the app may have put another thing in its place since)
      for (const [k, { was, get }] of last) { let v = was; try { v = get(); } catch { /* gone: as it was */ } if (!opaque(v)) { const t = new Set(); held[k] = { ...look(v, t), entries: [...t].slice(0, ENTRIES) }; if (held[k].most) cut.add(`${k}: the first ${held[k].most} parts of it`); if (t.size > ENTRIES) cut.add(`${k}: ENTRIES of its entries were tried in fields`); } }
      for (const [k, v] of stored) { let x = v; try { x = JSON.parse(v); } catch { /* a text */ } held[`stored ${k}`] = look(x); }
      for (const g of given) for (const [k, v] of Object.entries(g)) if (!opaque(v)) for (const p of look(v).parts) kinds.add(`${k}${p}`);
      for (const [place, n] of runs) if (n > MOST_RUNS) cut.add(`${place.replace(/^ask .*|\|/, (x) => (x === '|' ? ':' : 'a condition')).replace(/:\d+$/, '')}: the first MOST_RUNS times it ran after a step`);
      const values = met; given = []; met = {}; runs.clear();
      const told = [];
      // (Asked around its own function, for several rows that do not say the same: that is an answer for none of them.)
      for (const [k, l] of round) if (new Set(l.map((get) => JSON.stringify(plain(asked(get))))).size > 1) { many.add(k); if (mine.has(k)) answers.set(k, mine.get(k)); else answers.delete(k); }
      round.clear();
      for (const [k, x] of answers) {
        const full = asked(x.get, x.was); if ((full?.length ?? full?.size) > LISTED && typeof full === 'object') cut.add(`${k.replace(/-.*/, '')}: the first LISTED entries of the list`);
        const now = plain(full), was = plain(x.was), old = x.old ? plain(asked(x.old)) : undefined;
        if (x.old && JSON.stringify(old) !== JSON.stringify(now)) many.add(k);
        if (x.around || JSON.stringify(now) !== JSON.stringify(was)) live.add(k);
        if (many.has(k)) live.delete(k);
        told.push([k, now, live.has(k), [...came.get(k) ?? []], ...(x.anew ? [{ was, ...(x.old ? { old } : {}) }] : [])]);
        x.anew = false; x.old = undefined;
      }
      came.clear();
      const texts = [...whole].map(([k, l]) => [k, [...l]]); whole.clear();
      return { held, given: [...kinds], told, whole: texts, met: values, cut: [...cut] };
    },
  };
};
export const HOLD_SCRIPT = ({ cuts, words, values }) => `(${String(HOLD).replaceAll('MOST_RUNS', MOST).replaceAll('NODES', NODES).replaceAll('ENTRIES', ENTRIES).replaceAll('LISTED', LISTED)})(${JSON.stringify([cuts, words, [...values]])}, ${WRITTEN}, (${numbered})(${JSON.stringify(cuts)}))`;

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
        desk.put(meta.hash, spot, place, `__wrkrHold.hit(${JSON.stringify(place)},{${get}})`);
      }
    }
  }
  await desk.flush();
}
