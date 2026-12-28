// Asking the running page for values, in the place where the code has them.
//
// A question is the condition of a breakpoint: the browser works it out where the code stands, with the names that are known
// there, whatever wrote or packed the script. The answers stay in the page (held.js) and are looked at after every action. At
// one spot of a script there can be one breakpoint only: all that is asked there goes into it.
//
// A name can be read like that, and nothing stops. So can what it stands for, step by step, as long as each step is seen to run
// nothing of the app: a value that lies there, a method of the language's own (held.js, `READER`). Anything more may change
// what it asks: a getter that counts, an iterator that can be gone through once, a pattern that goes on from where it was, a
// function that is given. No code says so for certain, so nobody looks for it in the code. The page stops there, and the browser is asked with `throwOnSideEffect`: it runs
// the expression and breaks off before the first thing that would change anything. What it broke off is not asked again, and
// is not known. All that is asked at one stop goes in one call; only when that is broken off, it is looked for which it was.
//
// What a question runs the browser counts like what the app runs. So what was counted is read before and after, and what came
// in between is thrown away (drive.js, `aside`). One that may run code of the project is asked only where the app is about to
// do the same, and not again when somebody looks (`runs`, from the graph).
//
// The answers say where to go next, and nothing else hangs on them: which way a condition went is counted (forks.js).
import { came, forkOf, tells } from './forks.js';
import { piecesIn } from './pieces.js';
import { wholeOf } from './trial.js';
import { keyOf } from './wish.js';
import { eachMapping } from '@jridgewell/trace-mapping';

