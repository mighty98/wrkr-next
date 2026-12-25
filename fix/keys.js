// Does the keyboard get to a control that is taken out of the tab order? Not worked out from the source: walked, in a copy of
// the app, the way somebody without a mouse walks. Tab until it comes round, and at every stop the arrow keys, for a group (a
// toolbar, tabs, a list) is one stop and is walked inside with those. A control nobody gets to that way is still no fault when
// one that is reached does the same, and what they do was seen by pressing them (press.js).
import { Outside } from '../cli/verify/outside.js';
import { side } from '../cli/verify/drive.js';
import { enter, go } from '../cli/verify/walk.js';
import { inPage, MISSING, PATHS } from '../cli/find.js';
import { kindOf } from './press.js';
import { PRESS_ROOM } from './time.js';

/** The rules that ask about a control the keyboard may not get to. */
export const REACH = new Set(['ibm/widget_tabbable_exists']);
const ARROWS = ['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp'];

/** In page: where the keyboard is: { path, name, frame }, null when nowhere. (A list can keep the keyboard and say which of its entries is meant.) */
const AT = () => {
  const own = document.activeElement;
  if (!own || own === document.body || own === document.documentElement) return null;
  const e = document.getElementById(own.getAttribute('aria-activedescendant') ?? '') ?? own, l = [];
  for (let x = e; x !== document.documentElement; x = x.parentElement) l.unshift(`:nth-child(${[...x.parentElement.children].indexOf(x) + 1})`);
  return { path: [':root', ...l].join(' > '), frame: own.localName === 'iframe', name: (e.getAttribute('aria-label') || e.innerText || e.getAttribute('title') || e.getAttribute('placeholder') || '').replace(/\s+/g, ' ').trim().slice(0, 60) };
};

/**
 * One page, walked: { by: Map CSS path -> { name, from }, cut }. from: the control the arrow keys were pressed at, null when Tab gets there.
 * s: a side (cli/verify/drive.js); first: a control that is pressed before; wanted: the paths that are asked about, and when Tab
 * gets to all of them no arrow key is pressed. cut: why not all of it was walked, else null.
 */
export async function walk(s, route, { wanted, first = null, end = Infinity }) {
  const v = await s.window({ fresh: true }), by = new Map(), over = () => (Date.now() > end ? 'the time for it was over' : null);
  const open = async () => { await enter(v, route); return !first || go(v, { kind: 'click', path: first, text: '' }); };
  const press = async (key) => { await v.page.keyboard.press(key); await v.settle({ brief: true }); return v.ev(AT); };
  try {
    if (!(await open())) return { by, cut: 'what lies on it could not be taken away' };
    // (Round is where it stops a second time. In a frame the page only knows that the keyboard is in there.)
    for (let at = null, before = null, nowhere = 0; nowhere < 2; before = at) {
      if (over()) return { by, cut: over() };
      at = await press('Tab');
      if (!at) { nowhere++; continue; }
      nowhere = 0;
      if (by.has(at.path)) { if (at.frame && before?.path === at.path) continue; break; }
      by.set(at.path, { name: at.name, from: null });
    }
    // (Not one stop on a page that has some: nobody walked there. Without any, that is what the page is.)
    if (!by.size && await v.ev(() => [...document.querySelectorAll('a[href], button, input, select, textarea, summary, [tabindex]')].some((e) => e.tabIndex >= 0 && !e.matches(':disabled') && !e.closest('[inert]') && e.checkVisibility({ visibilityProperty: true })))) return { by, cut: 'Tab came to none of its controls' };
    const stops = [...by];
    let untried = null;
    for (const [path, { name }] of stops) {
      if (wanted.every((p) => by.has(p))) break;
      const back = () => v.ev((p) => { const e = document.querySelector(p); e?.focus(); return !!e && document.activeElement === e; }, path);
      for (const key of ARROWS) {
        if (over()) return { by, cut: over() };
        // (A key can open another page or draw this one anew: then from the start.)
        if (!(await back()) && !((await open()) && (await back()))) { untried ??= `the arrow keys were not tried from "${name || path}", which did not take the focus again`; break; }
        for (const seen = new Set([path]); !over();) {
          const at = await press(key);
          if (!at || seen.has(at.path)) break;
          seen.add(at.path);
          if (!by.has(at.path)) by.set(at.path, { name: at.name, from: name || path });
        }
      }
    }
    return { by, cut: wanted.every((p) => by.has(p)) ? null : over() ?? untried };
  } catch (e) { return { by, cut: `it could not be walked: ${String(e.message ?? e).split('\n')[0]}` }; } finally { await s.back(v); }
}

