// Check one state of one page: open it, run the checker, collect evidence.
// Runs in the scan's own thread, or in worker threads (cli/check-worker.js)
// when states are checked in parallel.
import { siteFacts } from './site-checks.js';
import { Worker } from 'node:worker_threads';
import { freemem } from 'node:os';
import { check } from '../engine/check.js';
import { collect, installPathRecorder } from './collect.js';
import { signatureOf } from '../engine/flows/reveal.js';

// Memory left to the rest of the machine: no new check starts below it while
// another check is running (the same reserve the state engine's renders keep).
const FREE_MEMORY_RESERVE = 2 * 1024 ** 3;
// Times a state is opened before a load timeout is reported (the state
// engine's RENDER_ATTEMPTS).
const OPEN_ATTEMPTS = 3;
// Checks that leave the pointer, viewport, focus and text size alone: run
// again on a fresh replay of a revealed state the full check did not keep (a
// hover card goes when a check moves the pointer or resizes the page). The
// probe-copy checks (pointer, layers, select-context) load the URL afresh and
// never see a revealed state.
const STILL_CHECKS = ['axe', 'dom', 'same-name-links', 'contrast-pixels', 'field-boundary', 'text-spacing', 'language', 'animated-gifs'];

// Same-origin pages linked from the page, in document order. A fragment is
// dropped unless it is a hash route (#/login), which is a page of its own.
// A site that redirects example.com to www.example.com (or back) is one site:
// links on the host the page landed on count when the two differ only by www,
// and are named on the scan's origin so one page is queued once.
const linksOf = (page, origin) => page.evaluate((origin) => {
  const bare = (o) => o.replace(/^(https?:\/\/)www\./, '$1');
  const here = bare(location.origin) === bare(origin) ? location.origin : origin;
  return [...document.querySelectorAll('a[href]')]
    .map((a) => { try { const u = new URL(a.getAttribute('href'), document.baseURI); if (!(u.hash.length > 2 && u.hash.startsWith('#/'))) u.hash = ''; return u; } catch { return null; } })
    .filter((u) => u && /^https?:$/.test(u.protocol) && (u.origin === origin || u.origin === here))
    .map((u) => (u.origin === origin ? u.href : origin + u.href.slice(u.origin.length)));
}, origin).catch(() => []);

// -> { status: 'ok' | 'error', error?, skipped?, title, checkErrors, raw, links, replay, seconds }
// With `links` (an origin), also the same-origin pages the state links to.
// `checkOptions` go to engine/check.js check() (e.g. { bestPractice: true }).
export async function checkState(state, freshContext, { links = null, checkOptions = {} } = {}) {
  const ts = Date.now();
  const out = { status: 'ok', title: null, checkErrors: [], raw: null };
  let context;
  try {
    // A state that didn't load, or (explored states) didn't go idle in time
    // or didn't settle to the explored structure, on a busy machine isn't the
    // state yet: open it again, as the state engine renders a timed-out world again.
    let opened;
    for (let i = 1; ; i++) {
      context = await freshContext();
      try {
        opened = await state.open(context);
        if (!opened.replay || (opened.replay.idle && !opened.replay.mismatch) || i === OPEN_ATTEMPTS) break;
      } catch (e) {
        if (i === OPEN_ATTEMPTS) throw e;
      }
      out.attempts = i + 1;
      await context.close().catch(() => {});
    }
    const { page } = opened;
    if (opened.replay) out.replay = opened.replay;
    // Not the explored state (cli/states.js settle): its checks would measure another screen.
    if (opened.replay?.mismatch) throw new Error(`replay mismatch: ${opened.replay.why}`);
    const type = opened.response?.headers()['content-type'] ?? '';
    if (opened.response && !opened.response.ok()) throw new Error(`HTTP ${opened.response.status()}`);
    if (type && !/html/.test(type)) return { skipped: true, error: `not a page (${type})` };
    if (links) {
      out.links = await linksOf(page, links);
      // The page's structure, to tell page kinds apart (crawling by template).
      out.signature = await signatureOf(page, { route: false }).catch(() => null);
    }
    await installPathRecorder(page);
    await check(page, checkOptions);
    // Facts for the criteria about a set of pages (cli/site-checks.js), compared after the scan.
    await page.evaluate(siteFacts).catch(() => {});
    // A revealed state (dialog, menu, hover card): did it last through every check?
    if (opened.held) out.replay.held = await opened.held().catch(() => false);
    const raw = await collect(page, {
      reopen: async () => {
        const ctx = await freshContext();
        const { page: p } = await state.open(ctx);
        await p.evaluate(() => new Promise((r) => requestAnimationFrame(() => r())));
        return { page: p, close: () => ctx.close() };
      },
    });
    if (!raw) throw new Error('page navigated away during the check; its findings were lost');
    out.title = raw.title;
    out.checkErrors = raw.checkErrors;
    if (raw.tried?.length) out.tried = raw.tried;
    out.raw = raw;
    if (out.replay?.held === false) out.extra = [await stillPass(state, freshContext, out, checkOptions)];
  } catch (e) {
    out.status = 'error';
    out.error = String(e.message ?? e).split('\n')[0].slice(0, 300);
  } finally {
    out.seconds = (Date.now() - ts) / 1000;
    await context?.close().catch(() => {});
  }
  return out;
}

