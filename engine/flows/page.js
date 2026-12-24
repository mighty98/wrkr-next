// Page helpers shared by discovery and the Playwright personas.
import { installIdleTracker, baseline as armInput, settle } from '../idle.js';
import { endpointOf } from '../state/render.js';

// Run-time budgets (cost bounds, not decisions; HEURISTICS.md "Run-time budgets").
export const BUDGET = {
  loadMs: 30000,        // navigation
  quietMs: 5000,        // network quiet after load (pages that poll never are)
  navMs: 3000,          // a navigation started by an action to commit
  probes: 40,           // baseline click probes per page state
  hovers: 20,           // hover probes per page state
  routeLinks: 20,       // navigation-landmark links per page state
  depth: 2,             // interaction levels explored (open, then act inside)
  tabCycle: 400,        // Tab presses before a cycle is declared endless
};

// Interactive by HTML/ARIA (what a keyboard and a screen reader can reach by design).
export const NATIVE = 'a[href], area[href], button, input:not([type=hidden]), select, textarea, summary, iframe, [contenteditable=""], [contenteditable=true], [tabindex], [role=button], [role=link], [role=tab], [role=menuitem], [role=menuitemcheckbox], [role=menuitemradio], [role=checkbox], [role=radio], [role=switch], [role=option], [role=treeitem], [role=combobox], [role=textbox], [role=slider], [role=spinbutton]';

/** Open a fresh page through `open` (returns { page }), with the idle tracker. */
export async function fresh(open) {
  const r = await open();
  const page = r.page ?? r;
  page.on('dialog', (d) => d.dismiss().catch(() => {}));
  await page.waitForFunction(() => !!window.__flows, null, { timeout: 5000 }).catch(() => {});
  await installIdleTracker(page).catch(() => {});
  return page;
}

/** Do an input, then wait for the page's reaction (idle tracker) and any navigation it started. */
export async function act(page, fn) {
  const before = page.url();
  const cause = await armInput(page);
  let nav = false;
  let popup = null;
  const onNav = (f) => { if (f === page.mainFrame()) nav = true; };
  const onPopup = (p) => { popup = p; };
  // The navigation the input started (known even if the target never loads).
  let request = null;
  const sent = [];
  const onRequest = (r) => {
    if (!request && r.isNavigationRequest() && r.frame() === page.mainFrame()) request = r.url();
    // Data the input sent (a form's submission to an API).
    if (r.method() !== 'GET' && ['fetch', 'xhr'].includes(r.resourceType())) sent.push(endpointOf(r));
  };
  page.on('framenavigated', onNav);
  page.on('popup', onPopup);
  page.on('request', onRequest);
  try {
    await fn();
    await settle(page, cause);
    await animationsDone(page);
    if (nav || page.url() !== before) await page.waitForLoadState('load', { timeout: BUDGET.navMs }).catch(() => {});
  } finally {
    page.off('framenavigated', onNav);
    page.off('popup', onPopup);
    page.off('request', onRequest);
  }
  let popupUrl = null;
  if (popup) {
    await popup.waitForLoadState('commit', { timeout: BUDGET.navMs }).catch(() => {});
    popupUrl = popup.url();
    await popup.close().catch(() => {});
  }
  return { navigated: nav, popup: popupUrl, request, sent };
}

// CSS transitions and finite animations the input started (a panel fading
// in): what they show is only visible when they end. Infinite ones (spinners)
// never end and are not waited for. Bounded by BUDGET.navMs.
const animationsDone = (page) => page.evaluate((ms) => {
  const running = document.getAnimations().filter((a) => a.playState === 'running' && Number.isFinite(a.effect?.getComputedTiming().endTime));
  if (!running.length) return true;
  return Promise.race([Promise.all(running.map((a) => a.finished.catch(() => {}))), new Promise((r) => setTimeout(r, ms))]).then(() => true);
}, BUDGET.navMs).catch(() => false);

