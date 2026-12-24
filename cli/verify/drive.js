// Open the app in a browser, on the engine's stage (engine/state/stage.js): a visit, what goes wrong on it, a sign-in,
// and a flow written as steps.
import { STEPS } from '../../engine/reading/steps.js';
import { EYES_SCRIPT } from '../../engine/flows/observe.js';
import { PENDING_SCRIPT } from '../../engine/state/pending.js';
import { Stage, pauseTime } from '../../engine/state/stage.js';
import { EARS_SCRIPT } from './aim.js';
import { HOLD_SCRIPT } from './held.js';
import { OWN_SCRIPT, blankText } from './own-address.js';
import { SAME_DICE } from './ran.js';
import { TOUCH_SCRIPT } from './touch.js';

export const VIEWPORT = { width: 1280, height: 900 };
const LOAD_MS = 30_000;
const REBUILDS = 3;          // a file that changed more often than this is made anew for every request
const SAME_MOMENT = 1000;   // so many looks at the clock are one moment; a loop that waits for time makes more

// One moment and one seed for everything this run opens.
const DICE = { now: Date.now(), seed: 20 };

// In page: movement made in CSS is on the browser's own clock, and where a thing is while it moves depends on when one
// looks. What moves to an end is there at once, with the events an app waits for; what moves for ever stands at its
// start. Was there any? (The app is told with the next frame.)
const STILL = () => {
  const moving = document.getAnimations().filter((a) => a.playState === 'running' || a.pending);
  if (!moving.length) return false;
  for (const a of moving) try { if (Number.isFinite(Number(a.effect?.getComputedTiming().endTime))) a.finish(); else { a.pause(); a.currentTime = 0; } } catch { a.cancel(); }
  return true;
};

/** A window of one side, used for one visit after another. */
class Visit extends Stage {
  constructor(side) { super(); this.drawn = true; this.awaited = () => [...this.open.values()].filter((k) => !this.endless.has(k)); this.side = side; this.deed = 0; this.w = null; this.endless = new Set(); this.open = new Map(); }

