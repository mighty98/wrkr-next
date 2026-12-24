// States of an app on two versions, side by side: how one is reached, what it shows and holds, and how two are compared.
//
//   go(v, action), see(v)          one side: do the next thing, look
//   both(sides, route, acts)       a way from the start, done on both at once, step by step
//   settle(sides, raw)             differences seen on the way, each done again from the start by its shortest way; what
//                                  shows again is told once, however many states show it
//
// Which way to go is decided in reach.js. Every action is done for real, Delete too, and on both versions in the same
// order, so an app that keeps its data on its server has the same past on both. On copies the wrkr started itself
// nothing is anyone's; on an app at an address it was given, what would change data is held back and compared instead
// (outside.js).
import { createHash } from 'node:crypto';
import { pause } from '../../engine/state/stage.js';
import { LINES, SNAP } from './drive.js';

const LOAD_MS = 30_000;
const DEED_MS = 90_000;  // the longest one action or one page opened may take, all its waits together
const HAND_MS = 20;      // from one movement of a hand to the next, on the page's clock
const HOVER_MS = 800;    // how long something may take to appear under the pointer
const short = (s, n = 90) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

export const sigOf = (snap) => createHash('sha1').update(JSON.stringify([snap.path, snap.lines, snap.controls, ...(snap.asked?.length ? [snap.asked.map((x) => x.split(/[ ?]/).slice(0, 2).join(' '))] : []), ...(snap.gaveUp?.length ? [snap.gaveUp] : [])])).digest('hex').slice(0, 14);
const VERB = { type: 'type into', form: 'submit', keys: 'press', choose: 'choose in', hover: 'point at', dblclick: 'double-click', rightclick: 'right-click' };
const actionText = (a) => (a.kind === 'back' ? 'go back' : a.kind === 'reload' ? 'load the page again' : a.kind === 'wait' ? `wait ${a.text}` : a.kind === 'keys' ? `press ${a.text}${a.rounds > 1 ? `, ${a.rounds} times over` : ''}` : `${VERB[a.kind] ?? 'click'} "${short(a.text || a.path, 40)}"${a.about ? ` (${short(a.about, 40)})` : ''}${a.brief ? ' and at once' : ''}`);
export const actionsText = (acts) => (acts.length ? acts.map(actionText).join(', then ') : 'open the screen');

// In page: what the app keeps in the browser, and what the controls are set to. A setting is known by its name, and by
// what it is set to; rows of a list have settings of one kind, and count as "some are on, some are off". kinds: the same,
// with a value the code does not name as one of many.
const KEEPS = () => {
  const F = window.__flows, set = new Set(), kinds = new Set(), own = (t) => window.__wrkrHold?.own(t) ?? true, like = (e) => F.pathOf(e).replace(/:nth-of-type\(\d+\)/g, '');
  const put = (e, value) => { const name = e.name || like(e); set.add(`${name} = ${value}`); kinds.add(`${name} = ${own(value) ? value : 'one of many'}`); };
  for (const e of document.querySelectorAll('input:not([type=hidden]), select, textarea')) {
    if (e.type === 'radio') { if (e.checked) put(e, e.value === 'on' ? F.pathOf(e) : e.value); } else if (e.localName === 'select') put(e, [...e.selectedOptions].map((o) => o.value).join());
    else for (const s of [set, kinds]) s.add(`${e.name || like(e)} ${e.type === 'checkbox' ? (e.checked ? 'on' : 'off') : e.value ? 'filled' : 'empty'}`);
  }
  let stored = [];
  try { stored = [localStorage, sessionStorage].flatMap((s) => Object.entries(s).filter(([k]) => k !== 'wrkrSignedIn')); } catch { /* none here */ }
  return { set: [...set].sort(), kinds: [...kinds], stored: JSON.stringify(stored), hold: window.__wrkrHold?.look(stored) ?? { held: {}, given: [] } };
};

// In page: where a person aims at an element: the middle of the first of its boxes that is not covered, else of all of it.
// (After scrolling, two frames of the browser's own: until they are drawn, a click still lands where the page was.)
const AIM = async (path) => {
  const el = document.querySelector(path);
  if (!el) return null;
  const was = el.getBoundingClientRect();
  el.scrollIntoViewIfNeeded(true);
  const is = el.getBoundingClientRect(), frame = globalThis.__pwClock?.builtins.requestAnimationFrame ?? requestAnimationFrame;
  if (was.x !== is.x || was.y !== is.y) await new Promise((ok) => frame(() => frame(ok)));
  const at = window.__wrkrTouch.spot(el);
  return at?.by ? { covered: true } : at && Number.isFinite(at.x) ? at : null;
};
/** The pointer on an element, and a press of it. false when it is not there, or something else lies on it (touch.js). */
const covered = new WeakSet();   // pages where the last thing to be pressed lay under something else
async function point(page, path, press = null) {
  covered.delete(page);
  const at = await page.evaluate(AIM, path).catch(() => null);
  if (at?.covered) covered.add(page);
  if (!at || at.covered) return false;
  await page.mouse.move(at.x, at.y);
  if (press) await press(at.x, at.y);
  return true;
}

