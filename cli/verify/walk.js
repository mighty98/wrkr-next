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
import { ANSWER_MS, SNAP, UNDER } from './drive.js';
import { sign } from './watch.js';

const LOAD_MS = 30_000;
const DEED_MS = 90_000;  // the longest one action or one page opened may take, all its waits together
const HAND_MS = 20;      // from one movement of a hand to the next, on the page's clock
const HOVER_MS = 800;    // how long something may take to appear under the pointer
const short = (s, n = 90) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

/** So many ms in words. */
export const span = (ms) => { const [n, unit] = [[86_400_000, 'day'], [3_600_000, 'hour'], [60_000, 'minute'], [1000, 'second']].map(([size, u]) => [ms / size, u]).find(([x]) => x >= 1) ?? [ms, 'ms'], x = Number(n.toFixed(1)); return `${x} ${unit}${unit === 'ms' || x === 1 ? '' : 's'}`; };

export const sigOf = (snap) => createHash('sha1').update(JSON.stringify([snap.path, snap.lines, snap.controls, ...(snap.asked?.length ? [snap.asked.map((x) => x.split(/[ ?]/).slice(0, 2).join(' '))] : []), ...(snap.gaveUp?.length ? [snap.gaveUp] : [])])).digest('hex').slice(0, 14);
const VERB = { type: 'type into', fill: 'type into', form: 'submit', keys: 'press', choose: 'choose in', hover: 'point at', dblclick: 'double-click', rightclick: 'right-click' };
const actionText = (a) => (a.kind === 'back' ? 'go back' : a.kind === 'reload' ? 'load the page again' : a.kind === 'wait' ? `wait ${a.text}` : a.kind === 'keys' ? `press ${a.text}${a.rounds > 1 ? `, ${a.rounds} times over` : ''}` : `${VERB[a.kind] ?? 'click'} "${short(a.text || a.path, 40)}"${a.about ? ` (${short(a.about, 40)})` : ''}${a.brief ? ' and at once' : ''}`);
export const actionsText = (acts) => (acts.length ? acts.map(actionText).join(', then ') : 'open the screen');

// In page: what the app keeps in the browser, and what the controls are set to. A setting is known by its name, and by
// what it is set to; rows of a list have settings of one kind, and count as "some are on, some are off". kinds: the same,
// with a value the code does not name as one of many.
const KEEPS = () => {
  const F = window.__flows, set = new Set(), kinds = new Set(), own = (t) => window.__wrkrHold?.own(t) ?? true, like = (e) => F.pathOf(e).replace(/:nth-of-type\(\d+\)/g, '');
  const put = (e, value) => { const name = e.name || like(e); set.add(`${name} = ${value}`); kinds.add(`${name} = ${own(value) ? value : 'one of many'}`); };
  for (const e of window.__wrkrParts.all('input:not([type=hidden]), select, textarea')) {
    if (e.type === 'radio') { if (e.checked) put(e, e.value === 'on' ? F.pathOf(e) : e.value); } else if (e.localName === 'select') put(e, [...e.selectedOptions].map((o) => o.value).join());
    else for (const s of [set, kinds]) s.add(`${e.name || like(e)} ${e.type === 'checkbox' ? (e.checked ? 'on' : 'off') : e.value ? 'filled' : 'empty'}`);
  }
  let stored = [];
  try { stored = [localStorage, sessionStorage].flatMap((s) => Object.entries(s).filter(([k]) => k !== 'wrkrSignedIn')); } catch { /* none here */ }
  return { set: [...set].sort(), kinds: [...kinds], stored: JSON.stringify(stored), hold: window.__wrkrHold?.look(stored) ?? { held: {}, given: [], met: {} } };
};

