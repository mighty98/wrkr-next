// The state walk: verify's way of reaching what a change could have broken.
//
// A screen's first view hides most of an app: a counter that reads "1 items left" only exists after
// an item was added, a filter only matters once some items are done. So the walk does what a person
// testing the app does: it creates data first (fills the app's own form or field with sample values and
// submits, twice), then clicks, toggles and follows what is there, and keeps every state that looks new
// (what is shown, which controls there are and how they are set). Each state is kept with the actions
// that lead to it, so any state is one replay away.
//
//   explore(side, route)       on the base: the states reached, each with its actions and what it showed
//   replay(side, route, acts)  one state, rebuilt on any side: what it shows, what went wrong on the way
//   differences(base, head)    state by state: what only the base showed, what only the head shows,
//                              controls that changed, errors only the head had, actions that no longer work
//
// It fills forms and clicks controls with sample data: point it at an app with data you can spare (the
// app `--start` runs). It never presses what is named delete, remove, sign out or the like.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fresh, act, NATIVE } from '../../engine/flows/page.js';
import { CANDIDATES, pointer } from '../../engine/flows/discover.js';
import { fillBaseline, valueFor } from '../../engine/flows/forms.js';
import { watch } from './drive.js';

export const WALK_VERSION = 6;
const LOAD_MS = 30_000;
// Never pressed: they end the session or destroy what the app holds.
const RISKY = /\b(delete|remove|destroy|log ?out|sign ?out|deactivate|unsubscribe|close account|cancel (my )?(account|subscription)|reset)\b/i;
const short = (s, n = 90) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

// In page: what a person sees, as lines and controls, for comparing two renders of a state.
const SNAP = () => {
  const vis = (e) => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const clean = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
  const lines = (document.body?.innerText ?? '').split('\n').map(clean).filter(Boolean).map((l) => l.slice(0, 160)).slice(0, 220);
  const nameOf = (e) => clean(e.getAttribute('aria-label') || e.innerText || e.value || e.getAttribute('title') || e.getAttribute('placeholder') || '').slice(0, 60);
  const controls = [];
  for (const e of document.querySelectorAll('a[href], button, input:not([type=hidden]), select, textarea, [role=button], [role=tab], [role=checkbox], [role=switch], [role=menuitem]')) {
    if (!vis(e)) continue;
    const t = e.localName === 'input' ? `input:${e.type}` : e.localName;
    const bits = [t, `"${nameOf(e)}"`];
    if (e.disabled || e.getAttribute('aria-disabled') === 'true') bits.push('disabled');
    if (e.checked) bits.push('checked');
    if (e.getAttribute('aria-pressed') === 'true' || e.getAttribute('aria-selected') === 'true' || e.getAttribute('aria-current')) bits.push('selected');
    if (/(^|\s)(selected|active|current)(\s|$)/.test(e.className?.baseVal ?? e.className ?? '')) bits.push('marked');
    if (e.localName === 'a') { try { const u = new URL(e.href); bits.push(`→ ${u.origin === location.origin ? u.pathname + u.search + u.hash : u.host}`); } catch { /* none */ } }
    if (['text', 'email', 'search', 'number', 'tel', 'url', ''].includes(e.type ?? '') && e.value) bits.push(`= ${clean(e.value).slice(0, 40)}`);
    controls.push(bits.join(' '));
    if (controls.length >= 120) break;
  }
  return { path: location.pathname + location.search + location.hash, title: document.title, lines, controls };
};

const sigOf = (snap) => createHash('sha1').update(JSON.stringify([snap.path, snap.lines, snap.controls])).digest('hex').slice(0, 14);
const actionText = (a) => `${a.kind === 'type' ? 'type into' : a.kind === 'form' ? 'submit' : 'click'} "${short(a.text || a.path, 40)}"`;
export const actionsText = (acts) => (acts.length ? acts.map(actionText).join(', then ') : 'open the screen');

async function open(side, route) {
  const ctx = await side.context();
  const writes = { n: 0 };
  let w;
  const page = await fresh(async () => {
    const p = await ctx.newPage();
    w = watch(p, side.origin);
    p.on('request', (rq) => { if (!/^(GET|HEAD|OPTIONS)$/i.test(rq.method())) writes.n++; });
    await p.goto(side.at(route), { waitUntil: 'load', timeout: LOAD_MS });
    return { page: p };
  });
  await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
  return { ctx, page, w, writes };
}