/** Do one action on a page. false when its target is not there. */
async function apply(v, a, passing) {
  const { page } = v;
  // A hand comes to a thing before it presses it: what the app begins by then (a page loaded ahead) is over, or not, by the
  // page's own time and not by how fast its server is.
  const press = async (path, how) => { if (!(await point(page, path))) return false; await v.pass(HAND_MS); return point(page, path, how); };
  const there = (path) => page.evaluate((p) => { const el = document.querySelector(p), at = el && window.__wrkrTouch.spot(el); return !!at && !at.by; }, path).catch(() => false), first = (path) => page.locator(path).first();
  switch (a.kind) {
    case 'click':
      // shown when the pointer is on its row: go there first, and leave alone what stays unseen
      if (a.shown === false) {
        if (!(await point(page, a.path))) return false;
        // (what a style does under the pointer is on the browser's own clock)
        let seen = false, gone = 0;
        for (; !seen && gone < HOVER_MS; gone += 20) { seen = await v.ev((p) => { const e = document.querySelector(p); return !!e && window.__flows.isVisible(e); }, a.path).catch(() => false); await v.pass(20); if (!seen) await pause(20); }
        if (gone < HOVER_MS) await v.pass(HOVER_MS - gone);   // the same time for all, whenever it was seen
        if (!seen) return false;
      }
      if (!(await press(a.path, (x, y) => page.mouse.click(x, y)))) return false;
      break;
    case 'dblclick': if (!(await press(a.path, (x, y) => page.mouse.dblclick(x, y)))) return false; break;
    case 'rightclick': if (!(await press(a.path, (x, y) => page.mouse.click(x, y, { button: 'right' })))) return false; break;
    case 'hover': if (!(await point(page, a.path))) return false; break;
    case 'type':
      if (!(await there(a.path))) return false;
      await first(a.path).fill(a.value, { timeout: 3000 }).catch(() => {});
      await v.pass(HAND_MS);
      await page.keyboard.press('Enter');
      break;
    case 'choose':
      if (!(await there(a.path))) return false;
      await first(a.path).selectOption(a.value, { timeout: 3000 }).catch(() => {});
      break;
    case 'form':
      if (!(await there(a.form.submit?.path ?? a.form.fields[0]?.path ?? a.form.path))) return false;
      await fillIn(page, a.form, a.values);
      for (const f of a.form.fields) if (a.dates?.[f.path]) await fillEmpty(page, f.path, a.dates[f.path]);
      await v.pass(HAND_MS);
      if (!a.form.submit) await page.keyboard.press('Enter');
      else if (!(await press(a.form.submit.path, (x, y) => page.mouse.click(x, y)))) return false;
      break;
    case 'keys': for (let n = 0; n < (a.rounds ?? 1); n++) for (const k of a.keys) { await page.keyboard.press(k); await v.pass(HAND_MS); } break;
    // what every page offers, because the browser does
    case 'back': if (!(await page.goBack({ waitUntil: 'commit', timeout: LOAD_MS }).then(() => true, () => false))) return false; break;
    case 'wait': await v.wait(a.ms); break;
    case 'reload': await page.reload({ waitUntil: 'load', timeout: LOAD_MS }); break;
    default: return false;
  }
  await v.settle({ brief: a.brief, passing });
  return true;
}

/** Fill in a form as a person does who types straight on: the page is waited for once, after the last field. */
async function fillIn(page, form, values) {
  const now = await page.evaluate((paths) => paths.map((p) => { const e = document.querySelector(p); return e && { value: e.value, checked: !!e.checked }; }), form.fields.map((f) => f.path));
  for (const [i, f] of form.fields.entries()) {
    const v = values[f.path], loc = page.locator(f.path).first(), box = f.type === 'checkbox' || f.type === 'radio';
    if (!now[i] || v === undefined || (box ? now[i].checked === v : now[i].value === String(v))) continue;   // gone, or as it should be
    if (box) await point(page, f.path, (x, y) => page.mouse.click(x, y));
    else if (f.tag === 'select') await loc.selectOption(v, { timeout: 2000 }).catch(() => {});
    else if (f.type === 'range' || f.type === 'color') await loc.fill(String(v), { timeout: 2000 }).catch(() => {});
    else {
      await page.evaluate((p) => { const e = document.querySelector(p); e?.focus(); e?.select?.(); }, f.path).catch(() => {});
      if (v === '') await page.keyboard.press('Delete'); else await page.keyboard.insertText(String(v));
      // a field that listens to single keys (a mask) needs them
      if ((await page.evaluate((p) => document.querySelector(p)?.value, f.path).catch(() => v)) !== String(v)) { await page.keyboard.press('Control+A'); await page.keyboard.type(String(v)); }
    }
  }
}

// A date the app has already set is left as it is.
const fillEmpty = (page, path, value) => page.locator(path).first().evaluate((e) => !e.value).then((empty) => (empty ? page.locator(path).first().fill(value, { timeout: 2000 }) : null)).catch(() => {});

const NOTHING = { ran: [], files: [], work: 0, used: false, near: false, ground: [] };
const join = (a, b) => ({ ran: [...new Set([...a.ran, ...b.ran])], files: [...new Set([...a.files, ...b.files])], work: Math.max(a.work, b.work), used: a.used || b.used, ground: [] });
/** What ran by the last action (did), and in the whole visit (change). */
async function counted(v) { v.did = v.take ? await v.take() : NOTHING; v.change = join(v.change, v.did); }

/** Open a page of the app on one side: a visit. */
export async function enter(v, route) {
  v.change = NOTHING; v.kept = null;
  await v.within(v.goto(route), `did not open: ${route}`, DEED_MS);
  await counted(v);
}

/** `what`, for as long as the page is alive: asked every second, it answers, or is given up (ev in stage.js). */
async function alive(v, what) {
  let over = false;
  const pulse = (async () => { while (!over) { await pause(1000); if (!over) await v.ev(() => 1).catch(() => {}); if (v.stuck) throw new Error('the page stopped answering'); } })();
  pulse.catch(() => {}); what.catch(() => {});
  try { return await Promise.race([what, pulse.then(() => what)]); } finally { over = true; }
}