// In page: where a person aims at an element: the middle of the first of its boxes that is not covered, else of all of it.
// (After scrolling, two frames of the browser's own: until they are drawn, a click still lands where the page was.)
const AIM = async (path) => {
  const el = window.__wrkrParts.find(path);
  if (!el) return null;
  const was = el.getBoundingClientRect();
  el.scrollIntoViewIfNeeded(true);
  const is = el.getBoundingClientRect(), frame = globalThis.__pwClock?.builtins.requestAnimationFrame ?? requestAnimationFrame;
  if (was.x !== is.x || was.y !== is.y) await new Promise((ok) => frame(() => frame(ok)));
  let at = window.__wrkrTouch.spot(el, true);
  // On the screen, and under a bar that stays where it is: the page is moved, as `spot` said it can be.
  if (at?.by) { el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); await new Promise((ok) => frame(() => frame(ok))); at = window.__wrkrTouch.spot(el, true); }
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
  const there = (path) => page.evaluate((p) => { const el = window.__wrkrParts.find(p), at = el && window.__wrkrTouch.spot(el); return !!at && !at.by; }, path).catch(() => false), first = (path) => page.locator(path).first();
  switch (a.kind) {
    case 'click':
      // shown when the pointer is on its row: go there first, and leave alone what stays unseen
      if (a.shown === false) {
        if (!(await point(page, a.path))) return false;
        // (what a style does under the pointer is on the browser's own clock)
        let seen = false, gone = 0;
        for (; !seen && gone < HOVER_MS; gone += 20) { seen = await v.ev((p) => { const e = window.__wrkrParts.find(p); return !!e && window.__flows.isVisible(e); }, a.path).catch(() => false); await v.pass(20); if (!seen) await pause(20); }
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
    // a field of several: what is typed stands there when one goes on to the next thing
    case 'fill':
      if (!(await there(a.path))) return false;
      if (a.value !== undefined) await first(a.path).fill(a.value, { timeout: 3000 }).catch(() => {}); else await first(a.path).focus({ timeout: 3000 }).catch(() => {});
      await v.pass(20);
      if (a.enter) await page.keyboard.press('Enter'); else await first(a.path).blur({ timeout: 3000 }).catch(() => {});
      break;
    case 'choose':
      if (!(await there(a.path))) return false;
      await first(a.path).selectOption(a.value, { timeout: 3000 }).catch(() => {});
      break;
    case 'form':
      if (!(await there(a.form.submit?.path ?? a.form.fields[0]?.path ?? a.form.path))) return false;
      await fillIn(v, a.form, a.values);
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
  await timed(v, 'rest', v.settle({ brief: a.brief, passing }));
  return true;
}

/** Fill in a form as a person does: what a field sets going (a choice that deals new cards) is done before the hand is at the next one. */
async function fillIn(visit, form, values) {
  const { page } = visit, goes = () => visit.ev(() => { const p = window.__wrkrState?.pending; return !!p && !!(p.timers || p.requests || p.messages); }).catch(() => false);
  const now = await page.evaluate((paths) => paths.map((p) => { const e = window.__wrkrParts.find(p); return e && { value: e.value, checked: !!e.checked }; }), form.fields.map((f) => f.path));
  for (const [i, f] of form.fields.entries()) {
    const v = values[f.path], loc = page.locator(f.path).first(), box = f.type === 'checkbox' || f.type === 'radio';
    if (!now[i] || v === undefined || (box ? now[i].checked === v : now[i].value === String(v))) continue;   // gone, or as it should be
    if (box) await point(page, f.path, (x, y) => page.mouse.click(x, y));
    else if (f.tag === 'select') await loc.selectOption(v, { timeout: 2000 }).catch(() => {});
    else if (f.type === 'range' || f.type === 'color') await loc.fill(String(v), { timeout: 2000 }).catch(() => {});
    else {
      await page.evaluate((p) => { const e = window.__wrkrParts.find(p); e?.focus(); e?.select?.(); }, f.path).catch(() => {});
      if (v === '') await page.keyboard.press('Delete'); else await page.keyboard.insertText(String(v));
      // a field that listens to single keys (a mask) needs them
      if ((await page.evaluate((p) => window.__wrkrParts.find(p)?.value, f.path).catch(() => v)) !== String(v)) { await page.keyboard.press('Control+A'); await page.keyboard.type(String(v)); }
    }
    if (await goes()) await visit.settle({ brief: true });
  }
}

// A date the app has already set is left as it is.
const fillEmpty = (page, path, value) => page.locator(path).first().evaluate((e) => !e.value).then((empty) => (empty ? page.locator(path).first().fill(value, { timeout: 2000 }) : null)).catch(() => {});

const NOTHING = { ran: [], files: [], work: 0, used: false, near: false, ground: [], close: [], done: [] };
const join = (a, b) => ({ ran: [...new Set([...a.ran, ...b.ran])], files: [...new Set([...a.files, ...b.files])], work: Math.max(a.work, b.work), used: a.used || b.used, ground: [] });
/** What ran by the last action (did), and in the whole visit (change). */
async function counted(v) { v.did = v.take ? await v.take() : NOTHING; v.change = join(v.change, v.did); }

/** Open a page of the app on one side: a visit. */
export async function enter(v, route) {
  v.change = NOTHING; v.kept = null;
  await v.within(v.goto(route), `did not open: ${route}`, DEED_MS);
  await counted(v);
  if (v.shadow || !v.side.chance.size || v.side.turns) return;
  if (v.twin?.stuck || v.twin?.page.isClosed()) { await v.side.back(v.twin); v.twin = null; }
  v.twin ??= await v.side.window({ fresh: v.fresh, shadow: v.other });
  v.twin.shadow = v.other;
  await enter(v.twin, route).catch(() => { v.twin.lost = true; });
}

/** What one side's windows spent a step on: the hand, waiting until the page rests, reading what ran, reading what it shows. */
async function timed(v, k, what) { const t = Date.now(), l = v.side.spent ??= { rest: 0, ran: 0, see: 0 }; try { return await what; } finally { l[k] += Date.now() - t; sign(); } }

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
  await timed(v, 'ran', counted(v));
  v.posted = v.writes > n0;
  v.sentElsewhere = data() > k0;
  // (The shadow after it, and not beside it: what they do on their server has one order.)
  if (v.twin && !v.twin.lost) v.twin.lost = !(await go(v.twin, a, { passing }).catch(() => false));
  return true;
}

/**
 * What it shows now and what it keeps: { ok, snap, problems, change, did, wrote, answered, set, hold }.
 * wrote: the last action stored something, in the browser or on a server.
 */