const called = (path, x) => (x?.name ? `"${x.name}"` : `the control at ${path}`);

/**
 * What the walk says about the control at `path`: { fault: true | false | null, why, unseen }. mine: what a press of it with the pointer did, enter: Map path -> what
 * Enter did on each control the keyboard gets to (press.js). null: nobody can tell. unseen: of how many controls the keyboard gets to it is not known what they do, so that one of them does the same cannot be ruled out.
 */
export function verdict(path, { by, cut }, mine, enter) {
  const me = by.get(path);
  if (me) return { fault: false, why: me.from ? `the arrow keys get to it from ${/^:root/.test(me.from) ? `the control at ${me.from}` : `"${me.from}"`}` : 'Tab gets to it' };
  if (cut) return { fault: null, why: `the keyboard was not walked through the whole page: ${cut}` };
  if (!mine?.effect) return { fault: null, why: `neither Tab nor the arrow keys get to it, and what it does was not seen: ${mine?.why ?? 'it was not pressed'}` };
  if (!mine.effect.length) return { fault: null, why: 'neither Tab nor the arrow keys get to it, and when it was pressed on the page as it opens nothing was seen to happen' };
  const kind = kindOf(mine.effect), twin = [...by].find(([p]) => enter.get(p)?.effect?.length && kindOf(enter.get(p).effect) === kind);
  if (twin) return { fault: false, why: `the keyboard does not get to it, and gets to ${called(...twin)}, which does the same with Enter: it ${kind}` };
  return { fault: true, why: `neither Tab nor the arrow keys get to it, and nothing they get to does what it does: it ${mine.effect.join('; ')}`, unseen: [...by.keys()].filter((p) => !enter.get(p)?.effect).length };
}

/** Of a finding with several places: a fault at one is a fault; else what nobody could tell is not told as right. */
export function together(l) {
  const one = l.find((x) => x.fault) ?? l.find((x) => x.fault === null) ?? l[0];
  return !one ? null : { ...one, ...(one.fault && { unseen: Math.max(...l.filter((x) => x.fault).map((x) => x.unseen)) }), why: `${one.why}${l.length > 1 ? ` (on ${one.page})` : ''}`, places: l.length };
}

/** Where they stand in a build with repairs: [CSS path], null when one was not found. l: [[path before, place, but]], without a place it stands where it stood; undefined for none. */
async function stand(s, route, l) {
  const v = await s.window({ fresh: true });
  try {
    await enter(v, route);
    const now = await inPage(v.page, PATHS, l.map((x) => [x?.[1] ?? null, { built: true, but: x?.[2] ?? [] }]));
    return l.map((x, i) => (x?.[1] ? now[i] : x?.[0]));
  } finally { await s.back(v); }
}

/**
 * After the repair: the same walk on the build served at url. wanted: [{ id, but, spots: [{ page, at, first, place, before }] }], the places it did not
 * get to before (press.js; but: the attributes its repair changes). Where at and first stood before a repair, place and before say what they are (cli/find.js): they are looked for where they stand now.
 * Returns Map id -> why it is not repaired: it still gets to one of them not, or that could not be seen.
 */
export async function stillLost(wanted, { browser, url, end = Infinity }) {
  const out = new Map(), s = side(browser, { name: 'copy', url, ours: true, outside: new Outside() });
  for (const l of Map.groupBy(wanted.flatMap((w) => w.spots.map((x) => ({ ...x, id: w.id, but: w.but ?? [] }))), (x) => `${x.page}\0${x.first ?? ''}`).values()) {
    const [{ first, before }] = l, at = await stand(s, l[0].page, [first && [first, before], ...l.map((x) => [x.at, x.place, x.but])]);
    if (at.some((x) => x === null)) { for (const x of l) out.set(x.id, `whether the keyboard gets to it now was not seen on ${x.page}: ${MISSING}`); continue; }
    for (const [i, x] of l.entries()) x.at = at[i + 1];
    const { by, cut } = await walk(s, l[0].page, { wanted: l.map((x) => x.at), first: at[0] || null, end: Math.min(Date.now() + PRESS_ROOM, end) });
    for (const x of l) if (!by.has(x.at) && !out.has(x.id)) out.set(x.id, cut ? `whether the keyboard gets to it now was not seen on ${x.page}: ${cut}` : `walked again on ${x.page}, neither Tab nor the arrow keys get to it`);
  }
  return out;
}