/** Do the next thing there. false when it cannot be done. passing: nobody looks at what it shows, more is done at once. */
export async function go(v, a, { passing = false } = {}) {
  // what it tried to send to servers elsewhere counts as well
  const data = () => v.side.outside?.changes(v.context) ?? 0, n0 = v.writes, k0 = data();
  await v.begin(actionText(a));
  const done = await v.within(alive(v, apply(v, a, passing)), `did not get through: ${actionText(a)}`, DEED_MS);
  if (v.stuck) throw new Error('the page went down');   // on a page that is gone nothing is there to be clicked
  if (!done) return false;
  await counted(v);
  v.posted = v.writes > n0;
  v.sentElsewhere = data() > k0;
  return true;
}

/**
 * What it shows now and what it keeps: { ok, snap, problems, change, did, wrote, answered, set, hold }.
 * wrote: the last action stored something, in the browser or on a server.
 */
export async function see(v) {
  const look = async () => { const snap = await v.ev(SNAP, LINES), keeps = await v.ev(KEEPS); return { snap, keeps }; };
  // (a page that moves on by itself just then is looked at when it has)
  const { snap, keeps } = await look().catch(async (e) => { if (v.stuck) throw e; await v.settle(); await counted(v); return look(); });
  // what was there only for a moment, and what a dialog said, was read as well
  const soon = v.soon && { at: v.soon.at, ...Object.fromEntries(['lines', 'controls'].map((k) => { const last = new Set(snap[k]); return [k, [...new Set(v.soon[k].filter((l) => !last.has(l)))]]; })) };
  snap.lines.push(...v.w.said);
  if (v.side.outside) snap.asked = v.side.outside.tried(v.context);
  snap.gaveUp = v.w.gaveUp.map((x) => `${x.is.replace(v.side.origin, '')}, and ${x.how} before its answer`);
  const wrote = v.kept !== null && (v.posted || v.sentElsewhere || keeps.stored !== v.kept);
  v.kept = keeps.stored;
  return { ok: true, waits: v.waits, apart: v.apart, path: snap.path, snap, soon, problems: blankOwn({ thrown: [...v.w.thrown], console: [...v.w.console], failed: [...v.w.failed] }, v.side.origin), change: v.change, did: v.did, wrote, answered: v.w.said.length > 0, set: keeps.set, kinds: keeps.kinds, stored: keeps.stored, hold: keeps.hold };
}

/**
 * What each side shows. What was there only for a moment counts where all looked at the same moment: one that waited
 * longer, a change can make it so, has seen a clock on the page go on, and that is no difference.
 */
export async function look(vs, get = (v) => see(v)) {
  const all = await each(vs, get), there = all.filter(Boolean);
  if (there.every((s) => s.soon) && new Set(there.map((s) => s.soon.at)).size === 1) for (const s of there) for (const k of ['lines', 'controls']) s.snap[k].push(...s.soon[k]);
  return all;
}

/** Changed lines as places to look, one a file, its first: the files first whose own values the sides hold differently. */
function causesOf(ran, held = []) {
  const first = new Map();
  for (const l of ran) { const i = l.lastIndexOf(':'), file = l.slice(0, i), line = Number(l.slice(i + 1)); if (!(first.get(file) <= line)) first.set(file, line); }
  const own = (file) => held.some((k) => k.startsWith(`${file} `));
  return [...first].map(([file, line]) => ({ file, line })).sort((a, b) => own(b.file) - own(a.file));
}

/** The names under which two sides hold something different. What the browser has stored is there or not on either. */
export const differentlyHeld = (b, h) => [...new Set([...Object.keys(b.hold.held), ...Object.keys(h.hold.held)])].filter((k) => { const x = b.hold.held[k], y = h.hold.held[k]; return x && y ? x.exact !== y.exact : k.startsWith('stored '); });

/** The same on every side at once; what each gives. When one fails the others are waited for: nobody goes on with a window something is still going on in. */
export const each = async (list, fn) => {
  const all = await Promise.allSettled(list.map(async (x, i) => fn(x, i))), bad = all.find((r) => r.status === 'rejected');
  if (bad) throw bad.reason;
  return all.map((r) => r.value);
};

/** What each side does, not only looks at: one after the other where they change the same data (`turns`, drive.js); `flip`: the last one first. */
export async function inTurn(vs, fn, flip = false) {
  if (!vs[0]?.side.turns) return each(vs, fn);
  const out = [], order = [...vs.entries()]; let bad = null;
  for (const [i, v] of flip ? order.reverse() : order) try { out[i] = await fn(v, i); } catch (e) { bad ??= e; }
  if (bad) throw bad;
  return out;
}

/**
 * After a step both sides stand at the same moment and have rolled the same dice, or they are not held against each other
 * from here on (`apart` of a window: 'clock', 'dice', 'waiting', or 'endless' when one never came to rest): then what one shows and the other does not may be the
 * time's doing, or chance. Where a step took one of them longer, a change can do that, the other one goes on to its moment.
 */
export async function level(vs) {
  for (const v of vs) v.tell();
  if (vs.length < 2 || vs.some((v) => v.apart)) return;
  const apart = (why) => { for (const v of vs) v.apart = why; };
  if (vs.some((v) => v.endless)) return apart('endless');
  let now = await each(vs, (v) => v.now());
  for (let n = 0; n < LEVELS && new Set(now).size > 1 && !now.includes(null); n++) { const to = Math.max(...now); await each(vs, (v, i) => (now[i] < to ? v.to(to) : null)); now = await each(vs, (v) => v.now()); }
  for (const [i, v] of vs.entries()) v.at = now[i];
  if (vs.some((v) => v.endless)) return apart('endless');
  if (new Set(now).size > 1) return apart('clock');
  if (new Set(vs.map((v) => v.waits)).size > 1) return apart('waiting');
  const draws = await each(vs, (v) => v.draws());
  for (const [i, v] of vs.entries()) v.rolled = draws[i];
  if (new Set(draws.map((d) => JSON.stringify(d))).size > 1) apart('dice');
}
const LEVELS = 5;   // so often one side goes on to the other's moment and begins something there that takes it past it

