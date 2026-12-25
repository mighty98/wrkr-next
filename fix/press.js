// What a control does, seen: it is pressed in a copy of the app, on the stage verify uses (cli/verify/walk.js), and the
// page is looked at before and after. Each control twice, from a fresh page, and only what happened both times counts.
//
// The copy is ours, so everything in it may be pressed. Nothing that changes data leaves this machine: that is held back
// and told instead (cli/verify/outside.js), the same way verify does it.
import { PNG } from 'pngjs';
import { Outside } from '../cli/verify/outside.js';
import { side } from '../cli/verify/drive.js';
import { inPage, MISSING, PATHS, placeOf } from '../cli/find.js';
import { REACH, together, verdict, walk } from './keys.js';
import { PRESS_ROOM } from './time.js';
import { diffSnaps, enter, go, see, steady } from '../cli/verify/walk.js';

const short = (t, n = 90) => (t.length > n ? `${t.slice(0, n - 3)}...` : t);
const some = (l, n = 4) => `${l.slice(0, n).map((x) => `"${short(x)}"`).join(', ')}${l.length > n ? ` and ${l.length - n} more` : ''}`;
const minus = (a, b) => { const left = [...b]; return a.filter((x) => { const i = left.indexOf(x); if (i < 0) return true; left.splice(i, 1); return false; }); };

const UNDER = 'it is not there to be pressed: something lies on it, or it is not on the screen';
const ENDED = 'the time of the whole run was over';
/** `POST api.example.com/users` of what was sent there: who is spoken to, without what is said. */
const address = (t) => t.split(/[ ?]/).slice(0, 2).join(' ');

/** In page: what the snapshot leaves out: where the keyboard is, which dialogs are open, whether the page holds anything at all, and where the control (path) leads when it is a link. */
const MORE = (path) => {
  const said = (e) => (e.getAttribute('aria-label') || e.labels?.[0]?.innerText || e.getAttribute('placeholder') || e.name || e.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 60);
  const at = document.activeElement, field = at && at.matches('input, select, textarea, [contenteditable]');
  // (A press can leave a document without a <body>, or with nothing in it.)
  const link = path && document.querySelector(path)?.closest('a[href]')?.getAttribute('href'), to = link && URL.canParse(link, document.baseURI) ? new URL(link, document.baseURI) : null, root = document.body ?? document.documentElement;
  return { empty: !root || (!root.firstElementChild && !root.textContent.trim()), leads: to && to.origin === location.origin ? to.pathname + to.search + to.hash : null, focus: field ? `${at.localName === 'input' ? at.type : at.localName} field "${said(at)}"` : null, dialogs: [...document.querySelectorAll('dialog[open], [role=dialog], [role=alertdialog], [role=menu], [role=listbox]')].filter((e) => e.checkVisibility?.() !== false).map((e) => e.getAttribute('role') ?? 'dialog').sort() };
};

/**
 * The colour most of the screen has, measured in a picture of it: whatever lies on it, see-through or not, is in it as the browser
 * mixed it. (Asking the elements for their colours tells a dark layer that lets nearly everything through as black.)
 */
export function mostOf(png) {
  const { data } = PNG.sync.read(png), px = new Uint32Array(data.buffer, data.byteOffset, data.length / 4), n = new Map();
  for (let i = 0, from = 0; i < px.length; i++) if (px[i + 1] !== px[i]) { n.set(px[i], (n.get(px[i]) ?? 0) + i + 1 - from); from = i + 1; }
  const [r, g, b] = new Uint8Array(new Uint32Array([[...n].reduce((a, x) => (x[1] > a[1] ? x : a))[0]]).buffer);
  return `#${[r, g, b].map((x) => x.toString(16).padStart(2, '0')).join('')}`;
}
/** What is on the page beside its words and controls. (An empty one has no colour of its own, and no picture is taken of it.) */
const moreOf = async (v, path) => { const more = await v.ev(MORE, path); return { ...more, colour: more.empty ? null : mostOf(await v.page.screenshot({ type: 'png', caret: 'initial' })) }; };

