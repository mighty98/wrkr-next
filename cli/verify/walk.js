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
import { Seen } from './seen.js';
import { Known, VARIES, against, count, wrongs } from './versus.js';
import { blame, or, raise, slip } from './fault.js';

const LOAD_MS = 30_000;
const DEED_MS = 90_000;  // the longest one action or one page opened may take, all its waits together
const HAND_MS = 20;      // from one movement of a hand to the next, on the page's clock
const SHORTER_MS = 60_000;   // so long a shorter way to a difference is looked for: it is found, and only said with fewer steps then
const HOVER_MS = 800;    // how long something may take to appear under the pointer
const short = (s, n = 90) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

/** So many ms in words. */
export const span = (ms) => { const [n, unit] = [[86_400_000, 'day'], [3_600_000, 'hour'], [60_000, 'minute'], [1000, 'second']].map(([size, u]) => [ms / size, u]).find(([x]) => x >= 1) ?? [ms, 'ms'], x = Number(n.toFixed(1)); return `${x} ${unit}${unit === 'ms' || x === 1 ? '' : 's'}`; };

export const sigOf = (snap) => createHash('sha1').update(JSON.stringify([snap.path, snap.lines, snap.controls, ...(snap.asked?.length ? [snap.asked.map((x) => x.split(/[ ?]/).slice(0, 2).join(' '))] : []), ...(snap.gaveUp?.length ? [snap.gaveUp] : [])])).digest('hex').slice(0, 14);
const VERB = { type: 'type into', fill: 'type into', form: 'submit', keys: 'press', choose: 'choose in', hover: 'point at', dblclick: 'double-click', rightclick: 'right-click' };
const actionText = (a) => (a.kind === 'back' ? 'go back' : a.kind === 'reload' ? 'load the page again' : a.kind === 'wait' ? `wait ${a.text}` : a.kind === 'keys' ? `press ${a.text}${a.rounds > 1 ? `, ${a.rounds} times over` : ''}` : `${VERB[a.kind] ?? 'click'} "${short(a.text || a.path, 40)}"${a.about ? ` (${short(a.about, 40)})` : ''}${a.brief ? ' and at once' : ''}`) + (a.no || a.said === 'no' ? ' and say no' : a.said === 'yes' ? ' and say yes' : a.said ? ` and answer ${a.said}` : '');   // (said: what was answered to what it asked)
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
  v.w.no = !!a.no;   // to what it asks, until the next step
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
  const { page } = visit, goes = () => visit.ev((known) => { const p = window.__wrkrState?.pending, m = window.__wrkrMoment; m?.arrived(); return !!p && !!(p.requests || p.messages || m?.open(1000, known)); }, [...visit.side.loops]).catch(() => false);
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

const NOTHING = { ran: [], files: [], work: 0, used: false, near: false, ground: [], close: [], done: [], went: [] };
const join = (a, b) => ({ ran: [...new Set([...a.ran, ...b.ran])], files: [...new Set([...a.files, ...b.files])], work: Math.max(a.work, b.work), used: a.used || b.used, ground: [] });
/** What ran by the last action (did), and in the whole visit (change). */
async function counted(v) { v.did = v.take ? await v.take() : NOTHING; v.change = join(v.change, v.did); }

/** Open a page of the app on one side: a visit. */
export async function enter(v, route) {
  v.change = NOTHING; v.kept = null; v.knew = v.side.loops?.size;
  await v.within(v.goto(route), `did not open: ${route}`, DEED_MS);
  await counted(v);
  if (v.shadow || !v.side.chance.size || v.side.turns) return;
  if (v.twin?.stuck || v.twin?.page.isClosed()) { await v.side.back(v.twin); v.twin = null; }
  v.twin ??= await v.side.window({ fresh: v.fresh, shadow: v.other });
  Object.assign(v.twin, { shadow: v.other, hears: v.hears });
  await enter(v.twin, route).catch((e) => { raise(e); v.twin.lost = true; });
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
  if (v.twin && !v.twin.lost) v.twin.lost = !(await go(v.twin, a, { passing }).catch(or(false)));
  return true;
}

/**
 * What it shows now and what it keeps: { ok, snap, problems, change, did, wrote, answered, set, hold }.
 * wrote: the last action stored something, in the browser or on a server. data: how often what both versions look at had been changed by one of them by then.
 */
export async function see(v) {
  const look = async () => { const snap = await v.ev(SNAP); if (v.cdp.desk && !(await v.cdp.desk.look())) { v.stuck = true; throw new Error('the page would not go on as it was'); } const keeps = await v.ev(KEEPS); return { snap, keeps }; };
  // (a page that moves on by itself just then is looked at when it has)
  const { snap, keeps } = await timed(v, 'see', look()).catch(async (e) => { raise(e); if (v.stuck) throw e; await v.settle(); await counted(v); return look(); });
  // what was there only for a moment, and what a dialog said, was read as well
  const soon = v.soon && { at: v.soon.at, ...Object.fromEntries(['lines', 'controls'].map((k) => { const last = new Set(snap[k]); return [k, [...new Set(v.soon[k].filter((l) => !last.has(l)))]]; })) };
  snap.lines.push(...v.w.said); snap.pictures = v.side.pictures;
  if (v.side.outside) snap.asked = v.side.outside.tried(v.context);
  snap.gaveUp = v.w.gaveUp.map((x) => `${x.is.replace(v.side.origin, '')}, and ${x.how} before its answer`);
  const wrote = v.kept !== null && (v.posted || v.sentElsewhere || keeps.stored !== v.kept);
  v.kept = keeps.stored;
  if (!v.shadow && !v.apart && !v.solo) v.side.ran?.meets(keeps.hold.met);
  return { ok: true, data: v.side.turns ? v.side.outside.wrote : 0, knew: v.knew === v.side.loops?.size ? v.knew : null, calm: v.calm, waits: v.waits, hangs: v.hangs(), came: [...v.came], apart: v.apart, at: v.at, path: snap.path, snap, soon, problems: blankOwn({ thrown: [...v.w.thrown], console: [...v.w.console], failed: [...v.w.failed] }, v.side.origin), change: v.change, did: v.did, wrote, answered: v.w.said.length > 0, asks: [...v.w.asks ?? []], set: keeps.set, kinds: keeps.kinds, stored: keeps.stored, hold: keeps.hold };
}

/**
 * What each side shows. What was there only for a moment counts where all looked at the same moment: one that waited
 * longer, a change can make it so, has seen a clock on the page go on, and that is no difference. One on which nothing was
 * to come showed then what it shows now.
 * Beside a window there may be its shadow, which has other dice: what is not the same in both is chance, and is left out
 * here (`also`, runsOf). What went wrong in either was not chance in the old version, and in both it is not in the new one.
 */
export async function look(vs, get = (v) => see(v)) {
  const all = await each(vs, get), twins = await each(vs, (v, i) => (all[i] && v.twin && !v.twin.lost ? see(v.twin).catch(or(null)) : null)), there = [...all, ...twins].filter(Boolean);
  const passing = there.filter((s) => s.soon);
  if (there.every((s) => s.soon || s.calm) && new Set(passing.map((s) => s.soon.at)).size === 1) for (const s of passing) for (const k of ['lines', 'controls']) s.snap[k].push(...s.soon[k]);
  return all.map((s, i) => (twins[i] ? { ...s, also: [twins[i]], hold: { ...s.hold, held: Object.fromEntries(Object.entries(s.hold.held).map(([k, x]) => [k, x.exact === twins[i].hold.held[k]?.exact ? x : { ...x, chance: true }])) } } : s));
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
  const all = await Promise.allSettled(list.map(async (x, i) => fn(x, i))), bad = all.find((r) => slip(r.reason)) ?? all.find((r) => r.status === 'rejected');
  if (bad) throw bad.reason;
  return all.map((r) => r.value);
};

