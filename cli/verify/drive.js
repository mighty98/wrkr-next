// Drive the app in a browser: load a screen and note what went wrong on it, sign in, run a flow
// the engine discovered (engine/flows) or one written as steps, and say what it ended at.
import { observe } from '../../engine/flows/observe.js';
import { fresh, act, goalMet, mark, effects } from '../../engine/flows/page.js';
import { pointer, replayStages } from '../../engine/flows/discover.js';
import { fillBaseline, valueFor } from '../../engine/flows/forms.js';
import { near } from './outside.js';

export const VIEWPORT = { width: 1280, height: 900 };
const LOAD_MS = 30_000;

/**
 * A side of the comparison: { name, url, storageState? } → a browser context factory with the engine's observer.
 * outside: what stands between an app on this machine and servers elsewhere (outside.js).
 */
export function side(browser, { name, url, storageState = null, outside = null }) {
  const origin = new URL(url).origin, guard = outside && near(new URL(url).hostname) ? outside : null;
  return {
    name, url, origin,
    async context() {
      const c = await browser.newContext({ viewport: VIEWPORT, ...(storageState ? { storageState } : {}), ...(guard ? { serviceWorkers: 'block' } : {}) });
      await observe(c);
      if (guard) await guard.guard(c, origin);
      return c;
    },
    at: (path) => new URL(path, url).href,
  };
}

/** Watch a page for what goes wrong: thrown errors, console errors, failed or refused requests of the app's own origin. */
export function watch(page, origin) {
  const w = { thrown: [], console: [], failed: [] };
  // a request held back by outside.js is not the app's mistake
  const held = (t) => /ERR_BLOCKED_BY_CLIENT|Failed to fetch|Network ?Error/i.test(t);
  page.on('pageerror', (e) => { const t = String(e.message ?? e); if (!held(t)) w.thrown.push(t.slice(0, 300)); });
  page.on('console', (m) => { if (m.type() === 'error' && !held(m.text())) w.console.push(m.text().slice(0, 300)); });
  page.on('response', (r) => {
    try {
      if (r.status() >= 400 && new URL(r.url()).origin === origin && !/favicon/.test(r.url())) w.failed.push(`${r.request().method()} ${new URL(r.url()).pathname} → ${r.status()}`);
    } catch { /* not a URL */ }
  });
  page.on('requestfailed', (r) => { try { if (new URL(r.url()).origin === origin) w.failed.push(`${r.method()} ${new URL(r.url()).pathname} → ${r.failure()?.errorText ?? 'failed'}`); } catch { /* not a URL */ } });
  page.on('dialog', (d) => d.dismiss().catch(() => {}));
  return w;
}
const since = (w, n) => ({ thrown: w.thrown.slice(n.thrown), console: w.console.slice(n.console), failed: w.failed.slice(n.failed) });
const counts = (w) => ({ thrown: w.thrown.length, console: w.console.length, failed: w.failed.length });