/** Do something on every side, and bring them to the same moment. */
export async function deed(vs, fn, flip = false) { const r = await inTurn(vs, fn, flip); await level(vs); return r; }

/** Several at once, in order: fn over items, `wide` at a time. */
export async function pool(items, wide, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(wide, items.length) }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); } }));
  return out;
}

/**
 * A way from the start, on both sides at once: { ends: [what each shows, or null], before: [the same one step earlier],
 * failed: [the step a side could not do, or null], parted: the lines of the change that ran on the last side when the two
 * came to show or hold something different, as [{ file, line }] }; it takes a look after every step, so not without `cause`.
 * wavers: what of requests is never the same twice (without). flip: the last side does each thing first (inTurn).
 */
export async function both(sides, route, acts, { cause = true, fresh = false, wavers = new Set(), flip = false } = {}) {
  const vs = await each(sides, (s) => s.window({ fresh })), failed = vs.map(() => null), errors = vs.map(() => null);
  let ends = vs.map(() => null), before = ends, parted = null;
  const called = [], agreed = new Set();
  // The step at which the sides part, on the screen or in what they hold, names the cause: of the changed lines that ran
  // in it, those that ran in no step where the two still agreed, if there are such.
  const watch = async () => {
    if (!cause || parted || failed.some((x) => x !== null) || vs.length < 2) return null;
    const now = await look(vs, (v, i) => one(v, i, see)), [b, h] = now, ran = vs[1].did.ran;
    if (!b || !h) return now;
    const held = differentlyHeld(b, h);
    if (without(compare(b, h), wavers) || held.length) { const own = ran.filter((l) => !agreed.has(l)), at = causesOf(own.length ? own : ran.length ? ran : h.change.ran, held); if (at.length) parted = at; } else for (const l of ran) agreed.add(l);
    return now;
  };
  const one = async (v, i, fn, n = 0) => { if (failed[i] !== null) return null; try { return await fn(v); } catch (e) { failed[i] ??= n; errors[i] = String(e.message ?? e).split('\n')[0]; return null; } };
  try {
    await each(vs, (v, i) => one(v, i, () => enter(v, route)));
    const even = () => (failed.every((x) => x === null) ? level(vs) : null);
    await even();
    let now = await watch();
    for (const [n, a] of acts.entries()) {
      // what the thing is called now: on a shorter way it can say something else
      if (a.path && a.text) called[n] = await vs[0].page.evaluate((p) => { const e = document.querySelector(p); return (e?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 120); }, a.form?.submit?.path ?? a.path).catch(() => '') || a.text;
      if (n === acts.length - 1) before = now ?? await look(vs, (v, i) => one(v, i, see));
      await inTurn(vs, (v, i) => one(v, i, async () => { if (!(await go(v, a, { passing: !cause && n < acts.length - 2 }))) { failed[i] = n; if (covered.has(v.page)) errors[i] = 'something else lies on it'; } }, n), flip);
      await even();
      now = await watch();
    }
    ends = now ?? await look(vs, (v, i) => one(v, i, see));
    return { ends, before, failed, errors, parted: parted ?? causesOf(vs.at(-1).change?.ran ?? []), acts: acts.map((a, n) => (called[n] ? { ...a, text: called[n] } : a)) };
  } finally { await each(vs, (v, i) => sides[i].back(v)); }
}

// ---- what one version shows twice in the same way ----
const VARIES = '(varies)';
/** Of some lines, what is so in another visit of the same version: a line that is not there is no line to compare, and in one that is there with another word in it, that word says nothing. */
function lasting(lines = [], again = []) {
  const other = minus(again, lines), mine = count(minus(lines, again));
  return lines.flatMap((l) => {
    if (!mine.get(l)) return [l];
    mine.set(l, mine.get(l) - 1);
    const words = l.split(' ');
    let best = null;
    for (const o of other) { const w = o.split(' '), same = w.length === words.length ? w.filter((x, i) => x === words[i]).length : 0; if (same && same > (best?.same ?? 0)) best = { o, w, same }; }
    if (!best) return [];
    other.splice(other.indexOf(best.o), 1);
    return [words.map((x, i) => (x === best.w[i] ? x : VARIES)).join(' ')];
  });
}
/** Two visits of one version, the same steps: what can be held against the other version. trouble: all that went wrong in either, or only what did in both. */
export function steady(x, y, trouble) {
  if (!x || !y) return null;
  const snap = { ...x.snap, path: x.snap.path === y.snap.path ? x.snap.path : null, lines: lasting(x.snap.lines, y.snap.lines), controls: lasting(x.snap.controls, y.snap.controls), ...(x.snap.asked ? { asked: lasting(x.snap.asked, y.snap.asked) } : {}), gaveUp: lasting(x.snap.gaveUp, y.snap.gaveUp) };
  const merge = trouble === 'either' ? (a, b) => [...a, ...minus(b, a)] : (a, b) => minus(a, minus(a, b));
  return { ...x, waits: x.waits === y.waits ? x.waits : `${x.waits}, then ${y.waits}`, snap, problems: Object.fromEntries(Object.keys(x.problems).map((k) => [k, merge(x.problems[k], y.problems[k])])) };
}
/** Lines of two versions that are the same but for what varies in one of them anyway. */
const alike = (a, b) => { const x = a.split(' '), y = b.split(' '); return x.length === y.length && x.every((w, i) => w === y[i] || w === VARIES || y[i] === VARIES); };
function apart(a, b) {
  const x = minus(a, b), y = minus(b, a);
  if (![...x, ...y].some((l) => l.includes(VARIES))) return [x, y];
  return [x.filter((l) => { const i = y.findIndex((o) => alike(l, o)); if (i < 0) return true; y.splice(i, 1); return false; }), y];
}