/** What each side does, not only looks at: one after the other where they change the same data (`turns`, drive.js); `flip`: the last one first. */
async function inTurn(vs, fn, flip = false) {
  if (!vs[0]?.side.turns) return each(vs, fn);
  const out = [], order = [...vs.entries()]; let bad = null;
  for (const [i, v] of flip ? order.reverse() : order) try { out[i] = await fn(v, i); } catch (e) { if (!bad || slip(e)) bad = e; }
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
  // One that only the old version has, and one that only the new one has: the same file when both are made from the same
  // files of the project, or when no other is left. Of the rest nobody knows, and what hangs on their dice is chance.
  if (gone.length && come.length) {
    const from = await each([[vs[0], gone], [vs[1], come]], ([v, l]) => Promise.all(l.map((k) => v.madeOf(k)))), pairs = [];
    const alike = (i, j) => from[0][i].some((p) => from[1][j].includes(p)), ofGone = (i) => come.flatMap((_, j) => (alike(i, j) ? [j] : [])), ofCome = (j) => gone.flatMap((_, i) => (alike(i, j) ? [i] : []));
    for (const i of gone.keys()) { const l = ofGone(i); if (l.length === 1 && ofCome(l[0]).length === 1) pairs.push([i, l[0]]); }
    const left = [gone, come].map((l, s) => [...l.keys()].filter((i) => !pairs.some((p) => p[s] === i)));
    if (left.every((l) => l.length === 1)) pairs.push(left.map((l) => l[0]));
    for (const [i, j] of pairs) for (const v of vs) v.side.names.set(come[j], gone[i]);
    if (pairs.length) return apart('dice');
  }
  const rolls = [...new Set([...b.keys(), ...h.keys()])].filter((k) => b.get(k) !== h.get(k));
  if (!rolls.length) return;
  const known = rolls.every((k) => vs.every((v) => v.side.chance.has(k)));
  for (const v of vs) for (const k of rolls) v.side.chance.add(k);
  if (!known || vs.some((v) => !v.twin || v.twin.lost)) apart('dice');
}
/** How much is known of these sides that a page opened now goes by: as long as that grows, once more is worth it. @returns {number} */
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

/** Those who share something: many are `at` it at once; who changes it for all is `alone` with it, when the others are done and before the next begin. */
export function sharing() {
  let last = Promise.resolve(); const here = new Set();
  return {
    async at(fn) { for (let was = null; was !== last;) await (was = last); const p = fn(); here.add(p); try { return await p; } finally { here.delete(p); } },
    async alone(fn) { const before = last; let done; last = new Promise((ok) => { done = ok; }); await before; await Promise.allSettled([...here]); try { return await fn(); } finally { done(); } },
  };
}

/**
 * A way from the start, on both sides at once: { ends: [what each shows, or null], before: [the same one step earlier],
 * failed: [the step a side could not do, or null], parted: the lines of the change that ran on the last side when the two
 * came to show or hold something different, as [{ file, line }] }; it takes a look after every step, so not without `cause`.
 * left: how much time there is; it is looked at before every step, and a way that is broken off shows nothing (`over`).
 * known: where something was seen to vary before (Known). flip: the last side does each thing first (inTurn).
 * through: all lines of the change that ran in the step at which they parted, as 'path:line'; none, when nothing of it ran
 * there and `parted` only says what ran before. shadow: these windows have other dice themselves (level). other: which other dice a shadow has (level).
 */
export async function both(sides, ...how) {
  for (;;) { const known = learnt(sides), r = await once(sides, ...how); if (r.over || r.apart !== 'dice' || learnt(sides) === known) return r; }
}
async function once(sides, route, acts, { cause = true, fresh = false, known = null, flip = false, other = 1, shadow = 0, hears = 'all', left = () => Infinity } = {}) {
  const vs = await each(sides, (s) => s.window({ fresh, shadow })), failed = vs.map(() => null), errors = vs.map(() => null);
  let ends = vs.map(() => null), before = ends, parted = null;
  const called = [], agreed = new Set(), off = () => ({ ends: vs.map(() => null), before: vs.map(() => null), failed, errors, parted: [], through: [], apart: vs[0].apart, acts, over: true });
  // The step at which the sides part, on the screen or in what they hold, names the cause: of the changed lines that ran
  // in it, those that ran in no step where the two still agreed, if there are such.
  const watch = async () => {
    if (!cause || parted || failed.some((x) => x !== null) || vs.length < 2) return null;
    const now = await look(vs, (v, i) => one(v, i, see)), [b, h] = now, ran = vs[1].did.ran;
    if (!b || !h) return now;
    const held = differentlyHeld(b, h), { c } = versus(b, h, alone(acts), known);
    if (c || held.length) { const own = ran.filter((l) => !agreed.has(l)), lines = own.length ? own : ran, at = lines.length ? lines : h.change.ran, is = at.length ? { at: causesOf(at, held), lines } : null; parted = is; } else for (const l of ran) agreed.add(l);
    return now;
  };
  const one = async (v, i, fn, n = 0) => { if (failed[i] !== null) return null; try { return await fn(v); } catch (e) { raise(e); failed[i] ??= n; errors[i] = String(e.message ?? e).split('\n')[0]; return null; } };
  try {
    for (const v of vs) Object.assign(v, { other, hears, solo: false });
    await each(vs, (v, i) => one(v, i, () => enter(v, route)));
    const even = () => (failed.every((x) => x === null) ? level(vs) : null);
    await even();
    let now = await watch();
    for (const [n, a] of acts.entries()) {
      if (left() <= 0) return off();
      // what the thing is called now: on a shorter way it can say something else
      if (a.path && a.text) called[n] = await vs[0].ev((p) => { const e = window.__wrkrParts.find(p); return (e?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 120); }, a.form?.submit?.path ?? a.path).catch(() => '') || a.text;
      if (n === acts.length - 1) before = now ?? await look(vs, (v, i) => one(v, i, see));
      await inTurn(vs, (v, i) => one(v, i, async () => { if (a.alone && i === 0) return; if (!(await go(v, a, { passing: !cause && n < acts.length - 2 }))) { failed[i] = n; if (covered.has(v.page)) errors[i] = 'something else lies on it'; } }, n), flip);
      if (!alone(acts.slice(0, n + 1))) await even(); else for (const v of vs) v.solo = true;
      now = await watch();
    }
    ends = now ?? await look(vs, (v, i) => one(v, i, see));
    return { ends, before, failed, errors, parted: parted?.at ?? causesOf(vs.at(-1).change?.ran ?? []), through: parted?.lines ?? [], apart: vs[0].apart, acts: acts.map((a, n) => (called[n] ? { ...a, text: called[n] } : a)) };
  } finally { await each(vs, (v, i) => sides[i].back(v)); }
}