export async function see(v) {
  const look = async () => { const snap = await v.ev(SNAP), keeps = await v.ev(KEEPS); return { snap, keeps }; };
  // (a page that moves on by itself just then is looked at when it has)
  const { snap, keeps } = await timed(v, 'see', look()).catch(async (e) => { if (v.stuck) throw e; await v.settle(); await counted(v); return look(); });
  // what was there only for a moment, and what a dialog said, was read as well
  const soon = v.soon && { at: v.soon.at, ...Object.fromEntries(['lines', 'controls'].map((k) => { const last = new Set(snap[k]); return [k, [...new Set(v.soon[k].filter((l) => !last.has(l)))]]; })) };
  snap.lines.push(...v.w.said);
  if (v.side.outside) snap.asked = v.side.outside.tried(v.context);
  snap.gaveUp = v.w.gaveUp.map((x) => `${x.is.replace(v.side.origin, '')}, and ${x.how} before its answer`);
  const wrote = v.kept !== null && (v.posted || v.sentElsewhere || keeps.stored !== v.kept);
  v.kept = keeps.stored;
  if (!v.shadow && !v.apart && !v.solo) v.side.ran?.meets(keeps.hold.met);
  return { ok: true, calm: v.calm, waits: v.waits, hangs: v.hangs(), came: [...v.came], apart: v.apart, at: v.at, path: snap.path, snap, soon, problems: blankOwn({ thrown: [...v.w.thrown], console: [...v.w.console], failed: [...v.w.failed] }, v.side.origin), change: v.change, did: v.did, wrote, answered: v.w.said.length > 0, set: keeps.set, kinds: keeps.kinds, stored: keeps.stored, hold: keeps.hold };
}

/**
 * What each side shows. What was there only for a moment counts where all looked at the same moment: one that waited
 * longer, a change can make it so, has seen a clock on the page go on, and that is no difference. One on which nothing was
 * to come showed then what it shows now.
 * Beside a window there may be its shadow, which has other dice: what is not the same in both is chance, and is left out
 * here. What went wrong in either was not chance in the old version, and in both it is not in the new one.
 */
export async function look(vs, get = (v) => see(v)) {
  const all = await each(vs, get), twins = await each(vs, (v, i) => (all[i] && v.twin && !v.twin.lost ? see(v.twin).catch(() => null) : null)), there = [...all, ...twins].filter(Boolean);
  const passing = there.filter((s) => s.soon);
  if (there.every((s) => s.soon || s.calm) && new Set(passing.map((s) => s.soon.at)).size === 1) for (const s of passing) for (const k of ['lines', 'controls']) s.snap[k].push(...s.soon[k]);
  return all.map((s, i) => (twins[i] ? { ...steady(s, twins[i], i ? 'both' : 'either'), waits: s.waits, hold: { ...s.hold, held: Object.fromEntries(Object.entries(s.hold.held).map(([k, x]) => [k, x.exact === twins[i].hold.held[k]?.exact ? x : { ...x, chance: true }])) } } : s));
}

/** Changed lines as places to look, one a file, its first: the files first whose own values the sides hold differently. */
function causesOf(ran, held = []) {
  const first = new Map();
  for (const l of ran) { const i = l.lastIndexOf(':'), file = l.slice(0, i), line = Number(l.slice(i + 1)); if (!(first.get(file) <= line)) first.set(file, line); }
  const own = (file) => held.some((k) => k.startsWith(`${file} `));
  return [...first].map(([file, line]) => ({ file, line })).sort((a, b) => own(b.file) - own(a.file));
}

/** The names under which two sides hold something different. What the browser has stored is there or not on either. */
export const differentlyHeld = (b, h) => [...new Set([...Object.keys(b.hold.held), ...Object.keys(h.hold.held)])].filter((k) => { const x = b.hold.held[k], y = h.hold.held[k]; return x && y ? x.exact !== y.exact && !x.chance && !y.chance : k.startsWith('stored '); });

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
 * After a step both sides stand at the same moment, or they are not held against each other from here on (`apart` of a
 * window: 'clock', 'dice', 'waiting', or 'endless' when one never came to rest): then what one shows and the other does not
 * may be the time's doing. Where a step took one of them longer, a change can do that, the other one goes on to its moment.
 *
 * Chance is known by trying it. Where a file has rolled the dice another number of times in one version, all it rolls from
 * there on is another number there. So beside each window goes its shadow, the same version with other dice for these files
 * (enter): what is another thing there hangs on the dice, the rest is compared. That begins with the page being opened,
 * so they are `apart` until it is opened once more; and for good where both versions change the same data, or where the
 * shadow could not do a step.
 */
export async function level(vs) {
  const all = vs.flatMap((v) => (v.twin && !v.twin.lost ? [v, v.twin] : [v]));
  for (const v of all) v.tell();
  if (vs.length < 2 || vs.some((v) => v.apart)) return;
  const apart = (why) => { for (const v of vs) v.apart = why; };
  let now = await each(all, (v) => v.now());
  for (const [i, v] of all.entries()) v.at = now[i];
  if (all.some((v) => v.endless)) return apart('endless');
  for (let n = 0; n < LEVELS && new Set(now).size > 1 && !now.includes(null); n++) { const to = Math.max(...now); await each(all, (v, i) => (now[i] < to ? v.to(to) : null)); now = await each(all, (v) => v.now()); }
  for (const [i, v] of all.entries()) v.at = now[i];
  if (all.some((v) => v.endless)) return apart('endless');
  if (new Set(now).size > 1) return apart('clock');
  if (new Set(vs.map((v) => v.waits)).size > 1) return apart('waiting');
  const draws = await each(vs, (v) => v.draws());
  for (const [i, v] of vs.entries()) v.rolled = Object.fromEntries(draws[i]);
  const [b, h] = draws, only = (x, y) => [...x.keys()].filter((k) => !y.has(k)), gone = only(b, h), come = only(h, b);
  // One that only the old version has, and one that only the new one has: in the order of their first roll these are taken
  // for the same file. If they are not, they roll differently often, and that shows here the next time.
  if (gone.length && come.length) { for (const v of vs) come.forEach((k, i) => gone[i] !== undefined && v.side.names.set(k, gone[i])); return apart('dice'); }
  const rolls = [...new Set([...b.keys(), ...h.keys()])].filter((k) => b.get(k) !== h.get(k));
  if (!rolls.length) return;
  const known = rolls.every((k) => vs.every((v) => v.side.chance.has(k)));
  for (const v of vs) for (const k of rolls) v.side.chance.add(k);
  if (!known || vs.some((v) => !v.twin || v.twin.lost)) apart('dice');
}
/** How much is known of these sides that a page opened now goes by: as long as that grows, once more is worth it. */
export const learnt = (sides) => sides.reduce((n, s) => n + s.never.size, 0) + sides[0].loops.size + sides[0].names.size + sides[0].chance.size;
const LEVELS = 5;   // so often one side goes on to the other's moment and begins something there that takes it past it