/** The questions put in one window. A place that runs very often is slow to ask: it says so, and is left alone until the next visit. */
class Desk {
  static of(cdp) { return (cdp.desk ??= new Desk(cdp)); }
  constructor(cdp) {
    this.cdp = cdp; this.askers = new Set(); this.heard = cdp.hears; this.spots = new Map(); this.at = new Map(); this.changed = new Set();
    cdp.on('Runtime.bindingCalled', ({ name, payload }) => { const s = name === '__wrkrEnough' && this.spots.get(this.at.get(payload)); if (s && !s.quiet.has(payload)) { s.quiet.add(payload); this.changed.add(s); } });   // (it stops there next)
    this.ready = (async () => { await cdp.send('Runtime.enable').catch(() => {}); await cdp.send('Runtime.addBinding', { name: '__wrkrEnough' }).catch(() => {}); })();
  }
  /** From now on ask this there. say(): what the page is to do, as code, or null for nothing any more; the same label again replaces what it was. */
  put(hash, { lineNumber, columnNumber }, label, say) {
    const key = `${hash}:${lineNumber}:${columnNumber}`, s = this.spots.get(key) ?? { at: { scriptHash: hash, lineNumber, columnNumber }, says: new Map(), quiet: new Set(), id: null, as: null, done: null };
    this.spots.set(key, s); this.at.set(label, key); s.says.set(label, say); this.changed.add(s);
  }
  /**
   * Do what has changed. What is asked somewhere already is taken away or replaced only while the page stands: the browser would
   * break into what runs for it, and that may be the very question. stands: it does; else it is stopped for that.
   */
  async flush(stands = false) {
    await this.ready; const l = [...this.changed].filter((s) => stands || (!s.id && !s.done)); for (const s of l) this.changed.delete(s);
    await Promise.all(l.map((s) => this.set(s)));
    if (!stands && this.changed.size) await this.cdp.send('Runtime.evaluate', { expression: 'globalThis.__wrkrHold?.stand(true)', silent: true }).catch(() => {});
  }
  /** A new visit, on an empty page: what was left alone is asked again. What a window hears is said by its visit: everything, only the values of the changed lines ('values'), or nothing at all ('nothing'). */
  async again() { const { hears = 'all' } = this.cdp; if (hears !== (this.heard ?? 'all')) { this.heard = hears; for (const s of this.spots.values()) this.changed.add(s); } for (const s of this.spots.values()) if (s.quiet.size) { s.quiet.clear(); this.changed.add(s); } await this.flush(true); }
  may(label) { const { hears = 'all' } = this.cdp; return hears === 'all' || (hears === 'values' && !label.startsWith('ask ')); }
  set(s) {
    return (s.done = Promise.resolve(s.done).then(async () => {
      const says = [...s.says].filter(([label]) => !s.quiet.has(label) && this.may(label)).map(([, say]) => say()).filter(Boolean), as = says.length ? `globalThis.__wrkrHold&&!!(${says.map((x) => `(${x})`).join('|')})` : null;
      if (as === s.as) return;
      s.as = as;
      if (s.id) await this.cdp.send('Debugger.removeBreakpoint', { breakpointId: s.id }).catch(() => {});
      s.id = as ? (await this.cdp.send('Debugger.setBreakpointByUrl', { ...s.at, condition: as }).catch(() => null))?.breakpointId ?? null : null;
    }));
  }
  /** The page stands still. Have the browser run this in it, where it lets nothing be changed. expression(only): what is asked, of all or of some; keys(): all there are; done: what the page does with the answers. true: they are there. */
  async asks(callFrameId, expression, keys, done) {
    const run = (x) => this.cdp.send('Debugger.evaluateOnCallFrame', { callFrameId, ...x }), get = (only) => run({ expression: `globalThis.__wrkrHold?.${expression}(${only ? JSON.stringify(only) : ''})??[]`, throwOnSideEffect: true, silent: true, objectGroup: GROUP });
    let r = await get(null), refused = [];
    if (r.exceptionDetails) {
      const all = (await run({ expression: `globalThis.__wrkrHold?.${keys}()??[]`, returnByValue: true })).result.value ?? [];
      const bad = async (l) => { if (!l.length || !(await get(l)).exceptionDetails) return []; const m = l.length >> 1; return m ? [...await bad(l.slice(0, m)), ...await bad(l.slice(m))] : l; };
      refused = await bad(all);
      for (const q of this.askers) q.refuse(refused, expression === 'again');
      r = await get(all.filter((k) => !refused.includes(k)));
    }
    if (!r.result?.objectId || r.exceptionDetails) return false;
    return (await this.cdp.send('Runtime.callFunctionOn', { objectId: r.result.objectId, functionDeclaration: `function(){globalThis.__wrkrHold?.${done}(this,${JSON.stringify(refused)});return true}`, silent: true })).result?.value === true;
  }
  /** Has the page its own `Reflect.get` again? It puts it back and says so; one that does not is not to be gone on with. */
  async own(run) { return (await run('globalThis.__wrkrHold?.shut() ?? true').catch(() => null))?.result?.value === true; }
  /** The page has stopped, at a question or for a look. false: it is not to be gone on with. */
  async stopped(e) { const goes = await this.answers(e); if (this.changed.size) await this.flush(true).catch(() => {}); return goes; }
  async answers({ callFrames: [{ callFrameId, functionName }], hitBreakpoints }) {
    if (functionName === '__wrkrStands') { await this.asks(callFrameId, 'again', 'known', 'now').catch(() => {}); return true; }   // (`look` sees to the rest)
    let told = false;
    if (hitBreakpoints?.length) try { told = await this.asks(callFrameId, 'read', 'waits', 'got'); } catch { /* not told */ }
    return !hitBreakpoints?.length || told || this.own((expression) => this.cdp.send('Debugger.evaluateOnCallFrame', { callFrameId, expression, returnByValue: true, silent: true }));
  }
  /** Before somebody looks: what was asked for, as it is now. false: the page is not to be gone on with. */
  async look() { if (!this.spots.size) return true; const run = (expression) => this.cdp.send('Runtime.evaluate', { expression, returnByValue: true, silent: true }), stood = await run('globalThis.__wrkrHold?.stand() ?? true').catch(() => null); await this.cdp.send('Runtime.releaseObjectGroup', { objectGroup: GROUP }).catch(() => {}); return stood?.result?.value === true || this.own(run); }
}
const GROUP = 'wrkr asked';
export const deskOf = (cdp) => Desk.of(cdp);

/** What is asked of one version: conditions of its source, and the values in them. */
export class Questions {
  /** source: a file of this version as text, or undefined. */
  constructor(source) { this.source = source; this.pieces = new Map(); this.forks = new Map(); this.shapes = new Map(); this.found = new Map(); this.put_ = new WeakMap(); this.refused = new Set(); this.never = new Set(); this.desks = new Set(); this.tries = { changed: new Set(), around: new Set() }; }