// ---- a state seen more than once ----
/** All that was seen of a state: it, and `also`, the same in further windows. */
const runsOf = (s) => [s, ...(s.also ?? [])];
/** One state out of several looks at it, of one version after the same steps, the first one first; or null. */
export function seenAs(list) {
  if (!list.length || !list.every(Boolean)) return null;
  const [x] = list, [, ...also] = list.flatMap(runsOf), waited = [...new Set(list.flatMap((s) => s.waited ?? [s.waits ?? '']))];
  return { ...x, also, apart: list.find((s) => s.apart)?.apart ?? null, waited, waits: waited.join(', then ') };
}
/** Where each line and each control of a page stands: the first of the texts not yet used that is written in it. */
const spots = new WeakMap(), spotsOf = (snap) => {
  if (!spots.has(snap)) {
    const texts = (snap.texts ?? []).map(([t, at]) => [t.toLowerCase(), at]), find = (list, is) => { let from = 0; return list.map((l) => { const t = l.toLowerCase(), i = texts.findIndex(([x], k) => k >= from && is(t, x)); if (i < 0) return null; from = i + 1; return texts[i][1]; }); };
    spots.set(snap, { lines: find(snap.lines, (l, t) => l.includes(t)), controls: find(snap.controls, (l, t) => l === t), title: ['the title'], path: ['the address'], asked: (snap.asked ?? []).map((l) => l.split(/[ ?]/).slice(0, 2).join(' ')) });
  }
  return spots.get(snap);
};
/** A request as words that can be held against each other one by one: what each field of it says is one. */
const inWords = (line) => { const { at, said } = request(line); return [at, ...Object.entries(said).map(([k, v]) => `${k}=${JSON.stringify(v)}`.replace(/ /g, '\u00a0'))].join(' '); };
const KINDS = { lines: (s) => s.lines, controls: (s, other) => s.controls.map(drawn(s, other)), title: (s) => (s.title === undefined ? [] : [s.title]), path: (s) => [s.path], asked: (s) => (s.asked ?? []).map(inWords) }, KEPT = new Set(['controls', 'asked']);

/** A control by what its picture shows and not by where that came from, as far as somebody has it. */
const drawn = (snap, other) => (c) => c.replace(/ picture (\S+)/, (t, at) => { const k = at.split('#')[0], is = snap.pictures?.get(k) ?? other?.pictures?.get(k); return is ? ` picture ${is}` : t; });

/** Texts with their places, [text, place], without those the other version shows as well, wherever. */
const others = (a, b) => { const n = count(b.map(([t]) => t)); return a.filter(([t]) => { const k = n.get(t) ?? 0; n.set(t, k - 1); return k <= 0; }); };
/**
 * The controls of two versions with their looks in one language. A look both have is the same; one that only the new
 * version has, and gives to every control that looked one way before, is that look in other clothes: a style that was
 * changed is no difference here. What is chosen now and was not, or looks like the others all of a sudden, is one.
 * Gives what each new control is then (`as`), and `dressed`: those that look another way for that reason.
 */
const LOOK = / look (\S+)/, bald = (c) => { const i = c.lastIndexOf('"') + 1; return c.slice(0, i) + c.slice(i).replace(LOOK, ''); }, lookOf = (c) => LOOK.exec(c.slice(c.lastIndexOf('"') + 1))?.[1];
export function sameLooks(base, head) {
  const mine = new Set(base.map(lookOf)), theirs = new Set(head.map(lookOf)), is = new Map(), taken = new Set(), others = new Map();
  for (const c of head) (others.get(bald(c)) ?? others.set(bald(c), []).get(bald(c))).push(lookOf(c));
  for (const c of base) { const x = lookOf(c), y = others.get(bald(c))?.shift(); if (x && y && !theirs.has(x) && !mine.has(y) && !is.has(y) && !taken.has(x)) { is.set(y, x); taken.add(x); } }
  return { as: (c) => (is.has(lookOf(c)) ? c.slice(0, c.lastIndexOf('"') + 1) + c.slice(c.lastIndexOf('"') + 1).replace(LOOK, ` look ${is.get(lookOf(c))}`) : c), dressed: [...new Set(head.filter((c) => is.has(lookOf(c))).map((c) => /"(.*)"/.exec(c)?.[1] || c.split(' ')[0]))] };
}
/** Where piece i of a kind stands, on that page: as Known has it. */
const placeOf = (snap, k, i) => { const x = spotsOf(snap)[k][i]; return x && `${snap.path} ${k} ${x}`; };
/**
 * What two versions show, each of them seen once or more (snap, or a list of them), beside each other: { d, open, varies }.
 * d: what differs, or null; open and varies as in versus.js, with the place on the page (`at`). known: where something was
 * seen to vary before: that is among `varies`, and no part of d.
 */
export function beside(base, head, known = null) {
  const B = [base].flat(), H = [head].flat(), two = [B[0], H[0]], [b, h] = two, { as } = sameLooks(b.controls, h.controls), open = [], varies = [], r = {};
  for (const [k, of] of Object.entries(KINDS)) {
    const its = [B.map((s) => of(s, h)), H.map((s) => of(k === 'controls' ? { ...s, controls: s.controls.map(as) } : s, b))], own = new Map();   // (what is held against each other, and how the page has it)
    if (KEPT.has(k)) for (const [side, runs] of [B, H].entries()) for (const [n, s] of runs.entries()) its[side][n].forEach((t, i) => own.set(t, (s[k] ?? [])[i]));
    const say = (l) => l.map((t) => own.get(t) ?? t), at = ({ i, j }) => (i === null ? null : spotsOf(b)[k][i]) ?? (j === null ? null : spotsOf(h)[k][j]) ?? null;
    known?.compared(its.flat(2).length);
    const moves = known && ((side, i, order) => known.has(placeOf(two[side], k, i), its[side][0][i], order));
    r[k] = against(...its, moves && Object.assign(moves, { never: (side, i, n, m) => known.never(side, placeOf(two[side], k, i), its[side][0][i], n, m) }));
    for (const [to, list] of [[open, r[k].open], [varies, r[k].varies]]) to.push(...list.map((x) => ({ was: say(x.was), now: say(x.now), at: at(x), ...(x.one ? { one: true } : {}), ...(x.near ? { near: true } : {}) })));
  }
  const gaveUp = wrongs(B.map((s) => s.gaveUp ?? []), H.map((s) => s.gaveUp ?? []), true);
  open.push(...gaveUp.open);
  if (r.asked.order) open.push({ why: 'order', was: [r.asked.order.base.map((x) => b.asked[x.i]).join(', then ')], now: [r.asked.order.head.map((x) => h.asked[x.i]).join(', then ')], at: 'the order of its requests' });
  return { d: differs(b, h, as, r, gaveUp.sure), open, varies };
}
/** What only one of two pages has, of each kind (against), as one difference; or null. */
function differs(b, h, as, r, gaveUp) {
  const at = (k, side, i) => spotsOf(side ? h : b)[k][i] ?? null, said = (l) => l.map((x) => x.t), one = (k) => (r[k].base.length || r[k].head.length ? { base: KINDS[k](b)[0], head: KINDS[k](h)[0] } : null);
  const ctrlBase = r.controls.base.map((x) => b.controls[x.i]), ctrlHead = r.controls.head.map((x) => as(h.controls[x.i])), path = one('path'), title = one('title');
  // (The same words in another order; of the controls, whose names are words as well, only where the words are not.)
  const [kind, moved] = r.lines.order ? ['lines', r.lines.order] : ['controls', r.controls.order], texts = (l, s) => (kind === 'lines' ? said(l) : l.map((x) => s.controls[x.i])), order = moved && { base: texts(moved.base, b), head: texts(moved.head, h), at: common([...moved.base.map((x) => at(kind, 0, x.i)), ...moved.head.map((x) => at(kind, 1, x.i))]) };
  const asked = r.asked.base.length || r.asked.head.length ? { base: r.asked.base.map((x) => b.asked[x.i]), head: r.asked.head.map((x) => h.asked[x.i]) } : null;
  if (!r.lines.base.length && !r.lines.head.length && !ctrlBase.length && !ctrlHead.length && !path && !title && !order && !asked && !gaveUp.length) return null;
  const x = b.texts ?? [], y = (h.texts ?? []).map(([t, p]) => [as(t), p]), loosely = [[r.lines.base, r.lines.head, said], [r.controls.base, [], (l) => l.map((x) => b.controls[x.i])], [[], r.controls.head, (l) => l.map((x) => as(h.controls[x.i]))]].flatMap(([p, q, of]) => of([...p, ...q].filter((l) => l.loosely)));
  return { onlyBase: said(r.lines.base), onlyHead: said(r.lines.head), controlsBase: ctrlBase, controlsHead: ctrlHead, path, at: [...others(x, y), ...others(y, x)], ...(title ? { title } : {}), ...(order ? { order } : {}), ...(loosely.length ? { loosely } : {}), ...(asked ? { asked } : {}), ...(gaveUp.length ? { gaveUp } : {}) };
}
/** What differs between two renders of one state, or null when nothing does. */
export const diffSnaps = (base, head) => beside(base, head).d;
/** The part of the page all these places are in. */
const common = (places) => { const [first, ...rest] = places.filter(Boolean).map((p) => p.split(' > ')); if (!first) return null; let n = first.length; for (const p of rest) { let i = 0; while (i < n && p[i] === first[i]) i++; n = i; } return first.slice(0, n).join(' > ') || null; };
const PROBLEMS = ['thrown', 'console', 'failed'], errorAt = (s, k, text) => `${s.snap.path} ${k} ${text}`;
/**
 * Of several looks at both versions those that can be held against each other: gone through with the same known of what goes
 * on for good on a page, as the last of them. Until that is known a page is waited for longer, and stands at another moment.
 */
