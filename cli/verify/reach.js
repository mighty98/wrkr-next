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
//   - What leads to the changed code (the graph says so, or it was seen to run it or to change a value it reads) is done
//     again where it meets something it has not met yet (one payment is kept, and the good card is chosen). What was not is
//     done once, and once for all that is alike: the same code answers for it.
//   - The order is the way. What nobody has done comes before what was done before, what has a way to the changed lines
//     before what has none; then what takes the fewest steps to get to; then as it stands on the page. What lies on top of
//     something is on the way to it. A state where the two versions hold something different, and show nothing of it yet,
//     comes before all others: any place of the app may show it.
//
// It ends when nothing is left to do, or the time there is for it (watch.js) is over; what that cuts off is said. Nothing
// else ends it. The order never hangs on the machine: a slower one goes the same way, and gets less far on it.
import { createHash } from 'node:crypto';
import { freemem } from 'node:os';
import { CANDIDATES, usable } from '../../engine/flows/discover.js';
import { pursue, stepId } from './goals.js';
import { valueFor } from '../../engine/flows/forms.js';
import { MINUTES } from './watch.js';
import { ANSWER_MS, DICE } from './drive.js';
import { newProblems } from './own-address.js';
import { unreadOf } from './parts.js';
import { entries } from './open.js';
import { actionsText, alike, alone, both, deed, differentlyHeld, each, enter, go, kindOf, learn, learnt, level, look, noted, sameLooks, sameMoment, seenAs, sigOf, span, versus } from './walk.js';
import { Seen } from './seen.js';
import { Known, against } from './versus.js';
import { inWords, or, raise } from './fault.js';

const KEYS = ['keydown', 'keyup', 'keypress'];
const LEAVING = new Set(['blur', 'focusout']);
const SETTLES = 4; // how often a page is opened at most before its files stand still
const ALIKE = 31;  // of things alike on one page so many are looked at; that there were more is said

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
const day = (n) => new Date(DICE.now + n * 86_400_000).toISOString().slice(0, 10);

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

const digest = (t) => createHash('sha1').update(t).digest('hex').slice(0, 12);

/** An element's place without its number among its like: every row of a list has the same. */
const like = (path) => path.replace(/:nth-of-type\(\d+\)/g, '');

/** Where one presses to do it: a form at its button, or at its first field. */
const pressed = (a) => (a.form ? a.form.submit?.path ?? a.form.fields[0]?.path ?? a.form.path : a.path);

/** Everything that can be done on the page as it is: actions with `far`, `at` and `group`, those the same code serves on elements that are alike. */
async function offers(v, { route, acts, stored, hold, later = [] }) {
  const { aim } = v.side, ears = v.side.ears, listens = aim && v.take?.page ? await v.within(ears.listeners(v.page, v.take.page), 'did not say what it listens to').catch(or(null)) : [], heard = listens ?? [];
  const c = await v.ev(CANDIDATES, usable(ALIKE)), out = [], home = v.side.origin;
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
    // What listens for being left is told what was typed only then; Enter leaves nothing.
    if (x.ears?.some((e) => LEAVING.has(e.event))) put('fill', x, { value: sample(x.meta, nth), about: 'and on to something else' });
  }
  for (const x of c.others) put(x.kind, x);
  for (const x of c.hovers) put('hover', x);
  for (const h of heard) if (KEYS.includes(h.event)) for (const k of ears.keys(h)) put('keys', { ...h, ears: [{ event: h.event, at: h.at, to: h.place.to }], path: `key ${k}`, text: k, shown: true }, { keys: [k] });
  // What something else lies on is not to be had (touch.js): the way there leads through what lies on it.
  const { covered, over, by } = await v.ev((paths) => window.__wrkrTouch.sort(paths), [...new Set(out.filter((a) => a.shown !== false && a.kind !== 'keys').map(pressed))]), gone = new Set(covered), first = new Set(over);
  const under = out.filter((a) => gone.has(pressed(a)) && a.shown !== false), far = under.reduce((n, a) => (a.far === null ? n : Math.min(n ?? a.far, a.far)), null), onto = (a) => { a.over = true; a.far ??= far; };
  for (const a of under) out.splice(out.indexOf(a), 1);
  const below = under.map((a) => [`${a.kind} ${like(a.path)}`, a]);
  for (const a of out) if (first.has(pressed(a))) onto(a);
  // What lies on the page may have nothing to press that is seen here (a tool of the development server draws into a part of
  // its own): Escape is what closes such a thing for anybody (the dialog pattern of the ARIA Authoring Practices).
  if (covered.length) { const own = out.find((a) => a.kind === 'keys' && a.text === 'Escape'); if (own) onto(own); else put('keys', { path: 'key Escape', text: 'Escape', shown: true, far }, { keys: ['Escape'], over: true }); }
  out.under = covered.length ? { many: covered.length, by, below } : null;
  // what the browser offers on every page
  if ((await v.cdp.send('Page.getNavigationHistory').catch(() => null))?.currentIndex > 0) put('back', { path: 'back', text: 'back', shown: true }, { choice: true });
  if (stored !== '[]' || v.writes) put('reload', { path: 'reload', text: 'reload', shown: true }, { choice: true });
  // A timer the changed files have set, too far off to be waited for after each step (a session that ends after five
  // minutes): somebody waits for it. In both versions until the first of them goes off. And for the next time of one that
  // goes off over and over, as a countdown does: what it changes is seen, and so whether to wait for it once more.
  for (const l of [later.filter((x) => !x.again), later.filter((x) => x.again)]) if (l.length) {
    const { ms, at, again } = l.reduce((x, y) => (y.ms < x.ms ? y : x));
    put('wait', { path: `wait ${at}`, at, text: `${span(ms)} (a timer ${again ? 'that goes on, ' : ''}set in ${at})`, timer: `a timer ${again ? 'that goes on, ' : ''}set in ${at}`, ears: [{ event: 'timer', at: `${at}:1`, to: Number(at.split(':').at(-1)) }], shown: true }, { ms });
  }
  const rows = new Map();
  for (const a of out) {
    a.group = [a.kind, like(a.path), a.at ?? '', a.kind === 'form' || a.kind === 'type' ? '' : own(a.text), a.choice || a.kind === 'form' ? a.same ?? a.about ?? '' : a.kind === 'type' ? (a.about === undefined ? '' : a.about === made ? 'exists' : a.about) : ''].join(' ');
    a.what = [a.kind, like(a.path), a.at ?? '', own(a.text)].join(' ');
    const nth = rows.get(a.group) ?? 0;
    rows.set(a.group, nth + 1);
    a.id = `${a.group}|${nth}`; a.route = route;
  }
  out.keyboard = heard.filter((h) => KEYS.includes(h.event) && h.place).map((h) => ({ event: h.event, at: h.at, to: h.place.to }));
  out.more = c.more;
  out.deaf = !listens;   // nobody knows what it listens to, and so not what else can be done here, nor what leads to the change
  return out;
}