const count = (arr) => { const m = new Map(); for (const x of arr) m.set(x, (m.get(x) ?? 0) + 1); return m; };
function minus(a, b) { const mb = count(b); const out = []; for (const x of a) { const n = mb.get(x) ?? 0; if (n > 0) mb.set(x, n - 1); else out.push(x); } return out; }

/** What differs between two renders of one state: { lines, controls, path } or null when none. */
export function diffSnaps(base, head) {
  const [onlyBase, onlyHead] = apart(base.lines, head.lines), [ctrlBase, ctrlHead] = apart(base.controls, head.controls);
  const path = base.path && head.path && base.path !== head.path ? { base: base.path, head: head.path } : null;
  const [askedBase, askedHead] = apart(base.asked ?? [], head.asked ?? []), gaveUp = minus(head.gaveUp ?? [], base.gaveUp ?? []);
  if (!onlyBase.length && !onlyHead.length && !ctrlBase.length && !ctrlHead.length && !path && !askedBase.length && !askedHead.length && !gaveUp.length) return null;
  return { onlyBase: onlyBase.slice(0, 12), onlyHead: onlyHead.slice(0, 12), controlsBase: ctrlBase.slice(0, 10), controlsHead: ctrlHead.slice(0, 10), path, ...(askedBase.length || askedHead.length ? { asked: { base: askedBase.slice(0, 4), head: askedHead.slice(0, 4) } } : {}), ...(gaveUp.length ? { gaveUp } : {}) };
}

export { blankOwn, sameAddress, newProblems } from './own-address.js';
import { blankOwn, newProblems } from './own-address.js';
/** New problems, but not those that follow from a request only the head makes and the wrkr did not let through. */
const troubles = (b, h, bs, hs) => { const p = newProblems(b, h); return minus(hs?.asked ?? [], bs?.asked ?? []).length ? { ...p, thrown: [], console: [] } : p; };
const hasNew = (p) => !!(p.thrown.length || p.failed.length || p.console.length);

/**
 * A difference (compare) without what never is the same twice in one version anyway: `wavers`, the parts of requests of
 * which that is known. null when nothing is left.
 */
export function without(c, wavers) {
  if (!c?.d?.asked || !requests(c.d.asked).every((x) => wavers.has(x))) return c;
  const { asked, ...d } = c.d;
  return d.onlyBase.length || d.onlyHead.length || d.controlsBase.length || d.controlsHead.length || d.path || d.gaveUp ? { ...c, d } : hasNew(c.h) ? { kind: 'errors', d: null, h: c.h } : null;
}

/**
 * A difference without what shows only because the other version had been there before, on data both change: `second`, how
 * the old version differs from itself when it comes second; `ever`, what each of the two showed there in all of its
 * runs: a list both add to has another third row each time. Then only what one version shows every time and the other
 * never is a difference.
 * null when nothing is left.
 */
export function besides(c, second, ever = null) {
  if (!c || (!second && !ever)) return c;
  const less = (a = [], b = []) => { const know = b.map((l) => l.replace(/\d+/g, '#')); return a.filter((l) => { const i = know.indexOf(l.replace(/\d+/g, '#')); if (i < 0) return true; know.splice(i, 1); return false; }); };
  const h = Object.fromEntries(Object.entries(c.h ?? {}).map(([k, l]) => [k, less(l, second?.h?.[k])])), s = second?.d;
  const d = c.d && { ...c.d, onlyBase: less(c.d.onlyBase, s?.onlyBase), onlyHead: less(c.d.onlyHead, s?.onlyHead), controlsBase: less(c.d.controlsBase, s?.controlsBase), controlsHead: less(c.d.controlsHead, s?.controlsHead) };
  if (d && ever) for (const [k, i, of] of [['onlyBase', 1, 'lines'], ['onlyHead', 0, 'lines'], ['controlsBase', 1, 'controls'], ['controlsHead', 0, 'controls']]) { const shown = (n) => ever[n].map((x) => new Set(x?.snap[of] ?? [])), its = shown(1 - i), others = shown(i); d[k] = d[k].filter((l) => its.every((x) => x.has(l)) && !others.some((x) => x.has(l))); }
  return d && (d.onlyBase.length || d.onlyHead.length || d.controlsBase.length || d.controlsHead.length || d.path || d.asked || d.gaveUp) ? { ...c, d, h } : hasNew(h) ? { kind: 'errors', d: null, h } : null;
}

/** What a state has to show to be as the old version was, in what differed: each line and control with how often, and the address; null when only a request differed. */
export function asBefore(base, d) {
  const times = (all, of) => [...new Set(of)].map((x) => [x, all.filter((y) => y === x).length]);
  const must = { lines: times(base.lines, [...d.onlyBase, ...d.onlyHead]), controls: times(base.controls, [...d.controlsBase, ...d.controlsHead]), ...(d.path ? { path: d.path.base } : {}) };
  return must.lines.length || must.controls.length || must.path ? { do: 'expect_as_before', ...must } : null;
}
/** The words of a step like that which do not hold in this state, or null. */
export function notAsBefore(snap, { lines = [], controls = [], path = null }) {
  for (const [list, all, what] of [[lines, snap.lines, ''], [controls, snap.controls, 'control ']]) for (const [x, n] of list) { const now = all.filter((y) => y === x).length; if (now !== n) return `${what}"${short(x, 80)}" is there ${now} time${now === 1 ? '' : 's'}, not ${n}`; }
  return path && snap.path !== path ? `it ends at ${snap.path}, not at ${path}` : null;
}

