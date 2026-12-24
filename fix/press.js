// What a control does, seen: it is pressed in a copy of the app, on the stage verify uses (cli/verify/walk.js), and the
// page is looked at before and after. Each control twice, from a fresh page, and only what happened both times counts.
//
// The copy is ours, so everything in it may be pressed. Nothing that changes data leaves this machine: that is held back
// and told instead (cli/verify/outside.js), the same way verify does it.
import { Outside } from '../cli/verify/outside.js';
import { side } from '../cli/verify/drive.js';
import { diffSnaps, enter, go, see, steady } from '../cli/verify/walk.js';

const short = (t, n = 90) => (t.length > n ? `${t.slice(0, n - 3)}...` : t);
const told = (l) => l.join('; ');
const some = (l, n = 4) => `${l.slice(0, n).map((x) => `"${short(x)}"`).join(', ')}${l.length > n ? ` and ${l.length - n} more` : ''}`;
const minus = (a, b) => { const left = [...b]; return a.filter((x) => { const i = left.indexOf(x); if (i < 0) return true; left.splice(i, 1); return false; }); };

/** In page: what the snapshot leaves out: where the keyboard is, and what an element says of itself to those who cannot see it. */
const MORE = () => {
  const said = (e) => (e.getAttribute('aria-label') || e.labels?.[0]?.innerText || e.getAttribute('placeholder') || e.name || e.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 60);
  const at = document.activeElement, field = at && at.matches('input, select, textarea, [contenteditable]');
  return { focus: field ? `${at.localName === 'input' ? at.type : at.localName} field "${said(at)}"` : null, dialogs: [...document.querySelectorAll('dialog[open], [role=dialog], [role=alertdialog], [role=menu], [role=listbox]')].filter((e) => e.checkVisibility?.() !== false).map((e) => e.getAttribute('role') ?? 'dialog').sort() };
};

/** The page as it is, with a line around the control: for whoever looks at it, taken away again before the press. */
async function framed(v, path) {
  const mark = (on) => v.ev(([p, on]) => { const e = document.querySelector(p); if (on) { e.scrollIntoView({ block: 'nearest' }); e.dataset.wrkrOutline = e.style.outline; e.style.outline = '3px solid #e00000'; } else { e.style.outline = e.dataset.wrkrOutline; delete e.dataset.wrkrOutline; if (!e.getAttribute('style')) e.removeAttribute('style'); } }, [path, on]);
  try { await mark(true); return await v.page.screenshot({ type: 'jpeg', quality: 60 }); } catch { return null; } finally { await mark(false).catch(() => {}); }
}

/** One press on a fresh page, with the pointer or, keyed, with the keyboard on it and Enter: { before, after } or { why }. */
async function once(s, route, path, frame, keyed = false) {
  const v = await s.window(), asked = [], opened = [];
  const own = (rq) => { if (/^(xhr|fetch)$/.test(rq.resourceType())) asked.push(`${rq.method()} ${new URL(rq.url()).pathname}`); }, popup = (p) => { opened.push(p.url()); p.close().catch(() => {}); };
  try {
    await enter(v, route);
    if (keyed && !(await v.ev((p) => { const e = document.querySelector(p); e?.focus(); return !!e && document.activeElement === e; }, path))) return { why: 'the keyboard does not get to it' };
    const before = await see(v), more = await v.ev(MORE), was = frame && await framed(v, path);
    v.page.on('request', own); v.page.on('popup', popup);
    if (!(await go(v, keyed ? { kind: 'keys', keys: ['Enter'], text: '' } : { kind: 'click', path, text: '' }))) return { why: 'it is not there to be pressed: something lies on it, or it is not on the screen' };
    const after = await see(v), now = await v.ev(MORE);
    return { before: { ...before, more }, after: { ...after, more: now, asked, opened, stored: after.wrote }, ...(frame && { pictures: [was, await v.page.screenshot({ type: 'jpeg', quality: 60 }).catch(() => null)] }) };
  } catch (e) { return { why: String(e.message ?? e).split('\n')[0] }; } finally { v.page?.off('request', own); v.page?.off('popup', popup); await s.back(v); }
}

