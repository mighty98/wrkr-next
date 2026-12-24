// Open the app in a browser, on the engine's stage (engine/state/stage.js): a visit, what goes wrong on it, a sign-in,
// and a flow written as steps.
import { STEPS } from '../../engine/reading/steps.js';
import { EYES_SCRIPT } from '../../engine/flows/observe.js';
import { PENDING_SCRIPT } from '../../engine/state/pending.js';
import { MOMENT_SCRIPT } from '../../engine/state/moment.js';
import { DRAWN, Stage, pause, pauseTime } from '../../engine/state/stage.js';
import { EARS_SCRIPT } from './aim.js';
import { HOLD_SCRIPT } from './held.js';
import { OWN_SCRIPT, blankText } from './own-address.js';
import { SAME_DICE } from './ran.js';
import { TOUCH_SCRIPT } from './touch.js';

export const VIEWPORT = { width: 1280, height: 900 };
const LOAD_MS = 30_000;
const REBUILDS = 3;          // a file that changed more often than this is made anew for every request
const WORKER_MS = 3000;   // a worker asked and silent for so long is taken not to answer at all
const CALLED_BY = 8;       // so many calls back is asked who began a request, across timers and promises
const SAME_MOMENT = 1000;   // so many looks at the clock are one moment; a loop that waits for time makes more

// One moment and one seed for everything this run opens: the hour that has begun, so that two runs in it see the same time.
export const DICE = { now: Math.floor(Date.now() / 3_600_000) * 3_600_000, seed: 20 };

// Limits, the same for both versions, and said when they cut something off: how long an answer is waited for, on our clock;
// how far a step's own timers are followed, on the page's (what one second shows is looked at before the rest); how many
// timers. A page that goes on for good reaches them, and is looked at where it stands then.
const ANSWER_MS = 30_000, SOON_MS = 1000, AFTER_MS = 20_000, TIMERS = 2000;

/** A window of one side, used for one visit after another. */
class Visit extends Stage {
  constructor(side) { super(); this.side = side; this.deed = 0; this.w = null; this.open = new Map(); this.waits = ''; this.apart = null; this.gave = new Set(); this.loops = new Set(); }

  async make(browser) {
    const { side } = this, { origin, outside, ours, aim } = side;
    // (An app that asks whether movement is wanted is told no; what moves all the same: STILL.)
    const c = await browser.newContext({ viewport: VIEWPORT, reducedMotion: 'reduce', ...(outside ? { serviceWorkers: 'block' } : {}) });
    await pauseTime(c, { at: DICE.now, patience: SAME_MOMENT });
    await c.addInitScript(SAME_DICE, DICE.seed);
    await c.addInitScript({ content: `${PENDING_SCRIPT}\n${MOMENT_SCRIPT(TIMERS)}\n${EYES_SCRIPT}\n${EARS_SCRIPT}\n${TOUCH_SCRIPT}\n${OWN_SCRIPT(origin)}` });
    if (aim) await c.addInitScript({ content: HOLD_SCRIPT(aim) });
    if (ours) await c.grantPermissions(['clipboard-read', 'clipboard-write'], { origin }).catch(() => {});
    if (outside) await outside.guard(c, origin, { own: ours });
    const page = await c.newPage();
    this.from = DICE.now + 1000;   // the moment every page opens at
    await this.attach(c, page, { at: this.from });
    if (outside) {
      this.cdp.on('Network.requestWillBeSent', (e) => outside.begun(c, origin, e));
      await this.cdp.send('Network.enable'); await this.cdp.send('Debugger.setAsyncCallStackDepth', { maxDepth: CALLED_BY });
    }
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
    for (const e of ['requestfinished', 'requestfailed']) page.on(e, (rq) => { this.open.delete(rq); });
    this.w = watch(page, origin, { ours });
    this.take = side.ran?.on(this) ?? null;
    return this;
  }
  waitsFor(q) { return ['document', 'stylesheet', 'image', 'font'].includes(q.resourceType()); }

  /** Open a page of the app as somebody does who was never here: { status }. */
  async goto(path) {
    const { page, side } = this;
    await side.app?.gate?.ask({ who: this, next: `when ${path} was opened` });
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
    this.open.clear(); this.inflight.clear(); this.deed = 0; this.waits = ''; this.apart = null;
    for (const k of ['thrown', 'console', 'failed', 'said']) this.w[k].length = 0;
    this.writes = 0;
    await this.cdp.askAgain?.();
    const r = await page.goto(side.at(path), { waitUntil: 'load', timeout: LOAD_MS });
    await this.cdp.send('Page.resetNavigationHistory').catch(() => {});
    await this.settle();
    return { status: r?.status() ?? null };
  }

  /** A step begins, if the app may be asked for more (gate.js): its dice, and its timers (engine/state/moment.js). */
  async begin(what) { await this.side.app?.gate?.ask({ who: this, next: `by this step: ${what}` }); const n = ++this.deed; await Promise.all(this.page.frames().map((f) => f.evaluate((n) => { window.__wrkrDeal?.(n); window.__wrkrMoment?.begin(n + 1); }, n).catch(() => {}))); }

  /** What the page waits for that is not its own time: requests, files, a worker, the browser itself. A request nobody has answered once is not waited for again, in either version. */
  waiting(p) {
    const gone = this.silent.bind(this);
    return [...[...this.open.values()].map((k) => blankText(k, this.side.origin)).filter((k) => !gone(k)), ...[...this.inflight].map((q) => blankText(`${q.method()} ${q.url().split('?')[0]}`, this.side.origin)).filter((k) => !gone(k)), ...(this.reading() ? ['a script to be read'] : []), ...(!p ? ['the page itself'] : p.workers > 0 ? ['a worker'] : p.work > 0 ? ['the browser itself'] : [])];
  }

