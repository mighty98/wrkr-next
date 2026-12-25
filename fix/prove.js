// Proof: a fix counts as working only when it was measured. The repository
// is copied, built and served twice or more (as it is, and with fixes
// applied; copy.js) and checked by the same scanner on the same pages:
//   - the finding is gone: the delta machinery (cli/store.js) classifies it
//     "not seen again", which it only does when a page it was on was re-checked with
//     every check completing;
//   - nothing regressed: for every (rule, page) checked cleanly both times,
//     the number of findings after is at most the number before minus the
//     findings claimed fixed there. Fingerprints include accessible names,
//     so a renamed element is counted, not trusted: a finding that only
//     changed its fingerprint shows up as a regression and the fix is
//     rejected.
// When the whole set regresses, each patch unit is measured on its own to
// find the culprit; the delivered set is then measured again as delivered.
import { existsSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { inStandard } from '../cli/findings.js';
import { ran, wholly } from '../cli/store.js';
import { createServer as createHttpServer } from 'node:http';
import { chromium } from 'playwright';
import { launchOptions } from '../engine/browser.js';
import { scan, pageKey } from '../cli/scan.js';
import { loadPage, asLoaded, explored } from '../cli/states.js';
import { ratio, seenOn, toHex } from './color.js';
import { inPage, MISSING, placeOf } from '../cli/find.js';
import { run } from './suite.js';
import { MAIN_NOW } from './agent/parts.js';

export function serveDir(dir, given) {
  if (given) return join(dir, given);
  for (const d of ['dist', 'build', 'out', '_site', 'www']) {
    const p = join(dir, d);
    if (existsSync(join(p, 'index.html'))) return p;
    // Angular: dist/<project>/browser
    if (d === 'dist' && existsSync(p)) for (const sub of readdirSync(p)) for (const leaf of ['browser', '']) if (existsSync(join(p, sub, leaf, 'index.html'))) return join(p, sub, leaf);
  }
  return dir;
}


// Served in this process (the same rules as builder/static-server.mjs: SPA fallback for paths
// without an extension). A fix run measures many copies; a node child per copy failed on a
// loaded Windows machine (exit 0xC000026B, DLL init failed) and cost memory for nothing.
const TYPES = {
  '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.map': 'application/json', '.txt': 'text/plain',
};

export async function serve(root) {
  const { readFile, stat } = await import('node:fs/promises');
  const { extname, normalize } = await import('node:path');
  const server = createHttpServer(async (req, res) => {
    const path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)).replace(/^(\.\.[/\\])+/, '');
    let file = join(root, path);
    try { if ((await stat(file)).isDirectory()) file = join(file, 'index.html'); } catch { file = extname(path) ? null : join(root, 'index.html'); }
    try { const body = await readFile(file); res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' }).end(body); } catch { res.writeHead(404).end(); }
  });
  await new Promise((ok, no) => server.listen(0, '127.0.0.1', ok).on('error', no));
  const { port } = server.address();
  return { url: `http://127.0.0.1:${port}/`, close: () => { server.close(); server.closeAllConnections(); } };
}

// Build one working copy (when there is a build); throws "build failed …".
export function buildCopy(dir, { build, serveSubdir, log = () => {} }) {
  if (!build) return;
  log(`  build: ${build}`);
  // (A repository may keep its build output: then only output written now counts.)
  const page = () => { const f = join(serveSubdir ? join(dir, serveSubdir) : serveDir(dir), 'index.html'); return existsSync(f) ? statSync(f).mtimeMs : null; };
  const kept = serveSubdir || serveDir(dir) !== dir ? page() : null;
  const r = run(build, null, { cwd: dir, timeoutMs: 15 * 60_000, env: { BROWSER: 'none' } });
  if (r.code !== 0) throw new Error(`build failed in ${dir}: ${r.killed ? `killed by ${r.killed}` : `exit ${r.code}`}${r.out.trim() ? `: ${r.out.trim().slice(-1500)}` : ' (no output)'}`);
  if (kept != null && page() === kept) throw new Error(`build failed in ${dir}: \`${build}\` exited 0 but wrote nothing: the page there is the one the repository came with`);
  // Some builds fail and still exit 0 (takenote's webpack on a newer
  // Node). The copy starts without build output, so no output now means
  // the build did not run: serving the source tree would measure the wrong app.
  if (!serveSubdir && serveDir(dir) === dir && !existsSync(join(dir, 'index.html'))) throw new Error(`build failed in ${dir}: \`${build}\` exited 0 but wrote no servable output (no index.html in dist/, build/, out/, …)`);
  if (serveSubdir && !existsSync(join(dir, serveSubdir))) throw new Error(`build failed in ${dir}: \`${build}\` exited 0 but ${serveSubdir}/ does not exist`);
}