  async make(browser) {
    const { side } = this, { origin, outside, ours, aim } = side;
    // (An app that asks whether movement is wanted is told no; what moves all the same: STILL.)
    const c = await browser.newContext({ viewport: VIEWPORT, reducedMotion: 'reduce', ...(outside ? { serviceWorkers: 'block' } : {}) });
    await pauseTime(c, { at: DICE.now, patience: SAME_MOMENT });
    await c.addInitScript(SAME_DICE, DICE.seed);
    await c.addInitScript({ content: `${PENDING_SCRIPT}\n${EYES_SCRIPT}\n${EARS_SCRIPT}\n${TOUCH_SCRIPT}\n${OWN_SCRIPT(origin)}` });
    if (aim) await c.addInitScript({ content: HOLD_SCRIPT(aim) });
    if (ours) await c.grantPermissions(['clipboard-read', 'clipboard-write'], { origin }).catch(() => {});
    if (outside) await outside.guard(c, origin, { own: ours });
    const page = await c.newPage();
    await this.attach(c, page, { at: DICE.now + 1000 });
    // Files the app is served change while it is looked at when what serves them builds again; one that is another each
    // time it is asked for does so by design.
    this.cdp.on('Debugger.scriptParsed', (e) => {
      const file = e.url.split(/[?#]/)[0];
      if (!e.url.startsWith(`${origin}/`) || e.startLine || e.startColumn || e.executionContextAuxData?.isDefault === false) return;
      const was = side.served.get(file) ?? { hash: e.hash, other: 0 };
      side.served.set(file, was);
      if (was.hash === e.hash) return;
      was.hash = e.hash;
      if (++was.other <= REBUILDS) side.rebuilt++;
    });
    this.writes = 0;
    page.on('request', (rq) => {
      const data = /^(xhr|fetch)$/.test(rq.resourceType());
      if (data) this.open.set(rq, `${rq.method()} ${rq.url().split('?')[0]}`);
      if (!/^(GET|HEAD|OPTIONS)$/i.test(rq.method()) && rq.url().startsWith(`${origin}/`)) this.writes++;   // the app's own server, not somebody's statistics
    });
    for (const e of ['requestfinished', 'requestfailed']) page.on(e, (rq) => { this.endless.delete(this.open.get(rq)); this.open.delete(rq); });
    this.w = watch(page, origin, { ours });
    this.take = side.ran?.on(this) ?? null;
    return this;
  }
  waitsFor(q) { return ['document', 'stylesheet', 'image', 'font'].includes(q.resourceType()); }

  /** Open a page of the app as somebody does who was never here: { status }. */
  async goto(path) {
    const { page, side } = this;
    if (page.url() !== 'about:blank') {
      await page.evaluate(() => { try { sessionStorage.clear(); } catch { /* none */ } }).catch(() => {});
      await this.leave();
      await this.wipe(side.origin);
    }
    if (side.storageState?.cookies?.length) await this.context.addCookies(side.storageState.cookies);
    // what a sign-in left in the browser's storage is there when a visit begins, and not put back when the app removes it
    if (side.storageState && this.state !== side.storageState) {
      this.state = side.storageState; this.times = (this.times ?? 0) + 1;
      const kept = this.state.origins?.find((x) => x.origin === side.origin)?.localStorage;
      if (kept?.length) await this.context.addInitScript(([kept, n]) => { try { if (Number(sessionStorage.wrkrSignedIn ?? 0) >= n) return; sessionStorage.wrkrSignedIn = n; for (const { name, value } of kept) localStorage.setItem(name, value); } catch { /* no storage here */ } }, [kept, this.times]);
    }
    side.outside?.begin(this.context);
    this.open.clear(); this.inflight.clear(); this.deed = 0;
    for (const k of ['thrown', 'console', 'failed', 'said']) this.w[k].length = 0;
    this.writes = 0;
    await this.cdp.askAgain?.();
    const r = await page.goto(side.at(path), { waitUntil: 'load', timeout: LOAD_MS });
    await this.cdp.send('Page.resetNavigationHistory').catch(() => {});
    await this.settle();
    return { status: r?.status() ?? null };
  }

  /**
   * Until the page is done. Then the time goes on to the next mark (stage.js), and what waits for time gets it: a message
   * fades, a save is made. Not when `brief`: whoever acts at once finds what is there only for a moment. soon: what was
   * shown at rest before that, words and controls, and at what moment. fleeting: was there more to act on then?
   * waits: what it still waits for, '' when for nothing: then what it shows is halfway to something,
   * and is held against nothing. What was once not answered in all the time there is, is not waited for so long again.
   */
  async settle({ brief = false, passing = false } = {}) {
    const known = () => [...this.open.values()].filter((k) => this.endless.has(k)).length;
    const drain = async () => {
      const ok = await this.drain({ held: known, settling: () => this.ev(STILL).catch(() => false) });
      // (One that goes on by its own clock waits for nobody: that is no reason not to look at it.)
      if (!ok && this.waits) for (const k of this.open.values()) this.endless.add(k);
      this.waits = blankText([...new Set([...this.waits.split(', '), ...[...this.open.values()].filter((k) => this.endless.has(k))])].filter(Boolean).sort().join(', '), this.side.origin);
    };
    const usable = () => this.ev(() => [...document.querySelectorAll('a[href], button, input, select, textarea, summary')].filter((e) => window.__flows?.isVisible(e)).map((e) => window.__flows.pathOf(e))).catch(() => []);
    this.soon = null; this.fleeting = false;
    await drain();
    if (brief) return;
    if (!(await this.ev(() => window.__wrkrState?.pending.later).catch(() => 0))) { await this.mark(); return; }
    if (passing) { await this.mark(); await drain(); return; }   // nobody looks here: a step of a way that is gone once more
    this.soon = await this.ev(SNAP, LINES).catch(() => null);
    if (this.soon) this.soon.at = await this.ev(() => Date.now()).catch(() => null);
    const before = await usable();
    await this.mark();
    await drain();
    const after = new Set(await usable());
    this.fleeting = before.some((p) => !after.has(p));
  }
  lines() { return this.ev(() => (document.body?.innerText ?? '').split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean)).catch(() => []); }
}

/**
 * A side of the comparison: { name, url, storageState? }. ours: a copy the wrkr started itself, where any button may be
 * pressed. ran: what watches for the changed lines (ran.js). outside: what stands between the app and servers that are
 * not ours to change (outside.js). aim: the ways back from the change (aim.js). app: the copy the wrkr runs (apps.js), which
 * it can start anew. turns: both versions change the same data, so what is done is done by one after the other. signIn: how to get in once more, for an app started anew may have forgotten who was in.
 */
export function side(browser, { name, url, storageState = null, ours = false, ran = null, outside = null, aim = null, app = null, signIn = null, turns = false }) {
  const origin = new URL(url).origin, idle = [];
  return {
    name, url, origin, ours, ran, aim, storageState, outside, app, signIn, turns,
    /** The app as it was before anybody used it. */
    async again() { await app.again(); if (signIn) this.storageState = await signIn().catch(() => this.storageState); },
    served: new Map(), rebuilt: 0,   // the scripts it was given, and how often one of them had become another
    at: (path) => new URL(path, url).href,
    /** A window nobody uses, or with `fresh` one that nobody ever used. Give it back with `back`. */
    async window({ fresh = false } = {}) { const v = (!fresh && idle.pop()) || await made(new Visit(this), browser); v.fresh = fresh; return v; },
    async back(v) { if (v.fresh || v.stuck || v.page.isClosed()) await v.within(v.context.close(), 'could not be closed').catch(() => {}); else idle.push(v); },
  };
}

const made = (v, browser) => v.within(v.make(browser), 'could not be made', 60_000);

/** What an error says, without its stack: that names the folder and the build of the copy it came from. */
export const told = (text) => text.split(/\n\s+at |\n\S*@https?:/)[0].trim().slice(0, 300);

/**
 * Watch a page for what goes wrong: thrown errors, console errors, failed or refused requests of the app's own origin.
 * ours: a copy the wrkr started itself. There a question ("Delete this?") is answered with yes, elsewhere with no.
 * What a dialog said is kept in `said`: a person reads it.
 */
export function watch(page, origin, { ours = false } = {}) {
  const w = { thrown: [], console: [], failed: [], said: [] };
  page.on('pageerror', (e) => w.thrown.push(told(String(e.message ?? e))));
  page.on('console', (m) => { if (m.type() === 'error' && !/ERR_BLOCKED_BY_CLIENT/.test(m.text())) w.console.push(told(m.text())); });
  page.on('response', (r) => {
    try {
      if (r.status() >= 400 && new URL(r.url()).origin === origin && !/favicon/.test(r.url())) w.failed.push(`${r.request().method()} ${new URL(r.url()).pathname} → ${r.status()}`);
    } catch { /* not a URL */ }
  });
  page.on('requestfailed', (r) => { try { if (new URL(r.url()).origin === origin) w.failed.push(`${r.method()} ${new URL(r.url()).pathname} → ${r.failure()?.errorText ?? 'failed'}`); } catch { /* not a URL */ } });
  page.on('dialog', (d) => {
    if (d.type() !== 'beforeunload') w.said.push(`${d.type()}: ${told(d.message())}`);
    (ours || w.yes ? d.accept(d.type() === 'prompt' ? d.defaultValue() || 'Sample item 9' : undefined) : d.dismiss()).catch(() => {});
  });
  // a window the app opens is noted and closed: what it shows is another page
  page.on('popup', (p) => { w.said.push(`new window: ${p.url().replace(origin, '')}`); p.close().catch(() => {}); });
  return w;
}

export const LINES = 2000;      // of a screen's text, and of its controls
// In page: what a person sees, as lines and controls, for comparing two renders of a state.
export const SNAP = (LINES) => {
  const vis = (e) => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const own = window.__wrkrOwn ?? ((t) => t), clean = (s) => own(String(s ?? '')).replace(/\s+/g, ' ').trim();
  const lines = (document.body?.innerText ?? '').split('\n').map(clean).filter(Boolean).map((l) => l.slice(0, 160)).slice(0, LINES);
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
    const pic = e.querySelector('svg, img');   // a button that shows a tick now and showed two sheets before
    if (pic) { let h = 0; for (const c of pic.localName === 'img' ? pic.getAttribute('src') ?? '' : [...pic.querySelectorAll('*')].map((x) => [x.localName, ...[...x.attributes].filter((y) => /^(d|points|href|cx|cy|r|x|y|x1|x2|y1|y2|width|height)$/.test(y.name)).map((y) => y.value)].join(' ')).join('|')) h = (h * 31 + c.charCodeAt(0)) | 0; bits.push(`picture ${(h >>> 0).toString(36)}`); }
    if (e.localName === 'a') { try { const u = new URL(e.href); bits.push(u.protocol === 'blob:' ? '→ a file made here' : `→ ${u.origin === location.origin ? u.pathname + u.search + u.hash : u.host}`); } catch { /* none */ } }
    if (['text', 'email', 'search', 'number', 'tel', 'url', ''].includes(e.type ?? '') && e.value) bits.push(`= ${clean(e.value).slice(0, 40)}`);
    controls.push(bits.join(' '));
    if (controls.length >= LINES) break;
  }
  return { path: location.pathname + location.search + location.hash, title: document.title, lines, controls };
};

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
  const v = await s.window();
  try {
    const { status } = await v.goto(path);
    const outline = await v.ev(OUTLINE).catch(() => null);
    return { path, status, at: new URL(v.page.url()).pathname, outline, ...(v.take ? { change: await v.take() } : {}), problems: problemsOf(v.w) };
  } catch (e) {
    return { path, status: null, error: String(e.message ?? e).split('\n')[0], problems: problemsOf(v.w) };
  } finally { await s.back(v); }
}
const problemsOf = ({ thrown, console: said, failed }) => ({ thrown: [...thrown], console: [...said], failed: [...failed] });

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

