// Which states of an app to look at when some code has changed, and in what order.
//
// The two versions are walked side by side: every action is done on both, and what they show is compared at once. What
// can be done on a page, and which function answers, is read from the page (discover.js, aim.js). The question here is
// what to do next, and when enough has been done. No number of steps answers that; the code does:
//
//   - An action LEADS to the change when the code graph says so (aim.js), or when it was seen to: the changed code ran, or
//     something it holds became another value (held.js).
//   - A state is not only what the page shows. It is what the changed code holds, on either version, what the controls are
//     set to, and what can be done there. Two pages that look alike and hold different things are two states.
//   - So: everything a page offers is done once. What leads to the change is done again where two things come together that
//     were not together when it was done before (one payment is kept, and the good card is chosen); a choice, where one
//     thing is new. Every combination would be without end; pairs are what combinatorial testing counts, and they run out. A state where the two versions hold something different, and
//     show nothing of it yet, comes before all others: it is carried to every place of the app that is known, and everything
//     is done again there, since any of it may show it.
//   - What is not known to lead there takes turns with what is: not knowing a way is not knowing that there is none.
//   - A long row of actions of one kind that brings nothing new ends that kind (REVEAL.stale, measured in reveal.js).
//
// It ends when nothing is left to do. For an app without end there is a limit, counted in what is done and not in time, so
// that a busy machine finds the same; when it cuts something off, that is said.
import { CANDIDATES, usable } from '../../engine/flows/discover.js';
import { valueFor } from '../../engine/flows/forms.js';
import { REVEAL } from '../../engine/flows/reveal.js';
import { newProblems } from './own-address.js';
import { actionsText, compare, differentlyHeld, each, enter, go, kindOf, see, sigOf } from './walk.js';

const KEYS = ['keydown', 'keyup', 'keypress'];
const SETTLES = 4; // how often a page is opened at most before its files stand still
const START = 4;   // what opening a page costs, in actions

const PRIMES = [7, 13, 5, 11, 17, 3, 19];
/**
 * What is typed: values that can be told apart. With 1 in every number, a sum and a count are the same, and so are a
 * product and a quotient; with one text for every item, so are the first and the last. nth: which item is being
 * created, from 1. at: which field of the form.
 */
export function sample(f, nth, at = 0) {
  const num = (x) => (x === null || x === undefined || x === '' || Number.isNaN(Number(x)) ? null : Number(x));
  if (f.type === 'number' || f.type === 'range') {
    const min = num(f.min), max = num(f.max), step = num(f.step) || 1, from = min ?? 0, want = PRIMES[(nth - 1 + 2 * at) % PRIMES.length];
    let v = want >= from ? from + Math.ceil((want - from) / step) * step : from + want * step;
    if (max !== null && v > max) { const n = Math.floor((max - from) / step); v = from + (n > 0 ? ((want - 1) % n) + 1 : 0) * step; }
    return String(Number(v.toFixed(10)));
  }
  const fits = (t) => (f.maxlength ?? -1) < 0 || t.length <= f.maxlength;
  const long = (t) => (f.minlength && t.length < f.minlength ? t.padEnd(f.minlength, 'x') : t);
  if (f.type === 'email') return fits(`sample${nth}@example.com`) ? `sample${nth}@example.com` : valueFor(f).value;
  if (f.type === 'select') { const o = (f.options ?? []).filter((x) => x.value && !x.disabled); return o.length ? o[(nth - 1) % o.length].value : undefined; }
  if (['text', 'search', 'textarea', undefined, null, ''].includes(f.type) && !f.pattern) {
    const t = `Sample ${['item', 'text', 'note', 'word', 'line'][at % 5]} ${nth}`;
    return fits(t) ? long(t) : fits(`S${at}${nth}`) ? long(`S${at}${nth}`) : valueFor(f).value;
  }
  return valueFor(f).value;
}
const DATES = { date: (d) => d, 'datetime-local': (d) => `${d}T09:30`, month: (d) => d.slice(0, 7), time: () => '09:30' };
const day = (n) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