/** The page as it is, with a line around the control: for whoever looks at it, taken away again before the press. */
async function framed(v, path) {
  const mark = (on) => v.ev(([p, on]) => { const e = document.querySelector(p); if (on) { e.scrollIntoView({ block: 'nearest' }); window.__wrkrFramed = [e, e.getAttribute('style')]; e.style.outline = '3px solid #e00000'; } else if (window.__wrkrFramed) { const [had, was] = window.__wrkrFramed; delete window.__wrkrFramed; had.setAttribute('style', was ?? ''); if (was === null) had.removeAttribute('style'); } }, [path, on]);
  try { await mark(true); return await v.page.screenshot({ type: 'jpeg', quality: 60 }); } catch { return null; } finally { await mark(false).catch(() => {}); }
}

/**
 * One press on a fresh page, with the pointer or, keyed, with the keyboard on it and Enter: { before, after } or { why }. first: what
 * is pressed before that; path null: nothing is pressed, and all else is done as for a press, for chance is dealt anew with each deed (cli/verify/ran.js) and the clock goes on;
 * place: what has to stand there (find.js), else nothing is; with repairs in the page it is pressed where it stands now. Where it leads to another site is written down, and nobody goes there.
 * Whatever goes wrong in looking is a `why`: that nothing was seen is never told as that nothing happened.
 */
async function once(s, route, path, { frame = false, keyed = false, first = null, fresh = false, place = null, how } = {}) {
  const v = await s.window({ fresh }), asked = [], opened = [], away = [];
  const own = (rq) => { if (/^(xhr|fetch)$/.test(rq.resourceType())) { const u = new URL(rq.url()); asked.push(`${rq.method()} ${u.origin === s.origin ? '' : u.host}${u.pathname}`); } }, popup = (p) => { opened.push(p.url()); p.close().catch(() => {}); };
  const other = (u) => /^https?:$/.test(u.protocol) && u.origin !== s.origin, stay = async (r) => {
    let top = true;
    try { top = !r.request().frame().parentFrame(); } catch { /* a new window that has no page yet */ }
    if (!r.request().isNavigationRequest() || !top) return r.fallback();
    away.push(r.request().url());
    return r.abort('aborted');
  };
  try {
    await enter(v, route);
    if (first && !(await go(v, { kind: 'click', path: first, text: '' }))) return { why: UNDER };
    if (place) { [path] = await inPage(v.page, PATHS, [[place, how]]); if (!path) return { why: MISSING }; }
    if (keyed && path && !(await v.ev((p) => { const e = document.querySelector(p); e?.focus(); return !!e && document.activeElement === e; }, path))) return { why: 'the keyboard does not get to it' };
    const before = await see(v), more = await moreOf(v, path), was = frame && await framed(v, path);
    v.page.on('request', own); v.page.on('popup', popup); await v.context.route(other, stay);
    if (!(await go(v, keyed || !path ? { kind: 'keys', keys: !path ? (keyed ? [null] : []) : ['Enter'], text: '' } : { kind: 'click', path, text: '' }))) return { why: UNDER };
    const after = await see(v), now = await moreOf(v, null);
    return { before: { ...before, more }, after: { ...after, more: now, asked, away, opened: opened.filter((u) => /^https?:/.test(u) && !other(new URL(u))), stored: after.wrote, sent: minus(after.snap.asked ?? [], before.snap.asked ?? []) }, ...(frame && { pictures: [was, await v.page.screenshot({ type: 'jpeg', quality: 60 }).catch(() => null)] }) };
  } catch (e) { return { why: `it could not be looked at: ${String(e.message ?? e).split('\n')[0]}` }; } finally { v.page?.off('request', own); v.page?.off('popup', popup); await v.context?.unroute(other, stay).catch(() => {}); await s.back(v); }
}

/** Whom the page speaks to by itself, with nothing pressed: the runs of a page say it before the press, and one where nothing is pressed. */
const byItself = (runs, idle = []) => new Set([...runs.flatMap((r) => r.before?.snap.asked ?? []), ...idle.flatMap((r) => [...r.after.sent, ...r.after.asked])].map(address));