/** Mark, do an input, and return its effects (with any window it opened). */
export async function observed(page, fn) {
  const m = await mark(page);
  const a = await act(page, fn);
  const e = await effects(page, m);
  if (a.request) e.navigation = a.request;
  if (a.sent.length) e.sent = a.sent;
  if (a.popup) e.popup = a.popup;
  else if (e.opened?.length) e.popup = e.opened[0];
  return { mark: m, effects: e };
}

export const mark = (page) => page.evaluate(() => window.__flows?.mark() ?? null).catch(() => null);

/** Effects since a mark; after a full navigation the old document's records are gone: only the URL is known. */
export async function effects(page, m) {
  const e = await page.evaluate((m) => (window.__flows && m ? window.__flows.effects(m) : null), m).catch(() => null);
  if (e && m && e.url === null && page.url() !== m.url && !page.url().startsWith('chrome-error:')) e.url = page.url();
  return e ?? { url: m && page.url() !== m.url ? page.url() : null, shown: [], hidden: [], submits: [], focus: null, newDocument: true };
}

/** Facts about the element at a path. */
export const info = (page, path) => page.evaluate((path) => {
  const F = window.__flows;
  let el = null;
  try { el = document.querySelector(path); } catch {}
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return {
    path, tag: el.localName, role: el.getAttribute('role'), type: el.getAttribute('type'),
    href: el.href && el.localName === 'a' ? el.href : null,
    text: (el.innerText ?? '').replace(/\s+/g, ' ').trim().slice(0, 120),
    visible: F.isVisible(el), rect: { x: r.x, y: r.y, width: r.width, height: r.height },
    focusable: el.tabIndex >= 0 || el.matches('a[href], button, input, select, textarea, summary'),
  };
}, path).catch(() => null);

export const focusPath = (page) => page.evaluate(() => {
  const a = document.activeElement;
  return a && a !== document.body && a !== document.documentElement ? window.__flows.pathOf(a) : null;
}).catch(() => null);

export async function shot(page) {
  return page.screenshot({ type: 'jpeg', quality: 50, timeout: 5000 }).catch(() => null);
}

// In-page: has the goal been reached (after a persona's actions since mark m)?
export const GOAL_FN = `(goal, m) => {
  const F = window.__flows;
  const norm = (u) => { try { const x = new URL(u); return x.origin + x.pathname.replace(/[/]$/, '') + x.search + x.hash; } catch { return u; } };
  if (goal.popup) return !!F && F.opened.slice(m?.opened ?? 0).includes(goal.popup);
  if (goal.url) return norm(location.href) === norm(goal.url) || (!!F && F.navigations.slice(m?.navs ?? 0).some((u) => norm(u) === norm(goal.url)));
  if (!F) return false;
  F.flush();
  const at = (p) => { try { return document.querySelector(p); } catch { return null; } };
  const sameText = (s) => [...document.querySelectorAll('body *')].some((e) => F.ownText(e).slice(0, 200) === s.text && F.isVisible(e));
  if (goal.submit) return F.submits.slice(m?.submits ?? 0).some((s) => s.form === goal.submit.form);
  if (goal.shown) return goal.shown.every((s) => { const e = at(s.path); return (e && F.isVisible(e) && F.ownText(e).slice(0, 200) === s.text) || sameText(s); });
  if (goal.hidden) return goal.hidden.every((s) => { const e = s.path && at(s.path); return s.path ? !e || !F.isVisible(e) || F.ownText(e).slice(0, 200) !== s.text : !sameText(s); });
  return false;
}`;
export const goalExpr = (goal, m) => `(${GOAL_FN})(${JSON.stringify(goal)}, ${JSON.stringify(m ?? null)})`;

/** Has the goal been reached on this page (after a persona's actions)? */
export const goalMet = (page, goal, m) => page.evaluate(goalExpr(goal, m)).catch(() => !!goal.url && page.url() === goal.url);
