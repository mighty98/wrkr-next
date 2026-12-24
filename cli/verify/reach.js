// Which states of an app to look at when some code has changed, and in what order.
//
// The two versions are walked side by side: every action is done on both, and what they show is compared at once. What
// can be done on a page, and which function answers, is read from the page (discover.js, aim.js). The question here is
// what to do next, and when enough has been done.
//
//   - The changed lines that have not run come first. The code graph says what is asked on the way to each, the page says
//     what stands there now, and line.js which step changes it (goals.js). Where neither says anything, one thing nobody
//     has done yet is done, and it is asked again. It ends when no known way has a wrong condition left that a step changes;
//     that condition is named.
//   - Then, and in between, everything a page offers is done once. A state is not only what the page shows: it is what the
//     changed code holds, on either version, what the controls are set to, and what can be done there. Two pages that look
//     alike and hold different things are two states.
//   - What leads to the change, by the graph or because it was seen to, is done again where two things come together that
//     were not together when it was done before (one payment is kept, and the good card is chosen); a choice, where one
//     thing is new. A state where the two versions hold something different, and show nothing of it yet, comes before all
//     others: it is carried to every place of the app that is known, since any of it may show it.
//   - A long row of actions of one kind that brings nothing new ends that kind (REVEAL.stale, measured in reveal.js).
//
// It ends when nothing is left to do. For an app without end there is a limit on what is done without an aim, counted in
// what is done and not in time, so that a busy machine finds the same; five minutes stop everything. When either cuts
// something off, that is said.
import { freemem } from 'node:os';
import { CANDIDATES, usable } from '../../engine/flows/discover.js';
import { pursue, stepId } from './goals.js';
import { valueFor } from '../../engine/flows/forms.js';
import { REVEAL } from '../../engine/flows/reveal.js';
import { newProblems } from './own-address.js';
import { actionsText, alone, besides, both, compare, differentlyHeld, each, enter, go, inTurn, kindOf, look, requests, shapeOf, sigOf, steady, together, without } from './walk.js';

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
    // (where little fits, all of it is filled: a code, a word of so many letters)
    return fits(t) ? long(t) : fits(`S${at}${nth}`) ? `S${at}${nth}`.padEnd(f.maxlength, 'x') : valueFor(f).value;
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

/** Where one presses to do it: a form at its button, or at its first field. */
const pressed = (a) => (a.form ? a.form.submit?.path ?? a.form.fields[0]?.path ?? a.form.path : a.path);

/** Everything that can be done on the page as it is: actions with `far`, `at` and `group`, those the same code serves on elements that are alike. */
export async function offers(v, { route, acts, stored, hold }) {
  const { aim } = v.side, ears = v.side.ears, heard = aim && v.take?.page ? await v.within(ears.listeners(v.page, v.take.page), 'did not say what it listens to').catch(() => []) : [];
  const c = await v.ev(CANDIDATES, usable(REVEAL.stale + 1)), out = [], home = v.side.origin;
  const created = acts.filter((a) => a.made), nth = created.length + 1, made = created.flatMap(wordsOf)[0], own = (t) => (!aim || aim.written(t) ? t : '');
  // what the change looks up in a table: its entries are what a field may be asked for
  const entries = [...new Set(Object.entries(hold.held).flatMap(([k, x]) => (aim?.tables.has(k.split(' ').at(-1)) ? x.entries ?? [] : [])))];
  const say = (f) => [...new Set([...told(f, aim), ...(TEXT.has(f.type ?? '') ? entries.filter((t) => (f.maxlength ?? -1) < 0 || t.length <= f.maxlength) : [])])];
  // One of the choices of a list is a thing of its own when the code asks for it by name; the others are entries, all alike.
  const named = (...t) => t.find((x) => x && (!aim || aim.values.has(x))) ?? '';
  const put = (kind, x, more = {}) => out.push({ kind, path: x.path, text: x.text || x.name || '', far: x.far ?? null, at: x.at ?? null, ears: x.ears ?? [], shown: x.shown, ...more });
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
    put('type', x, { value: sample(x.meta, nth), creates: true, meta: x.meta, now: x.value, name: x.name });
    for (const t of say(x.meta)) put('type', x, { value: t, about: t });
    if (x.filled) put('type', x, { value: '', about: 'nothing' });
  }
  for (const x of c.others) put(x.kind, x);
  for (const x of c.hovers) put('hover', x);
  for (const h of heard) if (KEYS.includes(h.event)) for (const k of ears.keys(h)) put('keys', { ...h, ears: [{ event: h.event, at: h.at, to: h.place.to }], path: `key ${k}`, text: k, shown: true }, { keys: [k] });
  // What something else lies on is not to be had (touch.js); what lies on it comes first.
  const { covered, keyed, over, by } = await v.ev((paths) => window.__wrkrTouch.sort(paths), [...new Set(out.filter((a) => a.shown !== false && a.kind !== 'keys').map(pressed))]), gone = new Set(covered), first = new Set(over), keys = new Set(keyed);
  for (const a of out) if (keys.has(pressed(a)) && a.shown !== false && a.kind === 'click') a.byKey = true;
  for (let i = out.length - 1; i >= 0; i--) if (gone.has(pressed(out[i])) && out[i].shown !== false) out.splice(i, 1); else if (first.has(pressed(out[i]))) out[i].over = true;
  // What lies on the page may have nothing to press that is seen here (a tool of the development server draws into a part of
  // its own): Escape is what closes such a thing for anybody (the dialog pattern of the ARIA Authoring Practices).
  if (covered.length) { const own = out.find((a) => a.kind === 'keys' && a.text === 'Escape'); if (own) own.over = true; else put('keys', { path: 'key Escape', text: 'Escape', shown: true }, { keys: ['Escape'], over: true }); }
  out.under = covered.length ? { many: covered.length, by } : null;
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
  out.keyboard = heard.filter((h) => KEYS.includes(h.event) && h.place).map((h) => ({ event: h.event, at: h.at, to: h.place.to }));
  return out;
}