/**
 * What happened both times, in words: a list, empty when nothing was seen to happen. self: whom the page speaks to by itself.
 * idle: the page looked at as often with nothing pressed ([{ before, after }]): what it shows, takes away or changes then, it does by itself
 * (a game whose letters dance showed an "S" after every press, and a tile that does nothing passed for one that does the same as a key).
 */
export function effectOf(a, b, self = new Set(), idle = []) {
  const both = (l, m) => l.filter((x) => m.includes(x)), out = [], alone = idle.map((r) => ({ ...r, d: diffSnaps(r.before.snap, r.after.snap) }));
  // (Of two times it was left alone, the one that did more of it counts.)
  const less = (l, of) => alone.reduce((rest, r) => { const n = minus(l, of(r)); return n.length < rest.length ? n : rest; }, l);
  const was = steady(a.before, b.before, 'both').snap, is = steady(a.after, b.after, 'both').snap, d = diffSnaps(was, is);
  if (d?.path && !alone.some((r) => r.d?.path?.head === d.path.head)) out.push(`goes to ${d.path.head}`);
  // (Its words, its controls and whatever else stood there are gone: one thing happened, not a list of them.)
  if (a.after.more.empty && b.after.more.empty && !a.before.more.empty && !b.before.more.empty) return [...out, 'takes away everything: the page is empty'];
  for (const u of new Set(both(a.after.away, b.after.away))) out.push(`leads to ${u}`);
  for (const u of both(a.after.opened, b.after.opened)) out.push(`opens ${u} in a new window`);
  // (Elsewhere the page is another one: its words say nothing about this control but where it leads.)
  const lines = d ? { shown: less(d.onlyHead, (r) => r.d?.onlyHead ?? []), gone: less(d.onlyBase, (r) => r.d?.onlyBase ?? []) } : { shown: [], gone: [] };
  for (const k of less(minus(a.after.more.dialogs, a.before.more.dialogs), (r) => minus(r.after.more.dialogs, r.before.more.dialogs))) if (minus(b.after.more.dialogs, b.before.more.dialogs).includes(k)) out.push(`opens a ${k}`);
  if (lines.gone.length === 1 && lines.shown.length === 1) out.push(`changes the text "${short(lines.gone[0])}" to "${short(lines.shown[0])}"`);
  else { if (lines.shown.length) out.push(`shows ${some(lines.shown)}`); if (lines.gone.length && !d.path) out.push(`takes away ${some(lines.gone)}`); }
  if (d && !d.path && !lines.shown.length && !lines.gone.length) {
    const more = less(minus(d.controlsHead, d.controlsBase), (r) => (r.d ? minus(r.d.controlsHead, r.d.controlsBase) : [])), fewer = less(minus(d.controlsBase, d.controlsHead), (r) => (r.d ? minus(r.d.controlsBase, r.d.controlsHead) : []));
    // (A picture has no words here: that it is another one is what can be said.)
    const plain = (l) => l.map((x) => x.replace(/ picture \S+/, '')).sort().join('\n');
    if ((more.length || fewer.length) && plain(more) === plain(fewer)) out.push('changes the picture on it or on another control');
    else if (more.length || fewer.length) out.push(`changes controls: ${fewer.length ? `before ${some(fewer, 3)}` : ''}${fewer.length && more.length ? ', ' : ''}${more.length ? `now ${some(more, 3)}` : ''}`);
  }
  const [from, to] = [a.before.more.colour, a.after.more.colour];
  if (from !== to && !alone.some((r) => r.after.more.colour === to) && from === b.before.more.colour && to === b.after.more.colour && !d?.path && !minus(a.after.more.dialogs, a.before.more.dialogs).length) out.push(`changes the colour that most of the screen has from ${from} to ${to}`);
  const set = (x, y) => minus(y.set, x.set), fields = less(both(set(a.before, a.after), set(b.before, b.after)), (r) => set(r.before, r.after));
  if (fields.length) out.push(`sets ${some(fields, 3)}`);
  if (a.after.more.focus && a.after.more.focus === b.after.more.focus && a.after.more.focus !== a.before.more.focus && !alone.some((r) => r.after.more.focus === a.after.more.focus)) out.push(`puts the cursor into the ${a.after.more.focus}`);
  for (const s of new Set(both(a.after.sent, b.after.sent))) if (!self.has(address(s))) out.push(`tries to send ${short(s, 160)}`);
  for (const s of new Set(both(a.after.asked, b.after.asked))) if (!self.has(address(s)) && !out.some((x) => x.includes(s.split(' ')[1]))) out.push(`asks the server ${s}`);
  if (a.after.stored && b.after.stored && !alone.some((r) => r.after.stored) && !out.some((x) => /^tries to send/.test(x))) out.push('stores something in the browser');
  // (A link to the page it stands on, the logo on the first page: it goes there, and nothing looks different.)
  if (!out.length && a.before.more.leads && a.before.more.leads === was.path) out.push(`goes to ${was.path}`);
  return out;
}