export const describeDiff = (d) => [
  d.path ? `ends at ${d.path.head} (base: ${d.path.base})` : null,
  d.onlyBase.length ? `the base showed: ${d.onlyBase.map((l) => `"${short(l, 70)}"`).join(', ')}` : null,
  d.onlyHead.length ? `the head shows: ${d.onlyHead.map((l) => `"${short(l, 70)}"`).join(', ')}` : null,
  d.asked ? `it tries to send ${d.asked.head.map((x) => short(x, 200)).join(', ') || 'nothing'} (base: ${d.asked.base.map((x) => short(x, 200)).join(', ') || 'nothing'})` : null,
  d.gaveUp ? `it sent ${d.gaveUp.map((x) => short(x, 200)).join('; ')} (the base gave none up)` : null,
  d.controlsBase.length || d.controlsHead.length ? `controls: base ${d.controlsBase.join(' | ') || 'none different'}; head ${d.controlsHead.join(' | ') || 'none different'}` : null,
].filter(Boolean).join('; ');

const norm = (arr = []) => arr.map((l) => l.replace(/\d+/g, '#')).sort();
/**
 * What differs between the requests of two versions, without what was typed: that one is missing, or in a request to the
 * same address the names of the fields that say something else.
 */
export function requests(asked) {
  if (!asked) return [];
  const parts = (line) => { const [method, to, ...rest] = line.split(' '), [path, query = ''] = to.split('?'); let body = rest.join(' '); try { body = JSON.parse(body); } catch { /* one value */ } return { at: `${method} ${path.replace(/\d+/g, '#')}`, said: { ...Object.fromEntries(new URLSearchParams(query)), ...(body && typeof body === 'object' ? body : { '': body }) } }; };
  const head = asked.head.map(parts), out = [];
  for (const b of asked.base.map(parts)) {
    const i = head.findIndex((h) => h.at === b.at);
    if (i < 0) { out.push(`not sent ${b.at}`); continue; }
    const [h] = head.splice(i, 1);
    for (const k of new Set([...Object.keys(b.said), ...Object.keys(h.said)])) if (JSON.stringify(b.said[k]) !== JSON.stringify(h.said[k])) out.push(`${b.at} ${k}`);
  }
  return [...out, ...head.map((h) => `now sent ${h.at}`)].sort();
}
/** A kind of difference: the same words and controls, whatever the numbers in them. */
export const kindOf = ({ kind, d, h, act }) => JSON.stringify([kind, norm(d?.onlyBase), norm(d?.onlyHead), requests(d?.asked), d?.gaveUp ?? [], d?.controlsBase.length ?? 0, d?.controlsHead.length ?? 0, kind === 'gone' ? act?.path : '', kind === 'errors' ? norm([...h.thrown, ...h.failed, ...h.console]) : '']);

/** Can the two be held against each other? Only at the same moment, with the same dice, and when they wait for the same (level). */
export const together = (b, h) => !b.apart && !h.apart && (b.waits ?? '') === (h.waits ?? '');
/** What is different between two sides that did the same: { kind: 'state' | 'errors', d, h } or null, also when they cannot be compared. */
export function compare(b, h) {
  if (!together(b, h)) return null;
  const d = diffSnaps(b.snap, h.snap), fresh = troubles(b.problems, h.problems, b.snap, h.snap);
  return d ? { kind: 'state', d, h: fresh } : hasNew(fresh) ? { kind: 'errors', d: null, h: fresh } : null;
}

/**
 * The differences seen on the way, told. raw: [{ route, acts, long?, kind, d, h, act, change }] (reach.js); `long` is the way
 * it was really seen on, when `acts` is a shorter one. The same change shows in many states ("1 items left", "2 item
 * left"): one kind is one difference, told by the shortest way.
 * A difference counts only when it shows again in windows nobody has used, and is no difference of one version with
 * itself: the same steps are done twice on both, and only what each version shows both times is compared.
 * One break also shows in many kinds (each Delete button, each list after it): differences that come
 * through the same changed lines, beyond those that run whenever the screen opens, are one; and where the change runs on
 * every state, one that shows nothing the ones before did not show is the same one.
 * kept: the app's server keeps what it is sent: the apps are started anew before each time. Where a server was only
 * written to, that is tried when a way shows nothing.
 * Returns [{ id, name, route, actions, states, kind, diff?, base, head }], with `unsure`: how many did not show again, and
 * `untried`: how many there was no time left for.
 */