/** The words an action put in: what to look for later, and how to see that it created something. */
const wordsOf = (a) => (a.kind === 'form' ? Object.values(a.values) : a.kind === 'type' ? [a.value] : []).filter((v) => typeof v === 'string' && /[a-z]/i.test(v));

const TEXT = new Set(['text', 'search', 'textarea', '']);
/** Does a number or a text of the changed lines fit this field? Then it is a value the change is about. */
function told(f, aim) {
  const num = (x) => (x === null || x === undefined || x === '' ? null : Number(x)), min = num(f.min), max = num(f.max);
  if (f.type === 'number' || f.type === 'range') return (aim?.said.numbers ?? []).filter((n) => (min === null || n >= min) && (max === null || n <= max)).map(String);
  if (TEXT.has(f.type ?? '')) return (aim?.said.texts ?? []).filter((t) => (f.maxlength ?? -1) < 0 || t.length <= f.maxlength);
  return [];
}

/** An element's place without its number among its like: every row of a list has the same. */
const like = (path) => path.replace(/:nth-of-type\(\d+\)/g, '');

/** Everything that can be done on the page as it is: actions with `far`, `at` and `group`, those the same code serves on elements that are alike. */
export async function offers(v, { route, acts, stored, hold }) {
  const { aim } = v.side, heard = aim && v.take?.page ? await aim.listeners(v.page, v.take.page).catch(() => []) : [];
  const c = await v.ev(CANDIDATES, usable(REVEAL.stale + 1)), out = [], home = v.side.origin;
  const created = acts.filter((a) => a.made), nth = created.length + 1, made = created.flatMap(wordsOf)[0], own = (t) => (!aim || aim.written(t) ? t : '');
  // what the change looks up in a table: its entries are what a field may be asked for
  const entries = [...new Set(Object.entries(hold.held).flatMap(([k, x]) => (aim?.tables.has(k.split(' ').at(-1)) ? x.entries ?? [] : [])))];
  const say = (f) => [...new Set([...told(f, aim), ...(TEXT.has(f.type ?? '') ? entries.filter((t) => (f.maxlength ?? -1) < 0 || t.length <= f.maxlength) : [])])];
  // One of the choices of a list is a thing of its own when the code asks for it by name; the others are entries, all alike.
  const named = (...t) => t.find((x) => x && (!aim || aim.values.has(x))) ?? '';
  const put = (kind, x, more = {}) => out.push({ kind, path: x.path, text: x.text || x.name || '', far: x.far ?? null, at: x.at ?? null, shown: x.shown, ...more });
  for (const form of c.forms) {
    const base = Object.fromEntries(form.fields.map((f, i) => { const v0 = valueFor(f).value; return [f.path, v0 === undefined || v0 === true ? v0 : sample(f, nth, i)]; }));
    const dates = Object.fromEntries(form.fields.filter((f) => DATES[f.type]).map((f) => [f.path, DATES[f.type](day(nth))]));
    const fill = (values, about, same = about) => put('form', { ...form, text: form.submit?.text || 'form', shown: true }, { form, values, dates: about === 'left empty' ? {} : dates, creates: about !== 'left empty', ...(about ? { about, same } : {}) });
    fill(base);
    fill(Object.fromEntries(form.fields.map((f) => [f.path, TEXT.has(f.type ?? '') || base[f.path] !== undefined && f.type !== 'select' && base[f.path] !== true ? '' : undefined])), 'left empty');
    for (const f of form.fields) {
      const name = f.label || f.name || f.type, as = (t) => `${name}: ${t}`;
      for (const x of say(f)) if (base[f.path] !== undefined) fill({ ...base, [f.path]: x }, as(x));
      // every choice of the form, with the rest as it was
      if (f.type === 'select') for (const o of f.options) if (!o.disabled && o.value !== base[f.path]) fill({ ...base, [f.path]: o.value }, as(o.text || o.value), as(named(o.value, o.text)));
      if (f.type === 'checkbox') fill({ ...base, [f.path]: !(base[f.path] ?? f.checked) }, as(f.checked ? 'off' : 'on'));
      if (f.type === 'radio' && !base[f.path]) fill({ ...base, ...Object.fromEntries(form.fields.filter((x) => x.group === f.group).map((x) => [x.path, undefined])), [f.path]: true }, as(f.value));
    }
  }
  for (const a of [...c.navLinks, ...c.contentLinks]) if (/^https?:/.test(a.href) && new URL(a.href).origin === home) put('click', a, { href: a.href });
  for (const x of c.controls) if (!out.some((a) => a.path === x.path)) put('click', x);
  for (const x of c.toggles) if (!x.inForm || x.heard) put('click', { ...x, path: x.label ?? x.path, shown: true }, { choice: true });
  for (const x of c.selects) if (!x.inForm || x.heard) for (const o of x.options) if (!o.selected) put('choose', x, { value: o.value, choice: true, about: o.text || o.value, same: named(o.value, o.text) });
  for (const x of c.fields) if (!x.inForm || x.heard) {
    // a field may look for things as well as create them: one that exists already is the better question
    if (made) put('type', x, { value: made, about: 'exists' });
    put('type', x, { value: sample(x.meta, nth), creates: true });
    for (const t of say(x.meta)) put('type', x, { value: t, about: t });
    if (x.filled) put('type', x, { value: '', about: 'nothing' });
  }
  for (const x of c.others) put(x.kind, x);
  for (const x of c.hovers) put('hover', x);
  for (const h of heard) if (KEYS.includes(h.event)) for (const k of aim.keys(h)) put('keys', { ...h, path: `key ${k}`, text: k, shown: true }, { keys: [k] });
  // what the browser offers on every page
  if ((await v.cdp.send('Page.getNavigationHistory').catch(() => null))?.currentIndex > 0) put('back', { path: 'back', text: 'back', shown: true }, { choice: true });
  if (stored !== '[]' || v.writes) put('reload', { path: 'reload', text: 'reload', shown: true }, { choice: true });
  const rows = new Map();
  for (const a of out) {
    a.group = [a.kind, like(a.path), a.at ?? '', a.kind === 'form' || a.kind === 'type' ? '' : own(a.text), a.choice || a.kind === 'form' ? a.same ?? a.about ?? '' : a.kind === 'type' ? (a.about === undefined ? '' : a.about === made ? 'exists' : a.about) : ''].join(' ');
    a.what = [a.kind, like(a.path), a.at ?? '', own(a.text)].join(' ');
    a.nth = rows.get(a.group) ?? 0;
    rows.set(a.group, a.nth + 1);
  }
  // of many that are alike, the first and the last say most
  for (const a of out) { a.id = `${a.group}|${a.nth === 0 ? 'first' : a.nth === rows.get(a.group) - 1 ? 'last' : a.nth}`; a.middle = a.nth > 0 && a.nth < rows.get(a.group) - 1; a.route = route; }
  return out;
}