// What the page keeps in the browser: a change here after an action is a write, like a request that is not a GET.
const stored = (page) => page.evaluate(() => { try { return JSON.stringify([localStorage, sessionStorage].map((s) => Object.entries(s))); } catch { return ''; } }).catch(() => '');

const settle = async (page) => { await page.waitForLoadState('networkidle', { timeout: 3000 }).catch(() => {}); await page.waitForTimeout(150).catch(() => {}); };

/** Do one action on a page. false when its target is not there. */
async function apply(page, a) {
  if (a.kind === 'click') { const r = await pointer(page, 'click', a.path); if (!r) return false; }
  else if (a.kind === 'type') {
    const loc = page.locator(a.path).first();
    if (!(await loc.count())) return false;
    await loc.fill(a.value, { timeout: 3000 }).catch(() => {});
    await act(page, () => page.keyboard.press('Enter'));
  } else if (a.kind === 'form') {
    if (!(await page.locator(a.form.path).count())) return false;
    await fillBaseline(page, a.form, a.values);
    if (a.form.submit) { const r = await pointer(page, 'click', a.form.submit.path); if (!r) return false; } else await act(page, () => page.keyboard.press('Enter'));
  } else return false;
  await settle(page);
  return true;
}

/** One state on one side: { ok, snap, problems, failedAt, step }. */
export async function replay(side, route, acts) {
  let o;
  try {
    o = await open(side, route);
    let wrote = false;
    for (const [i, a] of acts.entries()) {
      const n0 = o.writes.n, s0 = await stored(o.page);
      if (!(await apply(o.page, a))) return { ok: false, failedAt: i, step: a, problems: blankOwn(o.w, side.origin) };
      wrote = o.writes.n > n0 || (await stored(o.page)) !== s0;
    }
    return { ok: true, snap: await o.page.evaluate(SNAP), problems: blankOwn(o.w, side.origin), wrote };
  } catch (e) {
    return { ok: false, error: String(e.message ?? e).split('\n')[0], problems: o ? blankOwn(o.w, side.origin) : { thrown: [], console: [], failed: [] } };
  } finally { await o?.ctx.close().catch(() => {}); }
}