// Windows left standing (explore): at most so many pairs, and only while so much memory stays free beside them. What a pair
// takes is measured when it is opened, and is never taken to be less than this.
const MOST_PARKED = 3, FREE_BYTES = 1 << 30, PAIR_BYTES = 200 << 20;

/** Why two versions could not be held against each other somewhere (`apart`, walk.js). */
const PARTED = { endless: 'the page there never came to rest', waiting: 'the two versions waited there for different answers', clock: 'the time on the two pages could not be brought to the same moment', dice: 'the two versions asked for chance differently often there, and what hangs on it could not be told from the rest', alone: 'only the new version could do the step before it', differs: 'the two versions already showed something different there' };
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
 *   actions, notes, open: what was not looked at (open.js) }.
 * ledger: what every difference that is seen gets its entry in (seen.js); where: said of the pages (signed out).
 * confirm(difference, { always, known }): asked at the first difference of every kind that comes through other changed
 *   lines, before the walk takes another step. Where the app's server was sent something, the walk goes on afterwards from
 *   one nobody has used; not where that server is not ours to start.
 * goals: [{ of, places, reach, questions }]: the changed lines of a side (its number) to get to, what the graph says of
 *   them, and what asks its pages (goals.js). They come first; what became of each is in the record.
 */
export async function explore(sides, routes, { minutes = MINUTES, ledger = new Seen(), where: whose = '', log = () => {}, confirm = null, goals = [], reached = () => {} } = {}) {
  let refusal = '';   // what was said last when a page did not open
  let cut = null;   // why it was ended from outside (watch.js)
  const t0 = Date.now(), budgetMs = minutes * 60_000, clock = () => (stopped() ? 0 : Math.max(0, budgetMs - (Date.now() - t0))), stopped = () => !!cut || sides.some((s) => s.app?.gate?.stopped);
  // What was seen is told only when it shows again, which takes going its way again: the short one, the one it was seen on
  // where that is another, and once more after a new start. So much of the time is kept for it, by what a step took so far.
  const owed = new Map(), pace = () => (Date.now() - t0 - elsewhere) / Math.max(1, actions), left = () => Math.max(0, clock() - [...owed.values()].reduce((n, x) => n + x, 0) * pace());
  let vs = await each(sides, (s) => s.window());
  const states = new Map(), raw = [], notes = [], shut = new Map(), did = new Map(), learned = new Set(), always = new Set();
  const places = new Map(), placeOf = (p) => { const { aim } = sides[0]; if (!places.has(p)) places.set(p, aim ? aim.placeOf(p) : p); return places.get(p); };   // the pages that are one: what differs in their address is data
  const roots = new Map(), shown = new Set(), kinds = new Set(), likes = new Map();
  const pagesSeen = new Set();   // every address a page had while it was walked
  const parts = new Set();   // what the changed code held and was looked at only in part
  // What the app asked in a window of the browser, by what was done and which of its questions it was -> { what, answers }. The words
  // are not what tells one from another: they hold what is there now ("Clear 2 notes?").
  const asks = new Map();
  const answered = (key, lists) => { for (const l of lists) for (const [n, { what, answer }] of l.entries()) (asks.get(`${key} ${n}`) ?? asks.set(`${key} ${n}`, { what, answers: new Set() }).get(`${key} ${n}`)).answers.add(answer); };
  const heard = (seen, was = null) => seen.map((s, i) => (s.asks ?? []).slice(was?.[i].asks.length ?? 0).filter((x) => !x.leaves));   // (whether one leaves a page the page is not told)
  const unread = [];   // what stood on the pages and is not read, or not compared
  const spent = {}, lame = new Set(), restless = new Map(), codes = new Map(), trace = [], met = { compared: 0, not: 0 };
  const first = new Map();
  let server = false, keeps = false, dirty = false, asked = false, sends = '', wide = false, loads = 0, posts = 0, actions = 0, worked = 0, opens = 0, firstRan = null, here = null, stood = null, time = { open: 0, act: 0, offers: 0 };
  // How often each changed line has run on each side, not counting what runs when a file is read; and what came as far as the function around it.
  const hits = sides.map(() => new Map()), about = sides.map(() => new Map()), near = new Set();
  const count = (seen, act = null) => { for (const [i, { did: d }] of seen.entries()) { for (const l of d.done) hits[i].set(l, (hits[i].get(l) ?? 0) + 1); if (act && d.close.length + d.done.length) near.add(stepId(act)); if (act) for (const l of [...d.close, ...d.done]) (about[i].get(l) ?? about[i].set(l, new Set()).get(l)).add(stepId(act)); } };
  // When what was to be seen of the change was seen, and when a first difference was: how much of the walk came after that.
  const marks = {}, mark = (k) => { marks[k] ??= { actions, seconds: Number(((Date.now() - t0 - elsewhere) / 1000).toFixed(1)) }; };
  const clocked = async (k, p) => { const t = Date.now(); try { return await p; } finally { time[k] += Date.now() - t; } };

  const leads = (a) => (a.far !== null ? a.far : learned.has(a.group) ? 0 : null);
  /**
   * Could it lead to the change? false: the graph knows no way, and all of the project's code that answers it was seen at
   * work, answering for this or for another element, and brought nobody nearer: it ran no changed line, nor a function
   * around one, and changed nothing these read. undefined: nobody knows. (That the graph knows no way is not enough by
   * itself: a library that is given a function may run it.) codes: what listens -> was it seen to lead there.
   */
  const led = (a) => (leads(a) === null && !near.has(stepId(a)) && a.ears?.length > 0 && a.ears.every((e) => codes.get(earOf(e)) === false) ? false : undefined);
  const earOf = (e) => `${e.event} ${e.at}`;
  /** Things to be done that were not, as entries: those that may lead to the change, and those that do not. */
  const undoneOf = (list, why, say = named) => [undefined, false].flatMap((is) => entries(say(list.filter((a) => led(a) === is)), why, is === false ? { led: false } : {}));
  /** Do the two versions hold something different here that no screen has shown yet? */
  const secret = (s) => s.apart.some((k) => !shown.has(k));
  const named = (l) => l.map((a) => actionsText([{ ...a, about: undefined, brief: false }]));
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
  const arrive = async (route, acts, seen, was, way = { acts, act: acts.at(-1) ?? null }) => {
    const [b, h = b] = seen, quiet = !h || alone(acts) || sameMoment(b, h), hidden = quiet ? differentlyHeld(b, h) : [];
    // of what kind the values are that only one version holds: other values can show where these do not
    const loads = Object.fromEntries(hidden.map((k) => { const [x, y] = [b, h].map((s) => s.hold.held[k]?.parts ?? []); return [k, [x.filter((p) => !y.includes(p)), y.filter((p) => !x.includes(p))]]; })), load = text(loads);
    if (h) met[quiet && !alone(acts) ? 'compared' : 'not']++;
    if (!quiet) { const w = b.apart ?? 'waiting', all = restless.get(b.snap.path) ?? new Map(); restless.set(b.snap.path, all.set(w, all.get(w) || touched(seen))); }
    const memory = partsOf(seen), found = await compareAll(seen, was, route, acts, !way.long && !!acts.length);
    if (found.raw) report(found.raw, { route, ...way, looks: found.looks, change: merged(seen), did: justRan(seen) });
    const list = await clocked('offers', each(vs, (v) => v.later()).then((l) => offers(vs[0], { route, acts, stored: b.stored, hold: b.hold, later: l.flat() }))), what = text([...new Set(list.map((a) => a.what))].sort());
    const place = placeOf(b.snap.path), where = text([place, what]), key = text([place, memory, b.set, what, ...(quiet ? [] : ['apart'])]);
    let s = states.get(key);
    const news = !s;
    const all = [...new Set([place, ...memory, ...b.kinds, ...hidden.map((k) => `apart ${k}`), ...b.set, `sent ${sends}`])];
    if (!s) { s = { id: states.size, key, where, load, loads, route, acts, list, apart: hidden, all, beside: hidden.length ? all.map((p) => text([load, p])) : [], used: new Set(), differs: found.now, is: found.is, lost: false, edges: [], held: Object.fromEntries(hidden.map((k) => [k, valuesOf(seen, k)])) }; states.set(key, s); if (process.env.WRKR_DEBUG) log(`    ${s.id} ${digest(key)}${s.apart.length ? ` holds other ${s.apart.join(', ')}` : ''}${s.differs ? ' DIFFERS' : ''} ${actionsText(acts)}\n    known by ${key}`); }
    else if (acts.length < s.acts.length) { s.acts = acts; s.route = route; }
    if (!acts.length) roots.set(route, s);
    // Two that do not stand at the same moment say nothing from here on: nobody goes on from there.
    if (!quiet) s.lost = true;
    if (process.env.WRKR_DEBUG && news) log(`    offers ${list.length}, covered ${JSON.stringify(list.under && [list.under.many, list.under.by])}`);
    // (What they hold differently is asked again as well: the time for it is kept.)
    if (news) for (const k of hidden) if (![...states.values()].some((x) => x !== s && x.apart.includes(k))) owed.set(`held ${s.id}`, acts.length);
    if (secret(s)) carried.add(`${s.load}\n${where}`);
    return { state: s, news, route, acts, seen, list, second: wide ? await others(seen, route, acts) : null, differs: found.now, is: found.is, found: found.raw };
  };
  /** What the new version offers there, which may have more to do, and has its functions elsewhere in its files. */
  const others = ([, h], route, acts) => clocked('offers', offers(vs[1], { route, acts, stored: h.stored, hold: h.hold }));
  /** What each of them holds under a name, as text. */
  const valuesOf = (seen, k) => seen.map((s) => s.hold.held[k]?.exact ?? 'nothing');
  /** What is different here, and whether it was already before the last action. */
  const compareAll = async (seen, was, route, acts, before) => {
    const [b, h] = seen; let looks = [seen];
    // PROBE: two pictures that differ, where they do.
    if (h && process.env.WRKR_DEBUG) { const pics = (s) => s.snap.controls.flatMap((x) => /^svg.* picture (\w+)$/.exec(x)?.[1] ?? []), [x, y] = [pics(b), pics(h)]; for (const [i, p] of x.entries()) if (y[i] && y[i] !== p) { const l = (globalThis.__drawn[p] ?? '').split('|'), r = (globalThis.__drawn[y[i]] ?? '').split('|'), n = l.findIndex((t, k) => t !== r[k]); log(`    PICTURE ${i} at ${b.at}/${h.at}: ${l.length} and ${r.length} parts, ${l.filter((t, k) => t !== r[k]).length} differ, first ${n}: ${String(l[n]).slice(0, 220)} <> ${String(r[n]).slice(0, 220)}; names ${[l, r].map((q) => { const m = {}; for (const t of q) { const e = t.split(' ')[0]; m[e] = (m[e] ?? 0) + 1; } return JSON.stringify(m); }).join(' <> ')}; loops ${sides[0].loops.size}, knew ${b.knew}/${h.knew}`); } }
    let { c, varies } = h ? versus(b, h, alone(acts), known) : { c: b.problems.thrown.length || b.problems.failed.length ? { kind: 'errors', d: null, h: b.problems, open: [] } : null, varies: [] };
    // (Not where the time that is left is needed to show it again, which asks the same: that comes first.)
    const near = varies.filter((x) => x.near).map((x) => x.at), place = c && c.kind !== 'open' ? kindOf(c) : near.length ? text(['near', ...near.sort()]) : c && kindOf(c);
    if (place && h && !was?.differs && !proven.has(place) && (!showable() || clock() > 4 * acts.length * pace())) {
      const first = place, then = await stands(c, seen, route, acts);
      let chance = then.chance; looks = then.looks ?? looks;
      // (Where the two could not be held against each other the second time, nothing is known about it yet.)
      if (then.c || then.varies.length) ({ c, varies } = then); else chance = true;
      for (const k of [first, ...(c ? [kindOf(c)] : [])]) proven.set(k, !chance && !!c && c.kind !== 'open' && k === kindOf(c));
    }
    const more = { at: b.snap.path, route, acts, after: `${actionsText(acts)} on ${route}${whose}`, lines: justRan(seen), ran: touched(seen) };
    ledger.varies(varies, more);
    if (c && c.kind !== 'open') ledger.between(c.open, more);
    // (It is another one where it is another place, or where it says something else now and other changed lines have run.
    // Of what may be chance nobody says that all beyond it is different. before: this way was gone before.)
    const kind = c ? kindOf(c) : null, is = c ? exactly(c) : null, now = proven.get(kind) === false ? null : kind, how = text([kind, seen.flatMap((s) => s.change.ran).filter((l) => !always.has(l)).sort()]), news = !!c && ((!before && kind !== was?.differs) || (!passed.has(how) && (kind !== was?.differs || is !== was?.is)));
    if (news) passed.add(how);
    return { now, is, raw: news ? c : null, looks };
  };
  // A kind of difference met for the first time: both versions do the same once more, and what each shows by itself is held
  // against the other. A page may show another number each time: taken for a difference, every state would lie beyond one,
  // and nothing be tried twice. That something varies at a place is known from then on (versus.js, Known). Each kind is asked
  // for once: `proven` has whether it stood, and what did not is reported all the same, and tried again at the end.
  const known = new Known(), opened = new Map(), proven = new Map(), passed = new Set();   // opened: what each page showed when it was opened first
  const exactly = (c) => text([kindOf(c), c.d?.onlyBase, c.d?.onlyHead, c.d?.controlsBase, c.d?.controlsHead, c.d?.order?.head, c.d?.title]);
  const stands = async (c, [b, h], route, acts) => {
    const same = { c, varies: [], chance: false };
    // (What a server keeps differs for whoever comes second: there the old version is only asked whether it differs from
    // itself, and the difference is tried on servers as they were at first, at the end.)
    if (server && !turns) {
      opens++;
      const { ends } = await clocked('open', both([sides[0], sides[0]], route, acts, { cause: false })).catch(or({ ends: [] })), two = seenAs(ends);
      return { ...same, chance: !!two && ends.length === 2 && versus(two, h, alone(acts)).c?.kind !== c.kind };
    }
    const runs = [[b, h]];
    for (const flip of turns ? [false, true] : [false]) {   // (both change the same data: each is the second one there once)
      opens++;
      const { ends } = await clocked('open', both(sides, route, acts, { cause: false, flip })).catch(or({ ends: [] }));
      if (!ends[0] || !ends[1]) return same;
      runs.push(ends);
    }
    // (What was seen before it was known what goes on for good stands at another moment: once more, now that it is.)
    if (alike(runs).length < 2) { opens++; const { ends } = await clocked('open', both(sides, route, acts, { cause: false })).catch(or({ ends: [] })); if (!ends[0] || !ends[1]) return same; runs.push(ends); }
    for (;;) {
      const good = alike(runs); if (!good.length) return same;
      const two = [0, 1].map((i) => seenAs(good.map((r) => r[i])));
      // (On data both change every way leaves something there: that the next look shows more is no change by itself.)
      if (!(turns && server)) learn(known, two[0], two[1]);
      const now = versus(...two, alone(acts), known);
      // (One version changes there by itself and the other never yet: once more, until it is too often for luck or was not each time.)
      if (now.varies.some((x) => x.near) && clock() > 4 * acts.length * pace()) { opens++; const { ends } = await clocked('open', both(sides, route, acts, { cause: false })).catch(or({ ends: [] })); if (ends[0] && ends[1]) { runs.push(ends); continue; } }
      return { ...now, chance: false, looks: good };
    }
  };
  // For every difference: after how many actions, when, and by what kind of step it was seen; and how many steps of each
  // kind were taken. What an earlier end would cost can be read from that.
  let elsewhere = 0;
  const confirmed = new Set();
  const showable = () => !!confirm && !turns && (!server || renewable);
  const sure = async () => {
    const r = raw.at(-1);
    if (!r || !showable() || r.sure !== undefined || proven.get(kindOf(r)) === false) return;
    const k = ways(r), kind = `${k} ${kindOf(r)}`;
    r.sure = null;
    // (Another thing at a place where one is told waits behind it, and so does what did not show again: with all the others at the end.)
    if (confirmed.has(k) || confirmed.has(kind)) return;
    const t = Date.now(), starts = sides[0].starts, { route, acts } = here;
    r.sure = await confirm(r, { always, known, kept: keeps, left: clock }).catch(or(null));
    if (r.sure) owed.set(k, 0);
    confirmed.add(r.sure ? k : kind);
    elsewhere += Date.now() - t;
    const again = sides[0].starts !== starts;
    if (!again && !server) return;
    // Both were started once more for it: what stood open belongs to the ones before. And a server that was sent
    // something by it is not what the walk left: it goes on from one that nobody has used.
    for (const p of parked.splice(0)) await giveBack(p.vs);
    if (again) { if (server) await each(sides, (x) => x.again()); first.clear(); }
    dirty = server && !again;
    const was = here;
    if (left() <= 0) return;   // nobody goes on from here
    if (!(await open(route, acts))) here = was;
  };
  let bywhat = 'opening a page';
  const steps = {};
  /** What was done, in its order, and where both sides stood after it: the same in two runs of the same check. */
  const traced = (route, act) => {
    const [b, h] = here.seen, s = here.found;
    trace.push({ route, act: act && actionsText([act]), state: digest(here.state.key), clocks: vs.map((v) => (v.at ?? NaN) - v.from), dice: vs.map((v) => Object.values(v.rolled ?? {}).reduce((n, x) => n + x, 0)), differs: s ? digest(kindOf(s)) : null, apart: b.apart ?? h?.apart ?? null });
  };
  const report = (c, more) => { const r = { ...c, ...more }; raw.push({ ...r, entry: ledger.take(`${whose} ${kindOf(r)} ${(r.did ?? []).join()}`, noted(r, whose)), sent: server, at: { action: actions, seconds: Number(((Date.now() - t0) / 1000).toFixed(1)), by: bywhat } }); const k = ways(r); owed.set(k, Math.min(owed.get(k) ?? Infinity, 2 * r.acts.length + (r.long?.length > r.acts.length ? r.long.length : 0))); };
  /** The changed lines a difference came through: of those that share them one is shown again first. */
  // Where it belongs: the changed lines that ran by then; and where none did, it is a thing of its own.
  const ways = (r) => { const l = (r.change?.ran ?? []).filter((x) => !always.has(x)).sort(); return l.length ? text(l) : kindOf(r); };

  // What the app's own server was sent it may keep, and then no page is again what it was: a way is only true from the
  // first data. Whether it keeps anything shows once, on the pages opened before; from then on nobody starts from data
  // that somebody has used.
  const turns = sides[0].turns, renewable = sides.every((x) => x.ours && x.app) && !turns;
  // (What only the new version has, the old one leaves out: walk.js `alone`.)
  const step = async (v, a, how) => { if (a.alone && v === vs[0]) return true; const ok = await go(v, a, how); dirty ||= v.posted; return ok; };
  const clean = async () => {
    if (!dirty || !renewable) return;
    if (!asked && first.size) { asked = true; for (const [route, sig] of first) { opens++; await each(vs, (v) => enter(v, route)); await level(vs); if (sigOf((await look(vs))[0].snap) !== sig) { keeps = true; break; } } }
    if (keeps) { await each(sides, (x) => x.again()); dirty = false; }
  };
  /** The same way from the start, on both; could it be gone? */
  const anew = async (route, acts) => { opens++; await each(vs, (v) => enter(v, route)); await level(vs); for (const [i, a] of acts.entries()) if (!(await deed(vs, (v) => step(v, a, {}), { alone: alone(acts.slice(0, i + 1)) })).every(Boolean)) return false; return true; };
  /** Go to a page from outside. */
  const open = async (route, acts = []) => {
    here = null; opens++;
    try {
      const loops = sides[0].loops.size;
      await clocked('open', clean());
      const enters = () => clocked('open', each(vs, (v) => enter(v, route)).then(() => level(vs)));
      // (Once more when they part: what goes on for good there, and what hangs on the dice, is known now.)
      let before = learnt(sides);
      await enters();
      for (let more = true, last = loops; clock() > 0 && ((vs[0].apart && more) || last !== sides[0].loops.size); more = learnt(sides) > before) { before = learnt(sides); last = sides[0].loops.size; await enters(); }
      for (const [i, a] of acts.entries()) { const ok = await clocked('open', deed(vs, (v) => step(v, a, { passing: i < acts.length - 1 }), { alone: alone(acts.slice(0, i + 1)) })); if (!ok.every(Boolean)) return false; }
      const seen = await look(vs);
      // (The same steps from the start again: what a version shows another way now it changes by itself.)
      if (!acts.length && !server && seen.length > 1 && seen.every(Boolean)) { const first = opened.get(route) ?? opened.set(route, seen).get(route); if (first !== seen) { const [b, h] = seen.map((s, i) => seenAs([first[i], s])); learn(known, b, h); } }
      here = await arrive(route, acts, seen, null);
      count(seen);
      if (!acts.length) {
        const sig = sigOf(seen[0].snap);
        if (!first.has(route)) first.set(route, sig); else if (server && first.get(route) !== sig) keeps = true;
        for (const s of seen) for (const l of s.change.ran) always.add(l);
        answered(`opening ${route}`, heard(seen));
        if (!trace.some((x) => x.route === route && !x.act)) traced(route, null);
      }
      if (here.found) await sure();
      note(here, null);
      return true;
    } catch (e) { raise(e); refusal = inWords(e); if (process.env.WRKR_DEBUG) log(`    ${refusal}`); await renew(); return false; }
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
    const whole = wayOf(s), most = whole.length + 1;
    let way = here && wayTo(here.state, s, most);
    if (!way && await swap(s, most)) { if (here.state === s) return true; way = wayTo(here.state, s, most); }
    if (way) {
      const from = here; here = null;
      try {
        let ok = true;
        for (const [i, a] of way.entries()) if (!(ok = (await clocked('open', deed(vs, (v) => step(v, a, { passing: i < way.length - 1 }), { alone: alone([...from.acts, ...way.slice(0, i + 1)]) }))).every(Boolean))) break;
        if (ok) { here = await arrive(from.route, [...from.acts, ...way], await look(vs), s); if (here.state === s) return true; }
      } catch (e) { raise(e); if (process.env.WRKR_DEBUG) log(`    ${inWords(e)}`); await renew(); }
    }
    if ((await open(s.route, whole)) && here.state === s) return true;
    s.astray = true;   // the short way led elsewhere: something counts that no state shows
    if ((await open(s.route, s.acts)) && here.state === s) return true;
    // what the app's server keeps is not what it was then, though the pages it was asked with did not say so
    if (!dirty || !renewable) return false;
    keeps = true;
    return (await open(s.route, s.acts)) && here.state === s;
  };
  /** May the change have had a part in what stands there? A changed line has run in one of them, or their server was sent something. */
  const touched = (seen) => server || seen.some((s) => s.change.ran.length > 0);
  const justRan = (seen) => [...new Set(seen.flatMap((s) => s.did?.ran ?? []))];
  const merged = (seen) => ({ ran: [...new Set(seen.flatMap((s) => s.change.ran))] });
  const renew = async () => { for (const [i, v] of vs.entries()) if (v.stuck || v.page.isClosed()) { await sides[i].back(v); vs[i] = await sides[i].window(); } };
  // A changed line -> the steps it ran in, in the new version, where the two versions were held against each other; and why
  // they were not, where it ran and they were not.
  const outs = sides.map(() => new Map());   // a condition that is watched -> the ways it went where the two were compared
  const wholes = sides.map(() => new Map()); // what was asked for as a whole -> every value it had, the last one last
  const after = new Map(), blind = new Map(), into = (m, k, x) => (m.get(k) ?? m.set(k, new Set()).get(k)).add(x);
  const note = ({ seen, acts, list, differs }, a) => {
    for (const s of seen) for (const x of s.snap.unread) unread.push({ ...x, at: s.path, ran: s.change.ran.length > 0 });
    for (const s of seen) { pagesSeen.add(s.path); for (const x of s.hold.cut ?? []) parts.add(x); }
    if (list.deaf) unread.push({ what: 'what the page listens to', name: '', at: seen[0].path, ran: seen.at(-1).change.ran.length > 0 });
    if (seen[1]) for (const name of sameLooks(seen[0].snap.controls, seen[1].snap.controls).dressed) unread.push({ what: 'a new look', name, at: seen[0].path, ran: false });   // (the style was changed)
    const [b, h] = seen, why = !h ? null : differs ? 'differs' : alone(acts) ? 'alone' : sameMoment(b, h) ? null : b.apart ?? 'waiting';
    for (const l of seen.at(-1).did.ran) if (why) into(blind, l, PARTED[why]); else into(after, l, a ? actionsText([a]) : 'opening the page');
    for (const [i, s] of seen.entries()) for (const [k, l] of s.hold.whole ?? []) for (const x of l) { wholes[i].get(k)?.delete(x); into(wholes[i], k, x); }
    if (!why) for (const [i, s] of seen.entries()) for (const [k, is] of s.did.went ?? []) into(outs[i], k, is);
    if (a && firstRan === null && seen.some((s) => s.did.used)) firstRan = actions;
  };

  // What brought the page down is told, and not done again.
  const fatal = new Set(), broken = new Map(), unmet = (l, was) => l.some((p) => !was?.has(p));
  /** What is still to be done in a state. order: see above; the first thing in which two differ decides. */
  const jobs = (s) => {
    // beyond a difference everything is different, and it is told once: only what was never done anywhere is done there, last
    // What is held differently and was not seen yet comes to light beside something else that is there (a choice made after
    // it): what comes near the change is done again beside each such thing, once everything new was tried.
    const hides = secret(s), beyond = !!s.differs && s.differs !== roots.get(s.route)?.differs, out = [];
    for (const [nth, a] of s.list.entries()) {
      if (fatal.has(a.id) || s.used.has(a.id)) continue;
      const first = !kinds.has(a.group), way = leads(a) !== null, close = way || near.has(stepId(a)), was = did.get(a.id), other = unmet(s.all, was), apart = hides && (first || other);
      if (!first && (beyond || !(other ? hides || close : hides && close && unmet(s.beside, was)))) { if (!was && !first) likes.set(a.id, a); continue; }
      likes.delete(a.id);
      out.push({ s, a, first, way, apart, order: [beyond, !apart, !first, !way, s === here?.state ? 0 : 1 + s.acts.length, !!was, s.id, nth].map(Number) });
    }
    return out;
  };
  /** By what right a job was done, in words. */
  const why = (j) => (j.onward ? 'carrying a hidden difference on' : j.apart ? 'the versions hold something different here' : `${j.first ? 'first time' : 'again'}, ${j.way ? 'on a known way' : 'no known way'}`);
  const before = (x, y) => { const i = x.order.findIndex((n, k) => n !== y.order[k]); return i >= 0 && x.order[i] < y.order[i]; };
  const pick = () => {
    const on = here && secret(here.state) && !here.state.differs ? onward(here.state) : null;
    if (on) return { s: here.state, a: on, onward: true };
    return [...states.values()].filter((s) => !s.lost).flatMap(jobs).reduce((b, j) => (!b || before(j, b) ? j : b), null);
  };

  /** The next thing worth doing, wherever that is: the action that was done, or null when there is none. */
  const next = async () => {
    for (let job; left() > 0 && (job = pick());) {
      if (here?.state !== job.s && !(await reach(job.s))) { job.s.lost = 'way'; const now = here && jobs(here.state).find((j) => j.a.id === job.a.id); if (!now) continue; job.a = now.a; }
      if (await perform(job.a, why(job))) return job.a;
    }
    return null;
  };
  /** Do something here, on all sides, and look at what came of it. false when it could not be done. */
  const perform = async (a0, by, further = false) => {
    if (!here && !(await open(routes[0]))) return false;
    // (the same action as this page has it now: what it types depends on what was done before)
    const from = stood = here, a = { ...(from.list.find((x) => x.id === a0.id) ?? a0) }, fresh = !did.has(a.id), first = !kinds.has(a.group);
    const mine = did.get(a.id) ?? did.set(a.id, new Set()).get(a.id);
    for (const p of [...from.state.all, ...from.state.beside]) mine.add(p);
    from.state.used.add(a.id); kinds.add(a.group);
    if (a.kind === 'reload') loads++; else actions++;
    bywhat = by; steps[bywhat] = (steps[bywhat] ?? 0) + 1;
    const { group, id, route, what, same, over, ears, meta, now, name, ...act } = a, acts = [...from.acts, act];
    if (!over) worked++;
    const said = { route: from.route, acts: [...wayOf(from.state), act], long: acts, act };
    here = null;
    try {
      const loops = sides[0].loops.size, stoodAt = vs[0].at ?? null, t = Date.now(), ok = await clocked('act', deed(vs, (v) => step(v, act), { alone: alone(from.acts) }));
      // Only the new version has this: the old one stays where it was (walk.js `alone`).
      if (further && !ok[0] && ok[1]) { act.alone = true; ok[0] = true; for (const v of vs) v.apart = null; }
      (spent[act.kind] ??= []).push(Date.now() - t);
      if (!ok[0]) { if (fresh) did.delete(id); if (first) kinds.delete(group); return false; }   // it could not be done: then it has not been
      if (ok[1] === false) { report({ kind: 'gone', d: null, open: [], h: { thrown: [], failed: [], console: [] } }, { ...said, change: { ran: vs.flatMap((v) => v.change.ran) }, did: vs.flatMap((v) => v.did?.ran ?? []) }); return true; }
      let seen = await clocked('act', look(vs));
      if (act.kind === 'wait' && stoodAt !== null && vs[0].at !== null) act.took = vs[0].at - stoodAt;   // (it goes on until the page has come to rest)
      // Apart after it: once more, from the start. When they part again, that is said, and what is there counts for nothing.
      // And once more when something was seen to go on for good: the page's time went on until that was known, and it will not
      // when the same way is gone again. A way has to lead to the same moment every time.
      if ((seen[0].apart || loops !== sides[0].loops.size) && !alone(acts)) { if (process.env.WRKR_DEBUG) log(`    ${seen[0].apart ? `apart (${seen[0].apart})` : 'something goes on for good'} after ${actionsText([act])}: once more`); for (let known = NaN, last = loops; (seen[0].apart ? known !== learnt(sides) : last !== sides[0].loops.size) && left() > 0 && (known = learnt(sides), last = sides[0].loops.size, await clocked('open', anew(from.route, acts)));) { seen = await look(vs); delete act.took; } }
      const [b] = seen;
      const told = heard(seen, from.seen); answered(group.replace(/\|no$/, ''), told);
      const reply = told.find((l) => l.length)?.[0].answer; if (reply) act.said = reply;
      act.wrote = b.wrote; if (vs[0].posted) { server = true; posts++; sends = sends ? 'many' : 'one'; }
      if (act.creates) { const lines = b.snap.lines.join(' '), was = from.seen[0].snap.lines.join(' '); act.made = act.wrote || wordsOf(act).some((x) => lines.includes(x) && !was.includes(x)); }
      const moved = seen.some((s, i) => Object.entries(s.hold.held).some(([k, x]) => !k.startsWith('stored ') && from.seen[i].hold.held[k]?.exact !== x.exact));
      const nearer = seen.some((s) => s.did.used || s.did.near) || moved;
      if (nearer) learned.add(group);
      for (const e of ears ?? []) codes.set(earOf(e), codes.get(earOf(e)) || nearer);
      count(seen, act);
      const fleeting = vs[0].fleeting;
      here = await arrive(from.route, acts, seen, from, { acts: said.acts, long: acts, act });
      note(here, act);
      from.state.edges.push([act, here.state]);
      const ends = leading.get(from.state.where) ?? leading.set(from.state.where, new Map()).get(from.state.where);
      (ends.get(id) ?? ends.set(id, new Set()).get(id)).add(here.state.where);
      traced(from.route, act);
      if (pursuits.length && pursuits.every((p) => !p.open())) mark('all');
      if (here.found) { mark('found'); await sure(); }
      // what the versions held differently has come to light: it is no longer what one is looking for
      if (here.found) for (const k of [...from.state.apart, ...here.state.apart]) shown.add(k);
      // more could be done just after it than when the time had gone by: the same again, and then at once
      // It asked something and was told yes: the same again, and no.
      if (!act.no && !act.brief && told.every((l) => l.some((x) => x.answer !== 'no'))) from.state.list.push({ ...a, no: true, id: `${id}|no`, group: `${group}|no` });
      if (fleeting && !act.brief && here.news) from.state.list.push({ ...a, brief: true, id: `${id}|brief`, group: `${group}|brief` });
    } catch (e) {
      raise(e);
      if (process.env.WRKR_DEBUG) log(`    ${inWords(e)}`);
      here = null;
      // The page is gone, or answers no more. That state is given up and named. Where only the new version ends so, that
      // is what the change does.
      const gone = vs.map((v) => v.stuck || v.page.isClosed());
      if (gone.some(Boolean)) {
        broken.set(`${actionsText([act])}${vs.length < 2 || gone.every(Boolean) ? '' : gone[0] ? ' (the old version)' : ' (the new version)'}`, vs.length < 2 || gone.every(Boolean) ? { seen: true } : { between: true });
        fatal.add(id);
        if (vs.length > 1 && !gone[0]) report({ kind: 'gone', d: null, open: [], h: { thrown: [], failed: [], console: [] } }, { ...said, change: { ran: vs.flatMap((v) => v.change.ran) }, did: vs.flatMap((v) => v.did?.ran ?? []) });
      }
      await renew();
    }
    return true;
  };
  // What the two versions hold differently and no screen showed. It is asked once more on both, for what is another each
  // time by itself says nothing here either.
  const quietly = async () => {
    const of = new Map();
    // (Where the screens differed as well, that difference is told, and nobody can say this is not it. Of the same kind,
    // that is: something else held under the same name is another thing.)
    const told = new Set(), kind = (s, k) => text([k, s.loads[k]]);
    for (const s of states.values()) if (s.differs) for (const k of s.apart) told.add(kind(s, k));
    for (const s of [...states.values()].sort((x, y) => x.acts.length - y.acts.length)) for (const k of s.apart) if (!told.has(kind(s, k)) && ![...of.values()].some((l) => l.some(([o]) => o === k))) (of.get(s) ?? of.set(s, []).get(s)).push([k, ledger.take(`${whose} held ${k}`, { after: `${actionsText(s.acts)} on ${s.route}${whose}`, what: `they hold something else in ${k}`, route: s.route, acts: s.acts })]);
    for (const k of [...owed.keys()]) if (k.startsWith('held ')) owed.delete(k);
    for (const [s, l] of of) {
      if (left() <= 0) return;
      opens++;
      const { ends } = await clocked('open', both(sides, s.route, s.acts, { cause: false })).catch(or({ ends: [] }));
      for (const [k, x] of l) {
        if (!ends[0] || !ends[1]) { ledger.end(x, 'open', 'steps'); continue; }
        const now = valuesOf(ends, k), r = against(...[0, 1].map((i) => [[s.held[k][i]], [now[i]]]));
        for (const i of [0, 1]) for (const v of [s.held[k][i], now[i]]) x[i ? 'now' : 'was'].add(`${k}: ${v}`);
        ledger.end(x, 'open', r.varies.length ? 'varies' : r.base.length || r.head.length ? 'held' : 'between');
      }
    }
  };
  // The lines the change is about come first: those of the old version, then those of the new one that did not run with them.
  const aims = [], pursuits = [], late = [], samples = (f) => [sample(f, 1), DATES[f.type]?.(day(1))].filter((x) => typeof x === 'string');
  const runs = await Promise.all(goals.map(async ({ of, ...g }) => {
    // (what both offer is the same step, wherever its code stands in the new version)
    const twin = (a) => (of && here?.list.find((x) => x.kind === a.kind && x.path === a.path && x.about === a.about && x.value === a.value && !x.no === !a.no)) || a, at = ({ path, line }) => `${path}:${line}`;
    const run = await pursue(g.places, { ...g, log, samples, walker: {
      list: () => (of ? here?.second ?? here?.list : here?.list), told: () => here?.seen[of].hold.told, stood: () => stood?.seen[of].hold.told, toldNow: () => (g.changed ? here?.seen[1].hold.told : null), left: () => left() > 0, perform: (a, by) => perform(twin(a), by, of > 0),
      other: async () => { const a = await next(); if (wide && here) here.second ??= await others(here.seen, here.route, here.acts); return a; },
      ran: (p) => hits[of].get(at(p)) ?? 0, near: (p) => [...about[of].get(at(p)) ?? []], loaded: (path) => sides[of].ran.seen.has(path),
      met: (k) => outs[of].get(k), whole: (k, now) => [...wholes[now ? 1 : of].get(k) ?? []],
      // (So many steps there is still time for, as long as they took until now.)
      get most() { return actions ? Math.floor(left() / ((Date.now() - t0 - elsewhere) / actions)) : Infinity; },
      // (What a server was sent counts unless it was seen to keep nothing.)
      kept: (names) => { const s = here?.seen[of].stored ?? '[]'; return `${digest(names ? text(JSON.parse(s).filter(([k]) => names.includes(k))) : text(s))} ${names ? '' : here?.seen[of].path} ${asked && !keeps ? 0 : posts}`; },
      state: () => here?.state.id ?? null,
      just: (p) => !!here?.seen[of].did.done.includes(at(p)), shown: (p) => raw.some((r) => r.did?.includes(at(p))),
    } });
    pursuits.push(run);
    const said = (l) => { aims[of] = l.map((x) => ({ of: of === sides.length - 1 ? 'the change' : 'the version before', ...x })); };
    late.push(async () => said(await run(true)));
    return async () => {
      wide = of > 0;
      const root = roots.get(routes[0]);
      if (root && here?.state !== root && g.places.some((p) => !hits[of].has(at(p)))) await reach(root);
      if (wide && here) here.second ??= await others(here.seen, here.route, here.acts);
      said(await run());
      wide = false;
    };
  }));
  reached((why) => { cut = why; return ending(); }, () => ({ steps: actions, apart: raw.map((r) => `after ${actionsText(r.acts ?? []) || `opening ${r.route}`}`) }));
  try {
    // An app that has just been started may be built once more by what serves it, which loads its pages anew as well. That
    // is nothing the app does: each page is opened until its files are the ones they were, and only then looked at.
    for (const route of routes) for (let n = 0, was = null; n < SETTLES && was !== (was = sides.map((s) => s.rebuilt).join()); n++) await each(vs, (v) => enter(v, route)).then(() => level(vs)).catch(or());
    const pages = new Map(), double = [];
    for (const route of routes) { if (!(await open(route)) && !(await open(route))) { shut.set(route, refusal); continue; }
      const [b, h] = here.seen, only = h ? newProblems(h.problems, b.problems) : null;
      // Two addresses that show the same, hold the same and run the same changed lines are one place to start from: an app
      // may answer every address with its start page. Whatever leads on from there leads on from the first.
      const page = text(here.seen.map((s) => [s.snap.lines, s.snap.controls, partsOf([s]), s.set, [...s.change.ran].sort()]));
      if (pages.has(page) && pages.get(page) !== here.state) { here.state.lost = true; double.push(route); } else pages.set(page, here.state);
      for (const x of only?.failed ?? []) lame.add(x);
    }
    // The version before the change, refused or without files where the new one has them: that is how it was set up here.
    if (lame.size) return { raw: [], always, kept: false, lame: [...lame], open: unopened(), states: states.size, actions, notes, ms: Date.now() - t0 };
    if (double.length) { log(`  ${double.join(' ')} shows the same page`); here = null; }
    for (const run of runs) await run();
    mark('gone');
    while (left() > 0 && await next());
    // (A line may have run only now, or with more values than when it was judged.)
    for (const run of late) await run();
    // was what the server was sent kept? A page opened now says it, if none was since
    if (server && !keeps) await open(routes[0]);
    await quietly();
  } finally { await giveBack(vs); for (const p of parked) await giveBack(p.vs); }
  return ending();

  /** The pages that did not open, each with what was said of it. */
  function unopened() { return [...shut].flatMap(([route, said]) => entries([route], `it did not open: ${said}`)); }
  /** What came of it, as far as it went. */
  function ending() {
  const undone = unopened();   // all that was not looked at, for the list of what is open (open.js)
  const kindsAt = new Map(), last = (raw.forEach((r) => { if (!kindsAt.has(kindOf(r))) kindsAt.set(kindOf(r), r.at); }), [...kindsAt.values()].at(-1));
  if (last && kindsAt.size > 1) marks.last = { actions: last.action, seconds: last.seconds };
  if (process.env.WRKR_DEBUG) log(`    ${Object.entries(spent).map(([k, l]) => `${k} ${l.length} x ${Math.round(l.reduce((x, y) => x + y, 0) / l.length)} ms`).join(', ')}`);
  const [mute, muteNow = []] = sides.map((s) => [...s.never]), some = (l) => `${l.slice(0, 3).join(', ')}${l.length > 3 ? ` and ${l.length - 3} more` : ''}`;
  for (const [l, who, more] of sides.length < 2 ? [[mute, '', { seen: true }]] : [[mute.filter((k) => muteNow.includes(k)), ', in either version', { seen: true }], [mute.filter((k) => !muteNow.includes(k)), ', in the old version', { between: true }], [muteNow.filter((k) => !mute.includes(k)), ', in the new version', { between: true }]]) if (l.length) undone.push(...entries(l, `no answer came in ${ANSWER_MS / 1000} seconds${who}, and from then on it was not waited for there`, more));
  if (sides.some((s) => s.unswept)) notes.push('This browser could not be told to let go of the pages it had open before. It needs more memory with each page that is loaded again or reached by a link, and opens each more slowly than the one before.');
  const dumb = [...new Set(sides.flatMap((s) => [...s.dumb ?? []].map((u) => (u && !u.startsWith('text ') ? `the worker ${new URL(u).pathname}` : 'a worker of the page'))))];
  if (dumb.length) undone.push(...entries(dumb, 'it did not answer in 3 seconds and was not waited for, so what it says later may not have been seen'));
  for (const k of Object.keys(PARTED)) for (const ran of [true, false]) undone.push(...entries([...restless].filter(([, w]) => w.get(k) === ran).map(([p]) => p), `not compared there but for errors: ${PARTED[k]}`, ran ? {} : { idle: true }));
  // What was there to be done, and only where the two were apart, or under something that nothing took away.
  const all = [...states.values()].flatMap((s) => s.list), done = new Set(all.filter((a) => did.has(a.id)).map((a) => `${a.kind} ${like(a.path)}`)), had = new Set(all.map((a) => `${a.kind} ${like(a.path)}`));
  const past = [...states.values()].filter((s) => s.lost === true).flatMap((s) => s.list).filter((a) => !did.has(a.id) && !done.has(`${a.kind} ${like(a.path)}`));
  undone.push(...undoneOf(past, 'not tried, because it was only there where the two versions could not be compared'));
  const below = worked ? [...states.values()].flatMap((s) => s.list.under?.below ?? []).filter(([k]) => !had.has(k)).map(([, a]) => a) : [];
  undone.push(...undoneOf(below, 'not tried, because something lay on it each time it was seen'));
  for (const [what, more] of broken) undone.push(...entries([what], 'the page went down or stopped answering after it, and what comes then was not looked at', more));
  // Nothing done, but for trying to take away what lies on it, is not nothing found: why could nobody do anything here?
  let idle = null;
  if (!worked && !lame.size) {
    const { many, by } = [...roots.values()].map((s) => s.list.under).find(Boolean) ?? {};
    const why = !roots.size ? 'no page opened' : many ? `${many} thing${many === 1 ? ' lies' : 's lie'} under ${by.join(', ')}, and nothing took that away` : 'there is nothing on it to press or to fill in';
    idle = { why, blocked: !roots.size || !!many };
    if (idle.blocked) undone.push(...entries(routes, `nothing could be done there, ${why}: only what is there when it opens was compared`)); else notes.push(`Nothing could be done on ${routes.join(', ')}: ${why}. Only what is there when it opens was compared.`);
  }
  // What was not tried though it was there, and why.
  const seen = [...states.values()], most = Math.max(0, ...seen.map((s) => s.list.more ?? 0)), away = seen.filter((s) => s.lost === 'way' && jobs(s).length);
  undone.push(...undoneOf([...likes.values()], 'not tried, because one like it was tried and did not come near the change', (l) => (l.length ? [`${l.length} thing${l.length === 1 ? '' : 's'} on the page`] : [])));
  if (most) undone.push(...entries([`up to ${most} more on one page`], `of things alike on one page this check looks at ${ALIKE}`));
  undone.push(...entries(away.map((s) => (s.acts.length ? `after ${actionsText(s.acts)}` : s.route)), 'it could not be reached a second time by the same steps, and what was left to do there was not done'));
  if (cut) undone.push(...entries(['what the walk had not come to'], `it was ended after ${actions} steps: ${cut}. That is a fault of this check, not of your change`));
  else if (left() <= 0) {
    // At its limit: what nobody has done at all, by name; and how much was only not done again elsewhere.
    const more = [...states.values()].filter((s) => !s.lost).flatMap(jobs), never = more.map((j) => j.a).filter((a) => !did.has(a.id));
    const ways = (l) => { const names = new Map(); for (const a of l) { const [n] = named([a]); names.set(n, (names.get(n) ?? new Set()).add(a.id)); } return [...names].map(([n, ids]) => (ids.size > 1 ? `${n} (${ids.size} ways)` : n)); }, end = `the check stopped after ${Math.round(budgetMs / 1000)} s, with ${actions} steps done; with more time (--max-minutes) it goes on`;
    if (more.length) undone.push(...(never.length ? undoneOf(never, `not tried: ${end}`, ways) : entries([`${more.length} thing${more.length === 1 ? '' : 's'}`], `tried on one page and not again after other steps: ${end}`)));
  }
  undone.push(...entries([...asks.values()].filter((x) => x.answers.size < 2).map(({ what, answers: [answer] }) => `${what} with ${answer}`), 'the app asked this in a window of the browser, and what another answer than the one given leads to was not checked'));
  undone.push(...entries(parts, 'held by the changed code and looked at only in part (what the pages show was compared whole)'));
  log(`  walked ${routes.join(' ')}: ${states.size} states, ${actions} actions, ${opens} times from the start, ${((Date.now() - t0) / 1000).toFixed(1)} s (${marks.all ? `every line and condition seen after ${marks.all.actions} actions, ${marks.all.seconds} s; ` : ''}${marks.gone ? `gone for them until ${marks.gone.actions} actions, ${marks.gone.seconds} s; ` : ''}${marks.found ? `a first difference after ${marks.found.actions} actions, ${marks.found.seconds} s; ` : ''}${marks.last ? `the last new kind of ${kindsAt.size} after ${marks.last.actions} actions, ${marks.last.seconds} s; ` : ''}asking again ${(elsewhere / 1000).toFixed(1)}, opening ${(time.open / 1000).toFixed(1)}, acting ${(time.act / 1000).toFixed(1)}${sides[0].spent ? ` (of all steps ${['rest', 'ran', 'see'].map((k) => `${{ rest: 'waiting for rest', ran: 'reading what ran', see: 'reading the page' }[k]} ${(sides[0].spent[k] / 1000).toFixed(1)}`).join(', ')})` : ''}, looking for what can be done ${(time.offers / 1000).toFixed(1)})${firstRan !== null ? `, the change ran after ${firstRan}` : always.size ? ', the change runs when the page opens' : ', the change did not run'}`);
  return { raw, always, known, record: { actions, opens, loads, seconds: Number(((Date.now() - t0) / 1000).toFixed(1)), opening: time.open, acting: time.act, looking: time.offers, change_ran_after: firstRan, marks, asking_again: elsewhere, windows_swapped: swaps, steps, stopped: cut ? 'cut' : left() > 0 ? null : 'clock', lines: aims.flat(), nothing_done: idle, parted: [...new Set([...restless.values()].flatMap((w) => [...w.keys()]))].map((k) => PARTED[k]), not_compared: [...restless].map(([p, w]) => `${p} (${[...w.keys()].join(', ')})`), trace, ran_after: Object.fromEntries([...after].map(([k, l]) => [k, [...l]])), ran_unseen: Object.fromEntries([...blind].map(([k, l]) => [k, [...l]])), states_compared: met.compared, states_not_compared: met.not, pages: [...pagesSeen], went_down: [...broken.keys()], unread: unreadOf(unread) }, open: undone, kept: keeps, lame: null, states: states.size, actions, notes, ms: Date.now() - t0 };
  }
}