export async function settle({ sides, raw, always = new Set(), wavers = new Set(), kept = false, where = '', budgetMs = 60_000, wide = 2, log = () => {} }) {
  const t0 = Date.now(), groups = new Map(), byWay = new Map(), out = [], left = () => budgetMs - (Date.now() - t0);
  for (const r of raw) { const k = kindOf(r); (groups.get(k) ?? groups.set(k, []).get(k)).push(r); }
  const shortest = (a, b) => a.acts.length - b.acts.length, early = (members) => members.find((m) => m.sure)?.sure ?? null;
  const through = (r) => (r.change?.ran ?? []).filter((l) => !always.has(l)).sort().join();
  const shows = ({ d, kind }) => (kind === 'state' ? [...[d.onlyBase, d.onlyHead, d.controlsBase, d.controlsHead].flatMap(norm), ...requests(d.asked), ...(d.gaveUp ?? [])] : [kind]);
  // (On data both change, what a version made itself is its own; everything else the other one has been at as well.)
  const own = (r) => (sides[0].turns && !r.acts.some((a) => a.made) ? 1 : 0);
  for (const members of groups.values()) { members.sort((a, b) => own(a) - own(b) || shortest(a, b)); const k = through(members[0]); (byWay.get(k) ?? byWay.set(k, []).get(k)).push(members); }

  // An app that keeps its data on its server shows it only on a server as it was at first.
  const renew = () => Promise.all(sides.map((s) => s.again())), turns = sides[0].turns, renewable = sides.every((s) => s.ours && s.app) && !turns;
  let anew = kept && renewable, noise = 0;
  const again = async (m, acts, how) => {
    const c = await shown(m, acts, how);
    if (c || anew || !renewable || !m.sent) return c;
    anew = true;
    const then = await shown(m, acts, how);
    anew = !!then;
    return then;
  };
  /** Does it show by this way? { kind, d, h, dead, ... } as it shows now. once: the steps are done one time, for finding a shorter way. */
  const shown = async (m, acts, { once = false } = {}) => {
    const one = async (flip = false) => { if (anew) await renew(); return both(sides, m.route, acts, { cause: !once, fresh: !once, wavers, flip }); };
    // (Twice on a server that keeps what the first time left there is not the same twice.)
    const first = one(), rs = once || (kept && !anew && !turns) ? [await first] : anew || turns ? [await first, await one(turns)]   // (on data both change the other one goes first now: what comes of the order changes sides)
      : await Promise.all([first, one()]);
    // (On data both change: how the old version looks to itself when it is the second one there.)
    const twins = turns && sides.length > 1 ? [await both([sides[0], sides[0]], m.route, acts, { cause: false, wavers }), await both([sides[1], sides[1]], m.route, acts, { cause: false, wavers })] : null;
    const second = twins?.[0].ends[0] && twins[0].ends[1] ? compare(...twins[0].ends) : null;
    if (twins && twins[0].failed[0] === null && twins[0].failed[1] !== null) return null;
    const [r, r2 = r] = rs, last = acts.at(-1), side = (list, i, trouble) => steady(r[list][i], r2[list][i], trouble);
    if (sides.length === 1) { const b = side('ends', 0, 'both'); return b && hasNew(b.problems) ? { kind: 'errors', d: null, h: b.problems, acts: r.acts, parted: r.parted, by: '' } : null; }
    if (r.failed[0] !== null || r2.failed[0] !== null) return null;
    if (r.failed[1] !== null || r2.failed[1] !== null) return r.failed[1] === r2.failed[1] && (r.failed[1] === acts.length - 1 || m.kind === 'gone') ? { kind: 'gone', d: null, step: acts[r.failed[1]] ?? last, at: r.failed[1], error: r.errors[1], acts: r.acts, parted: r.parted, by: '' } : null;
    const b = side('ends', 0, 'either'), h = side('ends', 1, 'both'), c = b && h && besides(without(compare(b, h), wavers), second, twins && [0, 1].map((i) => [r.ends[i], r2.ends[i], ...twins[i].ends]));
    if (!c) { if (compare(r.ends[0], r.ends[1]) || compare(r2.ends[0], r2.ends[1])) noise++; return null; }
    // It did something on the base and does nothing now: that is broken, whatever the change meant to do.
    const b0 = side('before', 0, 'either'), h0 = side('before', 1, 'both'), dead = !!last && !!b0 && !!h0 && !!diffSnaps(b0.snap, b.snap) && !diffSnaps(h0.snap, h.snap);
    return { ...c, dead, must: c.d ? asBefore(b.snap, c.d) : null, acts: r.acts, parted: r.parted, by: through({ change: { ran: [...new Set([...b.change.ran, ...h.change.ran])] } }), answered: b.answered || h.answered };
  };
  const like = (m, c) => !!c && c.kind === m.kind && (m.kind !== 'state' || kindOf(c) === kindOf(m));
  /** The same with less: the fewest steps of a way that still show it. The last one is what shows it. */
  const less = async (m, acts, c) => {
    const whole = acts;
    for (let n = acts.length >> 1; n >= 1; n >>= 1) for (let i = acts.length - 1 - n; i > -n && left() > 0; i -= n) {
      const some = [...acts.slice(0, Math.max(0, i)), ...acts.slice(Math.max(0, i) + n)], got = some.length && some.length < acts.length ? await again(m, some, { once: true }) : null;
      if (got && got.kind === c.kind && got.by === c.by) { acts = some; c = got; }   // through the same changed lines: the same break
    }
    return [acts, (acts !== whole && await again(m, acts)) || c];
  };
  const tell = async (members) => {
    for (const m of members.slice(0, 2)) {
      let acts = m.acts, c = await again(m, acts);
      if (process.env.WRKR_DEBUG && !like(m, c)) log(`      by the short way ${c ? `another: ${c.d ? describeDiff(c.d).slice(0, 200) : c.kind}` : 'nothing'} (${actionsText(acts).slice(0, 200)}); it was ${m.d ? describeDiff(m.d).slice(0, 200) : m.kind}`);
      if (!c && m.long && m.long.length > acts.length) { acts = m.long; c = await again(m, acts); }
      if (!c) continue;
      [acts, c] = await less(m, acts, c);
      acts = c.acts;
      const name = `${actionsText(acts)} on ${m.route}${where}`;
      const e = { id: sigOf({ path: m.route, lines: [name, ...(c.d?.onlyHead ?? [])], controls: c.d?.controlsHead ?? [] }), name, route: m.route, actions: acts, answered: !!c.answered, core: isCore(acts), states: members.length, seen: firstSeen(members), cause: c.parted, kind: c.kind, diff: c.d ?? null, must: c.must ?? null };
      if (c.kind === 'gone') Object.assign(e, { base: 'worked', head: `could not do "${short(c.step?.text || c.step?.path, 50)}" (step ${(c.at ?? 0) + 1}): ${c.error ?? 'the control is not there'}` });
      else if (c.kind === 'errors') Object.assign(e, { base: 'showed no errors', head: `threw or failed: ${[...c.h.thrown, ...c.h.failed, ...c.h.console].slice(0, 3).join('; ')}` });
      else if (c.dead) Object.assign(e, { dead: true, base: `showed ${short(c.d.onlyBase.join(' / ') || 'a change', 160)}`, head: `nothing happens when you ${actionText(acts.at(-1))}: ${describeDiff(c.d)}` });
      else Object.assign(e, { base: c.d.gaveUp && !c.d.onlyBase.length ? 'gave no request up' : c.d.asked && !c.d.onlyBase.length ? `tried to send ${short(c.d.asked.base.join(', ') || 'nothing', 200)}` : `showed ${short(c.d.onlyBase.join(' / ') || 'the same words', 160)}`, head: describeDiff(c.d) });
      return e;
    }
    return null;
  };
  let unsure = 0, untried = 0;
  await pool([...byWay], kept || turns ? 1 : wide, async ([k, list]) => {
    const seen = new Set();
    let told = null;
    // (What was confirmed during the walk has been shown: it stays, and what is the same comes under it.)
    for (const members of list.sort((a, b) => !!early(b) - !!early(a) || shortest(a[0], b[0]))) {
      const words = shows(members[0]);
      if (told && !early(members) && (k || words.every((w) => seen.has(w)))) { told.states += members.length; continue; }
      if (!early(members) && left() <= 0) { if (!told) untried++; continue; }
      const e = early(members) ? Object.assign(early(members), { states: members.length, seen: firstSeen(members) }) : await tell(members);
      if (e) { out.push(e); told = e; for (const w of words) seen.add(w); } else if (!told) unsure++;
    }
  });
  if (groups.size) log(`  told ${out.length} of ${groups.size} kinds of difference, ${noise} time${noise === 1 ? '' : 's'} a version differed from itself (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
  return Object.assign(out.sort((x, y) => x.actions.length - y.actions.length), { unsure, untried });
}

/**
 * What kind of difference it is, without its words: which side shows text or a control the other does not, whether the
 * address differs, what of a request, what went wrong. The words of a page are often data: one broken line shows on each of them.
 */
export const shapeOf = ({ kind, dead = false, diff: d = null, head = '' }) => {
  const sides = (b, h) => (b?.length ? (h?.length ? 'other' : 'missing') : h?.length ? 'new' : '');
  return JSON.stringify([kind, dead, sides(d?.onlyBase, d?.onlyHead), sides(d?.controlsBase, d?.controlsHead), !!d?.path, requests(d?.asked), d?.gaveUp ?? [], kind === 'errors' ? head.replace(/\d+/g, '#') : '']);
};
/**
 * One cause is told once: of the differences (settle) that lead to the same changed line and are of the same kind, the one
 * with the fewest steps stands for all (one that has been shown already, `early`, before it); the others are its `also`. Where the line is not known each stays by itself, and
 * two kinds of difference from one line are two.
 */
export function gather(list) {
  const by = new Map(), out = [];
  for (const d of [...list].sort((a, b) => !!b.early - !!a.early || a.steps.length - b.steps.length)) {
    const at = d.cause?.[0], k = at && `${at.file}:${at.line} ${d.shape}`, first = k && by.get(k);
    if (first) { first.also.push(d); continue; }
    const one = { ...d, also: [] };
    if (k) by.set(k, one);
    out.push(one);
  }
  return out;
}

/** When a difference was first seen in the walk (report in reach.js). */
const firstSeen = (members) => members.map((m) => m.at).filter(Boolean).sort((a, b) => a.action - b.action || a.seconds - b.seconds)[0] ?? null;

/** An action is core when it changes what the app keeps: on the base it was seen to send or store something. */
export const isCore = (acts) => acts.some((a) => a.wrote);

/** How serious a difference is, once judged: 'high' (broken, or changed on a core action and not called intended), 'medium', or null (intended). */
export function severityOf(verdict, d) {
  if (verdict === 'intended') return null;
  if (verdict === 'broken') return 'high';
  return d?.core && (d.kind === 'state' || d.kind === 'gone') ? 'high' : 'medium';
}

/** Steps for a repro test: the actions as runSteps steps. */
export function actionSteps(route, acts, { answered = false, must = null } = {}) {
  const steps = [...(answered ? [{ do: 'say_yes' }] : []), { do: 'goto', path: route }];   // to what a dialog asks
  for (const a of acts) {
    if (a.kind === 'type') { steps.push({ do: 'fill', css: a.path, label: a.text || a.path, value: a.value }); steps.push({ do: 'press', key: 'Enter' }); }
    else if (a.kind === 'form') {
      for (const f of a.form.fields) { const v = a.values[f.path]; if (typeof v === 'boolean') steps.push({ do: v ? 'check' : 'click', css: f.path, label: f.label || f.name || f.path }); else if (v !== undefined) steps.push({ do: f.type === 'select' ? 'select' : 'fill', css: f.path, label: f.label || f.placeholder || f.name || f.path, value: String(v) }); }
      steps.push(a.form.submit ? { do: 'click', css: a.form.submit.path, text: a.form.submit.text } : { do: 'press', key: 'Enter' });
    } else if (a.kind === 'back' || a.kind === 'reload') steps.push({ do: a.kind });
    else if (a.kind === 'wait') steps.push({ do: 'wait', ms: a.ms });
    else if (a.kind === 'keys') for (let n = 0; n < (a.rounds ?? 1); n++) for (const key of a.keys) steps.push({ do: 'press', key });
    else if (a.kind === 'choose') steps.push({ do: 'select', css: a.path, label: a.text || a.path, value: a.value });
    else steps.push({ do: ['hover', 'dblclick', 'rightclick'].includes(a.kind) ? a.kind : 'click', css: a.path, text: a.text || undefined });
    if (a.brief) steps.at(-1).brief = true;
  }
  steps.push({ do: 'expect_no_errors' });
  if (must) steps.push(must);
  return steps;
}