// Windows left standing (explore): at most so many pairs, and only while so much memory stays free beside them. What a pair
// takes is measured when it is opened, and is never taken to be less than this.
const MOST_PARKED = 3, FREE_BYTES = 1 << 30, PAIR_BYTES = 200 << 20;

const text = (o) => JSON.stringify(o);
/** What the changed code holds, as kinds: on the base, and on the head where that is another kind. */
function partsOf([b, h]) {
  const of = (s) => (s ? Object.entries(s.hold.held).flatMap(([k, x]) => x.parts.map((p) => `${k}${p}`)) : []), base = new Set(of(b));
  return [...base, ...of(h).filter((p) => !base.has(p)).map((p) => `head: ${p}`)];
}
/**
 * Walk an app from some of its pages, on both sides at once. sides: [base, head], or only [head].
 * { raw: differences seen (for settle in walk.js), always: the changed lines that run whenever a page opens, kept: does the
 *   app's server keep what it is sent (a page opened later shows something else), lame: what the old
 *   version is refused or lacks when it opens, and the new one is not; or null. It did not come up properly here then, and
 *   nothing can be held against it. states,
 *   actions, notes }.
 * confirm(difference, { always, wavers }): asked at the first difference of every kind that comes through other changed
 *   lines, before the walk goes on; its time is not the walk's. Not where a server keeps what it is sent: there it would be
 *   started anew under the walk.
 * goals: [{ of, places, reach, questions }]: the changed lines of a side (its number) to get to, what the graph says of
 *   them, and what asks its pages (goals.js). They come first; what became of each is in the record.
 */