/** What happened both times, in words: a list, empty when nothing was seen to happen. */
export function effectOf(a, b) {
  const both = (l, m) => l.filter((x) => m.includes(x)), out = [];
  const was = steady(a.before, b.before, 'both').snap, is = steady(a.after, b.after, 'both').snap, d = diffSnaps(was, is);
  if (d?.path) out.push(`goes to ${d.path.head}`);
  for (const u of both(a.after.opened, b.after.opened)) out.push(`opens ${u} in a new window`);
  // (Elsewhere the page is another one: its words say nothing about this control but where it leads.)
  const lines = d ? { shown: d.onlyHead, gone: d.onlyBase } : { shown: [], gone: [] };
  for (const k of minus(a.after.more.dialogs, a.before.more.dialogs)) if (minus(b.after.more.dialogs, b.before.more.dialogs).includes(k)) out.push(`opens a ${k}`);
  if (lines.gone.length === 1 && lines.shown.length === 1) out.push(`changes the text "${short(lines.gone[0])}" to "${short(lines.shown[0])}"`);
  else { if (lines.shown.length) out.push(`shows ${some(lines.shown)}`); if (lines.gone.length && !d.path) out.push(`takes away ${some(lines.gone)}`); }
  if (d && !d.path && !lines.shown.length && !lines.gone.length) {
    const more = minus(d.controlsHead, d.controlsBase), less = minus(d.controlsBase, d.controlsHead);
    if (more.length || less.length) out.push(`changes controls: ${less.length ? `before ${some(less, 3)}` : ''}${less.length && more.length ? ', ' : ''}${more.length ? `now ${some(more, 3)}` : ''}`);
  }
  const set = (x, y) => minus(y.set, x.set), fields = both(set(a.before, a.after), set(b.before, b.after));
  if (fields.length) out.push(`sets ${some(fields, 3)}`);
  if (a.after.more.focus && a.after.more.focus === b.after.more.focus && a.after.more.focus !== a.before.more.focus) out.push(`puts the cursor into the ${a.after.more.focus}`);
  for (const s of new Set(both(a.after.snap.asked ?? [], b.after.snap.asked ?? []))) out.push(`tries to send ${short(s, 160)}`);
  for (const s of new Set(both(a.after.asked, b.after.asked))) if (!out.some((x) => x.includes(s.split(' ')[1]))) out.push(`asks the server ${s}`);
  if (a.after.stored && b.after.stored && !out.some((x) => /^tries to send/.test(x))) out.push('stores something in the browser');
  return out;
}

/**
 * Press controls of a page of a copy we serve: { browser, url, route, controls: [CSS path], frames, room } -> [{ path, effect: [text], why, pictures }].
 * effect is null when it could not be pressed; an empty list when nothing was seen to happen. room: milliseconds for all;
 * what comes after it says so.
 */
export async function press({ browser, url, route = '/', controls, frames = false, room = 120_000, log = () => {} }) {
  const outside = new Outside(), s = side(browser, { name: 'copy', url, ours: true, outside }), out = [], t0 = Date.now();
  // A link to another site says where it leads; nobody has to go there.
  const v = await s.window(), away = await (async () => { await enter(v, route); return v.ev((paths) => Object.fromEntries(paths.map((p) => { const h = document.querySelector(p)?.closest('a[href]')?.href; return [p, h && /^https?:/.test(h) && new URL(h).origin !== location.origin ? h : null]; })), controls); })().catch(() => ({}));
  await s.back(v);
  for (const path of controls) {
    if (away[path]) { out.push({ path, effect: [`leads to ${away[path]}`], pictures: null }); continue; }
    if (Date.now() - t0 > room) { out.push({ path, effect: null, why: `not pressed: ${Math.round(room / 1000)} seconds for this page were over` }); continue; }
    const a = await once(s, route, path, frames), b = a.why ? a : await once(s, route, path, false);
    out.push(b.why ? { path, effect: null, why: b.why } : { path, effect: effectOf(a, b), pictures: a.pictures ?? null });
    log(`    ${path}: ${b.why ?? (out.at(-1).effect.join('; ') || 'nothing was seen to happen')}`);
  }
  if (outside.note()) log(`  ${outside.note()}`);
  return out;
}

/** The rules that say a control has no name. */
export const NAMELESS = new Set(['axe/button-name', 'axe/link-name', 'axe/input-button-name', 'axe/aria-command-name']);
const selector = (path) => [':root', ...path.map((i) => `:nth-child(${i + 1})`)].join(' > ');

