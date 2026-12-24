// Checks beyond the re-scan that a delivered set must pass:
//   - the repository's own tests (when they fail on the unmodified copy, no
//     test may fail that passed there, compared by name);
//   - screenshots of every checked page, before and after: pixels that changed
//     outside the fixed elements are a visual regression.
// Neither uses a model.
import { existsSync, readFileSync, readdirSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { chromium } from 'playwright';
import { launchOptions, resolveBrowser } from '../../engine/browser.js';
import { PNG } from 'pngjs';
import { openKey } from '../prove.js';
import { readRun, run } from '../suite.js';

// `log`: a file for the whole output (a run whose failing tests cannot be read is read there).
export function runTests(dir, cmd, { timeout = 10 * 60_000, log = null } = {}) {
  const r = run(cmd, null, { cwd: dir, timeoutMs: timeout, env: { CI: 'true' } });
  const out = r.out.trim();
  if (log) { mkdirSync(dirname(log), { recursive: true }); writeFileSync(log, `$ ${cmd}\n${r.killed ? `killed by ${r.killed}` : `exit ${r.code}`}\n${r.out}`); }
  const { passed, failing } = readRun(out);
  return {
    ok: r.code === 0, code: r.code, seconds: Math.round(r.ms / 1000), passed,
    tail: (r.killed ? `killed by ${r.killed}\n` : '') + out.split('\n').filter(Boolean).slice(r.code === 0 ? -5 : -12).join('\n'),
    // (null: it failed and no failing test could be read, so there is nothing to compare by name)
    failing: r.code === 0 ? [] : r.killed || !failing.size ? null : [...failing].sort(), ...readMore(out),
    ...(r.code !== 0 && BROWSER_MISSING.test(out) && { browserMissing: true, missing: /Executable doesn't exist at ([^\r\n]+)/.exec(out)?.[1]?.trim() }),
  };
}

// The projects a wrapper config left out (withBrowserConfig: their specs not run), and how many of
// the failures are of a snapshot.
const readMore = (out) => {
  const plain = out.replace(/\x1b\[[0-9;]*m/g, '');
  const skipped = /wrkr-e2e skipped: ([^\r\n]+)/.exec(plain);
  // jest "Snapshots:   2 failed, 3 passed" / vitest " Snapshots  2 failed"; tests the same way
  const snaps = /^\s*Snapshots:?\s+(\d+) failed/m.exec(plain);
  const tests = /^\s*Tests:?\s+(\d+) failed/m.exec(plain);
  return { ...(skipped && { skipped: [...new Set(skipped[1].trim().split(', '))] }), ...(snaps && { snapshotsFailed: Number(snaps[1]) }), ...(tests && { testsFailed: Number(tests[1]) }) };
};

// Every failing test failed on a snapshot only (no other assertion): the fix changed what a
// snapshot recorded, e.g. styled-components class names, which hash the CSS.
export const snapshotOnly = (run) => !run.ok && run.snapshotsFailed > 0 && run.testsFailed > 0 && run.snapshotsFailed >= run.testsFailed;

// The test command that rewrites snapshots, when the test script is a runner with `-u`
// (jest, react-scripts/craco test, vitest); null otherwise.
export function snapshotCommand(repo, cmd) {
  if (cmd !== 'npm test') return null;
  const t = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')).scripts?.test ?? '';
  return /^\s*(?:jest|react-scripts test|craco test|vitest(?: run)?)\b[^&|;]*$/.test(t) ? 'npm test -- -u' : null;
}

// Attribute names an edit changes, as the DOM spells them (tabIndex={-1} -> tabindex, :aria-label -> aria-label).
export function touchedAttributes(edits, read) {
  const DOM = { classname: 'class', htmlfor: 'for' };
  const out = new Set();
  for (const e of edits) {
    const was = read(e.file).slice(e.start, e.end);
    for (const x of `${was} ${e.text}`.matchAll(/(?:^|[\s{(])(?:v-bind:|:|\[attr\.|\[)?([A-Za-z][\w-]*)\]?\s*=/g)) { const n = x[1].toLowerCase(); out.add(DOM[n] ?? n); }
  }
  return [...out];
}

// Snapshot files a `-u` run rewrote, as whole-file edits, when every changed line differs only inside
// a class name or a CSS declaration (what a style fix changes), or is an attribute line of an
// attribute the fixes themselves changed (`touched`: tabindex="-1" removed). null otherwise.
export function snapshotEdits(repo, dir, touched = []) {
  const out = [];
  const walk = (rel) => {
    for (const e of readdirSync(join(dir, rel), { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name === '.git') continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(r);
      else if (e.name.endsWith('.snap')) {
        const now = readFileSync(join(dir, r), 'utf8');
        const was = existsSync(join(repo, r)) ? readFileSync(join(repo, r), 'utf8') : null;
        if (was === null) return void out.push(null); // a new snapshot file: not ours to add
        if (was !== now) out.push({ rel: r, file: join(repo, r), was, now });
      }
    }
  };
  walk('');
  if (out.includes(null) || !out.length) return null;
  const norm = (l) => l.replace(/class(?:Name)?=(?:"[^"]*"|'[^']*')/g, 'class=""').replace(/^(\s*)[\w-]+:\s*[^;{}]+;\s*$/, '$1decl;');
  const own = touched.length ? new RegExp(`^\\s*(?:${touched.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(?:=.*)?$`, 'i') : null;
  for (const f of out) {
    const a = f.was.split(/\r?\n/).filter((l) => !own?.test(l)), b = f.now.split(/\r?\n/).filter((l) => !own?.test(l));
    if (a.length !== b.length) return null;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i] && norm(a[i]) !== norm(b[i])) return null;
  }
  return out.map((f) => ({ file: f.file, rel: f.rel, start: 0, end: f.was.length, text: f.now, snapshot: true }));
}

// An end-to-end runner whose browser is not installed: every test fails at
// launch, before and after any fix, so its failures are no measurement.
// (vue3-realworld: playwright's chromium_headless_shell-1193 missing.)
const BROWSER_MISSING = /browserType\.launch: Executable doesn't exist|Please run the following command to download new browsers|Cypress (?:could not|failed to) (?:find|verify)[^\n]*browser/i;

// The test script split into the runs it makes, when one of them is an
// end-to-end runner (playwright, cypress) last in its script, so it can be
// handed spec files: { unit: ['npm run test:unit'], e2e: { script, specs } }.
// vue3-realworld: "pnpm test:unit && pnpm test:e2e && tsx scripts/merge-coverage.ts",
// test:e2e "pnpm build && cross-env CI=true playwright test". Steps that run
// no tests (coverage merging) are left out; `left`: scripts of it no test runner was recognised in, which are not run and named.
// null: run the test script whole.
export function testSuites(repo) {
  const f = join(repo, 'package.json');
  if (!existsSync(f)) return null;
  const scripts = JSON.parse(readFileSync(f, 'utf8')).scripts ?? {};
  if (!scripts.test) return null;
  const named = scripts.test.split(/\s*&&\s*/).map((p) => /^(?:npm run|pnpm(?: run)?|yarn(?: run)?)\s+([\w:.-]+)\s*$/.exec(p.trim())?.[1]);
  if (named.some((n, i) => !n && !/^(?:tsx|node|nyc|c8)\b.*\b(?:coverage|merge)/.test(scripts.test.split(/\s*&&\s*/)[i].trim()))) return null;
  const runs = named.filter((n) => n && scripts[n]);
  const e2e = runs.find((n) => /\b(?:playwright test|cypress run)\s*$/.test(scripts[n]));
  if (!e2e) return null;
  const unit = runs.filter((n) => n !== e2e && /\b(?:vitest|jest|mocha|node --test|karma|ng test)\b/.test(scripts[n]));
  const cypress = /cypress run/.test(scripts[e2e]);
  const dir = cypress ? 'cypress' : (/testDir:\s*['"]\.?\/?([^'"]+)['"]/.exec(['playwright.config.ts', 'playwright.config.js', 'playwright.config.mjs'].map((c) => existsSync(join(repo, c)) ? readFileSync(join(repo, c), 'utf8') : '').join('\n'))?.[1] ?? 'tests');
  const specs = filesUnder(join(repo, dir)).filter((p) => /\.(?:spec|test|cy)\.[cm]?[jt]sx?$/.test(p)).map((p) => `${dir}/${p}`.replace(/\\/g, '/'));
  return specs.length ? { unit: unit.map((n) => `npm run ${n}`), e2e: { script: `npm run ${e2e}`, specs }, left: runs.filter((n) => n !== e2e && !unit.includes(n)).map((n) => `npm run ${n}`) } : null;
}

function filesUnder(dir, rel = '') {
  if (!existsSync(dir)) return [];
  return readdirSync(join(dir, rel), { withFileTypes: true }).flatMap((d) => (d.name === 'node_modules' || d.name.startsWith('.') ? [] : d.isDirectory() ? filesUnder(dir, join(rel, d.name)) : [join(rel, d.name)]));
}

// The end-to-end specs a change can reach: all of them when it changes what
// every page loads (a stylesheet, the HTML shell) or is on every page
// measured; otherwise the specs that name a changed file (Login.vue: "login")
// or a route its findings are on (/#/settings: "settings"), in the spec or in
// a file only some specs import (a page object). Over-selecting is safe;
// a spec left out is a test not run, so the run says which ran.
export function specsFor(repo, specs, { files, pages, allPages }) {
  const routeWords = (p) => p.split(' @')[0].split(/[/#?=&.]+/).filter((w) => /^[a-z][\w-]{2,}$/i.test(w));
  const everyPage = allPages.length > 1 && allPages.every((p) => pages.includes(p));
  if (everyPage || files.some((f) => /\.(?:css|scss|sass|less|html)$/i.test(f))) return { specs, all: true };
  const words = [...new Set([...files.map((f) => f.replace(/^.*[\\/]/, '').replace(/\.[^.]+$/, '').toLowerCase()), ...pages.flatMap((p) => routeWords(p).map((w) => w.toLowerCase()))])].filter((w) => w.length >= 3 && !/^(index|app|main|src|page|pages)$/.test(w));
  const read = (rel) => { try { return readFileSync(join(repo, rel), 'utf8'); } catch { return ''; } };
  const importsOf = (rel, text) => [...text.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]);
  const texts = new Map(specs.map((s) => [s, read(s)]));
  // (An import every spec shares, the routes' constants, names everything: not used.)
  const used = new Map();
  for (const [s, t] of texts) for (const i of new Set(importsOf(s, t))) used.set(i, (used.get(i) ?? 0) + 1);
  const resolveImport = (spec, i) => {
    const base = i.startsWith('.') ? join(spec, '..', i) : join(spec.split('/')[0], i);
    for (const ext of ['', '.ts', '.js', '.tsx', '.mjs']) { const t = read(`${base}${ext}`); if (t) return t; }
    return '';
  };
  const hit = (text) => words.some((w) => new RegExp(`(?:^|[^a-z0-9])${w.replace(/[-]/g, '[-_]?')}(?:[^a-z0-9]|$)`, 'i').test(text));
  const picked = specs.filter((s) => {
    const t = texts.get(s);
    if (hit(s) || hit(t)) return true;
    return importsOf(s, t).some((i) => used.get(i) < specs.length && hit(i + '\n' + resolveImport(s, i)));
  });
  return { specs: picked, all: picked.length === specs.length, words };
}

// The unit runs and the chosen specs, run apart (so a failing unit run does
// not hide the specs), as one result. A playwright e2e runs on the browser
// engine/browser.js resolves for the app's own playwright (once per run:
// suites.e2eBrowser), through a wrapper config: the exact build it wants
// when installed, else a recorded fallback or install. When none can be had,
// or the runner still cannot launch one, the specs are not run from then on
// (suites.e2eOff): `e2e` says "not run (no browser: ...)", never passed.
export function runSuites(dir, suites, specs, { log = null, ...opts } = {}) {
  const as = (i) => (log ? { ...opts, log: log.replace(/(\.log)?$/, `-${i}.log`) } : opts);
  const runs = suites.unit.map((c, i) => runTests(dir, c, as(`unit${i + 1}`)));
  let e2e = suites.e2eOff ?? (specs.length ? null : 'no spec reaches the change');
  if (!e2e && suites.e2eBrowser === undefined) {
    suites.e2eBrowser = PW_CONFIGS.some((c) => existsSync(join(dir, c))) ? resolveBrowser({ projectDir: dir }) : null;
    if (suites.e2eBrowser && !suites.e2eBrowser.ok) e2e = suites.e2eOff = suites.e2eBrowser.label;
  }
  if (!e2e) {
    const args = (extra) => (specs.length === suites.e2e.specs.length && !extra.length ? suites.e2e.script : `${suites.e2e.script} -- ${[...extra, ...specs].join(' ')}`);
    const b = suites.e2eBrowser;
    const r = b ? withBrowserConfig(dir, b.launch, (config) => runTests(dir, args(['--config', config]), as('e2e'))) : runTests(dir, args([]), as('e2e'));
    if (r.browserMissing) e2e = suites.e2eOff = `not run (no browser: the runner could not launch ${b ? b.browser : 'its browser'}${r.missing ? `, ${r.missing}` : ''})`;
    else {
      runs.push(r);
      e2e = `${specs.length} of ${suites.e2e.specs.length} specs${b ? ` on ${b.label}` : ''}${r.skipped?.length ? `; not run (no browser: only chromium resolved): project${r.skipped.length > 1 ? 's' : ''} ${r.skipped.join(', ')}` : ''}`;
    }
  }
  const failing = runs.some((r) => !r.ok && !r.failing) ? null : runs.flatMap((r) => r.failing ?? []);
  const ok = runs.every((r) => r.ok);
  // (passed only when everything ran: a part of the specs passes fewer tests, and that is no regression)
  const whole = !e2e.startsWith('n') && specs.length === suites.e2e.specs.length && runs.every((r) => r.passed != null);
  return { ok, code: ok ? 0 : 1, passed: whole ? runs.reduce((n, r) => n + r.passed, 0) : null, unreadable: runs.filter((r) => !r.ok && !r.failing).map((r) => r.tail.split('\n')[0]), seconds: runs.reduce((a, r) => a + r.seconds, 0), tail: runs.filter((r) => !r.ok).map((r) => r.tail).join('\n') || runs.at(-1)?.tail || '', failing, specs: /^\d+ of \d+ specs/.test(e2e) ? specs.length : 0, e2e };
}

const PW_CONFIGS = ['playwright.config.ts', 'playwright.config.mjs', 'playwright.config.js'];


// A wrapper config beside the repository's (so its relative paths hold) that
// extends it and launches `browser` in every chromium project; projects of
// another browser are left out and named on stderr ("wrkr-e2e skipped:"),
// so their specs say not run. Removed after the run: the copy stays as it was.
export function withBrowserConfig(dir, browser, run) {
  const base = PW_CONFIGS.find((c) => existsSync(join(dir, c)));
  const name = `.wrkr-e2e.config.${base.split('.').pop()}`;
  const sub = JSON.stringify(browser.executablePath ? { launchOptions: { executablePath: browser.executablePath } } : { channel: browser.channel });
  writeFileSync(join(dir, name), `// wrkr: the repository's playwright config, run on an installed browser (removed after the run).
import base from './${base.endsWith('.ts') ? base.slice(0, -3) : base}';
const sub = ${sub};
const kind = (p) => p.use?.browserName ?? p.use?.defaultBrowserType ?? base.use?.browserName ?? 'chromium';
const put = (use = {}) => ({ ...use, ...sub, ...(sub.launchOptions && { launchOptions: { ...use.launchOptions, ...sub.launchOptions } }) });
const projects = base.projects?.length ? base.projects : null;
const skipped = projects ? projects.filter((p) => kind(p) !== 'chromium').map((p) => p.name ?? kind(p)) : [];
if (skipped.length) console.error('wrkr-e2e skipped: ' + skipped.join(', '));
export default { ...base, use: put(base.use), ...(projects && { projects: projects.filter((p) => kind(p) === 'chromium').map((p) => ({ ...p, use: put(p.use) })) }) };
`);
  const remove = () => rmSync(join(dir, name), { force: true });
  let r;
  try { r = run(name); } catch (e) { remove(); throw e; }
  if (typeof r?.then === 'function') return r.finally(remove);
  remove();
  return r;
}

// A page is compared down to so many pixels; one that is longer is named.
const SHOWN = 4000;

// Screenshot each page (full page, down to SHOWN), and once more without the given elements (by their rendered opening
// tag): kept in their place, and not painted. What differs between the two is what they paint, wherever that is: letters
// that reach over the edge of their box, shadows, outlines. A page key of an explored
// state is opened in its world (`states`, fix/prove.js openKey).
export async function shoot(serverUrl, pages, viewport, excerptsByPage, { states = null } = {}) {
  const browser = await chromium.launch(launchOptions());
  const out = {};
  try {
    for (const key of pages) {
      const { page, close } = await openKey(browser, serverUrl, key, { viewport, states, contextOptions: { reducedMotion: 'reduce' } });
      try {
        await page.addStyleTag({ content: '*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}' + ['', ' *'].flatMap((x) => ['', '::before', '::after', '::marker'].map((p) => `[data-wrkr-unpainted]${x}${p}`)).join() + '{visibility:hidden!important}' }).catch(() => {});
        const whole = await page.evaluate(() => document.documentElement.scrollHeight), height = Math.min(SHOWN, whole);
        const picture = async () => PNG.sync.read(await page.screenshot({ type: 'png', clip: { x: 0, y: 0, width: viewport.width, height } }));
        const png = await picture(), own = await page.evaluate((excerpts) => {
          const clean = (html) => html.replace(/\s(data-wrkr[\w-]*)(="[^"]*")?/g, '').replace(/\s+/g, ' ').trim();
          const strip = (open) => open.replace(/\s(aria-[\w-]+|alt|role|for|id|style|class|lang|title|tabindex|autocomplete)="[^"]*"/g, '');
          let n = 0;
          for (const ex of excerpts) {
            const want = strip(ex.slice(0, ex.indexOf('>') + 1));
            const tag = /^<([\w-]+)/.exec(want)?.[1];
            if (!tag) continue;
            for (const el of document.getElementsByTagName(tag)) {
              const h = clean(el.outerHTML);
              if (strip(h.slice(0, h.indexOf('>') + 1)) !== want) continue;
              el.setAttribute('data-wrkr-unpainted', ''); n++;
            }
          }
          return n;
        }, excerptsByPage[key] ?? []);
        // (The whole page is painted anew first: what an element painted outside its box may else still stand there.)
        if (own) await page.evaluate(async () => {
          const root = document.documentElement, was = root.getAttribute('style'), painted = () => new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(ok)));
          root.style.setProperty('background', '#000', 'important'); await painted();
          if (was === null) root.removeAttribute('style'); else root.setAttribute('style', was);
          await painted();
        });
        out[key] = { png, without: own ? await picture() : null, ...(whole > height && { cut: true }) };
      } finally { await close(); }
    }
  } finally { await browser.close(); }
  return out;
}

// Changed pixels that the fixed elements do not paint, on either side. `n` is
// a second capture of the unmodified app: pixels that differ between the two
// (a clock, a carousel, random data) change by themselves and are not counted;
// a page whose height differs between them is unstable and not judged. twice: { a, b }, both captured once more: a pixel
// counts when it is the same in both captures of its side. `at` are the first of them, with what every capture has there.
export function visualDiff(a, b, n, twice = null) {
  const res = {};
  const differs = (P, Q, x, y) => { const i = (y * P.width + x) * 4, j = (y * Q.width + x) * 4; return P.data[i] !== Q.data[j] || P.data[i + 1] !== Q.data[j + 1] || P.data[i + 2] !== Q.data[j + 2]; };
  for (const key of Object.keys(a)) {
    if (!b[key]) { res[key] = { error: 'not captured after' }; continue; }
    const A = a[key].png, B = b[key].png, N = n?.[key]?.png;
    if (N && N.height !== A.height) { res[key] = { unstable: true }; continue; }
    const w = Math.min(A.width, B.width), h = Math.min(A.height, B.height);
    const theirs = (s, x, y) => !!s.without && differs(s.png, s.without, x, y);
    const A2 = twice?.a[key]?.png, B2 = twice?.b[key]?.png, steady = (P, Q, x, y) => !Q || (Q.width === P.width && Q.height === P.height && !differs(P, Q, x, y));
    const hex = (P, x, y) => (P ? `#${[0, 1, 2].map((k) => P.data[(y * P.width + x) * 4 + k].toString(16).padStart(2, '0')).join('')}` : null), at = [];
    let changed = 0, outside = 0;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      if (!differs(A, B, x, y) || (N && differs(A, N, x, y))) continue;
      changed++;
      if (theirs(a[key], x, y) || theirs(b[key], x, y) || !steady(A, A2, x, y) || !steady(B, B2, x, y)) continue;
      outside++;
      if (at.length < 5) at.push({ x, y, was: hex(A, x, y), is: hex(B, x, y), without: [hex(a[key].without, x, y), hex(b[key].without, x, y)] });
    }
    const heightChanged = A.height !== B.height;
    res[key] = { pixels: w * h, changed, outside, heightChanged, ...(at.length && { at }) };
  }
  return res;
}

// Anything that looks different and is not painted by the fixed elements, however small, or a page of another
// height: the fix is not delivered as proven, and what changed is said. Whether it is worse is not
// for a share of pixels to decide.
export const visualRegressed = (d) => Object.entries(d).filter(([, v]) => v.error || v.outside > 0 || v.heightChanged).map(([k, v]) => ({ page: k, ...v }));