/** Two effects of one line of the source, compared: where it leads somewhere, that is what it does, whatever else the two pages differ in. */
export const kindOf = (effect) => effect.filter((x) => /^(goes|leads) to /.test(x)).join('; ') || effect.join('; ');

/**
 * Press controls of a page of a copy we serve: { browser, url, route, controls: [CSS path], first, frames, room } -> [{ path, effect: [text], why, pictures }].
 * effect is null when it could not be pressed; an empty list when nothing was seen to happen. room: milliseconds for all, or
 * until: when they end; what comes after says so (over), end: when the whole run is over, whatever room is left. is: CSS path -> what has to stand there (find.js), and when they are over already no page is opened. first: a control pressed before each of them. keyed: with Enter, not with the pointer. asked: gets the servers elsewhere that were read from.
 */
export async function press({ browser, url, route = '/', controls, first = null, keyed = false, frames = false, room = PRESS_ROOM, until = Date.now() + room, over = `${Math.round(room / 1000)} seconds for this page were over`, end = Infinity, is = () => null, asked = new Set(), log = () => {} }) {
  if (end < until) [until, over] = [end, ENDED];
  const late = (path) => ({ path, effect: null, why: `not pressed: ${over}` });
  if (Date.now() > until) return controls.map(late);
  const outside = new Outside(), s = side(browser, { name: 'copy', url, ours: true, outside }), runs = [];
  const idle = [await once(s, route, null, { first, keyed }), await once(s, route, null, { first, keyed })].filter((r) => r.after);
  for (const path of controls) {
    if (Date.now() > until) { runs.push(late(path)); continue; }
    const place = is(path), a = await once(s, route, path, { frame: frames, keyed, first, place }), b = a.why ? a : await once(s, route, path, { keyed, first, place });
    runs.push(b.why ? { path, why: b.why } : { path, a, b });
  }
  for (const h of outside.asked) asked.add(h);
  const self = byItself(runs.flatMap((r) => (r.a ? [r.a, r.b] : [])), idle);
  const out = runs.map(({ path, why, a, b }) => (why ? { path, effect: null, why } : { path, effect: effectOf(a, b, self, idle), pictures: a.pictures ?? null }));
  for (const r of out) log(`    ${r.path}: ${r.why ?? (r.effect.join('; ') || 'nothing was seen to happen')}`);
  if (outside.note()) log(`  ${outside.note()}`);
  return out;
}

/** Which of these controls can be pressed after `first` was. */
async function freed({ browser, url, route, first, paths }) {
  const s = side(browser, { name: 'copy', url, ours: true, outside: new Outside() }), v = await s.window();
  try {
    await enter(v, route);
    if (!(await go(v, { kind: 'click', path: first, text: '' }))) return [];
    return await v.ev((l) => l.filter((p) => { const e = document.querySelector(p); if (!e) return false; e.scrollIntoViewIfNeeded(true); const at = window.__wrkrTouch.spot(e); return !!at && !at.by; }), paths);
  } catch { return []; } finally { await s.back(v); }
}