  /**
   * The browser would not work these out, for they change something where they stand: as what they come out there nobody knows
   * (`refused`), in any window. They may change nothing when somebody looks: what draws the page notes what it reads, and at rest
   * nobody does. ever: not then either; nobody asks for them any more.
   */
  refuse(keys, ever) {
    const to = ever ? this.never : this.refused, news = keys.filter((k) => !to.has(k)); if (!news.length) return;
    for (const k of news) to.add(k);
    for (const d of this.desks) for (const s of d.spots.values()) d.changed.add(s);   // (asked anew when it stands)
  }

  /** How much of it became known, for the record: { asked, broken: where the code stands, never: at rest neither }. */
  get count() { const l = new Set([...this.pieces.values()].flatMap((m) => [...m.keys()])); return { asked: l.size, broken: this.refused.size, never: this.never.size }; }
  /** From now on ask for these: [{ path, line, col, endLine, endCol, op, whole }]. whole: all of it, as code that makes the same again (trial.js), under a key of its own. */
  add(nodes) { for (const n of nodes) { if (!this.pieces.has(n.path)) this.pieces.set(n.path, new Map()); const key = n.whole ? wholeOf(n) : keyOf(n), l = this.pieces.get(n.path); if (!l.has(key)) l.set(key, { ...n, key }); } }

  /** From now on count which way these conditions go: [{ path, test, of }], needs of the graph. */
  watch(needs) { for (const { test, of } of needs) { const key = forkOf({ test, of }); if (!this.forks.has(test.path)) this.forks.set(test.path, new Map()); this.forks.get(test.path).set(key, { ...test, kind: of, key, fork: true }); } }
  /** Which ways of a condition the count can prove, as far as its script was seen: { ways: [true, false], why: why not all of them (forks.js, DARK) }. */
  tells(key) { const l = this.shapes.get(key) ?? [], ways = [true, false].filter((is) => l.some((s) => tells(s).includes(is))); return { ways, ...(ways.length < 2 ? { why: l.length ? l.find((s) => s.why)?.why ?? 'waits' : 'absent' } : {}) }; }
  /** Which way they went, by what was counted in this script: [[key, true or false]]. fell: where something failed in it (forks.js), by line and column. */
  went(meta, functions, fell) {
    const s = this.found.get(meta.hash); if (!s?.forks?.size) return [];
    const at = fell?.map(({ lineNumber: l, columnNumber: c = 0 }) => s.starts[l - meta.startLine] + c - (l === meta.startLine ? meta.startColumn : 0)) ?? null;
    return [...s.forks].flatMap(([key, l]) => [...new Set(l.flatMap((shape) => came(shape, functions, at)))].map((is) => [key, is]));
  }

  /** Put what is not asked yet in this script, one after another. meta: the script, as the debugger tells of it. ran: what knows its source map (ran.js). */
  put(cdp, meta, ran) { return this.pieces.size || this.forks.size ? (this.last = Promise.resolve(this.last).then(() => this.place(cdp, meta, ran)).catch(() => {})) : null; }
  async place(cdp, meta, ran) {
    const done = this.put_.get(cdp) ?? this.put_.set(cdp, new Set()).get(cdp), desk = Desk.of(cdp), asks = new Map();
    desk.askers.add(this); this.desks.add(desk);
    for (const [path, all] of this.forks) {
      const s = await this.script(cdp, meta, ran), news = [...all.values()].filter((p) => !s.watched.has(p.key));
      const marks = news.length ? await s.marks(path) : null; for (const p of news) s.watched.add(p.key);
      const source = marks && this.source(path); if (!marks || source === undefined) continue;
      for (const [k, l] of await piecesIn(s.text, source, news, marks.all, meta.startLine, meta.startColumn)) { const shapes = l.map((x) => x.shape); s.forks.set(k, shapes); this.shapes.set(k, [...this.shapes.get(k) ?? [], ...shapes]); }
    }
    for (const [path, all] of this.pieces) {
      const news = [...all.values()].filter((p) => !done.has(`${meta.hash} ${p.key}`));
      if (!news.length) continue;
      const s = await this.script(cdp, meta, ran), marks = await s.marks(path);
      for (const p of news) done.add(`${meta.hash} ${p.key}`);
      if (!marks) continue;
      const source = this.source(path), more = source === undefined ? [] : news.filter((p) => !s.known.has(p.key));
      for (const p of more) s.known.set(p.key, []);
      if (more.length) for (const [k, l] of await piecesIn(s.text, source, more, marks.all, meta.startLine, meta.startColumn)) s.known.set(k, l);
      for (const p of news) for (const x of s.known.get(p.key) ?? []) for (const [i, fn] of (p.runs ? x.fns.slice(0, 1) : x.fns).entries()) for (const spot of await this.stops(cdp, meta, s, fn, i ? null : x.at, p.runs)) { const k = `${spot.lineNumber}:${spot.columnNumber}`; if (!asks.has(k)) asks.set(k, spot); (s.asked.get(k) ?? s.asked.set(k, new Map()).get(k)).set(p.key, { code: `${p.way?.length ? `(${x.code})` : x.code}${(p.way ?? []).map((w) => `[${JSON.stringify(w)}]`).join('')}`, around: i > 0, wait: !x.still || !!p.way?.length, calm: p.way?.length ? (x.calm ?? (x.still ? x.code : null)) && p.way.reduce((c, w) => `__wrkrHold.r.get(${c},${JSON.stringify(w)})`, `(${x.calm ?? x.code})`) : x.calm, once: !!p.runs }); }
    }
    for (const [k, spot] of asks) { const label = `ask ${meta.hash}:${k}`, all = this.found.get(meta.hash).asked.get(k); desk.put(meta.hash, spot, label, () => this.said(label, all)); }
    if (asks.size) await desk.flush();
  }