export async function explore(sides, routes, { work = 300, budgetMs = 300_000, relevant = () => true, log = () => {}, confirm = null, goals = [] } = {}) {
  const t0 = Date.now(), clock = () => budgetMs - (Date.now() - t0 - elsewhere), units = () => actions - aimed + (opens + loads) * START, left = () => (units() < work ? clock() : 0);
  let vs = await each(sides, (s) => s.window());
  const states = new Map(), raw = [], notes = [], did = new Map(), learned = new Set(), always = new Set();
  const roots = new Map(), ground = new Set(), given = new Set(), fixed = new Map(), known = new Set(), shown = new Set(), dull = new Map();
  const spent = {}, lame = new Set(), restless = new Set();
  const first = new Map();
  let server = false, keeps = false, dirty = false, asked = false, sends = '', wide = false, loads = 0, actions = 0, aimed = 0, worked = 0, opens = 0, firstRan = null, here = null, turn = 0, time = { open: 0, act: 0, offers: 0 };
  // How often each changed line has run on each side, not counting what runs when a file is read; and what came as far as the function around it.
  const hits = sides.map(() => new Map()), about = sides.map(() => new Map()), near = new Set();
  const count = (seen, act = null) => { for (const [i, { did: d }] of seen.entries()) { for (const l of d.done) hits[i].set(l, (hits[i].get(l) ?? 0) + 1); if (act && d.close.length + d.done.length) near.add(stepId(act)); if (act) for (const l of [...d.close, ...d.done]) (about[i].get(l) ?? about[i].set(l, new Set()).get(l)).add(stepId(act)); } };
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
    const [b, h = b] = seen, quiet = !h || together(b, h), hidden = quiet ? differentlyHeld(b, h) : [];
    // of what kind the values are that only one version holds: other values can show where these do not
    const load = text(hidden.map((k) => { const [x, y] = [b, h].map((s) => s.hold.held[k]?.parts ?? []); return [k, x.filter((p) => !y.includes(p)), y.filter((p) => !x.includes(p))]; }));
    if (!quiet) restless.add(`${b.snap.path} (${b.waits || h.waits})`);
    const memory = partsOf(seen), found = await compareAll(seen, was, route, acts);
    const list = await clocked('offers', offers(vs[0], { route, acts, stored: b.stored, hold: b.hold })), what = text([...new Set(list.map((a) => a.what))].sort());
    const place = b.snap.path.replace(/\d+/g, '#'), where = text([place, what]), key = text([place, memory, b.set, what]);
    let s = states.get(key);
    const news = !s;
    if (!s) { s = { id: states.size, key, where, load, route, acts, list, apart: hidden, all: [...new Set([place, ...memory, ...b.kinds, ...hidden.map((k) => `apart ${k}`), ...b.set, `sent ${sends}`])], used: new Set(), again: new Map(), differs: found.now, lost: 0, edges: [] }; states.set(key, s); if (process.env.WRKR_DEBUG) log(`    ${s.id}${s.apart.length ? ` holds other ${s.apart.join(', ')}` : ''}${s.differs ? ' DIFFERS' : ''} ${actionsText(acts)}`); }
    else if (acts.length < s.acts.length) { s.acts = acts; s.route = route; }
    if (!acts.length) roots.set(route, s);
    if (process.env.WRKR_DEBUG && news) log(`    offers ${list.length}, covered ${JSON.stringify(list.under)}`);
    if (secret(s)) carried.add(`${s.load}\n${where}`);
    // New is what has not been seen at all: a value of another kind, a setting, something else to do. The same things put
    // together in another way are worth trying, but a long row of that which leads to nothing ends.
    let fresh = false;
    for (const x of [...memory, ...b.set, ...hidden, ...list.map((a) => a.what)]) if (!known.has(x)) { known.add(x); fresh = true; }
    return { state: s, news, fresh, route, acts, seen, list, second: wide ? await others(seen, route, acts) : null, differs: found.now, found: found.raw };
  };
  /** What the new version offers there, which may have more to do, and has its functions elsewhere in its files. */
  const others = ([, h], route, acts) => clocked('offers', offers(vs[1], { route, acts, stored: h.stored, hold: h.hold }));
  /** What is different here, and whether it was already before the last action. */
  const compareAll = async (seen, was, route, acts) => {
    const [b, h] = seen;
    let c = h ? without(compare(b, h, alone(acts)), wavers) : b.problems.thrown.length || b.problems.failed.length ? { kind: 'errors', d: null, h: b.problems } : null;
    if (c && noise.has(kindOf(c))) c = null;
    if (c && h && !was && !doubted.has(kindOf(c))) { const k = kindOf(c); c = await stands(c, h, route, acts); if (!c) noise.add(k); }
    const now = c ? kindOf(c) : null;
    return { now, raw: c && now !== was && relevant(seen) ? c : null };
  };
  // A kind of difference met for the first time: does the old version differ from itself in the same way? A statistics
  // script sends another number each time; taken for a difference, every state would lie beyond one, and nothing be
  // tried twice. (What a server keeps differs for whoever comes second: there only requests are asked about.)
  const wavers = new Set(), doubted = new Set(), noise = new Set();
  const stands = async (c, h, route, acts) => {
    doubted.add(kindOf(c)); opens++;
    const { ends: [x, y] } = await clocked('open', both([sides[0], sides[0]], route, acts, { cause: false })).catch(() => ({ ends: [] }));
    if (!x || !y) return c;
    const a = x.snap.asked ?? [], b = y.snap.asked ?? [];
    for (const r of requests({ base: a.filter((l) => !b.includes(l)), head: b.filter((l) => !a.includes(l)) })) wavers.add(r);
    if (turns) return besides(without(c, wavers), compare(x, y));   // both change the same data: what the second one finds is no difference
    if (!server && !compare(steady(x, y, 'either'), h)) return null;
    return without(c, wavers);
  };
  // For every difference: after how many actions, when, and by what kind of step it was seen; and how many steps of each
  // kind were taken. What an earlier end would cost can be read from that.
  let elsewhere = 0;
  const confirmed = new Map();
  const sure = async () => {
    const r = raw.at(-1);
    if (!confirm || !r || server || turns || r.sure !== undefined) return;
    const k = text([(r.change?.ran ?? []).filter((l) => !always.has(l)).sort(), shapeOf({ kind: r.kind, diff: r.d })]), n = confirmed.get(k) ?? 0;
    r.sure = null;
    if (n >= 2) return;   // told already, or twice not shown again: with all the others at the end
    const t = Date.now();
    r.sure = await confirm(r, { always, wavers }).catch(() => null);
    confirmed.set(k, r.sure ? 2 : n + 1);
    elsewhere += Date.now() - t;
  };
  let bywhat = 'opening a page';
  const steps = {};
  const report = (c, more) => { if (c) raw.push({ ...c, ...more, sent: server, at: { action: actions, seconds: Number(((Date.now() - t0) / 1000).toFixed(1)), by: bywhat } }); };

  // What the app's own server was sent it may keep, and then no page is again what it was: a way is only true from the
  // first data. Whether it keeps anything shows once, on the pages opened before; from then on nobody starts from data
  // that somebody has used.
  const turns = sides[0].turns, renewable = sides.every((x) => x.ours && x.app) && !turns;
  const step = async (v, a, how) => { const ok = await go(v, a, how); dirty ||= v.posted; return ok; };
  const clean = async () => {
    if (!dirty || !renewable) return;
    if (!asked) { asked = true; for (const [route, sig] of first) { opens++; await each(vs, (v) => enter(v, route)); if (sigOf((await look(vs))[0].snap) !== sig) { keeps = true; break; } } }
    if (keeps) { await each(sides, (x) => x.again()); dirty = false; }
  };
  /** Go to a page from outside. */
  const open = async (route, acts = []) => {
    here = null; opens++;
    try {
      await clocked('open', clean());
      await clocked('open', each(vs, (v) => enter(v, route)));
      for (const [i, a] of acts.entries()) { const ok = await clocked('open', inTurn(vs, (v) => step(v, a, { passing: i < acts.length - 1 }))); if (!ok.every(Boolean)) return false; }
      const seen = await look(vs);
      here = await arrive(route, acts, seen, null);
      count(seen);
      if (!acts.length) {
        const sig = sigOf(seen[0].snap);
        if (!first.has(route)) first.set(route, sig); else if (server && first.get(route) !== sig) keeps = true;
        for (const s of seen) for (const l of s.change.ran) always.add(l);
        report(here.found, { route, acts, act: null, change: merged(seen) });
        if (here.found) await sure();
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
  // Places left standing in windows of their own, while something is still to be done there: to go back to one is to look
  // at it again, not to load the page and do every step once more. As many as there is memory for; with one window
  // everything is done in the same order and counted as the same work. (Where a server keeps what it is sent, a page left
  // standing shows what was: then there are none.)
  const parked = [];
  let cost = PAIR_BYTES, swaps = 0;
  const giveBack = (list) => each(list, (v, i) => sides[i].back(v));
  /** Go on in another window: one that stands at `s` or near it (true), or a free one, the place here being left as it is. */
  const swap = async (s, most) => {
    if (server || turns) { for (const p of parked.splice(0)) await giveBack(p.vs); return false; }
    let at = null, short = Infinity;
    for (const p of parked) { const n = p.here.state === s ? 0 : wayTo(p.here.state, s, most)?.length ?? Infinity; if (n < short) { short = n; at = p; } }
    const worth = here && jobs(here.state).length > 0;
    if (at) {
      parked.splice(parked.indexOf(at), 1);
      if (worth) parked.push({ vs, here }); else await giveBack(vs);
      ({ vs, here } = at); opens++; swaps++;
      return true;
    }
    if (!worth) return false;
    if (parked.length < MOST_PARKED && freemem() > FREE_BYTES + 2 * cost) {
      parked.push({ vs, here }); here = null;
      const before = freemem();
      vs = await each(sides, (x) => x.window());
      cost = Math.max(cost, before - freemem());
    } else if (parked.length) { const old = parked.shift(); parked.push({ vs, here }); ({ vs } = old); here = null; }   // the one that has stood longest
    return false;
  };
  /** Go to a known state: on from here where a way is known that is no longer than a new start and its own way; else from a window that stands there, else from the start. */
  const reach = async (s) => {
    const whole = wayOf(s), most = whole.length + START;
    let way = here && wayTo(here.state, s, most);
    if (!way && await swap(s, most)) { if (here.state === s) return true; way = wayTo(here.state, s, most); }
    if (way) {
      const from = here; here = null;
      try {
        let ok = true;
        for (const [i, a] of way.entries()) if (!(ok = (await clocked('open', inTurn(vs, (v) => step(v, a, { passing: i < way.length - 1 })))).every(Boolean))) break;
        if (ok) { here = await arrive(from.route, [...from.acts, ...way], await look(vs), s.differs); if (here.state === s) return true; }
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
  // What brought the page down, and is there anything here an action has not met?
  const fatal = new Map(), broken = new Map(), unmet = (s, was) => s.all.some((p) => !was.has(p));
  const jobs = (s) => {
    // beyond a difference everything is different, and it is told once: only what was never done anywhere is done there, last
    const apart = secret(s), beyond = s.differs && s.differs !== roots.get(s.route)?.differs, out = [];
    for (const a of s.list) {
      const lead = leads(a), was = did.get(a.id), first = !was;
      let rank = null;
      if (fatal.get(a.id) >= 2) continue;   // it has brought the page down twice
      if (s.again.has(a.id)) rank = s.again.get(a.id);
      else if (s.used.has(a.id)) continue;   // done here, or nothing new for it here; what has been done only grows
      // The first page is the one where the changed code is most at work. On the others, which use it too, what has no known
      // way to it waits until the first has been gone through: one page known well shows more than five known a little.
      else if (first) rank = a.middle ? 4 : apart ? 0 : a.over ? 0.7 : lead !== null ? 0.8 : s.route !== routes[0] ? 4.5 : 1;
      else if (a.middle || beyond) continue;
      else if ((near.has(stepId(a)) || apart) && unmet(s, was)) rank = apart ? 0 : 2;
      // (What was not seen to run the changed code, or to come as far as the function around it, is done once: what the lines
      // still need is looked for by line.js.)
      else { if (lead !== null) s.used.add(a.id); continue; }
      if (beyond) rank += 10;
      const kind = `${rank} ${a.kind}`;
      if ((dull.get(kind) ?? 0) >= REVEAL.stale) continue;
      out.push({ s, a, kind, turn: lead !== null || (a.choice && !first) ? 0 : 1, order: [rank, first ? 0 : 1, lead ?? Infinity, s.acts.length, s.id, a.nth] });
    }
    return out;
  };
  /** By what right a job was done, in words. */
  const why = (j) => { const rank = j.order[0] % 10; return j.kind === 'onward' ? 'carrying a hidden difference on' : rank === 0 ? 'the versions hold something different here' : rank === 0.7 ? 'it lay on something else' : rank === 2 ? 'again, on a known way' : j.order[2] !== undefined && j.order[2] !== Infinity ? 'first time, on a known way' : rank === 5 || rank === 3 ? 'again' : 'first time, no known way'; };
  const before = (x, y) => { for (let i = 0; i < x.order.length; i++) if (x.order[i] !== y.order[i]) return x.order[i] < y.order[i]; return false; };
  const best = (list) => list.reduce((b, j) => (!b || before(j, b) ? j : b), null);
  const pick = () => {
    const on = here && secret(here.state) && !here.state.differs ? onward(here.state) : null;
    if (on) return { s: here.state, a: on, kind: 'onward', order: [0] };
    const all = [...states.values()].filter((s) => s.lost < 2).flatMap(jobs);
    if (!all.length) return null;
    // What leads to the change by a known way comes first, the shortest way before the others; then the two turns.
    const near = all.filter((j) => j.order[0] < 1), mine = all.filter((j) => j.turn === turn % 2), from = near.length ? near : mine.length ? mine : all, top = best(from);
    if (top.order[0] % 10 === 2) {
      // All of these were done before, somewhere. Of those equally near to the change the one that meets the most it has not
      // met yet, for the work it takes to get there.
      const worth = (j) => { const was = did.get(j.a.id); let n = 0; for (const p of j.s.all) if (!was?.has(p)) n++; return n / (j.s === here?.state ? 1 : 1 + START + j.s.acts.length); };
      let most = null, much = -1;
      // (what can be done just here counts in either turn: the way back may lead elsewhere)
      for (const j of all) if (j.s === here?.state ? j.order[0] <= top.order[0] : j.turn === top.turn && j.order[0] === top.order[0] && j.order[2] === top.order[2]) { const n = worth(j); if (n > much) { much = n; most = j; } }
      return most;
    }
    // going back to another state is a page load and every step again: what is as good is done here first
    return (here && best(all.filter((j) => j.s === here.state && j.order[0] <= Math.max(top.order[0], 2)))) || top;
  };

  /** The next thing worth doing, wherever that is: the action that was done, or null when there is none. */
  const next = async () => {
    for (let job; left() > 0 && (job = pick());) {
      if (here?.state !== job.s && !(await reach(job.s))) { job.s.lost++; const now = here && jobs(here.state).find((j) => j.a.id === job.a.id); if (!now) continue; job.a = now.a; }
      if (await perform(job.a, why(job), job.kind)) return job.a;
    }
    return null;
  };
  /** Do something here, on all sides, and look at what came of it. false when it could not be done. */
  const perform = async (a0, by, kind = null, further = false) => {
    if (!here && !(await open(routes[0]))) return false;
    // (the same action as this page has it now: what it types depends on what was done before)
    const from = here, a = { ...(from.list.find((x) => x.id === a0.id) ?? a0) }, fresh = !did.has(a.id);
    const mine = did.get(a.id) ?? did.set(a.id, new Set()).get(a.id);
    for (const p of from.state.all) mine.add(p);
    from.state.used.add(a.id); from.state.again.delete(a.id);
    if (a.kind === 'reload') loads++; else actions++;
    if (!kind) aimed++;
    bywhat = by; steps[bywhat] = (steps[bywhat] ?? 0) + 1;
    turn++;
    const { group, id, nth, middle, route, what, same, over, ears, meta, now, name, ...act } = a, acts = [...from.acts, act];
    if (!over) worked++;
    const said = { route: from.route, acts: [...wayOf(from.state), act], long: acts, act };
    here = null;
    try {
      const t = Date.now(), ok = await clocked('act', inTurn(vs, (v) => step(v, act)));
      // Only the new version has this: the old one stays where it was (walk.js `alone`).
      if (further && !ok[0] && ok[1]) { act.alone = true; ok[0] = true; }
      (spent[act.kind] ??= []).push(Date.now() - t);
      if (!ok[0]) { if (fresh) did.delete(id); return false; }   // it could not be done: then it has not been
      if (ok[1] === false) { if (!from.differs) report({ kind: 'gone', d: null, h: { thrown: [], failed: [], console: [] } }, { ...said, change: { ran: vs.flatMap((v) => v.change.ran) } }); return true; }
      const seen = await clocked('act', look(vs)), [b] = seen;
      act.wrote = b.wrote; if (vs[0].posted) { server = true; sends = sends ? 'many' : 'one'; }
      if (act.creates) { const lines = b.snap.lines.join(' '), was = from.seen[0].snap.lines.join(' '); act.made = act.wrote || wordsOf(act).some((x) => lines.includes(x) && !was.includes(x)); }
      const moved = seen.some((s, i) => Object.entries(s.hold.held).some(([k, x]) => !k.startsWith('stored ') && from.seen[i].hold.held[k]?.exact !== x.exact));
      if (seen.some((s) => s.did.used || s.did.near) || moved) learned.add(group);
      count(seen, act);
      let news = note(seen, act);
      const fleeting = vs[0].fleeting;
      here = await arrive(from.route, acts, seen, from.differs);
      from.state.edges.push([act, here.state]);
      const ends = leading.get(from.state.where) ?? leading.set(from.state.where, new Map()).get(from.state.where);
      (ends.get(id) ?? ends.set(id, new Set()).get(id)).add(here.state.where);
      news ||= here.fresh || !!here.found;
      report(here.found, { ...said, change: merged(seen) });
      if (here.found) await sure();
      // what the versions held differently has come to light: it is no longer what one is looking for
      if (here.found) for (const k of [...from.state.apart, ...here.state.apart]) shown.add(k);
      if (kind) dull.set(kind, news ? 0 : (dull.get(kind) ?? 0) + 1);
      // more could be done just after it than when the time had gone by: the same again, and then at once
      if (fleeting && !act.brief && here.news) from.state.list.push({ ...a, brief: true, id: `${id}|brief`, middle: false });
      if (climbing(from, here)) here.state.again.set(id, 5);
    } catch (e) {
      if (process.env.WRKR_DEBUG) log(`    ${e.message.split('\n')[0]}`);
      here = null;
      // The page is gone, or answers no more. That state is given up and named. Where only the new version ends so, that
      // is what the change does.
      const gone = vs.map((v) => v.stuck || v.page.isClosed());
      if (gone.some(Boolean)) {
        broken.set(`${actionsText([act])}${vs.length < 2 || gone.every(Boolean) ? '' : gone[0] ? ' (the old version)' : ' (the new version)'}`, true);
        fatal.set(id, (fatal.get(id) ?? 0) + 1);
        if (vs.length > 1 && !gone[0] && !from.differs) report({ kind: 'gone', d: null, h: { thrown: [], failed: [], console: [] } }, { ...said, change: { ran: vs.flatMap((v) => v.change.ran) } });
      }
      await renew();
    }
    return true;
  };
  // The lines the change is about come first: those of the old version, then those of the new one that did not run with them.
  const aims = [], samples = (f) => [sample(f, 1), DATES[f.type]?.(day(1))].filter((x) => typeof x === 'string');
  const runs = await Promise.all(goals.map(async ({ of, ...g }) => {
    // (what both offer is the same step, wherever its code stands in the new version)
    const twin = (a) => (of && here?.list.find((x) => x.kind === a.kind && x.path === a.path && x.about === a.about && x.value === a.value)) || a, at = ({ path, line }) => `${path}:${line}`;
    const run = await pursue(g.places, { ...g, log, samples, walker: {
      list: () => (of ? here?.second ?? here?.list : here?.list), told: () => here?.seen[of].hold.told, toldNow: () => (g.changed ? here?.seen[1].hold.told : null), left: () => clock() > 0, perform: (a, by) => perform(twin(a), by, null, of > 0),
      other: async () => { const a = await next(); if (wide && here) here.second ??= await others(here.seen, here.route, here.acts); return a; },
      back: async (fits) => { const s = [...states.values()].filter((s) => s.lost < 2 && fits(s.list)).sort((a, b) => a.acts.length - b.acts.length)[0]; if (!s) return false; here = null; const ok = await reach(s); if (ok && wide) here.second ??= await others(here.seen, here.route, here.acts); return ok; },
      ran: (p) => hits[of].get(at(p)) ?? 0, near: (p) => [...about[of].get(at(p)) ?? []], loaded: (path) => sides[of].ran.seen.has(path),
      just: (p) => !!here?.seen[of].did.done.includes(at(p)), shown: (p) => raw.some((r) => r.change?.ran.includes(at(p))),
    } });
    return async () => {
      if (!g.changed && g.places.every((p) => hits[of].has(at(p)))) return;
      wide = of > 0;
      const root = roots.get(routes[0]);
      if (root && here?.state !== root && g.places.some((p) => !hits[of].has(at(p)))) await reach(root);
      if (wide && here) here.second ??= await others(here.seen, here.route, here.acts);
      aims.push(...(await run()).map((x) => ({ of: of === sides.length - 1 ? 'the change' : 'the version before', ...x })));
      wide = false;
    };
  }));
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
    for (const run of runs) await run();
    while (left() > 0 && await next());
    // was what the server was sent kept? A page opened now says it, if none was since
    if (server && !keeps) await open(routes[0]);
  } finally { await giveBack(vs); for (const p of parked) await giveBack(p.vs); }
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
  if (restless.size) notes.push(`Not compared at ${[...restless].slice(0, 3).join(', ')}${restless.size > 3 ? ` and ${restless.size - 3} more` : ''}: the two versions were waiting there for different answers.`);
  if (broken.size) notes.push(`The page went down or stopped answering after: ${[...broken.keys()].slice(0, 5).join(', ')}${broken.size > 5 ? ` and ${broken.size - 5} more` : ''}. What comes after that was not looked at.`);
  // Nothing done, but for trying to take away what lies on it, is not nothing found: why could nobody do anything here?
  let idle = null;
  if (!worked && !lame.size) {
    const { many, by } = [...roots.values()].map((s) => s.list.under).find(Boolean) ?? {};
    const why = !roots.size ? 'no page opened' : many ? `${many} thing${many === 1 ? ' lies' : 's lie'} under ${by.join(', ')}, and nothing took that away` : 'there is nothing on it to press or to fill in';
    idle = { why, blocked: !roots.size || !!many };
    notes.push(`Nothing could be done on ${routes.join(', ')}: ${why}. Only what is there when it opens was compared.`);
  }
  const missed = aims.filter((x) => !x.ran).reverse(), told = new Set();
  for (const x of aims) if (x.ran && x.apart === false) notes.push(`${x.path}:${x.line} ran, and what it says now gave the same every time as what it said before${x.over ? ', in the time there was' : ''}: ${x.was} | ${x.now}`);
  for (const x of missed) {
    const k = `${x.path} ${x.needs.join()} ${x.known} ${x.over}`;  if (told.has(k)) continue; told.add(k);
    notes.push(`${x.path}:${x.line} did not run${x.over ? ' in the time there was' : ''}. ${x.needs.length ? `It needs ${x.needs.join(', and ')}, and nothing the page offers made it so.` : x.known ? 'Nothing the page offers led there.' : ''}${x.known ? '' : ' What leads there is not seen in the code.'}`.trim());
  }
  if (left() <= 0) {
    // At its limit: what nobody has done at all, by name; and how much was only not done again elsewhere.
    const open = [...states.values()].filter((s) => s.lost < 2).flatMap(jobs), names = new Map();
    for (const j of open) if (!did.has(j.a.id)) { const n = actionsText([{ ...j.a, about: undefined, brief: false }]); names.set(n, (names.get(n) ?? new Set()).add(j.a.id)); }
    const never = [...names].map(([n, ids]) => (ids.size > 1 ? `${n} (${ids.size} ways)` : n)), again = new Set(open.filter((j) => did.has(j.a.id)).map((j) => j.a.id)).size;
    if (open.length) notes.push(`The walk stopped ${units() < work ? `after ${Math.round(budgetMs / 1000)} s, before its limit, because this machine was slow` : 'at its limit'}, after ${actions} actions. ${never.length ? `Never tried: ${never.slice(0, 8).join(', ')}${never.length > 8 ? ` and ${never.length - 8} more` : ''}. ` : 'Everything it saw was tried once. '}${again ? `${again} of the things it did were not done again in every state where that could show more.` : ''}`.trim());
  }
  log(`  walked ${routes.join(' ')}: ${states.size} states, ${actions} actions, ${opens} times from the start, ${((Date.now() - t0) / 1000).toFixed(1)} s (opening ${(time.open / 1000).toFixed(1)}, acting ${(time.act / 1000).toFixed(1)}, looking for what can be done ${(time.offers / 1000).toFixed(1)})${firstRan !== null ? `, the change ran after ${firstRan}` : always.size ? ', the change runs when the page opens' : ', the change did not run'}`);
  return { raw, always, wavers, record: { actions, opens, loads, seconds: Number(((Date.now() - t0) / 1000).toFixed(1)), opening: time.open, acting: time.act, looking: time.offers, change_ran_after: firstRan, windows_swapped: swaps, steps, stopped: left() > 0 ? null : units() < work ? 'clock' : 'limit', lines: aims, nothing_done: idle, not_compared: [...restless], went_down: [...broken.keys()] }, kept: keeps, lame: null, states: states.size, actions, notes, ms: Date.now() - t0 };
}