/** The rules that say a control has no name. */
export const NAMELESS = new Set(['axe/button-name', 'axe/link-name', 'axe/input-button-name', 'axe/aria-command-name']);
/** ... those whose name is not what they show, and those the keyboard may not get to (keys.js). What each of them does is seen by a press. */
export const toPress = (f) => NAMELESS.has(f.rule) || f.rule === 'axe/label-content-name-mismatch' || REACH.has(f.rule);
const selector = (path) => [':root', ...path.map((i) => `:nth-child(${i + 1})`)].join(' > ');

/** In page: the title and language, and every control somebody can see: { path, tag, nth, excerpt, name } (the first four as cli/find.js wants them). */
export const CONTROLS = () => {
  const pathOf = (e) => { const l = []; for (let x = e; x !== document.documentElement; x = x.parentElement) l.unshift([...x.parentElement.children].indexOf(x)); return l; };
  const nth = (e) => { const l = [...document.getElementsByTagName(e.localName)]; return [l.indexOf(e), l.length]; };
  return { title: document.title, lang: document.documentElement.lang || null, controls: [...document.querySelectorAll('a[href], button, summary, input[type=button], input[type=submit], input[type=reset], input[type=image], [role=button], [role=link], [role=menuitem], [role=tab], [role=switch]')]
    .filter((e) => e.checkVisibility?.({ visibilityProperty: true, opacityProperty: true }) !== false && e.getBoundingClientRect().width > 0).map((e) => ({ path: pathOf(e), tag: e.localName, nth: nth(e), excerpt: e.outerHTML, name: (e.getAttribute('aria-label') || e.innerText || e.value || e.title || '').replace(/\s+/g, ' ').trim().slice(0, 80) })) };
};

/**
 * On a page as loaded that has a control without a name: what that control does, and what the others there do, for a name has to
 * tell it from those. -> { of: Map fingerprint -> { page, effect, why, pictures, places }, pages: Map page -> { title, lang, route,
 * all: [effect], names, left, unseen } }, `left` how many controls there was no time for, `unseen` of how many it is not known what
 * they do. places: every place the finding stands at, [{ page, effect, why }], for what is written goes to all of them: the first
 * is pressed with all others of its page, the rest for themselves, until one does something else or the time is over. asked: the servers elsewhere that were read from meanwhile.
 * reach: Map fingerprint -> whether the keyboard gets to it or to one that does the same, of the findings that ask (keys.js), spots: where it does not.
 */