// ---- flows written as steps (the AI plan, and every repro test) ----
//   { do: 'goto', path } | { do: 'click', text | label | css } | { do: 'fill', label, value }
//   { do: 'select', label, value } | { do: 'press', key } | { do: 'check', label } | { do: 'back' } | { do: 'reload' }
//   { do: 'expect_as_before', lines: [[text, times]], controls, path }: what a walk saw differ, as the old version had it (walk.js)
//   { do: 'expect', text } | { do: 'expect_no', text } | { do: 'expect_url', path } | { do: 'expect_no_errors' }
export const STEP_KINDS = [...Object.keys(STEPS), 'expect', 'expect_no', 'expect_url', 'expect_no_errors'];
const WAIT_MS = 3000;

function target(page, st) {
  if (st.css) return page.locator(st.css).first();
  const n = st.text ?? st.label ?? '';
  const exact = { name: n, exact: false };
  return page.getByRole('button', exact).or(page.getByRole('link', exact)).or(page.getByRole('menuitem', exact)).or(page.getByRole('tab', exact)).or(page.getByLabel(n, { exact: false })).or(page.getByText(n, { exact: false })).first();
}
const field = (page, st) => (st.css ? page.locator(st.css).first() : page.getByLabel(st.label, { exact: false }).or(page.getByPlaceholder(st.label, { exact: false })).or(page.getByRole('textbox', { name: st.label })).first());