// Build (if there is a build) and serve one working copy; scan the given
// page paths; return the report and the store it was recorded in.
// With `states` (an exploration's states.json, engine/state/explore.js), each
// page is checked as loaded and in every explored state of its route (signed
// in, a variant, ...), each opened in its world on this build: the same
// mocked answers, stored login and session (cli/states.js explored). `paths`
// are page keys: '/route' as loaded, '/route @state' in a state. Before: the
// paths given and every explored route. `exact` (after a fix): exactly the
// keys given, the proof's scope (report.asked; evaluate judges only those).
export async function measure(dir, { build, serveSubdir, paths, pages, outDir, storeDir, viewport, log, states = null, exact = false, checkOptions = {} }) {
  buildCopy(dir, { build, serveSubdir, log });
  const server = await serve(serveDir(dir, serveSubdir));
  try {
    const at = (p) => new URL(p.split(' @')[0].replace(/^\//, ''), server.url).href;
    let urls = [...new Set(paths.map(at))];
    let provider = asLoaded;
    let cap = pages ?? urls.length;
    // Explored states with the same id (same route and world, kept twice by
    // the explorer: vue3 has 292 states, 214 ids) are checked once; the result
    // counts once per state (page record and finding occurrences repeated), as
    // a baseline that checked each one counts it.
    const copies = new Map();
    if (states) {
      const ex = explored(states, { app: server.url });
      const keys = new Set(paths);
      provider = {
        name: 'fix',
        states: async (url) => {
          const out = [], seen = new Map();
          for (const st of [...(await asLoaded.states(url)), ...(await ex.states(url))]) {
            const k = pageKey(url, st.id);
            if (exact && !keys.has(k)) continue;
            seen.set(k, (seen.get(k) ?? 0) + 1);
            if (seen.get(k) === 1) out.push(st);
          }
          for (const [k, c] of seen) copies.set(k, c);
          return out;
        },
      };
      // (The explored routes come on top of the pages asked for.)
      if (!exact) { const more = ex.urls().filter((u) => !urls.includes(u)); urls = [...urls, ...more]; cap += more.length; }
    }
    const { report } = await scan({ url: urls[0], urls, pages: cap, viewport, outDir, formats: ['json', 'html'], storeDir, provider, log: () => {}, target: dir, checkOptions: { bestPractice: true, ...checkOptions } });
    const n = (k) => copies.get(k) ?? 1;
    if ([...copies.values()].some((c) => c > 1)) {
      report.pages = report.pages.flatMap((p) => Array(n(p.key)).fill(p));
      for (const f of report.findings) f.occurrences = f.occurrences.flatMap((o) => Array(n(o.page)).fill(o));
      report.statesCheckedOnce = [...copies].filter(([, c]) => c > 1).length;
      // (On disk as counted: a later run reuses this measurement from there.)
      writeFileSync(join(outDir, 'report.json'), JSON.stringify(report, null, 1));
    }
    report.servedAt = server.url;
    if (exact) report.asked = paths;
    return report;
  } finally {
    server.close();
  }
}

// Facts the fixers need from the running app that the report doesn't hold:
// the effective background behind a contrast failure, and the page text for
// the language.
export async function probeFindings(report, findings, { serverUrl, states = null }) {
  const want = findings.filter((f) => /contrast/.test(f.rule) || /html-has-lang|html-lang-valid/.test(f.rule));
  if (!want.length) return {};
  const out = {};
  const browser = await chromium.launch(launchOptions());
  try {
    const byKey = new Map();
    for (const f of want) { const k = f.occurrences[0].page; byKey.set(k, [...(byKey.get(k) ?? []), f]); }
    for (const [key, fs] of byKey) {
      let opened = null;
      try {
        // Opened the way the scanner opens it (network quiet; a state in its
        // world), or elements an app renders from fetched data are not there yet.
        opened = await openKey(browser, serverUrl, key, { viewport: report.run.viewport, states });
        const { page } = opened;
        for (const f of fs) {
          out[f.fingerprint] = await inPage(page, (here, { place, isLang }) => {
            if (isLang) return { text: (document.body?.innerText ?? '').replace(/\s+/g, ' ').slice(0, 5000) };
            const el = here(place);
            if (!el) return null;
            const parse = (s) => { const m = /rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?/.exec(s); return m ? { r: +m[1], g: +m[2], b: +m[3], a: m[4] == null ? 1 : +m[4] } : null; };
            for (let e = el; e; e = e.parentElement) {
              const cs = getComputedStyle(e);
              if (cs.backgroundImage !== 'none') return { why: `a background image or gradient on <${e.tagName.toLowerCase()}>` };
              const c = parse(cs.backgroundColor);
              if (c && c.a > 0) return c.a < 1 ? { why: `a translucent background on <${e.tagName.toLowerCase()}>` } : { bg: c };
            }
            return { bg: { r: 255, g: 255, b: 255, a: 1 } };
          }, { place: placeOf(f, f.occurrences[0]), isLang: /lang/.test(f.rule) }) ?? { why: MISSING };
        }
      } catch (e) {
        for (const f of fs) out[f.fingerprint] ??= { why: `page did not load for probing: ${e.message.split('\n')[0]}` };
      } finally {
        await opened?.close();
      }
    }
  } finally {
    await browser.close();
  }
  return out;
}

// A page key ('/route', or '/route @state' for an explored state) opened on
// the build served at serverUrl, in a browser context of its own (a state's
// world lives in its context: routes, stored login, cookies). Without the
// exploration a state key opens as its route, loaded.
export async function openKey(browser, serverUrl, key, { viewport, states = null, contextOptions = {} }) {
  const context = await browser.newContext({ viewport, ...contextOptions });
  try {
    const [path, id] = key.split(' @');
    const st = id && states ? explored(states, { app: serverUrl }).all.find((x) => x.id === id) : null;
    if (id && states && !st) throw new Error(`state ${id} of ${path} is not in the exploration given`);
    const { page, replay } = st ? await st.open(context) : await loadPage(context, new URL(path.replace(/^\//, ''), serverUrl).href);
    return { page, replay, close: () => context.close() };
  } catch (e) {
    await context.close();
    throw e;
  }
}

/** Pages that were checked: has(page, rule?) as told by `by` (cli/store.js: ran, or wholly). */
const cleanPages = (r, by = ran) => { const of = new Map(r.pages.map((p) => [p.key, p])); return { has: (key, rule) => of.has(key) && by(of.get(key), rule), all: () => [...of.keys()].filter((k) => by(of.get(k))) }; };
function buckets(r, standard, skip = null) {
  const b = new Map();
  for (const f of r.findings) {
    // (A finding above the project's conformance target is reported, never a regression: the
    // AAA contrast a darker AA colour still misses must not reject the fix for an AA project.)
    if (standard && !inStandard(f.level, standard)) continue;
    for (const o of f.occurrences) { if (skip?.(f, o.page)) continue; const k = `${f.rule}\u0000${o.page}`; b.set(k, (b.get(k) ?? 0) + 1); }
  }
  return b;
}

// The element a finding is about, as markup, without the attributes a fix
// may have set (so the same element is recognised after its fix).
const SET_BY_FIXES = ['aria-label', 'alt', 'for', 'id', 'style', 'role', 'lang', 'autocomplete', 'tabindex'];
const identity = (f) => {
  const ex = f.evidence?.excerpt ?? '';
  const open = ex.slice(0, ex.indexOf('>') + 1);
  return `${f.rule}\u0000${SET_BY_FIXES.reduce((s, a) => s.replace(new RegExp(`\\s${a}="[^"]*"`, 'g'), ''), open)}\u0000${ex.slice(open.length, open.length + 80)}`;
};

const on = (f, page) => `${identity(f)}\u0000${page}`;

// What two measurements of the same source do not both see on a page they both checked cleanly: it comes and goes by
// itself (a check that depends on time, a page that shows something else each time). As `evaluate` takes it. Counted, for
// controls that look the same are the same here: three of four that both say "2" is one that was not seen.
export function unsteadyIn(a, b, regressions) {
  const seen = (r) => { const n = new Map(); for (const f of r.findings) for (const o of f.occurrences) n.set(on(f, o.page), (n.get(on(f, o.page)) ?? 0) + 1); return n; }, clean = cleanPages(a), cleanB = cleanPages(b), A = seen(a), B = seen(b), out = new Set();
  const asked = new Set(regressions.map((r) => `${r.rule}\u0000${r.page}`));
  for (const k of new Set([...A.keys(), ...B.keys()])) { const p = k.split('\u0000'); if (A.get(k) !== B.get(k) && asked.has(`${p[0]}\u0000${p.at(-1)}`) && clean.has(p.at(-1), p[0]) && cleanB.has(p.at(-1), p[0])) out.add(k); }
  return out;
}

// Compare a measurement with fixes applied against the baseline.
// A finding is gone when no finding of its rule on its pages is about the
// same element any more, and one of its pages was re-checked cleanly. (Not
// by fingerprint alone: a fix may change what the fingerprint is made of,
// e.g. the accessible name in the locator.)
// `unsteady` (see unsteadyIn): what comes and goes by itself is neither a regression nor gone.
export function evaluate(before, after, fixes, { standard = 'wcag22-aa', unsteady = new Set() } = {}) {
  const clean = cleanPages(before);
  const cleanAfter = cleanPages(after), lookedAt = cleanPages(after, wholly);
  const still = new Set();
  for (const f of after.findings) for (const o of f.occurrences) still.add(on(f, o.page));
  const isGone = (fp) => {
    const f = before.findings.find((x) => x.fingerprint === fp);
    const pages = f.occurrences.map((o) => o.page);
    return pages.some((p) => lookedAt.has(p, f.rule)) && !pages.some((p) => still.has(on(f, p)) || unsteady.has(on(f, p)));
  };
  const gone = new Set(fixes.filter((fx) => isGone(fx.fingerprint)).map((fx) => fx.fingerprint));
  const claims = new Map();
  for (const fx of fixes) if (gone.has(fx.fingerprint)) {
    const f = before.findings.find((x) => x.fingerprint === fx.fingerprint);
    for (const o of f.occurrences) { const k = `${f.rule}\u0000${o.page}`; claims.set(k, (claims.get(k) ?? 0) + 1); }
  }
  // A review (needs a look, not a failure) on an element a proven fix changed is not a regression:
  // a control the fix made reachable now meets the focus checks' questions, and was worse before.
  const element = (f) => identity(f).slice(f.rule.length + 1);
  const fixed = new Set(before.findings.filter((f) => gone.has(f.fingerprint)).map(element));
  const b0 = buckets(before, standard, (f, page) => unsteady.has(on(f, page))), b1 = buckets(after, standard, (f, page) => unsteady.has(on(f, page)) || (f.kind === 'review' && fixed.has(element(f))));
  const regressions = [];
  for (const [k, n1] of b1) {
    const [rule, page] = k.split('\u0000');
    if (!clean.has(page, rule) || !cleanAfter.has(page, rule)) continue;
    const excess = n1 - ((b0.get(k) ?? 0) - (claims.get(k) ?? 0));
    if (excess > 0) regressions.push({ rule, page, excess, findings: after.findings.filter((f) => f.rule === rule && f.delta === 'new' && f.occurrences.some((o) => o.page === page)).map((f) => ({ fingerprint: f.fingerprint, locator: f.locator })) });
  }
  // A page that checked cleanly before but not after is not a measurement of
  // anything. (Of the pages the after-measure was asked to check: with
  // explored states it checks a scope, not every state; measure's `asked`.)
  const asked = after.asked ? new Set(after.asked) : null;
  const lost = clean.all().filter((p) => (!asked || asked.has(p)) && !cleanAfter.has(p));
  return { gone, regressions, lost };
}

/** What somebody can do with a text without going anywhere: what CSS calls it, for the element and all around it. */
const TOUCHED = [['under the pointer', ['hover']], ['with the keyboard on it', ['focus', 'focus-visible', 'focus-within']], ['while it is pressed', ['hover', 'active']]];

/** In page, of an element or a part of it (`::before`): the colour of its text and what is behind it, null where that is not one colour. over: the elements that were asked for that. */
export const SEEN = (el, part = null) => {
  const over = [], own = getComputedStyle(el, part), rgb = (s) => { const m = /rgba?\(([\d.]+), ([\d.]+), ([\d.]+)(?:, ([\d.]+))?/.exec(s); return m && { r: +m[1], g: +m[2], b: +m[3], a: m[4] == null ? 1 : +m[4] }; };
  const colour = rgb(el instanceof SVGElement ? own.fill : own.color);
  const all = []; // (what lies behind it, nearest first: the part itself, its element, what that stands in)
  if (part && part !== '::placeholder') all.push([el, own]);
  for (let e = el; e; e = e.parentElement) all.push([e, getComputedStyle(e)]);
  for (const [e, cs] of all) {
    const c = rgb(cs.backgroundColor);
    over.push(e);
    if (cs.backgroundImage !== 'none' || (c && c.a > 0 && c.a < 1) || Number(cs.opacity) < 1) return { colour, behind: null, over };
    if (c?.a === 1) return { colour, behind: c, over };
  }
  return { colour, behind: { r: 255, g: 255, b: 255, a: 1 }, over };
};
/** Of the marked element. */
const seenNow = (page) => page.evaluate(`(() => { const { colour, behind } = (${SEEN})(document.querySelector('[data-wrkr-now]')); return { colour, behind }; })()`);

/** The pages of a main part ([{ page, held, out }], agent/parts.js), opened as they are now: what is wrong with it on the first that is not right, or null. */
export async function mainNow(mains, { serverUrl, viewport, states = null }) {
  const browser = await chromium.launch(launchOptions());
  try {
    for (const m of mains) {
      const { page, close } = await openKey(browser, serverUrl, m.page, { viewport, states });
      try { const no = await page.evaluate(MAIN_NOW, m); if (no) return `A second reader, who got only what the parts of ${m.page} say, picked other ones: ${no}.`; } finally { await close(); }
    }
    return null;
  } finally { await browser.close(); }
}

/**
 * What a repaired colour is on the page now, on the build served at serverUrl. wanted: [{ f, colour, needs }]: the colour that was
 * promised and the contrast it needs. Returns Map fingerprint -> a text, when it does not have it, or { then }, when it cannot be read
 * under the pointer, with the keyboard on it, while it is pressed or in the dark colours the page may have. (The browser is told to act as if; nothing is pressed.
 * keep: a folder for a picture of each of these, for whoever judges. What a visited link looks like no page can ask: named, when the styles give it a colour of its own.)
 */
export async function coloursNow(wanted, { serverUrl, viewport, states = null, pages, keep = null }) {
  const out = new Map(), browser = await chromium.launch(launchOptions());
  try {
    for (const [key, list] of Map.groupBy(wanted, ({ f }) => f.occurrences.find((o) => pages.includes(o.page))?.page)) {
      if (!key) { for (const { f } of list) out.set(f.fingerprint, 'no page it is on was measured after'); continue; }
      const { page, close } = await openKey(browser, serverUrl, key, { viewport, states });
      try {
        await page.addStyleTag({ content: '*,*::before,*::after{transition:none!important;animation:none!important}' });
        const cdp = await page.context().newCDPSession(page);
        await cdp.send('DOM.enable'); await cdp.send('CSS.enable');
        for (const { f, colour, needs } of list) {
          const there = await inPage(page, (here, place) => {
            for (const e of document.querySelectorAll('[data-wrkr-now], [data-wrkr-around]')) for (const a of ['data-wrkr-now', 'data-wrkr-around']) e.removeAttribute(a);
            const el = here(place, { built: true });
            if (!el) return null;
            el.setAttribute('data-wrkr-now', '');
            for (let e = el; e; e = e.parentElement) e.setAttribute('data-wrkr-around', '');
            const visited = [...document.styleSheets].some((sh) => { try { return [...sh.cssRules].some(function has(r) { return (r.selectorText?.includes(':visited') && r.style.color && el.matches(r.selectorText.replace(/:visited/g, ''))) || [...r.cssRules ?? []].some(has); }); } catch { return false; } });
            return { visited };
          }, placeOf(f, f.occurrences.find((o) => o.page === key)));
          if (!there) { out.set(f.fingerprint, 'its text could not be looked at again, so its new colour is not known'); continue; }
          const rest = await seenNow(page);
          if (!rest.colour || ['r', 'g', 'b'].some((k) => Math.abs(rest.colour[k] - colour[k]) > 1)) { out.set(f.fingerprint, `the edit gives it ${toHex(colour)} and its text has ${rest.colour ? toHex(rest.colour) : 'no plain colour'}: either something else decides its colour here, or another element stands in its place now`); continue; }
          const { root } = await cdp.send('DOM.getDocument', { depth: 0 }), { nodeIds: nodes } = await cdp.send('DOM.querySelectorAll', { nodeId: root.nodeId, selector: '[data-wrkr-around]' });
          const bad = [];
          for (const [when, classes] of TOUCHED) {
            for (const nodeId of nodes) await cdp.send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: classes });
            if (keep) await page.locator('[data-wrkr-now]').first().evaluate((e) => e.scrollIntoView({ block: 'center' })).then(() => page.screenshot({ path: join(keep, `${f.fingerprint}-${when.replace(/\W+/g, '-')}.png`) })).catch(() => {});
            const now = await seenNow(page), r = now.colour && now.behind ? ratio(seenOn(now.colour, now.behind), now.behind) : null;
            if (r === null) bad.push(`${when} what is behind it is not one colour, so nobody measured whether it can be read`);
            else if (r < needs) bad.push(`${when} it is ${toHex(now.colour)}, ${r.toFixed(2)}:1, and needs ${needs}:1`);
          }
          for (const nodeId of nodes) await cdp.send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: [] });
          // (Who asks for dark colours gets them where the project has some: a colour chosen on the light ground can be lost there.)
          await page.emulateMedia({ colorScheme: 'dark' });
          const dark = await page.evaluate(() => new Promise((r) => { requestAnimationFrame(() => requestAnimationFrame(r)); })).then(() => seenNow(page)).finally(() => page.emulateMedia({ colorScheme: 'light' }));
          if (dark.colour && JSON.stringify(dark) !== JSON.stringify(rest)) {
            const r = dark.behind ? ratio(seenOn(dark.colour, dark.behind), dark.behind) : null;
            if (r === null) bad.push('in the dark colours of the page what is behind it is not one colour, so nobody measured whether it can be read');
            else if (r < needs) bad.push(`in the dark colours of the page it is ${toHex(seenOn(dark.colour, dark.behind))} on ${toHex(dark.behind)}, ${r.toFixed(2)}:1, and needs ${needs}:1`);
          }
          if (there.visited) bad.push('once visited it has a colour of its own, which no page can be asked for');
          if (bad.length) out.set(f.fingerprint, { then: `But ${bad.join('; ')}.` });
        }
      } finally { await close(); }
    }
  } finally { await browser.close(); }
  return out;
}