// The next actions from the page as it is, most useful first: what creates data, then what changes it.
async function candidates(page, { typed = 0, cap = 16 } = {}) {
  const c = await page.evaluate(CANDIDATES, [NATIVE, null]);
  const links = await page.evaluate(() => {
    const F = window.__flows;
    return [...document.querySelectorAll('a[href]')].filter((a) => F.isVisible(a) && a.target !== '_blank' && /^https?:/.test(a.href) && new URL(a.href).origin === location.origin)
      .map((a) => ({ path: F.pathOf(a), text: (a.innerText || a.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim().slice(0, 60), href: a.href }));
  }).catch(() => []);
  const out = [];
  const seen = new Set();
  const add = (a) => { const k = `${a.kind}|${a.path}`; if (seen.has(k) || RISKY.test(a.text ?? '')) return; seen.add(k); out.push(a); };
  const links2 = [], controls2 = [], toggles2 = [];
  const sample = (f, n) => (f.type === 'number' ? String(n + 2) : f.type === 'email' ? `sample${n}@example.com` : `Sample item ${n}`);
  for (const f of c.fields.filter((f) => !f.inForm)) add({ kind: 'type', path: f.path, text: f.text, value: sample(f, typed + 1), creates: true });
  for (const form of c.forms) add({ kind: 'form', path: form.path, text: form.submit?.text || 'form', form, values: Object.fromEntries(form.fields.map((f) => [f.path, valueFor(f).value])), creates: true });
  for (const t of c.toggles) toggles2.push({ kind: 'click', path: t.label ?? t.path, text: t.text, cls: `toggle|${t.text}` });
  for (const k of c.controls) controls2.push({ kind: 'click', path: k.path, text: k.text || k.name || '', cls: `control|${k.tag}|${k.role ?? ''}|${(k.name || k.text || '').replace(/\d+/g, '#')}` });
  for (const l of links) links2.push({ kind: 'click', path: l.path, text: l.text || l.href, cls: `link|${linkClass(l.href)}` });
  for (const a of pickDiverse([...links2, ...controls2, ...toggles2], cap)) add(a);
  return out.slice(0, cap + 4);
}

// Where a link goes, as a class: the first path segment (or the hash route's), the rest generic, so the
// links to forty articles are one class and the link to a tag page is another.
export function linkClass(href) {
  try {
    const u = new URL(href);
    const p = u.hash.startsWith('#/') ? u.hash.slice(1) : u.pathname;
    const seg = p.split('/').filter(Boolean);
    return `${u.hash.startsWith('#/') ? '#' : ''}/${seg[0] ?? ''}${seg.length > 1 ? '/*' : ''}`;
  } catch { return href; }
}

/**
 * At most `cap` of the candidates, one or two from each class before a third from any: with forty favorite
 * buttons and five kinds of link, every kind gets looked at, not forty clicks on one. Links go first (they
 * reach other screens), then controls, then toggles; the order inside a class is the page's.
 */
export function pickDiverse(cands, cap = 16, per = 2) {
  const rank = (c) => (c.cls.startsWith('link') ? 0 : c.cls.startsWith('control') ? 1 : 2);
  const byClass = new Map();
  for (const c of cands) (byClass.get(c.cls) ?? byClass.set(c.cls, []).get(c.cls)).push(c);
  const classes = [...byClass.entries()].sort((a, b) => rank(a[1][0]) - rank(b[1][0]));
  const out = [];
  for (let round = 0; round < per && out.length < cap; round++) {
    for (const [, list] of classes) { if (list[round] && out.length < cap) out.push(list[round]); }
  }
  return out;
}

/**
 * The states of one screen on one side. Creates data first (two rounds), then looks one step further from
 * the screen as it is and two from the one holding the most data.
 * { states: [{ id, actions, snap }], evaluated, ms, notes }
 */
export async function explore(side, route, { maxActions = 60, budgetMs = 150_000, cap = 14, log = () => {} } = {}) {
  const t0 = Date.now();
  const states = [];
  const seen = new Set();
  const notes = [];
  let evaluated = 0;
  const keep = (actions, snap, problems) => { const sig = sigOf(snap); if (seen.has(sig)) return false; seen.add(sig); states.push({ id: states.length, actions, snap, problems }); return true; };
  const left = () => evaluated < maxActions && Date.now() - t0 < budgetMs;
  const here = async (acts) => {
    const o = await open(side, route);
    try {
      for (const a of acts) if (!(await apply(o.page, a))) return null;
      return { cands: await candidates(o.page, { typed: acts.filter((a) => a.creates).length, cap }) };
    } finally { await o.ctx.close().catch(() => {}); }
  };
  const step = async (acts, a) => {
    evaluated++;
    const r = await replay(side, route, [...acts, a]);
    if (r.ok) a.wrote = r.wrote;
    return r.ok ? r : null;
  };

  const root = await replay(side, route, []);
  if (!root.ok) return { states, evaluated, ms: Date.now() - t0, notes: [`the screen ${route} did not open: ${root.error ?? 'unknown'}`] };
  keep([], root.snap, root.problems);

  // Round 1: create data twice, so the screens with one item and with several exist.
  let chain = [];
  const frontier = [[]];
  for (let round = 0; round < 2 && left(); round++) {
    const h = await here(chain);
    const creator = h?.cands.find((c) => c.creates);
    if (!creator) break;
    const r = await step(chain, creator);
    if (!r) break;
    chain = [...chain, creator];
    keep(chain, r.snap, r.problems);
    frontier.push(chain);
  }

  // Round 2: from each of those states (the richest first), every next action; two steps from the richest.
  const order = [...frontier].reverse();
  for (const [depth, acts] of order.entries()) {
    if (!left()) break;
    const h = await here(acts);
    if (!h) continue;
    for (const c of h.cands) {
      if (!left()) break;
      if (c.creates && acts.filter((a) => a.creates).length >= 2) continue;
      const r = await step(acts, c);
      if (!r) continue;
      const next = [...acts, c];
      const isNew = keep(next, r.snap, r.problems);
      if (isNew && depth === 0 && next.length < 5 && left()) {
        // Two steps from the richest state: what its new screen offers.
        const h2 = await here(next);
        for (const c2 of (h2?.cands ?? []).slice(0, 8)) {
          if (!left()) break;
          const r2 = await step(next, c2);
          if (r2) keep([...next, c2], r2.snap, r2.problems);
        }
      }
    }
  }
  if (!left()) notes.push(`the walk of ${route} stopped at its budget (${evaluated} actions, ${Math.round((Date.now() - t0) / 1000)} s)`);
  log(`  walk ${route}: ${states.length} states, ${evaluated} actions, ${Math.round((Date.now() - t0) / 1000)} s`);
  return { states, evaluated, ms: Date.now() - t0, notes };
}

const count = (arr) => { const m = new Map(); for (const x of arr) m.set(x, (m.get(x) ?? 0) + 1); return m; };
function minus(a, b) { const mb = count(b); const out = []; for (const x of a) { const n = mb.get(x) ?? 0; if (n > 0) mb.set(x, n - 1); else out.push(x); } return out; }

/** What differs between two renders of one state: { lines, controls, path } or null when none. */
export function diffSnaps(base, head) {
  const onlyBase = minus(base.lines, head.lines), onlyHead = minus(head.lines, base.lines);
  const ctrlBase = minus(base.controls, head.controls), ctrlHead = minus(head.controls, base.controls);
  const path = base.path !== head.path ? { base: base.path, head: head.path } : null;
  if (!onlyBase.length && !onlyHead.length && !ctrlBase.length && !ctrlHead.length && !path) return null;
  return { onlyBase: onlyBase.slice(0, 12), onlyHead: onlyHead.slice(0, 12), controlsBase: ctrlBase.slice(0, 10), controlsHead: ctrlHead.slice(0, 10), path };
}

export { blankOwn, sameAddress, newProblems } from './own-address.js';
import { blankOwn, newProblems } from './own-address.js';
const hasNew = (p) => !!(p.thrown.length || p.failed.length || p.console.length);

export const describeDiff = (d) => [
  d.path ? `ends at ${d.path.head} (base: ${d.path.base})` : null,
  d.onlyBase.length ? `the base showed: ${d.onlyBase.map((l) => `"${short(l, 70)}"`).join(', ')}` : null,
  d.onlyHead.length ? `the head shows: ${d.onlyHead.map((l) => `"${short(l, 70)}"`).join(', ')}` : null,
  d.controlsBase.length || d.controlsHead.length ? `controls: base ${d.controlsBase.join(' | ') || 'none different'}; head ${d.controlsHead.join(' | ') || 'none different'}` : null,
].filter(Boolean).join('; ');

const norm = (arr = []) => arr.map((l) => l.replace(/\d+/g, '#')).sort();

/**
 * Compare every state of a base walk with the head, state by state. The same change shows in many states
 * ("1 items left", "2 item left"): states with the same kind of difference are one difference, with the
 * shortest way to it and how many states show it. A difference counts only when it shows again on the head
 * and the base, rebuilt now, still shows what it showed (the app's own data and clocks can differ; a base
 * that no longer matches itself is not a change).
 * Returns [{ id, name, route, actions, states, kind: 'state' | 'gone' | 'errors', diff?, base, head }].
 */
export async function differences({ baseSide, headSide, route, states, where = '', budgetMs = 240_000, log = () => {} }) {
  const t0 = Date.now();
  const observed = sawWrites(states);
  const raw = [];
  for (const s of states) {
    if (Date.now() - t0 > budgetMs) { log(`  stopped comparing ${route} at its budget`); break; }
    const h = await replay(headSide, route, s.actions);
    if (!h.ok) { raw.push({ s, h, kind: 'gone' }); continue; }
    const d = diffSnaps(s.snap, h.snap);
    const fresh = newProblems(s.problems, h.problems);
    if (d || hasNew(fresh)) raw.push({ s, h, kind: d ? 'state' : 'errors', d, fresh });
  }
  const groups = new Map();
  for (const r of raw) {
    const key = JSON.stringify([r.kind, norm(r.d?.onlyBase), norm(r.d?.onlyHead), r.d?.controlsBase.length ?? 0, r.d?.controlsHead.length ?? 0, r.kind === 'gone' ? r.s.actions.at(r.h.failedAt)?.path : '']);
    (groups.get(key) ?? groups.set(key, []).get(key)).push(r);
  }
  const confirm = async (m) => {
    const h2 = await replay(headSide, route, m.s.actions);
    if (m.kind === 'gone') {
      if (h2.ok) return null;
      const b2 = baseSide ? await replay(baseSide, route, m.s.actions) : { ok: true };
      return b2.ok ? { kind: 'gone' } : null;
    }
    if (m.kind === 'state' && !(h2.ok && JSON.stringify(diffSnaps(m.s.snap, h2.snap)) === JSON.stringify(m.d))) return null;
    let baseNow = m.s.snap, baseProblems = m.s.problems;
    if (baseSide) {
      const b2 = await replay(baseSide, route, m.s.actions);
      if (!b2.ok) return null;
      baseNow = b2.snap; baseProblems = b2.problems;
    }
    const dNow = diffSnaps(baseNow, m.h.snap);
    const fresh = newProblems(baseProblems, m.h.problems);
    if (m.kind === 'errors') return hasNew(fresh) && hasNew(newProblems(baseProblems, h2.problems)) ? { kind: 'errors', fresh } : null;
    return dNow ? { kind: 'state', d: dNow, fresh } : null;
  };
  const out = [];
  for (const members of groups.values()) {
    members.sort((a, b) => a.s.actions.length - b.s.actions.length);
    for (const m of members.slice(0, 2)) {
      const c = await confirm(m);
      if (!c) continue;
      const name = `${actionsText(m.s.actions)} on ${route}${where}`;
      const e = { id: sigOf({ path: route, lines: [name, ...(c.d?.onlyHead ?? [])], controls: c.d?.controlsHead ?? [] }), name, route, actions: m.s.actions, core: isCore(m.s.actions, observed), states: members.length, kind: c.kind, diff: c.d ?? null };
      if (c.kind === 'gone') Object.assign(e, { base: 'worked', head: `could not do "${short(m.h.step?.text || m.h.step?.path, 50)}" (step ${(m.h.failedAt ?? 0) + 1}): ${m.h.error ?? 'the control is not there'}` });
      else if (c.kind === 'errors') Object.assign(e, { base: 'showed no errors', head: `threw or failed: ${[...c.fresh.thrown, ...c.fresh.failed, ...c.fresh.console].slice(0, 3).join('; ')}` });
      else Object.assign(e, { base: `showed ${short(c.d.onlyBase.join(' / ') || 'the same words', 160)}`, head: describeDiff(c.d) });
      out.push(e);
      break;
    }
  }
  return out;
}

// ---- the base walk is learned once per base commit and kept (never in the working tree) ----
const dirOf = (root) => { const g = join(root, '.git'); return existsSync(g) ? join(g, 'wrkr-verify') : null; };
export function cached(root, mergeBase, route) {
  const d = dirOf(root); if (!d) return null;
  const f = join(d, `walk-${mergeBase.slice(0, 12)}-${createHash('sha1').update(route).digest('hex').slice(0, 8)}-v${WALK_VERSION}.json`);
  return { read: () => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return null; } }, write: (v) => { try { mkdirSync(d, { recursive: true }); writeFileSync(f, JSON.stringify(v)); } catch { /* best effort */ } } };
}