// The second pass of a revealed state the full check did not keep.
async function stillPass(state, freshContext, out, checkOptions) {
  const ctx = await freshContext();
  try {
    const { page, held } = await state.open(ctx);
    await installPathRecorder(page);
    await check(page, { ...checkOptions, only: STILL_CHECKS });
    out.replay.heldStill = await held().catch(() => false);
    const raw = await collect(page);
    if (!raw) throw new Error('page navigated away during the second pass');
    out.checkErrors.push(...raw.checkErrors.map((e) => ({ ...e, check: `${e.check} (second pass)` })));
    if (raw.tried?.length) (out.tried ??= []).push(...raw.tried.map((t) => ({ ...t, check: `${t.check} (second pass)` })));
    return raw;
  } catch (e) {
    out.checkErrors.push({ check: 'second pass', error: String(e.message ?? e).split('\n')[0].slice(0, 300) });
    return null;
  } finally {
    await ctx.close().catch(() => {});
  }
}

// Check tasks ([{ pageUrl, state }]) in `concurrency` worker threads, each
// with its own browser; the provider is rebuilt in each from provider.spec.
// Results come back in task order. A check starts when a worker is free and
// the machine has memory to spare (or nothing else is checking).
export async function inWorkers(spec, viewport, tasks, concurrency, log = () => {}, checkOptions = {}) {
  if (!spec) throw new Error('this state provider cannot run in workers (no spec)');
  const results = new Array(tasks.length);
  const n = Math.min(concurrency, tasks.length);
  const workers = Array.from({ length: n }, () => new Worker(new URL('./check-worker.js', import.meta.url), { workerData: { spec, viewport, checkOptions } }));
  let next = 0, active = 0, done = 0;
  try {
    await new Promise((resolve, reject) => {
      const idle = [...workers];
      const admit = () => {
        while (idle.length && next < tasks.length && (active === 0 || freemem() > FREE_MEMORY_RESERVE)) {
          const w = idle.shift();
          const i = next++;
          active++;
          log(`check [${i + 1}/${tasks.length}] ${tasks[i].state.label}`);
          w.postMessage({ i, pageUrl: tasks[i].pageUrl, stateId: tasks[i].state.id });
        }
        if (done === tasks.length) resolve();
      };
      for (const w of workers) {
        w.on('message', ({ i, result, closed }) => {
          if (closed) return;
          // Screenshots cross the thread boundary as Uint8Arrays.
          for (const raw of [result.raw, ...(result.extra ?? [])]) for (const el of raw?.elements ?? []) if (el.shot) el.shot = Buffer.from(el.shot);
          results[i] = result;
          active--;
          done++;
          idle.push(w);
          admit();
        });
        w.on('error', reject);
      }
      admit();
    });
  } finally {
    // Each worker closes its browser before it is stopped.
    await Promise.all(workers.map((w) => new Promise((r) => {
      w.once('message', r);
      w.postMessage({ close: true });
    }).then(() => w.terminate())));
  }
  return results;
}