export async function pressed(report, { browser, url, open, room = PRESS_ROOM, end = Infinity, log = () => {} }) {
  const of = new Map(), pages = new Map(), wanted = new Map(), known = new Map(), asked = new Set(), stands = new Map(), all = new Map(), reach = new Map();
  for (const f of report.findings) if (toPress(f)) for (const o of f.occurrences) if (o.path) stands.set(`${o.page} ${selector(o.path)}`, placeOf(f, o));
  for (const f of report.findings) if (toPress(f)) for (const o of f.occurrences) if (!o.page.includes(' @') && o.path) { const l = wanted.get(o.page) ?? []; l.push({ f, at: selector(o.path) }); wanted.set(o.page, l); if (!REACH.has(f.rule)) break; }
  for (const [route, list] of wanted) {
    if (Date.now() > end) { log(`  the controls of ${route} were not pressed: ${ENDED}`); for (const { f, at } of list) if (!of.has(f.fingerprint)) of.set(f.fingerprint, { page: route, at, effect: null, why: `not pressed: ${ENDED}`, pictures: null }); continue; }
    const is = (path) => stands.get(`${route} ${path}`), { page, close } = await open(route), seen = await page.evaluate(CONTROLS).finally(close), mine = [...new Set(list.map((x) => x.at))], rest = seen.controls.filter((c) => !mine.includes(selector(c.path)));
    for (const { path, tag, nth, excerpt } of seen.controls) all.set(`${route} ${selector(path)}`, { path, tag, nth, excerpt });
    log(`  pressing the ${mine.length + rest.length} controls of ${route}, those without a name first`);
    let did = [...await press({ browser, url, route, asked, controls: mine, frames: true, room, end, is, log }), ...await press({ browser, url, route, asked, controls: rest.map((c) => selector(c.path)), room, end, is })];
    // Under something (a welcome, a question about cookies): what a person does is press what takes it away. Which one that is, is tried out.
    const t0 = Date.now();
    for (const c of did.filter((d) => d.effect?.length && !d.effect.some((e) => /^(leads|goes) to /.test(e)))) {
      const under = did.filter((d) => d.why === UNDER).map((d) => d.path);
      if (!under.length || Date.now() > Math.min(t0 + room, end)) break;
      const free = await freed({ browser, url, route, first: c.path, paths: under });
      if (!free.length) continue;
      log(`  ${free.length} controls can be pressed after ${c.path} was: ${c.effect.join('; ')}`);
      const again = new Map((await press({ browser, url, route, asked, controls: free, first: c.path, frames: true, until: t0 + room, end, is, log })).map((d) => [d.path, { ...d, first: c.path }]));
      did = did.map((d) => again.get(d.path) ?? d);
    }
    const left = did.filter((d) => d.why?.startsWith('not pressed: ')).length;
    if (left) log(`  ${left} of them were not pressed: there are ${room / 1000} seconds for those without a name and as many for the others`);
    pages.set(route, { route, title: seen.title, lang: seen.lang, all: did.map((d) => d.effect).filter((e) => e?.length), names: [...new Set(rest.map((c) => c.name).filter(Boolean))], left, unseen: did.filter((d) => !d.effect).length });
    known.set(route, new Map(did.map((d) => [d.path, d])));
    // Those the keyboard may not get to: walked, and what it does get to is pressed with Enter, for one of that may do the same. (Not with
    // the pointer: a card can listen to the keys only. Those that stand nearest come first, should the time not be enough for all.)
    const keys = list.filter(({ f }) => REACH.has(f.rule)), s = keys.length && side(browser, { name: 'copy', url, ours: true, outside: new Outside() }), shared = (a, b) => { const x = a.split(' > '), y = b.split(' > '); let n = 0; while (n < x.length && x[n] === y[n]) n++; return n; };
    for (const [first, l] of Map.groupBy(keys, ({ at }) => known.get(route).get(at)?.first ?? null)) {
      const until = Math.min(Date.now() + room, end), way = await walk(s, route, { wanted: l.map((x) => x.at), first, end: until }), lost = l.filter((x) => !way.by.has(x.at));
      const near = (p) => Math.max(...lost.map((x) => shared(p, x.at))), l1 = lost.length && !way.cut ? [...way.by.keys()].sort((a, b) => near(b) - near(a)) : [];
      const enter = new Map((l1.length ? await press({ browser, url, route, asked, controls: l1, first, keyed: true, room, end, is: () => null }) : []).map((d) => [d.path, d]));
      log(`  the keyboard was walked through ${route}: it gets to ${way.by.size} controls, and to ${l.length - lost.length} of the ${l.length} that are asked about${way.cut ? ` (${way.cut})` : ''}`);
      for (const { f, at } of l) reach.set(f.fingerprint, [...reach.get(f.fingerprint) ?? [], { ...verdict(at, way, known.get(route).get(at), enter), page: route, at, first }]);
    }
    for (const { f, at } of list) if (!of.has(f.fingerprint)) { const d = did.find((x) => x.path === at); of.set(f.fingerprint, { page: route, at, effect: d.effect, why: d.why ?? null, pictures: d.pictures ?? null }); }
  }
  // The other places of each finding, one of every finding at a time.
  const until = Date.now() + room, over = `${Math.round(room / 1000)} seconds for further places were over`, more = [];
  for (const f of report.findings) {
    const one = of.get(f.fingerprint);
    if (!one) continue;
    const there = f.occurrences.filter((o) => o.path && !o.page.includes(' @')).map((o) => ({ page: o.page, at: selector(o.path) })), plain = new Set(there.map((o) => o.page));
    one.places = [...new Map(there.map((o) => [`${o.page} ${o.at}`, o])).values()];
    more.push(one);
    // (On a page that was seen as loaded too it is the same one; where it is only there after something was done, nobody pressed it.)
    for (const page of new Set(f.occurrences.map((o) => o.page))) if (!plain.has(page.split(' @')[0])) one.places.push({ page, effect: null, why: 'it is only there after something else was done, and was not pressed there' });
  }
  const put = (o, d) => Object.assign(o, { effect: d?.effect ?? null, why: d?.effect ? null : d?.why ?? 'it was not pressed' }), done = (o) => 'effect' in o;
  for (const one of more) for (const o of one.places) if (!done(o) && known.get(o.page)?.has(o.at)) put(o, known.get(o.page).get(o.at));
  for (;;) {
    const next = more.flatMap((one) => { const o = one.places.find((x) => !done(x)); if (!o) return []; const seen = one.places.filter((x) => x.effect); return [{ one, o, differs: new Set(seen.map((x) => kindOf(x.effect))).size > 1 }]; });
    if (!next.length) break;
    for (const { one } of next.filter((x) => x.differs)) for (const o of one.places) if (!done(o)) put(o, { why: 'not pressed: at two other places it did two different things' });
    const go = next.filter((x) => !x.differs);
    if (Date.now() > Math.min(until, end)) { for (const { one } of go) for (const o of one.places) if (!done(o)) put(o, { why: `not pressed: ${end < until ? ENDED : over}` }); break; }
    for (const [route, l] of Map.groupBy(go, (x) => x.o.page)) {
      const got = new Map((await press({ browser, url, route, asked, controls: [...new Set(l.map((x) => x.o.at))], until, over, end, is: (path) => stands.get(`${route} ${path}`), log })).map((d) => [d.path, d]));
      for (const { o } of l) put(o, got.get(o.at));
    }
  }
  const further = more.flatMap((one) => one.places.slice(1)), blind = further.filter((o) => !o.effect).length;
  if (further.length) log(`  ${further.length} further places of these controls: ${further.length - blind} were seen${blind ? `, ${blind} were not (${[...new Set(further.filter((o) => !o.effect).map((o) => o.why))].slice(0, 3).join('; ')})` : ''}`);
  for (const f of report.findings) if (REACH.has(f.rule)) {
    const l = reach.get(f.fingerprint);
    reach.set(f.fingerprint, l ? { ...together(l), spots: l.filter((x) => x.fault).map(({ page, at, first }) => ({ page, at, first, place: stands.get(`${page} ${at}`), before: first && all.get(`${page} ${first}`) })) } : { fault: null, why: wanted.size && f.occurrences.every((o) => o.page.includes(' @')) ? 'it is only there after something else was done, and nobody walked there with the keyboard' : `the keyboard was not walked: ${Date.now() > end ? ENDED : 'where it stands on the page is not known'}`, spots: [] });
  }
  return { of, pages, asked: [...asked], reach };
}