/** Do something on every side, and bring them to the same moment. */
export async function deed(vs, fn, { flip = false, alone = false } = {}) { for (const v of vs) v.solo = alone; const r = await inTurn(vs, fn, flip); if (!alone) await level(vs); return r; }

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
 * through: all lines of the change that ran in the step at which they parted, as 'path:line'; none, when nothing of it ran
 * there and `parted` only says what ran before. shadow: these windows have other dice themselves (level). other: which other dice a shadow has (level).
 */
export async function both(sides, ...how) {
  for (;;) { const known = learnt(sides), r = await once(sides, ...how); if (r.apart !== 'dice' || learnt(sides) === known) return r; }
}
async function once(sides, route, acts, { cause = true, fresh = false, wavers = new Set(), flip = false, other = 1, shadow = 0 } = {}) {
  const vs = await each(sides, (s) => s.window({ fresh, shadow })), failed = vs.map(() => null), errors = vs.map(() => null);
  let ends = vs.map(() => null), before = ends, parted = null;
  const called = [], agreed = new Set();
  // The step at which the sides part, on the screen or in what they hold, names the cause: of the changed lines that ran
  // in it, those that ran in no step where the two still agreed, if there are such.
  const watch = async () => {
    if (!cause || parted || failed.some((x) => x !== null) || vs.length < 2) return null;
    const now = await look(vs, (v, i) => one(v, i, see)), [b, h] = now, ran = vs[1].did.ran;
    if (!b || !h) return now;
    const held = differentlyHeld(b, h);
    if (without(compare(b, h, alone(acts)), wavers) || held.length) { const own = ran.filter((l) => !agreed.has(l)), lines = own.length ? own : ran, at = lines.length ? lines : h.change.ran; if (at.length) parted = { at: causesOf(at, held), lines }; } else for (const l of ran) agreed.add(l);
    return now;
  };
  const one = async (v, i, fn, n = 0) => { if (failed[i] !== null) return null; try { return await fn(v); } catch (e) { failed[i] ??= n; errors[i] = String(e.message ?? e).split('\n')[0]; return null; } };
  try {
    for (const v of vs) Object.assign(v, { other, solo: false });
    await each(vs, (v, i) => one(v, i, () => enter(v, route)));
    const even = () => (failed.every((x) => x === null) ? level(vs) : null);
    await even();
    let now = await watch();
    for (const [n, a] of acts.entries()) {
      // what the thing is called now: on a shorter way it can say something else
      if (a.path && a.text) called[n] = await vs[0].page.evaluate((p) => { const e = window.__wrkrParts.find(p); return (e?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 120); }, a.form?.submit?.path ?? a.path).catch(() => '') || a.text;
      if (n === acts.length - 1) before = now ?? await look(vs, (v, i) => one(v, i, see));
      await inTurn(vs, (v, i) => one(v, i, async () => { if (a.alone && i === 0) return; if (!(await go(v, a, { passing: !cause && n < acts.length - 2 }))) { failed[i] = n; if (covered.has(v.page)) errors[i] = 'something else lies on it'; } }, n), flip);
      if (!alone(acts.slice(0, n + 1))) await even(); else for (const v of vs) v.solo = true;
      now = await watch();
    }
    ends = now ?? await look(vs, (v, i) => one(v, i, see));
    return { ends, before, failed, errors, parted: parted?.at ?? causesOf(vs.at(-1).change?.ran ?? []), through: parted?.lines ?? [], apart: vs[0].apart, acts: acts.map((a, n) => (called[n] ? { ...a, text: called[n] } : a)) };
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
  const snap = { ...x.snap, strays: !!x.snap.strays || !!y.snap.strays || x.snap.path !== y.snap.path, lines: lasting(x.snap.lines, y.snap.lines), controls: lasting(x.snap.controls, y.snap.controls), ...(x.snap.asked ? { asked: lasting(x.snap.asked, y.snap.asked) } : {}), gaveUp: lasting(x.snap.gaveUp, y.snap.gaveUp) };
  const merge = trouble === 'either' ? (a, b) => [...a, ...minus(b, a)] : (a, b) => minus(a, minus(a, b));
  return { ...x, apart: x.apart ?? y.apart, waits: x.waits === y.waits ? x.waits : `${x.waits}, then ${y.waits}`, snap, problems: Object.fromEntries(Object.keys(x.problems).map((k) => [k, merge(x.problems[k], y.problems[k])])) };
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
  const path = !base.strays && !head.strays && base.path !== head.path ? { base: base.path, head: head.path } : null;
  const [askedBase, askedHead] = apart(base.asked ?? [], head.asked ?? []), gaveUp = minus(head.gaveUp ?? [], base.gaveUp ?? []);
  if (!onlyBase.length && !onlyHead.length && !ctrlBase.length && !ctrlHead.length && !path && !askedBase.length && !askedHead.length && !gaveUp.length) return null;
  return { onlyBase, onlyHead, controlsBase: ctrlBase, controlsHead: ctrlHead, path, ...(askedBase.length || askedHead.length ? { asked: { base: askedBase, head: askedHead } } : {}), ...(gaveUp.length ? { gaveUp } : {}) };
}

export { blankOwn, sameAddress, newProblems } from './own-address.js';
import { blankOwn, newProblems } from './own-address.js';
/** New problems, but not those that follow from a request only the head makes and the wrkr did not let through. */
const troubles = (b, h, bs, hs) => { const p = newProblems(b, h, {}, true); return minus(hs?.asked ?? [], bs?.asked ?? []).length ? { ...p, thrown: [], console: [] } : p; };
/** What went wrong only in the new version, in words: each as far as the place where it parts from what went wrong before. */
const wrong = ({ h, had = [] }) => { const l = [...h.thrown, ...h.failed, ...h.console]; return `${l.slice(0, 3).map((x) => around(x, had, 300)).join('; ')}${l.length > 3 ? ` and ${l.length - 3} more` : ''}`; };
const hasNew = (p) => !!(p.thrown.length || p.failed.length || p.console.length);

/**
 * A difference (compare) without what never is the same twice in one version anyway: `wavers`, the parts of requests of
 * which that is known. null when nothing is left.
 */
export function without(c, wavers) {
  if (!c?.d?.asked || !requests(c.d.asked).every((x) => wavers.has(x))) return c;
  const { asked, ...d } = c.d;
  return d.onlyBase.length || d.onlyHead.length || d.controlsBase.length || d.controlsHead.length || d.path || d.gaveUp ? { ...c, d } : hasNew(c.h) ? { ...c, kind: 'errors', d: null } : null;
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
  return d && (d.onlyBase.length || d.onlyHead.length || d.controlsBase.length || d.controlsHead.length || d.path || d.asked || d.gaveUp) ? { ...c, d, h } : hasNew(h) ? { ...c, kind: 'errors', d: null, h } : null;
}

/** What a state has to show to be as the old version was, in what differed: each line and control with how often, and the address; null when only a request differed. */
export function asBefore(base, d) {
  const times = (all, of) => [...new Set(of)].filter((l) => !l.includes(VARIES)).map((x) => [x, all.filter((y) => y === x).length]);
  const must = { lines: times(base.lines, [...d.onlyBase, ...d.onlyHead]), controls: times(base.controls, [...d.controlsBase, ...d.controlsHead]), ...(d.path ? { path: d.path.base } : {}) };
  return must.lines.length || must.controls.length || must.path ? { do: 'expect_as_before', ...must } : null;
}
/** The words of a step like that which do not hold in this state, or null. */
export function notAsBefore(snap, { lines = [], controls = [], path = null }) {
  for (const [list, all, what] of [[lines, snap.lines, ''], [controls, snap.controls, 'control ']]) for (const [x, n] of list) { const now = all.filter((y) => y === x).length; if (now !== n) return `${what}"${short(x, 80)}" is there ${now} time${now === 1 ? '' : 's'}, not ${n}`; }
  return path && snap.path !== path ? `it ends at ${snap.path}, not at ${path}` : null;
}

// What is compared is whole; what a person is told is short, and has the place in it where the two part.
const TOLD = 12;   // so many of a kind are told; how many more there are is said
/** A text for a person, in n letters: around the place where it begins to differ from the one in `others` that is most like it. */
export function around(text, others = [], n = 90) {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (t.length <= n) return t;
  const same = (o) => { let i = 0; while (i < t.length && t[i] === o[i]) i++; return i; }, end = (o) => { let i = 0; while (i < t.length && t[t.length - 1 - i] === o[o.length - 1 - i]) i++; return i; };
  const near = others.reduce((b, o) => { const x = { at: same(o), like: same(o) + end(o) }; return x.like > b.like ? x : b; }, { at: 0, like: 0 }), room = n - 2;
  if (near.at <= room) return `${t.slice(0, n - 1)}…`;
  const from = Math.min(near.at - (room >> 1), t.length - room);
  return `…${t.slice(from, from + room)}${from + room < t.length ? '…' : ''}`;
}
/** Some of many, each as it is told, and how many more there are. */
const some = (l, tell, join = ', ') => `${l.slice(0, TOLD).map(tell).join(join)}${l.length > TOLD ? ` and ${l.length - TOLD} more` : ''}`;
const quoted = (l, others) => some(l, (x) => `"${around(x, others, 70)}"`);
/** The words only one version showed, as they are told. */
export const toldWords = (d) => Object.fromEntries([['onlyBase', d.onlyHead], ['onlyHead', d.onlyBase]].map(([k, others]) => [k, [...d[k].slice(0, TOLD).map((x) => around(x, others, 160)), ...(d[k].length > TOLD ? [`and ${d[k].length - TOLD} more`] : [])]]));
/** What a difference is besides its words: address, requests, controls. A control whose words are told is not told again. */
const besidesWords = (d) => {
  const last = (c, x) => { const i = c.lastIndexOf('"') + 1; return c.slice(0, i) + c.slice(i).replace(x, ''); };   // (behind its name: a name may have these words in it)
  const say = (c) => last(c, / picture \w+/), bare = (c) => last(c, ` ${UNDER}`), under = d.controlsHead.filter((c) => c !== bare(c) && d.controlsBase.includes(bare(c))), free = d.controlsBase.filter((c) => c !== bare(c) && d.controlsHead.includes(bare(c)));
  d = { ...d, controlsBase: d.controlsBase.filter((c) => !free.includes(c) && !under.some((u) => bare(u) === c)), controlsHead: d.controlsHead.filter((c) => !under.includes(c) && !free.some((u) => bare(u) === c)) };
  const own = (list, lines) => list.filter((c) => !lines.includes(/^\S+ "(.*)"(?: → .*)?$/.exec(say(c))?.[1]));
  const was = own(d.controlsBase, d.onlyBase), now = own(d.controlsHead, d.onlyHead), drawn = was.filter((c) => now.some((x) => x !== c && say(x) === say(c))).map(say), of = (list, others) => some(list.map(say).filter((c) => !drawn.includes(c)), (c) => around(c, others.map(say), 160)), sent = (l, others) => some(l, (x) => around(x, others, 200)) || 'nothing';
  const [gone, come] = [of(was, now), of(now, was)], names = (l) => some([...new Set(l.map((c) => say(bare(c))))], (c) => around(c, [], 160));
  return [
    d.path ? `it ends at ${d.path.head} (before: ${d.path.base})` : null,
    d.asked ? `it tries to send ${sent(d.asked.head, d.asked.base)} (before: ${sent(d.asked.base, d.asked.head)})` : null,
    d.gaveUp ? `it sent ${some(d.gaveUp, (x) => short(x, 200), '; ')} (before, none was given up)` : null,
    gone && come ? `instead of ${gone} there is ${come}` : gone ? `${gone} is gone` : come ? `${come} is new` : null,
    under.length ? `nobody can press ${names(under)} any more: something lies on ${under.length > 1 ? 'them' : 'it'}, or it does not take a press` : null,
    free.length ? `${names(free)} can be pressed now, and could not before` : null,
    drawn.length ? `${names(drawn)} has another picture` : null,
  ].filter(Boolean);
};
export const describeDiff = (d) => [
  d.onlyBase.length ? `before, the page showed ${quoted(d.onlyBase, d.onlyHead)}` : null,
  d.onlyHead.length ? `${d.onlyBase.length ? 'now it shows' : 'the page now shows'} ${quoted(d.onlyHead, d.onlyBase)}` : null,
  ...besidesWords(d),
].filter(Boolean).join('; ');
/** A step that did something and does nothing now: what it did. */
const describeDead = (d, act) => `${actionText(act)}: nothing happens now. Before, ${[d.onlyBase.length ? `it made the page show ${quoted(d.onlyBase, d.onlyHead)}` : null, d.onlyHead.length ? `${quoted(d.onlyHead, d.onlyBase)} went away` : null].filter(Boolean).join(' and ') || `the page changed (${besidesWords(d).join('; ')})`}`;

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
/** Was something done on the way that only the new version has? Then the old one stands where it was, and only what goes wrong counts. */
export const alone = (acts) => acts.some((a) => a.alone);
/**
 * What is different between two sides that did the same: { kind: 'state' | 'errors', d, h } or null. Where they cannot be held
 * against each other only what goes wrong in the new version counts, unless the old one stands at an earlier moment, or
 * waits for something the new one has: it may still come there.
 */
export function compare(b, h, alone = false) {
  const parted = !together(b, h), had = b.problems ? Object.values(b.problems).flat() : [], errors = (p) => (hasNew(p) ? { kind: 'errors', d: null, h: p, had } : null);
  // One version got its answer and the other never did: that is no matter of time any more.
  const hangs = parted ? (h.hangs ?? []).filter((k) => b.came?.includes(k) && !b.hangs.includes(k)) : [];
  if (hangs.length) { const p = newProblems(b.problems, h.problems); return { ...errors({ ...p, failed: [...p.failed, ...hangs.map((k) => `${k} → no answer in ${ANSWER_MS / 1000} seconds`)] }), hang: true }; }
  if (parted && !alone && (b.at < h.at || (b.waits && b.waits !== h.waits))) return null;
  if (alone || parted) return errors(newProblems(b.problems, h.problems));
  const d = diffSnaps(b.snap, h.snap), fresh = troubles(b.problems, h.problems, b.snap, h.snap);
  return d ? { kind: 'state', d, h: fresh, had } : errors(fresh);
}

/**
 * The differences seen on the way, told. raw: [{ route, acts, long?, kind, d, h, act, change }] (reach.js); `long` is the way
 * it was really seen on, when `acts` is a shorter one. The same change shows in many states ("1 items left", "2 item
 * left"): one kind is one difference, told by the shortest way.
 * A difference counts only when it shows again in windows nobody has used, and is no difference of one version with
 * itself: the same steps are done twice on both, and only what each version shows both times is compared.
 * One break also shows in many kinds (each Delete button, each list after it): of those that come through the same changed
 * lines, beyond the ones that run whenever the screen opens, one that shows nothing the others did not show is counted
 * with them. One that shows something else is tried and told by itself: it may be another break.
 * kept: the app's server keeps what it is sent: the apps are started anew before each time. Where a server was only
 * written to, that is tried when a way shows nothing.
 * Returns [{ id, name, route, actions, states, kind, diff?, base, head }], with `unsure`: what did not show again, and
 * `untried`: what there was no time left for, both as { say, lines }: in words, and the changed lines that ran in that step.
 */
export async function settle({ sides, raw, always = new Set(), wavers = new Set(), kept = false, where = '', budgetMs = 60_000, wide = 2, log = () => {} }) {
  const t0 = Date.now(), groups = new Map(), byWay = new Map(), out = [], left = () => budgetMs - (Date.now() - t0);
  for (const r of raw) { const k = kindOf(r); (groups.get(k) ?? groups.set(k, []).get(k)).push(r); }
  const shortest = (a, b) => a.acts.length - b.acts.length, early = (members) => members.find((m) => m.sure)?.sure ?? null;
  const through = (r) => (r.change?.ran ?? []).filter((l) => !always.has(l)).sort().join();
  const shows = ({ d, kind, h, act, step }) => (kind === 'state' ? [...[d.onlyBase, d.onlyHead, d.controlsBase, d.controlsHead].flatMap(norm), ...requests(d.asked), ...(d.gaveUp ?? [])] : kind === 'gone' ? [`cannot do ${(step ?? act)?.path}`] : norm([...h.thrown, ...h.failed, ...h.console]));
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
    // (An answer that never came is waited for once more: the first time may have been bad luck.)
    const one = async (other = 2, flip = false, shadow = 0) => { if (anew) await renew(); if (m.hang && !once) for (const s of sides) s.never.clear(); return both(sides, m.route, acts, { cause: !once, fresh: !once, wavers, flip, other, shadow }); };
    // (Twice on a server that keeps what the first time left there is not the same twice.)
    const first = one(), rs = once || (kept && !anew && !turns) ? [await first] : anew || turns ? [await first, await one(3, turns)]   // (on data both change the other one goes first now: what comes of the order changes sides)
      : await Promise.all([first, one(3)]);
    // (No shadow beside them, and dice rolled differently often: the second time all of it has other dice.)
    if (rs.length > 1 && rs[0].apart === 'dice') rs[1] = await one(3, turns, 3);
    // (On data both change: how the old version looks to itself when it is the second one there.)
    const twins = turns && sides.length > 1 ? [await both([sides[0], sides[0]], m.route, acts, { cause: false, wavers }), await both([sides[1], sides[1]], m.route, acts, { cause: false, wavers })] : null;
    const second = twins?.[0].ends[0] && twins[0].ends[1] ? compare(...twins[0].ends) : null;
    if (twins && twins[0].failed[0] === null && twins[0].failed[1] !== null) return null;
    const [r, r2 = r] = rs, last = acts.at(-1), side = (list, i, trouble) => steady(r[list][i], r2[list][i], trouble);
    if (sides.length === 1) { const b = side('ends', 0, 'both'); return b && hasNew(b.problems) ? { kind: 'errors', d: null, h: b.problems, acts: r.acts, parted: r.parted, lines: r.through, by: '' } : null; }
    if (r.failed[0] !== null || r2.failed[0] !== null) return null;
    if (r.failed[1] !== null || r2.failed[1] !== null) return r.failed[1] === r2.failed[1] && (r.failed[1] === acts.length - 1 || m.kind === 'gone') ? { kind: 'gone', d: null, step: acts[r.failed[1]] ?? last, at: r.failed[1], error: r.errors[1], acts: r.acts, parted: r.parted, lines: r.through, by: '' } : null;
    const b = side('ends', 0, 'either'), h = side('ends', 1, 'both'), c = b && h && besides(without(compare(b, h, alone(acts)), wavers), second, twins && [0, 1].map((i) => [r.ends[i], r2.ends[i], ...twins[i].ends]));
    if (!c) { if (compare(r.ends[0], r.ends[1]) || compare(r2.ends[0], r2.ends[1])) noise++; return null; }
    // It did something on the base and does nothing now: that is broken, whatever the change meant to do.
    const b0 = side('before', 0, 'either'), h0 = side('before', 1, 'both'), dead = !!last && !alone(acts) && !!b0 && !!h0 && !!diffSnaps(b0.snap, b.snap) && !diffSnaps(h0.snap, h.snap);
    return { ...c, dead, must: c.d ? asBefore(b.snap, c.d) : null, acts: r.acts, parted: r.parted, lines: [...new Set([...r.through, ...r2.through])], by: through({ change: { ran: [...new Set([...b.change.ran, ...h.change.ran])] } }), answered: b.answered || h.answered };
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
  /** Waiting for the same timer again and again is one wait. */
  const joined = (acts) => acts.reduce((l, a) => { const b = l.at(-1); if (a.kind !== 'wait' || b?.kind !== 'wait' || b.path !== a.path) return [...l, a]; const ms = (b.took ?? b.ms) + a.ms; return [...l.slice(0, -1), { ...a, ms, took: ms - a.ms + (a.took ?? a.ms), text: `${span(ms)} (${a.timer})` }]; }, []);
  const tell = async (m) => {
    let acts = m.acts, c = await again(m, acts);
    if (process.env.WRKR_DEBUG && !like(m, c)) log(`      by the short way ${c ? `another: ${c.d ? describeDiff(c.d).slice(0, 200) : c.kind}` : 'nothing'} (${actionsText(acts).slice(0, 200)}); it was ${m.d ? describeDiff(m.d).slice(0, 200) : m.kind}`);
    if (!c && m.long && m.long.length > acts.length) { acts = m.long; c = await again(m, acts); }
    if (!c) return null;
    const one = joined(acts), same = one.length < acts.length ? await again(m, one) : null;
    if (like(c, same)) { acts = one; c = same; }
    [acts, c] = await less(m, acts, c);
    acts = c.acts;
    const name = `${actionsText(acts)} on ${m.route}${where}`;
    const e = { id: sigOf({ path: m.route, lines: [name, ...(c.d?.onlyHead ?? [])], controls: c.d?.controlsHead ?? [] }), name, route: m.route, actions: acts, answered: !!c.answered, core: isCore(acts), shows: shows(c), cause: c.parted, lines: c.lines, kind: c.kind, diff: c.d ?? null, must: c.must ?? null };
    if (c.kind === 'gone') Object.assign(e, { base: 'worked', head: `could not do "${short(c.step?.text || c.step?.path, 50)}" (step ${(c.at ?? 0) + 1}): ${c.error ?? 'the control is not there'}` });
    else if (c.kind === 'errors') Object.assign(e, { base: 'showed no errors', head: `threw or failed: ${wrong(c)}` });
    else if (c.dead) Object.assign(e, { dead: true, base: `showed ${short(toldWords(c.d).onlyBase.join(' / ') || 'a change', 160)}`, head: describeDead(c.d, acts.at(-1)) });
    else Object.assign(e, { base: c.d.gaveUp && !c.d.onlyBase.length ? 'gave no request up' : c.d.asked && !c.d.onlyBase.length ? `tried to send ${short(some(c.d.asked.base, (x) => around(x, c.d.asked.head, 200)) || 'nothing', 200)}` : `showed ${short(toldWords(c.d).onlyBase.join(' / ') || 'the same words', 160)}`, head: describeDiff(c.d) });
    return e;
  };
  // Of everything seen one way it was seen by is tried, then of what is still open another, and so on, until the time is
  // over: first the first of each group of changed lines, then the others in it.
  const words = (r) => `${actionsText(r.acts)} on ${r.route}${where}: ${r.d ? describeDiff(r.d) : r.kind === 'gone' ? 'cannot be done any more' : wrong(r)}`;
  const known = ({ way, members }) => shows(members[0]).every((w) => [...way.seen].some((y) => alike(w, y)));
  const open = [...byWay].flatMap(([k, list]) => { const way = { k, seen: new Set(), told: null }; return list.sort((a, b) => !!early(b) - !!early(a) || shortest(a[0], b[0])).map((members, i) => ({ way, members, i, next: 0, done: false })); }).sort((x, y) => x.i - y.i);
  for (let turn = open; turn.length; turn = turn.filter((x) => !x.done && x.next < x.members.length && left() > 0)) {
    await pool(turn, kept || turns ? 1 : wide, async (x) => {
      const { way, members } = x, sure = early(members), told = () => known(x);
      // (What was confirmed during the walk has been shown: it stays, and what is the same comes under it.)
      if (way.told && !sure && told()) { way.told.states += members.length; x.done = true; return; }
      if (!sure && left() <= 0) return;
      const e = sure ?? await tell(members[x.next++]);
      if (!e) return;
      // (What it shows now may be something else than what was seen then: that is still open.)
      const news = sure || !e.shows.every((w) => [...way.seen].some((y) => alike(w, y)));
      for (const w of e.shows) way.seen.add(w);
      x.done = !!sure || told();
      if (news) { out.push(Object.assign(e, { states: x.done ? members.length : 1, seen: firstSeen(members) })); way.told ??= e; }
    });
  }
  const still = open.filter((x) => !x.done && !(x.way.told && known(x))), spoken = (x) => ({ say: words(x.members[0]), lines: [...new Set(x.members.flatMap((m) => m.did ?? []))] }), unsure = still.filter((x) => x.next).map(spoken), untried = still.filter((x) => !x.next).map(spoken);
  if (groups.size) log(`  told ${out.length} of ${groups.size} kinds of difference, ${noise} time${noise === 1 ? '' : 's'} a version differed from itself (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
  return Object.assign(out.sort((x, y) => x.actions.length - y.actions.length), { unsure, untried });
}

/**
 * One cause is told once: of the differences (settle) that lead to the same changed line the worst one stands for all, and
 * of equally bad ones the one shown already (`early`), then the one with the fewest steps; the others are its `also`, each
 * with what it shows. Where the line is not known each stays by itself.
 */
export function gather(list) {
  const by = new Map(), out = [];
  for (const d of [...list].sort((a, b) => (b.severity === 'high') - (a.severity === 'high') || !!b.early - !!a.early || a.steps.length - b.steps.length)) {
    const at = d.cause?.[0], k = at && `${at.file}:${at.line}`, first = k && by.get(k);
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
    if (a.kind === 'type' || a.kind === 'fill') { if (a.value !== undefined) steps.push({ do: 'fill', css: a.path, label: a.text || a.path, value: a.value }); if (a.kind === 'type' || a.enter) steps.push({ do: 'press', key: 'Enter' }); }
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