export const alike = (looks) => { const last = looks.at(-1); return looks.filter((ends) => ends.every((s, i) => s && s.knew !== null && s.knew === last[i]?.knew)); };
/** Where two states, each seen more than once, showed something else each time is known from now on. (Not from one that parted from the other: it may only have stood at another moment. Nor where a version had changed what both look at in between: that the next look shows more was done by the steps, and is no change by itself.) */
/** @param {Known} known */
export function learn(known, b, h) {
  for (const [side, s] of [b, h].entries()) {
    const all = runsOf(s).filter((x) => !x.apart && x.knew === s.knew), runs = all.map((x) => x.snap);
    if (new Set(all.map((x) => x.data)).size > 1) continue;
    // (An error with another word in it each time is there each time. One is another by itself when it once was there and once was not.)
    for (const k of PROBLEMS) { const had = all.map((x) => (x.problems?.[k] ?? []).map(sameAddress)), l = had.map((r) => r.filter((t) => !had.every((o) => o.includes(t))).sort()); if (l.some((r) => !r.length)) known.learn(side, l, (n, i) => errorAt(all[n], k, l[n][i])); }
    for (const [k, of] of Object.entries(KINDS)) known.learn(side, runs.map((x) => of(x)), (n, i) => placeOf(runs[n], k, i));
  }
}

/** Did every look at a state show the same? */
const still = (s) => { const [a, ...more] = runsOf(s).map((x) => JSON.stringify([Object.values(KINDS).map((of) => of(x.snap)), PROBLEMS.map((k) => (x.problems?.[k] ?? []).map(sameAddress))])); return more.every((x) => x === a); };

export { blankOwn, newProblems } from './own-address.js';
import { blankOwn, newProblems, sameAddress } from './own-address.js';
/** What went wrong in the new version each time and never in the old one, as { h, open }. often: how often counts (versus.js). */
function troubles(b, h, often) {
  const p = {}, open = [];
  for (const k of PROBLEMS) { const [x, y] = [b, h].map((s) => runsOf(s).map((r) => (r.problems?.[k] ?? []).map(sameAddress))), r = wrongs(x, y, often), all = runsOf(h).flatMap((s) => s.problems?.[k] ?? []); p[k] = r.sure.map((t) => all.find((o) => sameAddress(o) === t)); open.push(...r.open); }
  return { h: p, open };
}
/** What went wrong only in the new version, in words: each as far as the place where it parts from what went wrong before. */
const wrong = ({ h, had = [] }) => { const l = [...h.thrown, ...h.failed, ...h.console]; return `${l.slice(0, 3).map((x) => around(x, had, 300)).join('; ')}${l.length > 3 ? ` and ${l.length - 3} more` : ''}`; };
const hasNew = (p) => !!(p.thrown.length || p.failed.length || p.console.length);

/** What a state has to show to be as the old version was, in what differed: each line and control with how often, and the address; null when only a request differed. */
export function asBefore(base, d) {
  // (A line in which something is another each time cannot be asked for as it was.)
  const once = (l) => !d.loosely?.includes(l), times = (all, of) => [...new Set(of)].filter(once).map((x) => [x, all.filter((y) => y === x).length]);
  const must = { lines: times(base.lines, [...d.onlyBase, ...d.onlyHead]), controls: times(base.controls, [...d.controlsBase, ...d.controlsHead]), ...(d.path ? { path: d.path.base } : {}), ...(d.title ? { title: d.title.base } : {}), ...(d.order?.base.every(once) ? { order: d.order.base } : {}) };
  return must.lines.length || must.controls.length || must.path || must.title || must.order ? { do: 'expect_as_before', ...must } : null;
}
/** The words of a step like that which do not hold in this state, or null. */
export function notAsBefore(snap, { lines = [], controls = [], path = null, title = null, order = null }) {
  for (const [list, all, what] of [[lines, snap.lines, ''], [controls, snap.controls, 'control ']]) for (const [x, n] of list) { const now = all.filter((y) => y === x).length; if (now !== n) return `${what}"${short(x, 80)}" is there ${now} time${now === 1 ? '' : 's'}, not ${n}`; }
  if (order) { const now = [snap.lines, snap.controls].map((l) => l.filter((x) => order.includes(x))).find((l) => l.length >= order.length); if (now?.join('\n') !== order.join('\n')) return `the order is another: ${quoted(now ?? [], order)}, not ${quoted(order, now ?? [])}`; }
  if (title !== null && snap.title !== title) return `the title of the page is "${short(snap.title, 80)}", not "${short(title, 80)}"`;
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
  const say = (c) => last(last(c, / picture \S+/), LOOK), bare = (c) => last(c, ` ${UNDER}`), under = d.controlsHead.filter((c) => c !== bare(c) && d.controlsBase.includes(bare(c))), free = d.controlsBase.filter((c) => c !== bare(c) && d.controlsHead.includes(bare(c)));
  d = { ...d, controlsBase: d.controlsBase.filter((c) => !free.includes(c) && !under.some((u) => bare(u) === c)), controlsHead: d.controlsHead.filter((c) => !under.includes(c) && !free.some((u) => bare(u) === c)) };
  const own = (list, lines) => list.filter((c) => !lines.includes(/^\S+ "(.*)"(?: → .*)?$/.exec(say(c))?.[1]));
  const was = own(d.controlsBase, d.onlyBase), now = own(d.controlsHead, d.onlyHead), same = was.filter((c) => now.some((x) => x !== c && say(x) === say(c))), other = same.filter((c) => now.some((x) => x !== c && last(x, LOOK) === last(c, LOOK))).map(say), drawn = same.map(say), of = (list, others) => some(list.map(say).filter((c) => !drawn.includes(c)), (c) => around(c, others.map(say), 160)), sent = (l, others) => some(l, (x) => around(x, others, 200)) || 'nothing';
  const [gone, come] = [of(was, now), of(now, was)], names = (l) => some([...new Set(l.map((c) => say(bare(c))))], (c) => around(c, [], 160));
  return [
    d.path ? `it ends at ${d.path.head} (before: ${d.path.base})` : null,
    d.title ? `the title of the page is "${around(d.title.head, [d.title.base], 160)}" (before: "${around(d.title.base, [d.title.head], 160)}")` : null,
    d.order ? `the order is another: before ${quoted(d.order.base, [])}; now ${quoted(d.order.head, [])}` : null,
    d.asked ? `it tries to send ${sent(d.asked.head, d.asked.base)} (before: ${sent(d.asked.base, d.asked.head)})` : null,
    d.gaveUp ? `it sent ${some(d.gaveUp, (x) => short(x, 200), '; ')} (before, none was given up)` : null,
    gone && come ? `instead of ${gone} there is ${come}` : gone ? `${gone} is gone` : come ? `${come} is new` : null,
    under.length ? `nobody can press ${names(under)} any more: something lies on ${under.length > 1 ? 'them' : 'it'}, or it does not take a press` : null,
    free.length ? `${names(free)} can be pressed now, and could not before` : null,
    other.length ? `${names(other)} ${other.length > 1 ? 'look' : 'looks'} different` : null,
    drawn.length > other.length ? `${names(drawn.filter((c) => !other.includes(c)))} has another picture` : null,
  ].filter(Boolean);
};
/** What was seen some times and other times not, as it was each time. */
const describeOpen = (open) => some(open, ({ was, now }) => `before ${quoted(was, now)}; now ${quoted(now, was)}`, ' | ');
/** What a difference is written down as when it is seen (seen.js). where: said behind the page (signed out). */
export const noted = (r, where = '') => ({ after: `${actionsText(r.acts ?? [])} on ${r.route}${where}`, what: `${r.d ? describeDiff(r.d) : r.kind === 'gone' ? 'cannot be done any more' : r.kind === 'open' ? describeOpen(r.open) : wrong(r)}`, lines: r.did ?? [], route: r.route, acts: r.acts });
export const describeDiff = (d) => [
  d.onlyBase.length ? `before, the page showed ${quoted(d.onlyBase, d.onlyHead)}` : null,
  d.onlyHead.length ? `${d.onlyBase.length ? 'now it shows' : 'the page now shows'} ${quoted(d.onlyHead, d.onlyBase)}` : null,
  ...besidesWords(d),
].filter(Boolean).join('; ');
/** A step that did something and does nothing now: what it did. */
const describeDead = (d, act) => `${actionText(act)}: nothing happens now. Before, ${[d.onlyBase.length ? `it made the page show ${quoted(d.onlyBase, d.onlyHead)}` : null, d.onlyHead.length ? `${quoted(d.onlyHead, d.onlyBase)} went away` : null].filter(Boolean).join(' and ') || `the page changed (${besidesWords(d).join('; ')})`}`;