/** In page: the title and language, and every control somebody can see: { path, name, tag }. */
export const CONTROLS = () => {
  const pathOf = (e) => { const l = []; for (let x = e; x !== document.documentElement; x = x.parentElement) l.unshift([...x.parentElement.children].indexOf(x)); return l; };
  return { title: document.title, lang: document.documentElement.lang || null, controls: [...document.querySelectorAll('a[href], button, summary, input[type=button], input[type=submit], input[type=reset], input[type=image], [role=button], [role=link], [role=menuitem], [role=tab], [role=switch]')]
    .filter((e) => e.checkVisibility?.({ visibilityProperty: true, opacityProperty: true }) !== false && e.getBoundingClientRect().width > 0).map((e) => ({ path: pathOf(e), tag: e.localName, name: (e.getAttribute('aria-label') || e.innerText || e.value || e.title || '').replace(/\s+/g, ' ').trim().slice(0, 80) })) };
};

/**
 * On every page as loaded that has a control without a name: what that control does, and what the others there do, for a
 * name has to tell it from those. -> { of: Map fingerprint -> { page, effect, why, pictures }, pages: Map page -> { title,
 * lang, route, all: [effect], names, left } }, `left` how many controls there was no time for.
 */
export async function pressed(report, { browser, url, open, room = 120_000, log = () => {} }) {
  const of = new Map(), pages = new Map(), wanted = new Map();
  for (const f of report.findings) if (NAMELESS.has(f.rule)) for (const o of f.occurrences) if (!o.page.includes(' @') && o.path) { const l = wanted.get(o.page) ?? []; l.push({ f, at: selector(o.path) }); wanted.set(o.page, l); break; }
  for (const [route, list] of wanted) {
    const { page, close } = await open(route), seen = await page.evaluate(CONTROLS).finally(close), mine = [...new Set(list.map((x) => x.at))], rest = seen.controls.filter((c) => !mine.includes(selector(c.path)));
    log(`  pressing the ${mine.length + rest.length} controls of ${route}, those without a name first`);
    const did = [...await press({ browser, url, route, controls: mine, frames: true, room, log }), ...await press({ browser, url, route, controls: rest.map((c) => selector(c.path)), room })];
    const left = did.filter((d) => /seconds for this page were over/.test(d.why ?? '')).length;
    if (left) log(`  ${left} of them were not pressed: there are ${room / 1000} seconds for those without a name and as many for the others`);
    pages.set(route, { route, title: seen.title, lang: seen.lang, all: did.map((d) => d.effect).filter((e) => e?.length), names: [...new Set(rest.map((c) => c.name).filter(Boolean))], left });
    for (const { f, at } of list) { const d = did.find((x) => x.path === at); of.set(f.fingerprint, { page: route, effect: d.effect, why: d.why ?? null, pictures: d.pictures ?? null }); }
  }
  return { of, pages };
}

/** In page: which of these elements the keyboard gets to. */
const REACHED = (paths) => paths.map((p) => { const e = document.querySelector(p); return !!e && e.tabIndex >= 0; });

/**
 * Controls the keyboard gets to with a repair and did not before: does Enter there do what the pointer does? A repair can be right
 * by itself and let something else happen twice (a card around the button that listens to keys as well). wanted: [{ id, page,
 * path }], before and after: the addresses of the two builds, open: (url, page) -> { page, close }. Returns Map id -> what is wrong.
 */
export async function newByKeyboard(wanted, { browser, before, after, open, log = () => {} }) {
  const out = new Map();
  for (const [route, list] of Map.groupBy(wanted.filter((w) => w.path && !w.page.includes(' @')), (w) => w.page)) {
    const paths = list.map((w) => selector(w.path)), reached = async (url) => { const { page, close } = await open(url, route); try { return await page.evaluate(REACHED, paths); } finally { await close(); } };
    const [was, is] = [await reached(before), await reached(after)], fresh = list.filter((_, i) => is[i] && !was[i]);
    if (!fresh.length) continue;
    const s = side(browser, { name: 'copy', url: after, ours: true, outside: new Outside() });
    for (const w of fresh) {
      const did = [];
      for (const keyed of [false, true]) { const a = await once(s, route, selector(w.path), false, keyed), b = a.why ? a : await once(s, route, selector(w.path), false, keyed); did.push(b.why ? { why: b.why } : { effect: effectOf(a, b) }); }
      const [click, key] = did;
      if (click.why) continue; // (nothing to compare with)
      const says = (d) => d.why ?? (told(d.effect) || 'nothing happens');
      if (says(click) !== says(key)) out.set(w.id, `the keyboard gets to it now, and Enter does something else than the pointer. Pointer: ${says(click)}. Enter: ${says(key)}`);
      log(`  now reached by keyboard on ${route}: ${out.get(w.id) ?? 'Enter does what the pointer does'}`);
    }
  }
  return out;
}