/** All that a press changed, piece by piece and uncut: a second one of the same is a piece of its own. */
function pieces(r, self) {
  const n = new Map(), a = r.before, b = r.after, say = (l, f) => l.map(f), plain = (x) => x.replace(/ picture \S+/, ' with another picture');
  const all = [...(a.path === b.path ? [] : [`goes to ${b.path}`]), ...say(b.away, (u) => `leads to ${u}`), ...say(b.opened, (u) => `opens ${u} in a new window`), ...say(minus(b.more.dialogs, a.more.dialogs), (k) => `opens a ${k}`),
    ...say(minus(b.snap.lines, a.snap.lines), (t) => `shows "${t}"`), ...say(minus(a.snap.lines, b.snap.lines), (t) => `takes away "${t}"`), ...say(minus(b.snap.controls, a.snap.controls), (t) => `has now ${plain(t)}`),
    ...say(minus(b.set, a.set), (t) => `sets ${t}`), ...say([...b.sent, ...b.asked].map(address).filter((t) => !self.has(t)), (t) => `sends ${t}`)];
  return new Set(all.map((x) => { const k = (n.get(x) ?? 0) + 1; n.set(x, k); return k > 1 ? `${x} (${k} times)` : x; }));
}
/** What every press of the one kind did and none of the other: { pointer, enter } in words, { why } when Enter could not be pressed, null when nothing. */
function apart({ pointer, enter: key }) {
  if (pointer.some((r) => r.why)) return null;
  const why = key.find((r) => r.why)?.why;
  if (why) return { why: `With Enter: ${why}.` };
  const self = byItself([...pointer, ...key]), [p, k] = [pointer, key].map((l) => l.map((r) => pieces(r, self)));
  const only = (one, other) => [...one[0]].filter((x) => one.every((l) => l.has(x)) && !other.some((l) => l.has(x))), [a, b] = [only(p, k), only(k, p)];
  const list = (l) => (l.length ? `${l.slice(0, 4).map((x) => short(x)).join('; ')}${l.length > 4 ? ` and ${l.length - 4} more` : ''}` : 'nothing that Enter does not do as well'), nothing = 'nothing that the pointer does not do as well';
  return a.length || b.length ? { pointer: list(a), enter: b.length ? list(b) : nothing } : null;
}