/** A request in its parts. */
const request = (line) => { const [method, to = '', ...rest] = line.split(' '), [path, query = ''] = to.split('?'); let body = rest.join(' '); try { body = JSON.parse(body); } catch { /* one value */ } return { method, way: path.split('/'), at: `${method} ${path}`, said: { ...Object.fromEntries(new URLSearchParams(query)), ...(body && typeof body === 'object' ? body : { '': body }) } }; };
/**
 * What differs between the requests of two versions, without what was typed: that one is missing, or in a request to the
 * same address the names of the fields that say something else. Two addresses that are the same but for one part of the
 * way (a number, a name) are one address with another part in it.
 */
export function requests(asked) {
  if (!asked) return [];
  const head = asked.head.map(request), out = [], pairs = [], alone = [];
  for (const b of asked.base.map(request)) { const i = head.findIndex((h) => h.at === b.at); if (i < 0) alone.push(b); else pairs.push([b, ...head.splice(i, 1)]); }
  for (const b of alone) {
    // (the host is the first part)
    const same = (h) => (h.method === b.method && h.way.length === b.way.length && h.way[0] === b.way[0] ? h.way.filter((w, i) => i && w && w === b.way[i]).length : 0), h = head.reduce((x, y) => (same(y) > (x ? same(x) : 0) ? y : x), null);
    if (!h) { out.push(`not sent ${b.at}`); continue; }
    head.splice(head.indexOf(h), 1);
    b.at = `${b.method} ${b.way.map((w, i) => (w === h.way[i] ? w : VARIES)).join('/')}`;
    out.push(`${b.at} itself`); pairs.push([b, h]);
  }
  for (const [b, h] of pairs) {
    for (const k of new Set([...Object.keys(b.said), ...Object.keys(h.said)])) if (JSON.stringify(b.said[k]) !== JSON.stringify(h.said[k])) out.push(`${b.at} ${k}`);
  }
  return [...out, ...head.map((h) => `now sent ${h.at}`)].sort();
}
/**
 * Where a difference is: the places on the page that say or show something else, and the requests. What cannot be laid to
 * a place (a dialog, words that were there for a moment) is itself. The words are not asked, nor the numbers in them: two
 * totals that are wrong in one place are one thing, and a total and a date never are, however alike they look.
 */
export const shows = ({ d, kind, h, act, step, open }) => {
  if (kind === 'open') return [...new Set(open.map((x) => (x.at ? `open at ${x.at}` : `open ${x.now[0]}`)))];
  if (kind === 'gone') return [`cannot do ${(step ?? act)?.path}`];
  if (kind === 'errors') return [...h.thrown, ...h.failed, ...h.console];
  const within = (l) => { const t = l.toLowerCase(), at = (d.at ?? []).filter(([x]) => t.includes(x.toLowerCase())); return at.length ? at.map(([, p]) => `at ${p}`) : [l]; };
  return [...new Set([d.onlyBase, d.onlyHead, d.controlsBase, d.controlsHead].flat().flatMap(within)), ...requests(d.asked), ...(d.gaveUp ?? []), ...(d.path ? ['the address'] : []), ...(d.title ? ['the title'] : []), ...(d.order ? [`the order in ${d.order.at ?? d.order.base.join(' / ')}`] : [])];
};
/** A kind of difference is known by where it is. Through which changed lines it came is asked beside it (settle, reach.js). */
export const kindOf = (r) => JSON.stringify([r.kind, shows(r).sort()]);

/** Can the two be held against each other? Only at the same moment, with the same dice, and when they wait for the same (level). */
export const sameMoment = (b, h) => !b.apart && !h.apart && (b.waits ?? '') === (h.waits ?? '');
/** Was something done on the way that only the new version has? Then the old one stands where it was, and only what goes wrong counts. */
export const alone = (acts) => acts.some((a) => a.alone);
/**
 * What is different between two sides that did the same, each of them seen once or more (seenAs): { c, varies }. c: null, or
 * { kind, d, h, open }, kind being 'state', 'errors', or 'open' where only some of what was seen speaks for a difference;
 * varies: what is another each time in both, or differs where that was seen before (known). Where they cannot be held against each other only what goes wrong in the new
 * version counts, unless the old one stands at an earlier moment, or waits for something the new one has: it may still come
 * there.
 */