  /**
   * Until nothing is under way that this step began, up to `limit` ms of the page's time after it. While the browser is at
   * work the page's clock stands still; then it goes on from timer to timer (moment.js). false when an answer did not
   * come in the time there is: `waits` says which, and the page is halfway to something.
   */
  async rest(limit) {
    const until = Date.now() + ANSWER_MS, known = limit > SOON_MS ? [...this.side.loops] : [];
    let asked = null, worker = null;   // what the page asks for and no request is seen of; since when only a worker is waited for
    for (;;) {
      const p = await this.ev(() => ({ ...window.__wrkrState?.pending })).catch(() => null), l = this.page.isClosed() ? [] : this.waiting(p && 'timers' in p ? p : null);
      if (l.length === 1 && l[0] === 'a worker') { worker ??= Date.now(); if (Date.now() - worker > WORKER_MS) await this.ev(() => window.__wrkrState.silence()).catch(() => {}); } else worker = null;
      if (l.length) {
        if (Date.now() > until) { for (const k of l) this.gave.add(k); this.waits = [...new Set(l)].sort().join(', '); return false; }
        await pause(4); continue;
      }
      if (this.page.isClosed()) return false;
      // (Asked for, and no request is seen: it may be on its way to the browser. Once it has drawn, it would be there; then
      // the page answers itself, by its own time.)
      if (p.requests > this.open.size && asked !== p.requests) { asked = p.requests; await this.ev(DRAWN).catch(() => {}); continue; }
      const how = await Promise.all(this.page.frames().map((f) => this.within(f.evaluate(([ms, known]) => window.__wrkrMoment?.run(ms, known), [limit, known]), 'stopped answering (its clock)', ANSWER_MS).catch((e) => { if (this.stuck) throw e; return 'asked'; })));
      if (how.includes('asked')) continue;
      // With a frame the browser tells the page that an address changed, that something has another size or came into view, and runs a module it has just read.
      await this.ev(DRAWN).catch(() => {});
      const q = await this.ev(([ms, known]) => ({ ...window.__wrkrState?.pending, open: window.__wrkrMoment?.open(ms, known) }), [limit, known]).catch(() => null);
      if (!q || this.waiting(q).length || q.messages || (q.open && !how.includes('endless')) || (q.requests > this.open.size && asked !== q.requests)) continue;
      this.waits = this.still();
      if (limit > SOON_MS) for (const l of await Promise.all(this.page.frames().map((f) => f.evaluate(() => window.__wrkrMoment?.loops() ?? []).catch(() => [])))) for (const at of l) this.loops.add(at);
      return true;
    }
  }
  silent(k) { return this.side.never.has(k) || this.gave.has(k); }
  /** What was never answered and is still open: the same in both versions, or they do not wait for the same. */
  still() { return [...new Set([...this.open.values()].map((k) => blankText(k, this.side.origin)))].filter((k) => this.silent(k)).sort().join(', '); }

  /**
   * Until the page is done. Not when `brief`: whoever acts at once finds what is there only for a moment. soon: what was
   * shown a second after the step, words and controls, when something was still to come then (a message fades, a save is
   * made), and at what moment. fleeting: was there more to act on then?
   */
  async settle({ brief = false, passing = false } = {}) {
    const usable = () => this.ev(() => [...document.querySelectorAll('a[href], button, input, select, textarea, summary')].filter((e) => window.__flows?.isVisible(e)).map((e) => window.__flows.pathOf(e))).catch(() => []);
    this.soon = null; this.fleeting = false;
    if (!(await this.rest(SOON_MS)) || brief || !(await this.ev(([ms, known]) => window.__wrkrMoment?.open(ms, known), [AFTER_MS, [...this.side.loops]]).catch(() => false))) return;
    if (passing) { await this.rest(AFTER_MS); return; }   // nobody looks here: a step of a way that is gone once more
    this.soon = await this.ev(SNAP, LINES).catch(() => null);
    if (this.soon) this.soon.at = await this.now();
    const before = await usable();
    await this.rest(AFTER_MS);
    const after = new Set(await usable());
    this.fleeting = before.some((p) => !after.has(p));
  }
  /** What this window has found never to answer or never to rest is known to both sides from now on. Said between two steps, or one of them would know it in the middle of one. */
  tell() { for (const [mine, all] of [[this.gave, this.side.never], [this.loops, this.side.loops]]) { for (const x of mine) all.add(x); mine.clear(); } }
  /** The moment the page stands at; and on to one another page stands at. */
  now() { return this.ev(() => window.__wrkrMoment?.now() ?? null).catch(() => null); }
  async to(time) { await this.within(Promise.all(this.page.frames().map((f) => f.evaluate((t) => window.__wrkrMoment?.to(t), time).catch(() => {}))), 'stopped answering (its clock)', ANSWER_MS); await this.rest(AFTER_MS); }
  /** How often the page has rolled the dice, by the file that did. */
  draws() { return this.ev(() => window.__wrkrDraws?.() ?? {}).catch(() => ({})); }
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
    never: outside?.never ?? new Set(), loops: outside?.loops ?? new Set(),   // what nobody answered once, and what goes on for good: known to both sides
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
        if (opened && !st.do.startsWith('expect') && st.do !== 'say_yes') await v.begin([st.do, st.name ?? st.text ?? st.path ?? st.key].filter(Boolean).join(' '));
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
