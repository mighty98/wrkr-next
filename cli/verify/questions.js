// Asking the running page for values, in the place where the code has them.
//
// A question is the condition of a breakpoint: the browser works it out where the code stands, with the names that are known
// there, and it never holds, so nothing stops, whatever wrote or packed the script. The answers stay in the page (held.js) and are looked at
// after every action. At one spot of a script there can be one breakpoint only: all that is asked there goes into it.
// A value may change by being read (a getter that counts). The code does not say so, the page does: what is told as a
// finding has been seen as well in a window where nothing was asked (`hears`).
import { piecesIn } from './pieces.js';
import { wholeOf } from './trial.js';
import { keyOf } from './wish.js';
import { eachMapping } from '@jridgewell/trace-mapping';

/** The questions put in one window. A place that runs very often is slow to ask: it says so, and is left alone until the next visit. */
class Desk {
  static of(cdp) { return (cdp.desk ??= new Desk(cdp)); }
  constructor(cdp) {
    this.cdp = cdp; this.heard = cdp.hears; this.spots = new Map(); this.at = new Map(); this.changed = new Set();
    cdp.on('Runtime.bindingCalled', ({ name, payload }) => { const s = name === '__wrkrEnough' && this.spots.get(this.at.get(payload)); if (s && !s.quiet.has(payload)) { s.quiet.add(payload); this.set(s); } });
    this.ready = (async () => { await cdp.send('Runtime.enable').catch(() => {}); await cdp.send('Runtime.addBinding', { name: '__wrkrEnough' }).catch(() => {}); })();
  }
  /** From now on ask this there. say: what the page is to do, as code; the same label again replaces what it was. */
  put(hash, { lineNumber, columnNumber }, label, say) {
    const key = `${hash}:${lineNumber}:${columnNumber}`, s = this.spots.get(key) ?? { at: { scriptHash: hash, lineNumber, columnNumber }, says: new Map(), quiet: new Set(), id: null, done: null };
    this.spots.set(key, s); this.at.set(label, key); s.says.set(label, say); this.changed.add(s);
  }
  async flush() { await this.ready; const l = [...this.changed]; this.changed.clear(); await Promise.all(l.map((s) => this.set(s))); }
  /** A new visit: what was left alone is asked again. What a window hears is said by its visit: everything, only the values of the changed lines ('values'), or nothing at all ('nothing'). */
  async again() { const { hears = 'all' } = this.cdp; if (hears !== (this.heard ?? 'all')) { this.heard = hears; for (const s of this.spots.values()) this.changed.add(s); } for (const s of this.spots.values()) if (s.quiet.size) { s.quiet.clear(); this.changed.add(s); } await this.flush(); }
  may(label) { const { hears = 'all' } = this.cdp; return hears === 'all' || (hears === 'values' && !label.startsWith('ask ')); }
  set(s) {
    return (s.done = Promise.resolve(s.done).then(async () => {
      if (s.id) await this.cdp.send('Debugger.removeBreakpoint', { breakpointId: s.id }).catch(() => {});
      const says = [...s.says].filter(([label]) => !s.quiet.has(label) && this.may(label)).map(([, say]) => say);
      s.id = says.length ? (await this.cdp.send('Debugger.setBreakpointByUrl', { ...s.at, condition: `globalThis.__wrkrHold&&(${says.join(',')},false)` }).catch(() => null))?.breakpointId ?? null : null;
    }));
  }
}
export const deskOf = (cdp) => Desk.of(cdp);

/** What is asked of one version: conditions of its source, and the values in them. */
export class Questions {
  /** source: a file of this version as text, or undefined. */
  constructor(source) { this.source = source; this.pieces = new Map(); this.found = new Map(); this.put_ = new WeakMap(); }

  /** From now on ask for these: [{ path, line, col, endLine, endCol, op, whole }]. whole: all of it, as code that makes the same again (trial.js), under a key of its own. */
  add(nodes) { for (const n of nodes) { if (!this.pieces.has(n.path)) this.pieces.set(n.path, new Map()); const key = n.whole ? wholeOf(n) : keyOf(n), l = this.pieces.get(n.path); if (!l.has(key)) l.set(key, { ...n, key }); } }