export function versus(b, h, alone = false, known = null) {
  const parted = !sameMoment(b, h), had = runsOf(b).flatMap((s) => (s.problems ? Object.values(s.problems).flat() : [])), none = { c: null, varies: [] };
  const only = (often, more = []) => {
    const p = troubles(b, h, often), moves = (k) => (t) => known?.has(errorAt(h, k, sameAddress(t)), sameAddress(t)), unsure = PROBLEMS.flatMap((k) => p.h[k].filter(moves(k)));
    if (unsure.length) { for (const k of PROBLEMS) p.h[k] = p.h[k].filter((t) => !moves(k)(t)); p.open.push({ why: 'moves', was: ['not there'], now: unsure }); }
    p.h.failed.push(...more); return hasNew(p.h) ? { kind: 'errors', d: null, h: p.h, had, open: p.open } : p.open.length ? { kind: 'open', d: null, h: p.h, had, open: p.open } : null;
  };
  // One version got its answer and the other never did: that is no matter of time any more.
  const hangs = parted ? (h.hangs ?? []).filter((k) => b.came?.includes(k) && !b.hangs.includes(k)) : [];
  if (hangs.length) return { ...none, c: { ...only(false, hangs.map((k) => `${k} → no answer in ${ANSWER_MS / 1000} seconds`)), hang: true } };
  const aside = (why, p) => ({ why, was: ['not there'], now: [...p.h.thrown, ...p.h.failed, ...p.h.console] }), calm = () => ({ thrown: [], console: [], failed: [] });
  if (parted && !alone && (b.at < h.at || (b.waits && b.waits !== h.waits))) { const e = only(false); return e ? { ...none, c: { ...e, kind: 'open', h: calm(), open: [...(hasNew(e.h) ? [aside('moment', e)] : []), ...e.open] } } : none; }
  if (alone || parted) return { ...none, c: only(false) };
  const { d, open, varies } = beside(runsOf(b).map((s) => s.snap), runsOf(h).map((s) => s.snap), known), e = only(true);
  // (What follows from a request only the new version makes, and the wrkr did not let through, may not be its fault.)
  if (d?.asked?.head.length && e && (e.h.thrown.length || e.h.console.length)) { e.open.push(aside('request', { h: { ...e.h, failed: [] } })); Object.assign(e.h, { thrown: [], console: [] }); }
  if (!d) return { c: e && hasNew(e.h) ? { ...e, open: [...open, ...e.open] } : open.length || e ? { kind: 'open', d: null, h: { thrown: [], console: [], failed: [] }, had, open: [...open, ...e?.open ?? []] } : null, varies };
  return { c: { kind: 'state', d, h: e?.h ?? { thrown: [], console: [], failed: [] }, had, open: [...open, ...e?.open ?? []] }, varies };
}
/** The difference alone. */
export const compare = (b, h, alone, known) => versus(b, h, alone, known).c;
/** What was seen, as something that is the same as long as one look more says nothing new. */
const shapeOf = ({ c, varies }) => JSON.stringify([c && [c.kind, c.d, c.h, c.open.map((x) => x.at)], varies.map((x) => x.at)]);

/**
 * The differences seen on the way, told. raw: [{ route, acts, long?, kind, d, h, act, change }] (reach.js); `long` is the way
 * it was really seen on, when `acts` is a shorter one. The same change shows in many states ("1 items left", "2 item
 * left"): one kind is one difference, told by the shortest way.
 * A difference counts only when it shows again in windows nobody has used, and is no difference of one version with
 * itself: the same steps are done again on both, as often as that still says something new, and what each version shows by
 * itself is held against the other (versus.js).
 * One break also shows in many kinds (each Delete button, each list after it): of those that come through the same changed
 * lines, beyond the ones that run whenever the screen opens, one that shows nothing the others did not show is counted
 * with them. One that shows something else is tried and told by itself: it may be another break.
 * kept: the app's server keeps what it is sent: the apps are started anew before each time. Where a server was only
 * written to, that is tried when a way shows nothing, or something else in the next look: what the first look sent may stand
 * there then, so that says nothing of what changes by itself, and its words are not those of the steps that are told.
 * known: where something was seen to vary, in the walk and in every look taken here (Known): nothing there is told.
 * ledger: where all that was seen has its entry (seen.js; `entry` of a raw one). Every one of them has its end there, also
 * what is no finding: the reason stands with it.
 * Returns [{ id, name, route, actions, states, kind, diff?, base, head, entries }].
 */
