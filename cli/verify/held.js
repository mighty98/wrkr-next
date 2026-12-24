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

const MOST = 200;    // how many runs of one changed place are looked at between two actions; the rest are counted by coverage alone
const NODES = 400;   // how much of one value is looked at
const ENTRIES = 20;  // how many entries of a table are tried in a field

/** In page: keeps what the changed lines name, and says what kind of values they are. */
export const HOLD = ([cuts, words, values]) => {
  if (window.__wrkrHold) return;
  const known = new Set(words), own = new Set(values), last = new Map(), runs = new Map();
  let given = [];
  const at = (n) => { if (Number.isNaN(n)) return 'NaN'; for (const c of cuts) { if (n < c) return `<${c}`; if (n === c) return `${c}`; } return `>${cuts.at(-1)}`; };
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
    let left = NODES;
    const seen = new Set(), sizes = {}, exact = [], parts = new Set();
    const say = (place, kind) => { parts.add(`${place} ${kind}`); };
    const of = (v, place) => {
      if (left-- <= 0) return;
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
    return { parts: [...parts].sort(), exact: exact.join(' '), sizes };
  };
  window.__wrkrHold = {
    /** Is this text a value of its own? */
    own: (t) => t === '' || own.has(t),
    hit(place, get) {
      const n = (runs.get(place) ?? 0) + 1; runs.set(place, n);
      if (n > MOST_RUNS) { if (n === MOST_RUNS + 1) window.__wrkrEnough?.(place); return false; }   // (Visit takes the question away)
      const now = {};
      for (const k in get) try { now[k] = get[k](); last.set(`${place.slice(0, place.lastIndexOf('|'))} ${k}`, { was: now[k], get: get[k] }); } catch { /* not there, or not yet */ }
      given.push(now);
      return false;   // never stop here
    },
    /**
     * What is held now, by file and name, and the kinds of values the code was given since the last look; and what the
     * app has stored in the browser. entries: the keys of a table, the texts of a list: what a field may be asked for.
     */
    look(stored = []) {
      const held = {}, kinds = new Set();
      // (asked for again by its name: the app may have put another thing in its place since)
      for (const [k, { was, get }] of last) { let v = was; try { v = get(); } catch { /* gone: as it was */ } if (!opaque(v)) { const t = new Set(); held[k] = { ...look(v, t), entries: [...t].slice(0, ENTRIES) }; } }
      for (const [k, v] of stored) { let x = v; try { x = JSON.parse(v); } catch { /* a text */ } held[`stored ${k}`] = look(x); }
      for (const g of given) for (const [k, v] of Object.entries(g)) if (!opaque(v)) for (const p of look(v).parts) kinds.add(`${k}${p}`);
      given = []; runs.clear();
      return { held, given: [...kinds] };
    },
  };
};
export const HOLD_SCRIPT = ({ cuts, words, values }) => `(${String(HOLD).replaceAll('MOST_RUNS', MOST).replace('left = NODES', `left = ${NODES}`).replace('ENTRIES', ENTRIES)})(${JSON.stringify([cuts, words, [...values]])})`;

const RESERVED = new Set('arguments async await break case catch class const continue debugger default delete do else enum eval export extends false finally for from function get if implements import in instanceof interface let new null of package private protected public return set static super switch throw true try typeof undefined var void while with yield window document globalThis console Math JSON Object Array String Number Boolean Date Promise Map Set Symbol React Error RegExp parseInt parseFloat isNaN'.split(' '));
/** The names some code uses, as they stand in it: not what follows a dot, nor words of the language or of the browser. */
export function namesIn(code) {
  const bare = code.replace(/'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|\/\/[^\n]*|\/\*[^]*?\*\//g, ' ').replace(/`((?:[^`\\]|\\.)*)`/g, (m, t) => [...t.matchAll(/\$\{([^}]*)\}/g)].map((x) => ` ${x[1]} `).join(' '));
  return [...new Set([...bare.matchAll(/(?<![\w$.#])([A-Za-z_$][\w$]*)(?![\w$])(?!\s*:(?!:))/g), ...bare.matchAll(/\.\.\.([A-Za-z_$][\w$]*)/g), ...bare.matchAll(/\?[^:?.]*?([A-Za-z_$][\w$]*)\s*:/g)].map((m) => m[1]))].filter((n) => !RESERVED.has(n) && !n.startsWith('__wrkr'));
}

/**
 * Ask the browser for these values whenever a changed place runs. places: what ran.js found in one script. The question
 * is a condition of a breakpoint that never holds, so nothing stops, whatever wrote or packed the script. It stays for
 * every document this page opens. A place that runs very often is slow to ask: then the question is taken away until the
 * next visit (Visit.goto calls cdp.askAgain).
 * functions: the script's, as the browser counts them. Only inside one is there something to ask: a line outside of all
 * runs once, when the file is read, and a question to a module just then brings the browser down.
 */
export async function ask(cdp, meta, places, functions) {
  const inner = functions.map((x) => x.ranges[0]).filter((r) => r.startOffset > 0 || r.endOffset < meta.length);
  if (!cdp.questions) {
    cdp.questions = new Map();
    cdp.askAgain = () => Promise.all([...cdp.questions].filter(([, q]) => !q.id).map(([k]) => put(cdp, k)));
    cdp.on('Runtime.bindingCalled', ({ name, payload }) => { const q = name === '__wrkrEnough' && cdp.questions.get(payload); if (q?.id) { cdp.send('Debugger.removeBreakpoint', { breakpointId: q.id }).catch(() => {}); q.id = null; } });
    await cdp.send('Runtime.enable').catch(() => {});
    await cdp.send('Runtime.addBinding', { name: '__wrkrEnough' }).catch(() => {});
  }
  for (const f of places) {
    const names = [...new Set(f.lines.flatMap((l) => namesIn(l.text)))].slice(0, 60), get = [...names.map((n) => `${JSON.stringify(n)}:()=>${n}`), 'this:()=>this'].join(',');
    for (const l of f.lines) {
      const at = inner.some((r) => r.startOffset < l.at && l.at < r.endOffset) ? [l.at] : inner.filter((r) => r.startOffset >= l.at && r.startOffset < l.at + l.text.length).map((r) => r.startOffset + 1);
      for (const from of at) {
        const place = `${f.path}|${l.line}:${from}`;
        if (cdp.questions.has(place)) continue;
        const start = { scriptId: meta.scriptId, ...f.where(from) }, end = { scriptId: meta.scriptId, ...f.where(Math.min(meta.length, l.at + Math.max(l.text.length, 1))) };
        const spot = (await cdp.send('Debugger.getPossibleBreakpoints', { start, end, restrictToFunction: true }).catch(() => null))?.locations?.[0];
        if (!spot) continue;
        cdp.questions.set(place, { id: null, ask: { scriptHash: meta.hash, lineNumber: spot.lineNumber, columnNumber: spot.columnNumber, condition: `globalThis.__wrkrHold&&__wrkrHold.hit(${JSON.stringify(place)},{${get}})` } });
        await put(cdp, place);
      }
    }
  }
}
const put = async (cdp, place) => { const q = cdp.questions.get(place); q.id = (await cdp.send('Debugger.setBreakpointByUrl', q.ask).catch(() => null))?.breakpointId ?? 'none'; };