const text = (o) => JSON.stringify(o);
/** What the changed code holds, as kinds: on the base, and on the head where that is another kind. */
function partsOf([b, h]) {
  const of = (s) => (s ? Object.entries(s.hold.held).flatMap(([k, x]) => x.parts.map((p) => `${k}${p}`)) : []), base = new Set(of(b));
  return [...base, ...of(h).filter((p) => !base.has(p)).map((p) => `head: ${p}`)];
}
/** Numbers for names, and for two of them together. */
class Pairs {
  ids = new Map();
  of(list) { const n = [...new Set(list)].map((x) => this.ids.get(x) ?? (this.ids.set(x, this.ids.size + 1), this.ids.size)).sort((a, b) => a - b); return { ones: n, twos: n.flatMap((x, i) => n.slice(i).map((y) => x * 65536 + y)) }; }
}

/**
 * Walk an app from some of its pages, on both sides at once. sides: [base, head], or only [head].
 * { raw: differences seen (for settle in walk.js), always: the changed lines that run whenever a page opens, kept: does the
 *   app's server keep what it is sent (a page opened later shows something else), lame: what the old
 *   version is refused or lacks when it opens, and the new one is not; or null. It did not come up properly here then, and
 *   nothing can be held against it. states,
 *   actions, notes }.
 */