export async function settle({ sides, raw, always = new Set(), known = new Known(), ledger = new Seen(), kept = false, where = '', left = () => Infinity, wide = 2, log = () => {}, both: gone = both }) {
  const t0 = Date.now(), groups = new Map(), byWay = new Map(), out = [];
  const through = (r) => (r.did ?? r.change?.ran ?? []).filter((l) => !always.has(l)).sort().join();
  for (const r of raw) { const k = `${kindOf(r)} ${through(r)}`; r.entry ??= ledger.take(k, noted(r, where)); (groups.get(k) ?? groups.set(k, []).get(k)).push(r); }
  const shortest = (a, b) => a.acts.length - b.acts.length, early = (members) => members.find((m) => m.sure)?.sure ?? null;
  // (On data both change, what a version made itself is its own; everything else the other one has been at as well.)
  const own = (r) => (sides[0].turns && !r.acts.some((a) => a.made) ? 1 : 0);
  for (const members of groups.values()) { members.sort((a, b) => own(a) - own(b) || shortest(a, b)); const k = through(members[0]); (byWay.get(k) ?? byWay.set(k, []).get(k)).push(members); }

  // An app that keeps its data on its server shows it only on a server as it was at first.
  const renew = () => Promise.all(sides.map((s) => s.again())), turns = sides[0].turns, servers = sharing(), renewable = sides.every((s) => s.ours && s.app) && !turns;
  let anew = kept && renewable;
  // (Several are tried at once, and each goes by what `anew` was when it began: what another one finds out meanwhile says nothing about the looks it has.)
  const again = async (m, acts, how) => {
    const had = anew, c = await shown(m, acts, how);
    if (c || had || !renewable || !m.sent) return c;
    anew = true;
    const then = await shown(m, acts, how);
    anew = !!then;
    return then;
  };
  /** What each version showed in some runs, and where that was: also what comes of no difference is written down. */
  const held = (rs, acts) => { const two = [0, 1].map((i) => seenAs(rs.map((r) => r.ends[i]))); if (rs.every((r) => r.ends[1])) learn(known, two[0], two[1]); return { two, ...versus(...two, alone(acts), known) }; };
  const aside = ({ c, varies, two: [b, h] }, m, acts) => {
    const more = { at: b.snap.path, route: m.route, acts, after: `${actionsText(acts)} on ${m.route}${where}`, lines: [...new Set([...b.did?.ran ?? [], ...h.did?.ran ?? []])], ran: m.sent || kept || [b, h].some((s) => runsOf(s).some((x) => x.change?.ran.length > 0)) };
    m.places = ledger.varies(varies, more);
    if (c?.kind === 'open') for (const x of c.open) { for (const w of x.was) m.entry.was.add(w); for (const w of x.now) m.entry.now.add(w); } else ledger.between(c?.open ?? [], more);
  };
  /** Does it show by this way? { kind, d, h, dead, ... } as it shows now, or null, and then `m.why` says why not (seen.js). once: the steps are done one time, for finding a shorter way. */
  const shown = async (m, acts, { once = false, room = left } = {}) => {
    const no = (why) => { m.why = why; return null; };
    // (The first time the values of the changed lines are read, for the cause; after that nothing is asked: what shows only where somebody looks is no difference of the app.)
    // (An answer that never came is waited for once more: the first time may have been bad luck. Each time a shadow has
    // other dice, and where no shadow could stand beside them all of it has. On data both change they take turns at going first.)
    // (Several differences are tried at once, against the same two servers: one that needs them anew takes them away from the others.)
    const mine = anew, one = (n, shadow = 0) => (mine ? servers.alone(async () => { await renew(); return run(n, shadow); }) : servers.at(() => run(n, shadow))), run = async (n, shadow) => { if (m.hang && !once) for (const s of sides) s.never.clear(); return gone(sides, m.route, acts, { cause: !once, fresh: !once, known, flip: turns && n % 2 === 1, other: n + 2, shadow, hears: n || once ? 'nothing' : 'values', left: room }); }, began = Date.now();
    // (Twice on a server that keeps what the first time left there is not the same twice.)
    const single = once || (kept && !mine && !turns), rs = single ? [await one(0)] : mine || turns ? [await one(0), await one(1)] : await Promise.all([one(0), one(1)]), dice = rs[0].apart === 'dice';
    if (rs.length > 1 && dice) rs[1] = await one(1, 3);
    if (rs.some((x) => x.over)) return no('time');
    const last = acts.at(-1), [r] = rs, took = Date.now() - began;   // took: what it takes to go this way once
    if (sides.length === 1) { const b = seenAs(rs.map((x) => x.ends[0])), h = b && troubles({}, b, true).h; return h && hasNew(h) ? { kind: 'errors', d: null, h, open: [], acts: r.acts, parted: r.parted, lines: r.through, by: '' } : no('again'); }
    // What the walk itself saw by these very steps is a look like the others. (Not where it got there by other steps, on a
    // server that keeps what it was sent, or at another moment: there something else may stand for a reason.)
    const same = !once && acts === m.acts && !m.sent && !turns && (!m.long || (m.long.length === acts.length && m.long.every((a, i) => a === acts[i]))), seen = (good) => (same ? m.looks ?? [] : []).filter((ends) => ends.every((s, i) => s && good[i] && s.knew === good[i].knew && s.at === good[i].at && sameMoment(s, good[i]))).map((ends) => ({ ends }));
    let now;
    for (let was = null; ;) {
      if (rs.some((x) => x.failed[0] !== null)) { if (process.env.WRKR_DEBUG) { const x = rs.find((r) => r.failed[0] !== null), n = x.failed[0]; log(`      by ${acts.length} steps the old version could not be brought to do step ${n + 1}, ${actionsText(acts.slice(n, n + 1)).slice(0, 80)}: ${x.errors[0] ?? 'it is not there'}`); } return no('steps'); }
      const at = rs.map((x) => x.failed[1]);
      if (at.some((x) => x !== null)) return at.every((x) => x === at[0]) ? { kind: 'gone', d: null, open: [], step: acts[at[0]] ?? last, at: at[0], error: r.errors[1], acts: r.acts, parted: r.parted, lines: r.through, by: '' } : no('between');
      if (!rs.every((x) => x.ends[0] && x.ends[1])) return no('steps');
      // (A look taken before it was known what goes on for good there is none like the others: once more for it.)
      const good = single ? rs : alike(rs.map((x) => x.ends)).map((ends) => ({ ends }));
      if (!single && good.length < 2) { if (left() <= 0) return no('time'); rs.push(await one(rs.length, dice ? rs.length + 2 : 0)); if (rs.at(-1).over) return no('time'); continue; }
      if (m.sent && renewable && !mine && [0, 1].some((i) => { const s = seenAs(good.map((r) => r.ends[i])); return s && !still(s); })) return no('varies');
      now = held([...good, ...seen(good[0].ends)], acts);
      // One run more, as long as the last one has shown something about them that nobody knew.
      const is = shapeOf(now); was ??= shapeOf(good.length > 1 ? held([good[0], ...seen(good[0].ends)], acts) : now);
      const near = now.varies.some((x) => x.near);
      if (is === was && !near) break;
      if (left() <= 0) { if (near && !once) aside(now, m, acts); return no('time'); }
      was = is; rs.push(await one(rs.length, dice ? rs.length + 2 : 0)); if (rs.at(-1).over) return no('time');
    }
    const { c, varies, two: [b, h] } = now;
    if (!once) aside(now, m, acts);
    if (!c || c.kind === 'open') return no(c ? c.open.every((x) => x.why === c.open[0].why) && c.open[0].why || 'between' : varies.length ? 'varies' : 'again');
    // (One look cannot tell what is another each time from a break, and nobody is told of a break that was seen once.)
    if (!once && rs.length + seen(rs[0].ends).length < 2) return no('once');
    // It did something on the base and does nothing now: that is broken, whatever the change meant to do.
    const [b0, h0] = [0, 1].map((i) => seenAs(rs.map((x) => x.before[i]))), step = (x, y) => beside(...[x, y].map((l) => runsOf(l).map((s) => s.snap))), stays = (x) => !x.d && !x.open.length, dead = !!last && !alone(acts) && !!b0 && !!h0 && !!step(b0, b).d && stays(step(h0, h));
    return { ...c, took, dead, anew: mine, must: c.d ? asBefore(b.snap, c.d) : null, acts: r.acts, parted: r.parted, lines: [...new Set(rs.flatMap((x) => x.through))], by: through({ change: { ran: [...new Set([...b.change.ran, ...h.change.ran])] } }), answered: b.answered || h.answered, two: [b, h] };
  };
  /** The time there is to look for a shorter way: whatever is told has to be shown once more after a new start, and the walk may still have to go on. */
  const spare = (c) => Math.min(left() - c.took, SHORTER_MS - (Date.now() - t0));
  const like = (m, c) => !!c && c.kind === m.kind && (m.kind !== 'state' || kindOf(c) === kindOf(m));
  /** The same with less: the fewest steps of a way that still show it. The last one is what shows it. */
  const less = async (m, acts, c) => {
    const whole = [acts, c], room = () => spare(c);
    for (let n = acts.length >> 1; n >= 1; n >>= 1) for (let i = acts.length - 1 - n; i > -n && room() > 0; i -= n) {
      const some = [...acts.slice(0, Math.max(0, i)), ...acts.slice(Math.max(0, i) + n)], got = some.length && some.length < acts.length ? await again(m, some, { once: true, room }) : null;
      if (got && got.kind === c.kind && got.by === c.by) { acts = some; c = got; }   // through the same changed lines: the same break
    }
    if (acts === whole[0]) return whole;
    // (Found by one look each: it is the way only if it shows it as often as anything else is asked to.)
    const full = await again(m, acts, { room });
    return full?.kind === c.kind && full.by === c.by ? [acts, full] : whole;
  };
  /** Waiting for the same timer again and again is one wait. */
  const joined = (acts) => acts.reduce((l, a) => { const b = l.at(-1); if (a.kind !== 'wait' || b?.kind !== 'wait' || b.path !== a.path) return [...l, a]; const ms = (b.took ?? b.ms) + a.ms; return [...l.slice(0, -1), { ...a, ms, took: ms - a.ms + (a.took ?? a.ms), text: `${span(ms)} (${a.timer})` }]; }, []);
  const tell = async (m) => {
    let acts = m.acts, c = await again(m, acts);
    if (process.env.WRKR_DEBUG && !like(m, c)) log(`      by the short way ${c ? `another: ${c.d ? describeDiff(c.d).slice(0, 200) : c.kind}` : 'nothing'} (${actionsText(acts).slice(0, 200)}); it was ${m.d ? describeDiff(m.d).slice(0, 200) : m.kind}`);
    if (!c && m.long && m.long.length > acts.length) { acts = m.long; c = await again(m, acts); }
    if (!c) return null;
    const one = joined(acts), same = one.length < acts.length ? await again(m, one, { room: () => spare(c) }) : null;
    if (like(c, same)) { acts = one; c = same; }
    [acts, c] = await less(m, acts, c);
    return dress(m, c);
  };
  /** A difference as it is told. */
  const dress = (m, c) => {
    const { acts } = c, name = `${actionsText(acts)} on ${m.route}${where}`;
    const e = { id: sigOf({ path: m.route, lines: [name, ...(c.d?.onlyHead ?? [])], controls: c.d?.controlsHead ?? [] }), name, route: m.route, actions: acts, answered: !!c.answered, core: isCore(acts), shows: shows(c), cause: c.parted, lines: c.lines, kind: c.kind, diff: c.d ?? null, must: c.must ?? null, from: { m, c } };
    if (c.kind === 'gone') Object.assign(e, { base: 'worked', head: `could not do "${short(c.step?.text || c.step?.path, 50)}" (step ${(c.at ?? 0) + 1}): ${c.error ?? 'the control is not there'}` });
    else if (c.kind === 'errors') Object.assign(e, { base: 'showed no errors', head: `threw or failed: ${wrong(c)}` });
    else if (c.dead) Object.assign(e, { dead: true, base: `showed ${short(toldWords(c.d).onlyBase.join(' / ') || 'a change', 160)}`, head: describeDead(c.d, acts.at(-1)) });
    else Object.assign(e, { base: c.d.gaveUp && !c.d.onlyBase.length ? 'gave no request up' : c.d.asked && !c.d.onlyBase.length ? `tried to send ${short(some(c.d.asked.base, (x) => around(x, c.d.asked.head, 200)) || 'nothing', 200)}` : `showed ${short(toldWords(c.d).onlyBase.join(' / ') || 'the same words', 160)}`, head: describeDiff(c.d) });
    return e;
  };
  // Of everything seen one way it was seen by is tried, then of what is still open another, and so on, until the time is
  // over: first the first of each group of changed lines, then the others in it.
  const leave = (entry, why, m) => (why === 'varies' ? ledger.same(entry, m.places) : ledger.end(entry, 'open', why));
  const spoken = ({ way, members }) => shows(members[0]).every((w) => way.seen.has(w)), ended = (x, e) => { for (const m of x.members) { ledger.end(m.entry, 'told'); e.entries.add(m.entry); const { what, after } = noted(m, where); if (what !== noted(e.from.m).what && !e.like.has(what)) e.like.set(what, after); } };
  const open = [...byWay].flatMap(([k, list]) => { const way = { k, seen: new Set(), told: null }; return list.sort((a, b) => !!early(b) - !!early(a) || shortest(a[0], b[0])).map((members, i) => ({ way, members, i, next: 0, done: false })); }).sort((x, y) => x.i - y.i);
  for (let turn = open; turn.length; turn = turn.filter((x) => !x.done && x.next < x.members.length && left() > 0)) {
    await pool(turn, kept || turns ? 1 : wide, async (x) => {
      const { way, members } = x, sure = early(members), told = () => spoken(x);
      // (What was confirmed during the walk has been shown: it stays, and what is the same comes under it.)
      if (way.told && !sure && told()) { way.told.states += members.length; x.done = true; ended(x, way.told); return; }
      if (!sure && left() <= 0) return;
      const e = sure ?? await tell(members[x.next++]);
      if (!e) return;
      // (What it shows now may be something else than what was seen then: that is still open.)
      const news = sure || !e.shows.every((w) => way.seen.has(w));
      for (const w of e.shows) way.seen.add(w);
      x.done = !!sure || told();
      e.entries ??= new Set(); e.like ??= new Map();   // like: what else it showed at that place, and after what
      if (news) { out.push(Object.assign(e, { states: x.done ? members.length : 1, seen: firstSeen(members) })); way.told ??= e; }
      if (x.done) ended(x, news ? e : way.told);
    });
  }
  for (const x of open) if (!x.done) { if (x.way.told && spoken(x)) ended(x, x.way.told); else {
    // (Each was a page of its own: one that nobody came to look at again is not what the others were.)
    for (const m of x.members) if (m.why) leave(m.entry, m.why, m);
    for (const m of x.members) if (!m.why) leave(m.entry, x.next ? 'time' : 'waiting');
  } }
  // What an app sets once, when it is started (a time, a number it gives its files), is the same however often a page is
  // opened, and another one in the other version. So before anything is told both are started once more, do the same steps,
  // and that is one run more of each: as often as it says something new.
  const untold = out.filter((e) => !e.lasts && !e.from.c.anew);
  const drop = (e, why) => { out.splice(out.indexOf(e), 1); for (const x of e.entries) leave(x, why, e.from.m); };
  let late = false, fault = null, same = sides.length > 1 && untold.length && !renewable ? turns ? 'both versions change the same data' : 'the app was not started here' : null;   // why nobody could do that
  if (renewable && sides.length > 1 && untold.length) try {
    if (left() <= 0) for (const e of untold) drop(e, 'time');
    for (let todo = untold; todo.length && left() > 0;) {
      const t = Date.now(), more = []; await renew();
      log(`  both versions started once more in ${((Date.now() - t) / 1000).toFixed(1)} s`);
      await pool(todo, wide, async (e) => {
        const { m, c } = e.from, r = await gone(sides, m.route, c.acts, { cause: false, fresh: true, known, hears: 'nothing', left });
        // (Broken off: after a new start it was not seen at all, or it was, and was still another thing then.)
        if (r.over) { if (!e.lasts) drop(e, 'time'); return; }
        e.lasts = true;
        if (r.failed[0] !== null) return drop(e, 'steps');
        if ((r.failed[1] !== null) !== (c.kind === 'gone')) return drop(e, 'between');
        e.settled = c.kind === 'gone';
        if (e.settled) return;
        const was = shapeOf(versus(...c.two, alone(c.acts), known)), now = held([{ ends: c.two }, r], c.acts);
        c.two = now.two;
        if (shapeOf(now) === was) { e.settled = true; return; }
        aside(now, m, c.acts);
        if (now.varies.some((x) => x.near)) return more.push(e);
        if (!now.c || now.c.kind === 'open') return drop(e, now.c ? now.c.open.every((x) => x.why === now.c.open[0].why) && now.c.open[0].why || 'between' : 'varies');
        Object.assign(e, dress(m, { ...c, ...now.c, must: now.c.d ? asBefore(now.two[0].snap, now.c.d) : null }));
        more.push(e);
      });
      todo = more;
    }
    late = untold.some((e) => out.includes(e) && !e.settled);
  } catch (e) { same = `the second start failed: ${short(blame(e), 240)}`; if (slip(e)) fault = blame(e); }
  // (What was seen to change by itself since it was found, here or on the way of another one, is no finding any more.)
  for (const e of [...out]) {
    const { m, c } = e.from; if (!c.two) continue;
    const now = { ...versus(...c.two, alone(c.acts), known), two: c.two };
    if (now.c && now.c.kind !== 'open') { if (shapeOf({ ...now, varies: [] }) !== shapeOf({ c, varies: [] })) { aside(now, m, c.acts); Object.assign(e, dress(m, { ...c, ...now.c, must: now.c.d ? asBefore(now.two[0].snap, now.c.d) : null })); } } else { aside(now, m, c.acts); drop(e, 'varies'); }
  }
  if (groups.size) log(`  told ${out.length} of ${groups.size} kinds of difference (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
  return Object.assign(out.sort((x, y) => x.actions.length - y.actions.length), { same, late, fault });
}

/**
 * One cause is told once: of the differences (settle) that lead to the same changed line the worst one stands for all, and
 * of equally bad ones the one shown already (`early`), then the one with the fewest steps; the others are its `also`, each
 * with what it shows. Where the line is not known each stays by itself, but for what follows from another: when the page
 * threw or failed on the way there, a step that can no longer be done or does nothing any more comes under that (`follows`).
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
  const step = ({ kind, path, value, no }) => JSON.stringify([kind, path, value, !!no]), on = (a, b) => a.length < b.length && a.every((x, i) => step(x) === step(b[i]));
  const follows = (d, x) => x.walkKind === 'errors' && (d.walkKind === 'gone' || d.dead) && !d.cause?.length && d.route === x.route && d.where === x.where && on(x.way, d.way);
  return out.filter((d) => { const first = out.find((o) => o !== d && [o, ...o.also].some((x) => follows(d, x))); first?.also.push({ ...d, follows: true }); return !first; });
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
  let no = false;
  for (const a of acts) {
    if (!!a.no !== no) steps.push({ do: (no = !!a.no) ? 'say_no' : 'say_yes' });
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