/** In page: which of these elements the keyboard gets to; null where another one stands. */
const REACHED = (here, l) => l.map(([place, how]) => { const e = here(place, how); return e && e.tabIndex >= 0; });

/**
 * Controls the keyboard gets to with a repair and did not before: does Enter there do what the pointer does? A repair can be right
 * by itself and let something else happen twice (a card around the button that listens to keys as well). wanted: [{ id, page,
 * place, but }] (find.js; but: the attributes its repair changes), before and after: the addresses of the two builds, open: (url, page) -> { page, close }. Returns { wrong: Map id -> what
 * is wrong, unseen: Map id -> why it could not be looked at }.
 */
export async function newByKeyboard(wanted, { browser, before, after, open, end = Infinity, log = () => {} }) {
  const out = new Map(), unseen = new Map();
  for (const [route, list] of Map.groupBy(wanted.filter((w) => w.place.path && !w.page.includes(' @')), (w) => w.page)) {
    const reached = async (url, built) => { const { page, close } = await open(url, route); try { return await inPage(page, REACHED, list.map((w) => [w.place, { built, but: w.but ?? [] }])); } finally { await close(); } };
    const [was, is] = [await reached(before, false), await reached(after, true)], fresh = list.filter((_, i) => is[i] && !was[i]);
    for (const [i, w] of list.entries()) if (is[i] === null) unseen.set(w.id, MISSING);
    if (!fresh.length) continue;
    const s = side(browser, { name: 'copy', url: after, ours: true, outside: new Outside() });
    for (const w of fresh) {
      if (Date.now() > end) { unseen.set(w.id, `not pressed: ${ENDED}`); continue; }
      // By turns, each in a window nobody used, and a difference is looked at once more: it is one when every press of the one kind
      // shows it and none of the other does.
      const did = { pointer: [], enter: [] }, turn = async (l) => { for (const k of l) did[k].push(await once(s, route, selector(w.place.path), { keyed: k === 'enter', fresh: true, place: w.place, how: { built: true, but: w.but ?? [] } })); };
      let only = null;
      for (const l of [['pointer', 'enter', 'enter', 'pointer'], ['enter', 'pointer', 'pointer', 'enter']]) {
        await turn(l);
        only = apart(did);
        if (!only || only.why) break;
      }
      if (did.pointer.some((r) => r.why)) { unseen.set(w.id, did.pointer.find((r) => r.why).why); log(`  now reached by keyboard on ${route}, and the pointer could not press it: ${unseen.get(w.id)}`); continue; }
      if (only) out.set(w.id, `the keyboard gets to it now, and Enter does something else than the pointer. ${only.why ?? `Pointer: ${only.pointer}. Enter: ${only.enter}`}`);
      log(`  now reached by keyboard on ${route}: ${out.get(w.id) ?? 'Enter does what the pointer does'}`);
    }
  }
  return { wrong: out, unseen };
}