export async function explore(sides, routes, { work = 300, budgetMs = 300_000, relevant = () => true, log = () => {} } = {}) {
  const t0 = Date.now(), vs = await each(sides, (s) => s.window()), left = () => (actions + (opens + loads) * START < work ? budgetMs - (Date.now() - t0) : 0);
  const states = new Map(), raw = [], notes = [], did = new Map(), pairs = new Pairs(), learned = new Set(), always = new Set();
  const roots = new Map(), ground = new Set(), given = new Set(), fixed = new Map(), known = new Set(), shown = new Set(), dull = new Map();
  const spent = {}, lame = new Set(), restless = new Set();
  const first = new Map();
  let server = false, keeps = false, dirty = false, asked = false, sends = '', loads = 0, actions = 0, opens = 0, firstRan = null, here = null, turn = 0, time = { open: 0, act: 0, offers: 0 };
  const clocked = async (k, p) => { const t = Date.now(); try { return await p; } finally { time[k] += Date.now() - t; } };

  const leads = (a) => (a.far !== null ? a.far : learned.has(a.group) ? 0 : null);
  /** Do the two versions hold something different here that no screen has shown yet? */
  const secret = (s) => s.apart.some((k) => !shown.has(k));
  // What leads from one place of the app to another, places being what can be done there; and the places seen while the
  // versions held something different.
  const leading = new Map(), carried = new Set(), sent = new Set();
  /**
   * Where the versions hold something different and show nothing of it, it has to be carried to where it shows. Nobody
   * knows where that is; so to every place known, the nearest first, that was not seen since: the action that goes there.
   */
  const onward = (s) => {
    const seen = new Set([s.where]);
    let now = [[s.where, null]];
    while (now.length) {
      const next = [];
      for (const [w, first] of now) for (const [id, ends] of leading.get(w) ?? []) for (const to of ends) {
        if (seen.has(to)) continue;
        seen.add(to);
        const step = first ?? id, a = s.list.find((x) => x.id === step);
        if (!carried.has(`${s.load}\n${to}`) && a && !sent.has(`${s.key}\n${to}`)) { sent.add(`${s.key}\n${to}`); return a; }
        next.push([to, step]);
      }
      now = next;
    }
    return null;
  };
  /** Where the page is and what is held there, as one state; new or known. Its way is the shortest one seen. */
  const arrive = async (route, acts, seen, was) => {
    const [b, h = b] = seen, quiet = seen.every((s) => s.rest !== false), hidden = quiet ? differentlyHeld(b, h) : [];
    // of what kind the values are that only one version holds: other values can show where these do not
    const load = text(hidden.map((k) => { const [x, y] = [b, h].map((s) => s.hold.held[k]?.parts ?? []); return [k, x.filter((p) => !y.includes(p)), y.filter((p) => !x.includes(p))]; }));
    if (!quiet) restless.add(b.snap.path);
    const memory = partsOf(seen), found = compareAll(seen, was);
    const list = await clocked('offers', offers(vs[0], { route, acts, stored: b.stored, hold: b.hold })), what = text([...new Set(list.map((a) => a.what))].sort());
    const place = b.snap.path.replace(/\d+/g, '#'), where = text([place, what]), key = text([place, memory, b.set, what]);
    let s = states.get(key);
    const news = !s;
    if (!s) { s = { id: states.size, key, where, load, route, acts, list, apart: hidden, held: pairs.of(memory), all: [...pairs.of([place, ...memory.filter((x) => !x.includes('stored ')), ...b.kinds, ...hidden.map((k) => `apart ${k}`)]).twos, ...pairs.of(b.set).ones], kept: text([memory.filter((x) => x.includes('stored ')), sends]), used: new Set(), again: new Map(), differs: found.now, lost: 0, edges: [] }; states.set(key, s); if (process.env.WRKR_DEBUG) log(`    ${s.id}${s.apart.length ? ` holds other ${s.apart.join(', ')}` : ''}${s.differs ? ' DIFFERS' : ''} ${actionsText(acts)}`); }
    else if (acts.length < s.acts.length) { s.acts = acts; s.route = route; }
    if (!acts.length) roots.set(route, s);
    if (secret(s)) carried.add(`${s.load}\n${where}`);
    // New is what has not been seen at all: a value of another kind, a setting, something else to do. The same things put
    // together in another way are worth trying, but a long row of that which leads to nothing ends.
    let fresh = false;
    for (const x of [...memory, ...b.set, ...hidden, ...list.map((a) => a.what)]) if (!known.has(x)) { known.add(x); fresh = true; }
    return { state: s, news, fresh, route, acts, seen, list, differs: found.now, found: found.raw };
  };
  /** What is different here, and whether it was already before the last action. */
  const compareAll = (seen, was) => {
    const [b, h] = seen, c = h ? compare(b, h) : b.problems.thrown.length || b.problems.failed.length ? { kind: 'errors', d: null, h: b.problems } : null;
    const now = c ? kindOf(c) : null;
    return { now, raw: c && now !== was && relevant(seen) ? c : null };
  };
  const report = (c, more) => { if (c) raw.push({ ...c, ...more, sent: server }); };

  // What the app's own server was sent it may keep, and then no page is again what it was: a way is only true from the
  // first data. Whether it keeps anything shows once, on the pages opened before; from then on nobody starts from data
  // that somebody has used.
  const renewable = sides.every((x) => x.ours && x.app);
  const step = async (v, a) => { const ok = await go(v, a); dirty ||= v.posted; return ok; };
  const clean = async () => {
    if (!dirty || !renewable) return;
    if (!asked) { asked = true; for (const [route, sig] of first) { opens++; await each(vs, (v) => enter(v, route)); if (sigOf((await see(vs[0])).snap) !== sig) { keeps = true; break; } } }
    if (keeps) { await each(sides, (x) => x.again()); dirty = false; }
  };
  /** Go to a page from outside. */
  const open = async (route, acts = []) => {
    here = null; opens++;
    try {
      await clocked('open', clean());
      await clocked('open', each(vs, (v) => enter(v, route)));
      for (const a of acts) { const ok = await clocked('open', each(vs, (v) => step(v, a))); if (!ok.every(Boolean)) return false; }
      const seen = await each(vs, see);
      here = await arrive(route, acts, seen, null);
      if (!acts.length) {
        const sig = sigOf(seen[0].snap);
        if (!first.has(route)) first.set(route, sig); else if (server && first.get(route) !== sig) keeps = true;
        for (const s of seen) for (const l of s.change.ran) always.add(l);
        report(here.found, { route, acts, act: null, change: merged(seen) });
      }
      note(seen, null);
      return true;
    } catch (e) { if (process.env.WRKR_DEBUG) log(`    ${e.message.split('\n')[0]}`); await renew(); return false; }
  };
  /** The shortest way that has been seen to lead from one state to another: the actions, or null. */
  const wayTo = (from, to, most) => {
    const back = new Map([[from, null]]);
    for (let now = [from], n = 0; now.length && n < most; n++) {
      const next = [];
      for (const s of now) for (const [act, t] of s.edges) if (!back.has(t)) { back.set(t, [s, act]); if (t === to) { const way = []; for (let b = back.get(t); b; b = back.get(b[0])) way.unshift(b[1]); return way; } next.push(t); }
      now = next;
    }
    return null;
  };
  /** A state's shortest way from the start, by what has been seen to lead where; it may differ from any way really gone. */
  const wayOf = (s) => { const root = roots.get(s.route); const way = root && root !== s ? wayTo(root, s, s.acts.length) : null; return way && !s.astray ? way : s.acts; };
  /** Go to a known state: on from here where a way is known that is no longer than a new start and its own way; else from the start. */
  const reach = async (s) => {
    const whole = wayOf(s), way = here && wayTo(here.state, s, whole.length + START);
    if (way) {
      const from = here; here = null;
      try {
        let ok = true;
        for (const a of way) if (!(ok = (await clocked('open', each(vs, (v) => step(v, a)))).every(Boolean))) break;
        if (ok) { here = await arrive(from.route, [...from.acts, ...way], await each(vs, see), s.differs); if (here.state === s) return true; }
      } catch (e) { if (process.env.WRKR_DEBUG) log(`    ${e.message.split('\n')[0]}`); await renew(); }
    }
    if ((await open(s.route, whole)) && here.state === s) return true;
    s.astray = true;   // the short way led elsewhere: something counts that no state shows
    if ((await open(s.route, s.acts)) && here.state === s) return true;
    // what the app's server keeps is not what it was then, though the pages it was asked with did not say so
    if (!dirty || !renewable) return false;
    keeps = true;
    return (await open(s.route, s.acts)) && here.state === s;
  };
  const merged = (seen) => ({ ran: [...new Set(seen.flatMap((s) => s.change.ran))] });
  const renew = async () => { for (const [i, v] of vs.entries()) if (v.stuck || v.page.isClosed()) { await sides[i].back(v); vs[i] = await sides[i].window(); } };
  /** Did something new run, or was the changed code given a kind of value it had not been given? */
  const note = (seen, a) => {
    let news = false;
    for (const [i, s] of seen.entries()) {
      for (const [k, x] of Object.entries(s.hold.held)) { const n = x.sizes[''], at = `${i} ${k}`; if (n !== undefined) fixed.set(at, !fixed.has(at) || fixed.get(at) === n ? n : NaN); }
      for (const g of s.did.ground) if (!ground.has(`${i} ${g}`)) { ground.add(`${i} ${g}`); news = true; }
      for (const g of s.hold.given) if (!given.has(`${i} ${g}`)) { given.add(`${i} ${g}`); news = true; }
      if (a && s.did.used && firstRan === null) firstRan = actions;
    }
    return news;
  };

  /** What is worth doing in a state: [action, turn, rank]. Lower ranks first; the two turns alternate. */
  // An action that came as far as the function around the change, or to a page its code is at work on, and what the app
  // kept each time. When it keeps things of another kind (a list that was empty has something in it), the same may go all
  // the way.
  const close = new Map();
  const jobs = (s) => {
    // beyond a difference everything is different, and it is told once: only what was never done anywhere is done there, last
    const apart = secret(s), beyond = s.differs && s.differs !== roots.get(s.route)?.differs, out = [];
    for (const a of s.list) {
      const lead = leads(a), was = did.get(a.id), first = !was;
      let rank = null;
      if (s.again.has(a.id)) rank = s.again.get(a.id);
      else if (close.has(a.id) && !close.get(a.id).has(s.kept)) rank = 0.5;
      else if (s.used.has(a.id)) continue;   // done here, or nothing new for it here; what has been done only grows
      else if (first) rank = a.middle ? 4 : apart ? 0 : 1;
      else if (a.middle || beyond) continue;
      else if ((lead !== null || apart) && s.all.some((p) => !was.has(p))) rank = apart ? 0 : 2;
      else if (a.choice && s.held.ones.some((p) => !was.has(p))) rank = 3;
      else { if (lead !== null) s.used.add(a.id); continue; }
      if (beyond) rank += 10;
      const kind = `${rank} ${a.kind}`;
      if ((dull.get(kind) ?? 0) >= REVEAL.stale) continue;
      out.push({ s, a, kind, turn: lead !== null || (a.choice && !first) ? 0 : 1, order: [rank, first ? 0 : 1, lead ?? Infinity, s.acts.length, s.id, a.nth] });
    }
    return out;
  };
  const before = (x, y) => { for (let i = 0; i < x.order.length; i++) if (x.order[i] !== y.order[i]) return x.order[i] < y.order[i]; return false; };
  const best = (list) => list.reduce((b, j) => (!b || before(j, b) ? j : b), null);
  const pick = () => {
    const on = here && secret(here.state) && !here.state.differs ? onward(here.state) : null;
    if (on) return { s: here.state, a: on, kind: 'onward', order: [0] };
    const all = [...states.values()].filter((s) => s.lost < 2).flatMap(jobs);
    if (!all.length) return null;
    const mine = all.filter((j) => j.turn === turn % 2), from = mine.length ? mine : all, top = best(from);
    // going back to another state is a page load and every step again: what is as good is done here first
    return (here && best(all.filter((j) => j.s === here.state && j.order[0] <= Math.max(top.order[0], 2)))) || top;
  };

  try {
    // An app that has just been started may be built once more by what serves it, which loads its pages anew as well. That
    // is nothing the app does: each page is opened until its files are the ones they were, and only then looked at.
    for (const route of routes) for (let n = 0, was = null; n < SETTLES && was !== (was = sides.map((s) => s.rebuilt).join()); n++) await each(vs, (v) => enter(v, route)).catch(() => {});
    const pages = new Map(), double = [];
    for (const route of routes) { if (!(await open(route)) && !(await open(route))) { notes.push(`${route} did not open`); continue; }
      const [b, h] = here.seen, only = h ? newProblems(h.problems, b.problems) : null;
      // Two addresses that show the same, hold the same and run the same changed lines are one place to start from: an app
      // may answer every address with its start page. Whatever leads on from there leads on from the first.
      const page = text(here.seen.map((s) => [s.snap.lines, s.snap.controls, partsOf([s]), s.set, [...s.change.ran].sort()]));
      if (pages.has(page) && pages.get(page) !== here.state) { here.state.lost = 2; double.push(route); } else pages.set(page, here.state);
      for (const x of only?.failed ?? []) lame.add(x);
    }
    // The version before the change, refused or without files where the new one has them: that is how it was set up here.
    if (lame.size) return { raw: [], always, kept: false, lame: [...lame], states: states.size, actions, notes, ms: Date.now() - t0 };
    if (double.length) { log(`  ${double.join(' ')} shows the same page`); here = null; }
    while (left() > 0) {
      const job = pick();
      if (!job) break;
      if (here?.state !== job.s) {
        if (!(await reach(job.s))) { job.s.lost++; if (!here) continue; const now = jobs(here.state).find((j) => j.a.id === job.a.id); if (!now) continue; job.a = now.a; }
      }
      // (the same action as this page has it now: what it types depends on what was done before)
      const from = here, a = { ...(from.list.find((x) => x.id === job.a.id) ?? job.a) };
      const mine = did.get(a.id) ?? did.set(a.id, new Set()).get(a.id);
      for (const p of from.state.all) mine.add(p);
      for (const p of from.state.held.ones) mine.add(p);
      from.state.used.add(a.id); from.state.again.delete(a.id);
      if (a.kind === 'reload') loads++; else actions++;
      turn++;
      const { group, id, nth, middle, route, what, same, ...act } = a, acts = [...from.acts, act];
      const said = { route: from.route, acts: [...wayOf(from.state), act], long: acts, act };
      here = null;
      try {
        const t = Date.now(), ok = await clocked('act', each(vs, (v) => step(v, act)));
        (spent[act.kind] ??= []).push(Date.now() - t);
        if (!ok[0]) continue;
        if (ok[1] === false) { if (!from.differs) report({ kind: 'gone', d: null, h: { thrown: [], failed: [], console: [] } }, { ...said, change: { ran: vs.flatMap((v) => v.change.ran) } }); continue; }
        const seen = await clocked('act', each(vs, see)), [b] = seen;
        act.wrote = b.wrote; if (vs[0].posted) { server = true; sends = sends ? 'many' : 'one'; }
        if (act.creates) { const lines = b.snap.lines.join(' '), was = from.seen[0].snap.lines.join(' '); act.made = act.wrote || wordsOf(act).some((x) => lines.includes(x) && !was.includes(x)); }
        const moved = seen.some((s, i) => Object.entries(s.hold.held).some(([k, x]) => !k.startsWith('stored ') && from.seen[i].hold.held[k]?.exact !== x.exact));
        if (seen.some((s) => s.did.used || s.did.near) || moved) learned.add(group);
        let news = note(seen, act);
        if (seen.some((s) => s.did.used)) close.delete(id); else if (close.has(id) || seen.some((s, i) => s.did.near || (s.did.work && !from.seen[i].did.work))) close.set(id, (close.get(id) ?? new Set()).add(from.state.kept));
        const fleeting = vs[0].fleeting;
        here = await arrive(from.route, acts, seen, from.differs);
        from.state.edges.push([act, here.state]);
        const ends = leading.get(from.state.where) ?? leading.set(from.state.where, new Map()).get(from.state.where);
        (ends.get(id) ?? ends.set(id, new Set()).get(id)).add(here.state.where);
        news ||= here.fresh || !!here.found;
        report(here.found, { ...said, change: merged(seen) });
        // what the versions held differently has come to light: it is no longer what one is looking for
        if (here.found) for (const k of [...from.state.apart, ...here.state.apart]) shown.add(k);
        dull.set(job.kind, news ? 0 : (dull.get(job.kind) ?? 0) + 1);
        // more could be done just after it than when the time had gone by: the same again, and then at once
        if (fleeting && !act.brief && here.news) from.state.list.push({ ...a, brief: true, id: `${id}|brief`, middle: false });
        // It came as far as the function around the change, which then went another way: what it has just done may be what
        // the function asks about, so the same once more. (Tick a day, and the change is in unticking it.)
        if (seen.some((s) => s.did.near) && !here.state.used.has(id)) here.state.again.set(id, 2);
        else if (climbing(from, here)) here.state.again.set(id, 5);
      } catch (e) { if (process.env.WRKR_DEBUG) log(`    ${e.message.split('\n')[0]}`); here = null; await renew(); }
    }
    // was what the server was sent kept? A page opened now says it, if none was since
    if (server && !keeps) await open(routes[0]);
  } finally { await each(vs, (v, i) => sides[i].back(v)); }
  /**
   * Did a value the changed code holds come nearer to a number the change names, itself or by a name that always holds
   * the same (a limit)? Then the same again gets there; if it takes more steps than a row without news may have, not.
   */
  function climbing(from, to) {
    return to.seen.some((s, i) => {
      const cuts = [...(sides[0].aim?.said.numbers ?? []), ...[...fixed].filter(([k]) => k.startsWith(`${i} `)).map(([, n]) => n)].filter((n) => n > 1);
      return Object.entries(s.hold.held).some(([k, x]) => Object.entries(x.sizes).some(([p, now]) => { const step = now - from.seen[i].hold.held[k]?.sizes[p]; return !!step && cuts.some((c) => (c - now) / step > 0 && (c - now) / step <= REVEAL.stale); }));
    });
  }
  if (process.env.WRKR_DEBUG) log(`    ${Object.entries(spent).map(([k, l]) => `${k} ${l.length} x ${Math.round(l.reduce((x, y) => x + y, 0) / l.length)} ms`).join(', ')}`);
  if (restless.size) notes.push(`Not at rest: ${[...restless].slice(0, 3).join(', ')}${restless.size > 3 ? ` and ${restless.size - 3} more` : ''} went on waiting for an answer or changing, so the two versions were not compared there.`);
  if (left() <= 0) {
    // At its limit: what nobody has done at all, by name; and how much was only not done again elsewhere.
    const open = [...states.values()].filter((s) => s.lost < 2).flatMap(jobs), names = new Map();
    for (const j of open) if (!did.has(j.a.id)) { const n = actionsText([{ ...j.a, about: undefined, brief: false }]); names.set(n, (names.get(n) ?? new Set()).add(j.a.id)); }
    const never = [...names].map(([n, ids]) => (ids.size > 1 ? `${n} (${ids.size} ways)` : n)), again = new Set(open.filter((j) => did.has(j.a.id)).map((j) => j.a.id)).size;
    if (open.length) notes.push(`The walk stopped at its limit after ${actions} actions. ${never.length ? `Never tried: ${never.slice(0, 8).join(', ')}${never.length > 8 ? ` and ${never.length - 8} more` : ''}. ` : 'Everything it saw was tried once. '}${again ? `${again} of the things it did were not done again in every state where that could show more.` : ''}`.trim());
  }
  log(`  walked ${routes.join(' ')}: ${states.size} states, ${actions} actions, ${opens} times from the start, ${((Date.now() - t0) / 1000).toFixed(1)} s (opening ${(time.open / 1000).toFixed(1)}, acting ${(time.act / 1000).toFixed(1)}, looking for what can be done ${(time.offers / 1000).toFixed(1)})${firstRan !== null ? `, the change ran after ${firstRan}` : always.size ? ', the change runs when the page opens' : ', the change did not run'}`);
  return { raw, always, kept: keeps, lame: null, states: states.size, actions, notes, ms: Date.now() - t0 };
}