  /** Put what is not asked yet in this script, one after another. meta: the script, as the debugger tells of it. ran: what knows its source map (ran.js). */
  put(cdp, meta, ran) { return this.pieces.size ? (this.last = Promise.resolve(this.last).then(() => this.place(cdp, meta, ran)).catch(() => {})) : null; }
  async place(cdp, meta, ran) {
    const done = this.put_.get(cdp) ?? this.put_.set(cdp, new Set()).get(cdp), desk = Desk.of(cdp), asks = new Map();
    for (const [path, all] of this.pieces) {
      const news = [...all.values()].filter((p) => !done.has(`${meta.hash} ${p.key}`));
      if (!news.length) continue;
      const s = await this.script(cdp, meta, ran), marks = await s.marks(path);
      for (const p of news) done.add(`${meta.hash} ${p.key}`);
      if (!marks) continue;
      const source = this.source(path), more = source === undefined ? [] : news.filter((p) => !s.known.has(p.key));
      for (const p of more) s.known.set(p.key, []);
      if (more.length) for (const [k, l] of await piecesIn(s.text, source, more, marks.all, meta.startLine, meta.startColumn)) s.known.set(k, l);
      for (const p of news) for (const x of s.known.get(p.key) ?? []) for (const [i, fn] of x.fns.entries()) for (const spot of await this.stops(cdp, meta, s, fn, i ? null : x.at)) { const k = `${spot.lineNumber}:${spot.columnNumber}`; if (!asks.has(k)) asks.set(k, spot); (s.asked.get(k) ?? s.asked.set(k, new Map()).get(k)).set(p.key, { code: `${p.way?.length ? `(${x.code})` : x.code}${(p.way ?? []).map((w) => `[${JSON.stringify(w)}]`).join('')}`, around: i > 0 }); }
    }
    for (const [k, spot] of asks) { const label = `ask ${meta.hash}:${k}`, s = this.found.get(meta.hash); desk.put(meta.hash, spot, label, `__wrkrHold.ask(${JSON.stringify(label)},{${[...s.asked.get(k)].map(([key, { code }]) => `${JSON.stringify(key)}:()=>(${code}\n)`).join(',')}},${JSON.stringify([...s.asked.get(k)].filter(([, x]) => x.around).map(([key]) => key))})`); }
    if (asks.size) await desk.flush();
  }

  /** One script, read once: its text, and what of a file is in it. */
  async script(cdp, meta, ran) {
    if (!this.found.has(meta.hash)) {
      const whose = await ran.owner(cdp, meta), own = new Map(), s = { text: null, starts: null, known: new Map(), asked: new Map(), stops: new Map() };
      const load = async () => { if (s.text === null) { s.text = (await cdp.send('Debugger.getScriptSource', { scriptId: meta.scriptId })).scriptSource; s.starts = [0]; for (let i = s.text.indexOf('\n'); i >= 0; i = s.text.indexOf('\n', i + 1)) s.starts.push(i + 1); } };
      s.marks = async (path) => {
        if (!own.has(path)) own.set(path, null); else return own.get(path);
        const mine = whose.map && new Set([...whose.of].filter(([, p]) => p === path).map(([name]) => name));
        if (mine ? !mine.size : whose.path !== path) return null;
        await load();
        const all = mine ? [] : null;
        if (mine) eachMapping(whose.map, (m) => { if (m.originalLine) all.push({ at: (s.starts[m.generatedLine - 1] ?? 0) + m.generatedColumn, line: m.originalLine, col: m.originalColumn + 1, mine: mine.has(m.source) }); });
        own.set(path, { all });
        return own.get(path);
      };
      this.found.set(meta.hash, s);
    }
    return this.found.get(meta.hash);
  }

  /** Where in a function to ask: at the last stop before a place in it, and as it gives back, when all its names have their values. */
  async stops(cdp, meta, s, [from, to], at) {
    const where = (o) => { let a = 0, b = s.starts.length - 1; while (a < b) { const m = (a + b + 1) >> 1; if (s.starts[m] <= o) a = m; else b = m - 1; } return { scriptId: meta.scriptId, lineNumber: a + meta.startLine, columnNumber: o - s.starts[a] + (a ? 0 : meta.startColumn) }; };
    if (!s.stops.has(from)) s.stops.set(from, ((await cdp.send('Debugger.getPossibleBreakpoints', { start: where(from), end: where(to), restrictToFunction: true }).catch(() => null))?.locations ?? []).map(({ lineNumber, columnNumber = 0, type }) => ({ lineNumber, columnNumber, type, at: s.starts[lineNumber - meta.startLine] + columnNumber - (lineNumber === meta.startLine ? meta.startColumn : 0) })));
    const all = s.stops.get(from), near = at === null ? null : all.filter((l) => l.at <= at).at(-1) ?? all[0];
    return [...new Set([near, ...all.filter((l) => l.type === 'return')])].filter(Boolean);
  }
}