// In-page: what a person sees, briefly: title, headings, controls, fields, and the text.
const OUTLINE = () => {
  const vis = (e) => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const t = (e) => (e.innerText ?? e.value ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
  const name = (e) => e.getAttribute('aria-label') || t(e) || e.getAttribute('title') || e.getAttribute('value') || '';
  const label = (f) => [...(f.labels ?? [])].map((l) => l.innerText.trim()).join(' ') || f.getAttribute('aria-label') || f.getAttribute('placeholder') || f.name || '';
  return {
    title: document.title,
    path: location.pathname + location.search + location.hash,
    headings: [...document.querySelectorAll('h1,h2,h3')].filter(vis).map(t).filter(Boolean).slice(0, 12),
    buttons: [...new Set([...document.querySelectorAll('button,[role=button],input[type=submit],input[type=button]')].filter(vis).map(name).filter(Boolean))].slice(0, 25),
    links: [...new Set([...document.querySelectorAll('a[href]')].filter(vis).map((a) => `${name(a)} → ${a.getAttribute('href')}`))].slice(0, 30),
    fields: [...document.querySelectorAll('input:not([type=hidden]),select,textarea')].filter(vis).map((f) => `${label(f)} (${f.type || f.localName})`).slice(0, 20),
    text: (document.body?.innerText ?? '').replace(/\s+/g, ' ').trim().slice(0, 1500),
    textLength: (document.body?.innerText ?? '').trim().length,
    sameOrigin: [...new Set([...document.querySelectorAll('a[href]')].map((a) => a.href).filter((h) => { try { const u = new URL(h); return u.origin === location.origin && !/\.(pdf|zip|png|jpe?g|svg)$/i.test(u.pathname); } catch { return false; } }).map((h) => { const u = new URL(h); return u.pathname + u.search; }))].slice(0, 60),
  };
};

/** Load a screen: { status, at, outline, problems: { thrown, console, failed } }. */
export async function load(s, path) {
  const ctx = await s.context();
  const page = await ctx.newPage();
  const w = watch(page, s.origin);
  let status = null;
  try {
    const r = await page.goto(s.at(path), { waitUntil: 'load', timeout: LOAD_MS });
    status = r?.status() ?? null;
    await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
    const outline = await page.evaluate(OUTLINE).catch(() => null);
    return { path, status, at: new URL(page.url()).pathname, outline, problems: since(w, { thrown: 0, console: 0, failed: 0 }) };
  } catch (e) {
    return { path, status, error: String(e.message ?? e).split('\n')[0], problems: w };
  } finally { await ctx.close().catch(() => {}); }
}

/**
 * Sign in with a form: open the sign-in page, fill the user and password fields, submit, and keep
 * the browser's cookies and storage. Signed in = the password field is gone afterwards.
 */
export async function signIn(browser, { url, path, user, password }) {
  // (Git Bash rewrites /login in an environment variable into C:/Program Files/Git/login.)
  if (/^[A-Za-z]:[\\/]/.test(path)) throw new Error(`the sign-in page "${path}" is a file path, not a page of the app (Git Bash rewrites /paths in variables): write it without the leading slash, e.g. WRKR_VERIFY_LOGIN_PATH=login`);
  const ctx = await browser.newContext({ viewport: VIEWPORT });
  const page = await ctx.newPage();
  try {
    await page.goto(new URL(path, url).href, { waitUntil: 'load', timeout: LOAD_MS });
    const pass = page.locator('input[type=password]:visible').first();
    await pass.waitFor({ timeout: 10_000 });
    const userField = page.locator('input[type=email]:visible, input[autocomplete=username]:visible, input[name*=user i]:visible, input[name*=email i]:visible, input[name*=login i]:visible, input[type=text]:visible').first();
    await userField.fill(user);
    await pass.fill(password);
    const form = pass.locator('xpath=ancestor::form[1]');
    const submit = form.locator('button[type=submit], input[type=submit], button:not([type])').first();
    await Promise.all([page.waitForLoadState('load').catch(() => {}), (await submit.count()) ? submit.click() : pass.press('Enter')]);
    await page.waitForFunction(() => !document.querySelector('input[type=password]'), null, { timeout: 15_000 }).catch(() => {});
    if (await page.locator('input[type=password]:visible').count()) throw new Error(`still on the sign-in form after submitting at ${page.url()}`);
    return await ctx.storageState();
  } finally { await ctx.close().catch(() => {}); }
}

// What a page shows after a flow, for comparing base and head: text and where it is.
const AFTER = () => ({ path: location.pathname + location.search + location.hash, text: (document.body?.innerText ?? '').replace(/\s+/g, ' ').trim().slice(0, 4000) });

// A goal the engine found on one side, on another: its URLs of the app's own origin moved there
// (base and head run on different ports).
export function onSide(goal, start, origin) {
  if (!goal || !start) return goal;
  const from = new URL(start).origin;
  const move = (u) => { try { const x = new URL(u); return x.origin === from ? `${origin}${x.pathname}${x.search}${x.hash}` : u; } catch { return u; } };
  return { ...goal, ...(goal.url ? { url: move(goal.url) } : {}), ...(goal.popup ? { popup: move(goal.popup) } : {}) };
}

/**
 * Run a task the engine discovered (engine/flows/discover.js) on one side: its stages by pointer, a
 * form filled with valid values and submitted. { ok, goal, after, shown, problems, error? }.
 */
export async function runTask(s, task) {
  const ctx = await s.context();
  const page = await ctx.newPage();
  const w = watch(page, s.origin);
  try {
    const p = await fresh(async () => { await page.goto(s.at(task.route), { waitUntil: 'load', timeout: LOAD_MS }); return { page }; });
    await p.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
    const before = counts(w);
    const stages = task.stages;
    if (!(await replayStages(p, stages.slice(0, -1)))) return { ok: false, error: 'a step before the last could not be found', problems: since(w, before) };
    const last = stages.at(-1);
    const m = await mark(p);
    let r;
    if (last.action === 'form') {
      const values = Object.fromEntries(last.form.fields.map((f) => [f.path, valueFor(f).value]));
      await fillBaseline(p, last.form, values);
      r = last.form.submit ? await pointer(p, 'click', last.form.submit.path) : (await act(p, () => p.keyboard.press('Enter')), { effects: await effects(p, m) });
    } else r = await pointer(p, last.action, last.target.path);
    if (!r) return { ok: false, error: `could not find ${last.target.text || last.target.path}`, problems: since(w, before) };
    await p.waitForLoadState('networkidle', { timeout: 4000 }).catch(() => {});
    const ok = await goalMet(p, onSide(last.goal, task.start, s.origin), m);
    const e = r.effects ?? {};
    return { ok, after: await p.evaluate(AFTER).catch(() => null), shown: (e.shown ?? []).map((x) => x.text).filter(Boolean).slice(0, 6), problems: since(w, before) };
  } catch (e) {
    return { ok: false, error: String(e.message ?? e).split('\n')[0], problems: w };
  } finally { await ctx.close().catch(() => {}); }
}

// ---- flows written as steps (the AI plan, and every repro test) ----
//   { do: 'goto', path } | { do: 'click', text | label | css } | { do: 'fill', label, value }
//   { do: 'select', label, value } | { do: 'press', key } | { do: 'check', label }
//   { do: 'expect', text } | { do: 'expect_no', text } | { do: 'expect_url', path } | { do: 'expect_no_errors' }
export const STEP_KINDS = ['goto', 'click', 'fill', 'select', 'press', 'check', 'expect', 'expect_no', 'expect_url', 'expect_no_errors'];
const STEP_MS = 8000;

function target(page, st) {
  if (st.css) return page.locator(st.css).first();
  const n = st.text ?? st.label ?? '';
  const exact = { name: n, exact: false };
  return page.getByRole('button', exact).or(page.getByRole('link', exact)).or(page.getByRole('menuitem', exact)).or(page.getByRole('tab', exact)).or(page.getByLabel(n, { exact: false })).or(page.getByText(n, { exact: false })).first();
}
const field = (page, st) => (st.css ? page.locator(st.css).first() : page.getByLabel(st.label, { exact: false }).or(page.getByPlaceholder(st.label, { exact: false })).or(page.getByRole('textbox', { name: st.label })).first());

/** Run steps on one side: { ok, failedAt, step, error, after, problems }. Errors the page throws fail `expect_no_errors`. */
export async function runSteps(s, steps, { start = '/' } = {}) {
  const ctx = await s.context();
  const page = await ctx.newPage();
  const w = watch(page, s.origin);
  const done = [];
  try {
    if (steps[0]?.do !== 'goto') await page.goto(s.at(start), { waitUntil: 'load', timeout: LOAD_MS });
    for (const [i, st] of steps.entries()) {
      const fail = (error) => ({ ok: false, failedAt: i, step: st, error, done, after: null, problems: w });
      try {
        switch (st.do) {
          case 'goto': await page.goto(s.at(st.path ?? '/'), { waitUntil: 'load', timeout: LOAD_MS }); await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {}); break;
          case 'click': await act(page, () => target(page, st).click({ timeout: STEP_MS })); break;
          case 'fill': await field(page, st).fill(String(st.value ?? ''), { timeout: STEP_MS }); break;
          case 'select': await field(page, st).selectOption({ label: String(st.value) }, { timeout: STEP_MS }).catch(() => field(page, st).selectOption(String(st.value), { timeout: STEP_MS })); break;
          case 'check': await field(page, st).check({ timeout: STEP_MS }); break;
          case 'press': await act(page, () => page.keyboard.press(st.key ?? 'Enter')); break;
          case 'expect': await page.getByText(String(st.text), { exact: false }).first().waitFor({ state: 'visible', timeout: STEP_MS }); break;
          case 'expect_no': await page.getByText(String(st.text), { exact: false }).first().waitFor({ state: 'hidden', timeout: 3000 }); break;
          case 'expect_url': await page.waitForURL((u) => (new URL(u).pathname + new URL(u).search).startsWith(st.path), { timeout: STEP_MS }); break;
          case 'expect_no_errors': if (w.thrown.length || w.failed.length) return fail(`the page reported ${[...w.thrown, ...w.failed].slice(0, 2).join('; ')}`); break;
          default: return fail(`unknown step "${st.do}"`);
        }
      } catch (e) {
        const msg = String(e.message ?? e).split('\n')[0].replace(/^(locator|page)\.\w+: /, '');
        const res = fail(msg);
        res.after = await page.evaluate(AFTER).catch(() => null);
        return res;
      }
      done.push(i);
    }
    return { ok: true, done, after: await page.evaluate(AFTER).catch(() => null), problems: w };
  } finally { await ctx.close().catch(() => {}); }
}

/** A discovered task as steps (for its repro test): go to its screen, act as it did, expect what base showed. */
export function taskSteps(task, baseResult) {
  const steps = [{ do: 'goto', path: task.route }];
  for (const st of task.stages) {
    if (st.action === 'form') {
      for (const f of st.form.fields) { const v = valueFor(f).value; if (v !== undefined && v !== true) steps.push({ do: 'fill', css: f.path, label: f.label || f.placeholder || f.name || f.path, value: String(v) }); }
      steps.push(st.form.submit ? { do: 'click', css: st.form.submit.path, text: st.form.submit.text } : { do: 'press', key: 'Enter' });
    } else steps.push({ do: 'click', css: st.target.path, text: st.target.text || undefined });
  }
  const goal = task.stages.at(-1).goal;
  if (goal?.url) steps.push({ do: 'expect_url', path: new URL(goal.url).pathname });
  for (const t of (baseResult?.shown ?? []).slice(0, 3)) steps.push({ do: 'expect', text: t.slice(0, 120) });
  steps.push({ do: 'expect_no_errors' });
  return steps;
}