// An action is core when it changes what the app keeps: on the base it sent a write (POST, PUT, PATCH, DELETE) or
// changed what the page stores. Only a walk that saw no write at all (an app with nothing to observe) falls back
// to the words of the action, a generic list of what changes or removes data.
const WORDS = /(delete|remove|clear|edit|save|update|submit|publish|create|add|new|send|post|checkout|pay|order)/i;
export const sawWrites = (states) => states.some((s) => s.actions.some((a) => a.wrote));
export const isCore = (acts, observed = true) => (observed ? acts.some((a) => a.wrote) : acts.some((a) => a.creates || WORDS.test(`${a.text ?? ''}`)));

/** How serious a difference is, once judged: 'high' (broken, or changed on a core action and not called intended), 'medium', or null (intended). */
export function severityOf(verdict, d) {
  if (verdict === 'intended') return null;
  if (verdict === 'broken') return 'high';
  return d?.core && (d.kind === 'state' || d.kind === 'gone') ? 'high' : 'medium';
}

/** Steps for a repro test: the actions as runSteps steps. */
export function actionSteps(route, acts) {
  const steps = [{ do: 'goto', path: route }];
  for (const a of acts) {
    if (a.kind === 'type') { steps.push({ do: 'fill', css: a.path, label: a.text || a.path, value: a.value }); steps.push({ do: 'press', key: 'Enter' }); }
    else if (a.kind === 'form') {
      for (const f of a.form.fields) { const v = a.values[f.path]; if (v !== undefined && v !== true) steps.push({ do: 'fill', css: f.path, label: f.label || f.placeholder || f.name || f.path, value: String(v) }); }
      steps.push(a.form.submit ? { do: 'click', css: a.form.submit.path, text: a.form.submit.text } : { do: 'press', key: 'Enter' });
    } else steps.push({ do: 'click', css: a.path, text: a.text || undefined });
  }
  steps.push({ do: 'expect_no_errors' });
  return steps;
}