  /** All that is asked at one spot, as code (held.js, `ask`). */
  said(label, all) {
    const l = [...all].filter(([key, x]) => !this.never.has(key) && !(this.refused.has(key) && x.once)), of = (is) => JSON.stringify(l.filter(([key, x]) => is(x, key)).map(([key]) => key));
    return l.length ? `__wrkrHold.ask(${JSON.stringify(label)},{${l.map(([key, { code }]) => `${JSON.stringify(key)}:()=>(${code}\n)`).join(',')}},${of((x) => x.around)},${of((x) => x.wait)},${of((x) => x.once)},${of((x, key) => this.refused.has(key))},{${l.filter(([, x]) => x.calm).map(([key, { calm }]) => `${JSON.stringify(key)}:()=>(${calm}\n)`).join(',')}})` : null;
  }

  /** One script, read once: its text, and what of a file is in it. */
  async script(cdp, meta, ran) {
    if (!this.found.has(meta.hash)) {
      const whose = await ran.owner(cdp, meta); if (whose.lost) throw new Error('not known');   // (by the page that was asked; the next one is)
      const own = new Map(), s = { text: null, starts: null, known: new Map(), asked: new Map(), stops: new Map(), watched: new Set(), forks: new Map() };
      const load = async () => { if (s.text === null) { s.text = (await cdp.send('Debugger.getScriptSource', { scriptId: meta.scriptId })).scriptSource; s.starts = [0]; for (let i = s.text.indexOf('\n'); i >= 0; i = s.text.indexOf('\n', i + 1)) s.starts.push(i + 1); } };
      s.marks = async (path) => {
        if (own.has(path)) return own.get(path);
        const mine = whose.map && new Set([...whose.of].filter(([, p]) => p === path).map(([name]) => name));
        if (mine ? !mine.size : whose.path !== path) { own.set(path, null); return null; }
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

  /** Where in a function to ask: at the last stop before a place in it, and as it gives back, when all its names have their values. only: just the first of these. */
  async stops(cdp, meta, s, [from, to], at, only = false) {
    const where = (o) => { let a = 0, b = s.starts.length - 1; while (a < b) { const m = (a + b + 1) >> 1; if (s.starts[m] <= o) a = m; else b = m - 1; } return { scriptId: meta.scriptId, lineNumber: a + meta.startLine, columnNumber: o - s.starts[a] + (a ? 0 : meta.startColumn) }; };
    const said = s.stops.has(from) ? null : await cdp.send('Debugger.getPossibleBreakpoints', { start: where(from), end: where(to), restrictToFunction: true }).catch(() => null);
    if (!said && !s.stops.has(from)) return [];   // (the page did not say; the next one is asked)
    if (said) s.stops.set(from, (said.locations ?? []).map(({ lineNumber, columnNumber = 0, type }) => ({ lineNumber, columnNumber, type, at: s.starts[lineNumber - meta.startLine] + columnNumber - (lineNumber === meta.startLine ? meta.startColumn : 0) })));
    const all = s.stops.get(from), near = at === null ? null : all.filter((l) => l.at <= at).at(-1) ?? all[0];
    return [...new Set([near, ...(only ? [] : all.filter((l) => l.type === 'return'))])].filter(Boolean);
  }
}