/** Run steps on one side: { ok, failedAt, step, error, after, problems }. Errors the page throws fail `expect_no_errors`. */
export async function runSteps(s, steps, { start = '/' } = {}) {
  const v = await s.window(), { page, w } = v, done = [];
  w.yes = false;
  const after = async () => { const at = new URL(page.url()), lines = await v.lines(); return { path: at.pathname + at.search + at.hash, title: await page.title(), text: lines.join(' ').slice(0, 4000), lines, said: [...w.said] }; };
  const see = async (st, shown) => { await page.getByText(String(st.text), { exact: false }).first().waitFor({ state: shown ? 'visible' : 'hidden', timeout: WAIT_MS }); };
  let opened = false;
  try {
    for (const [i, st] of steps.entries()) {
      const fail = (error) => ({ ok: false, failedAt: i, step: st, error, done, after: null, problems: problemsOf(w) });
      const loc = () => target(page, st), t = { timeout: WAIT_MS };
      try {
        if (!opened && !['goto', 'say_yes'].includes(st.do)) { await v.goto(start); opened = true; }
        switch (st.do) {
          case 'say_yes': w.yes = true; break;
          case 'goto': if (opened) { await page.goto(s.at(st.path ?? '/'), { waitUntil: 'load', timeout: LOAD_MS }); await v.settle(); } else await v.goto(st.path ?? '/'); opened = true; break;
          case 'click': await loc().click(t); break;
          case 'hover': await loc().hover(t); break;
          case 'dblclick': await loc().dblclick(t); break;
          case 'rightclick': await loc().click({ button: 'right', ...t }); break;
          case 'fill': await field(page, st).fill(String(st.value ?? ''), t); break;
          case 'select': await field(page, st).selectOption({ label: String(st.value) }, t).catch(() => field(page, st).selectOption(String(st.value), t)); break;
          case 'check': await field(page, st).check(t); break;
          case 'press': await page.keyboard.press(st.key ?? 'Enter'); break;
          case 'back': await page.goBack({ waitUntil: 'commit', timeout: LOAD_MS }).catch(() => {}); break;
          case 'reload': await page.reload({ waitUntil: 'load', timeout: LOAD_MS }); break;
          case 'expect': await see(st, true); break;
          case 'expect_no': await see(st, false); break;
          case 'expect_url': { const at = await after(); if (!at.path.startsWith(st.path)) return { ...fail(`it is at ${at.path}`), after: at }; break; }
          case 'expect_no_errors': if (w.thrown.length || w.failed.length) return fail(`the page reported ${[...w.thrown, ...w.failed].slice(0, 2).join('; ')}`); break;
          case 'expect_as_before': { const { see: state, notAsBefore } = await import('./walk.js'), no = notAsBefore((await state(v)).snap, st); if (no) return { ...fail(no), after: await after() }; break; }
          default: return fail(`unknown step "${st.do}"`);
        }
        if (!st.do.startsWith('expect') && !['goto', 'say_yes', 'fill', 'check'].includes(st.do)) await v.settle({ brief: st.brief });
      } catch (e) {
        return { ...fail(String(e.message ?? e).split('\n')[0].replace(/^(locator|page)\.\w+: /, '')), after: await after().catch(() => null) };
      }
      done.push(i);
    }
    return { ok: true, done, after: await after().catch(() => null), problems: problemsOf(w) };
  } finally { await s.back(v); }
}
