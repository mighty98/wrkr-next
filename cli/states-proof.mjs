// Proof runs for cli/STATES-PROOF.md: what checking explored states finds
// that page-level scanning cannot.
//   node cli/states-proof.mjs pages <states.json> <out> [--backend from=to]
//     (a) every explored route as loaded, requests to other origins blocked
//         (what a page scanner sees in our sandbox: no backend)
//     (b) with --backend from=to | live (--only-b: just this, --pages N: pages to crawl): the app as loaded from / with its API host's GET
//         requests answered by a live public backend of the same API
//         (other methods blocked: nothing is written to it), following links
//   node cli/states-proof.mjs compare <a/report.json> <b/report.json|-> <c/report.json> <out.json>
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { scan } from './scan.js';
import { loadPage, asLoaded } from './states.js';

const [cmd, ...args] = process.argv.slice(2);
const flag = (k) => (args.includes(k) ? args[args.indexOf(k) + 1] : null);

// As loaded, nothing reaches another origin.
const isolated = {
  name: 'isolated',
  async states(url) {
    const origin = new URL(url).origin;
    return [{ id: 'initial', label: 'As loaded (no backend)', how: `navigated to ${url}; requests to other origins blocked`, async open(context) {
      await context.route('**/*', (r) => (r.request().url().startsWith(origin) ? r.continue() : r.abort()));
      return loadPage(context, url);
    } }];
  },
};

// As loaded, the app's API host answered by another host serving the same API.
const proxied = (from, to) => ({
  name: 'proxied',
  async states(url) {
    return [{ id: 'initial', label: `As loaded (${from} answered by ${to})`, how: `navigated to ${url}; GET requests to ${from} answered by ${to}`, async open(context) {
      // Requests answered from Node aren't seen by Playwright's networkidle:
      // the page is loaded once every proxied request has been answered.
      let pending = 0, settled = null;
      const done = () => { if (--pending === 0) settled?.(); };
      await context.route(`**://${from}/**`, async (r) => {
        pending++;
        try { return await answer(r); } finally { done(); }
      });
      const answer = async (r) => {
        const req = r.request();
        if (req.method() === 'OPTIONS') return r.fulfill({ status: 204, headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'GET' } });
        if (req.method() !== 'GET') return r.abort();
        const res = await r.fetch({ url: req.url().replace(`://${from}/`, `://${to}/`) }).catch(() => null);
        if (!res) return r.abort();
        return r.fulfill({ response: res, headers: { ...res.headers(), 'access-control-allow-origin': '*' } });
      };
      const opened = await loadPage(context, url);
      // Requests the answers lead to count too: wait until none is left
      // (run-time budget: one navigation's).
      const until = Date.now() + 30000;
      while (pending && Date.now() < until) {
        await Promise.race([new Promise((r) => { settled = r; }), opened.page.waitForTimeout(until - Date.now())]);
        await opened.page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
      }
      return opened;
    } }];
  },
});

if (cmd === 'pages') {
  const [statesFile, out] = args;
  const report = JSON.parse(readFileSync(statesFile, 'utf8'));
  const origin = new URL(report.app).origin;
  const backend = flag('--backend');
  const log = (s) => console.error(s);
  const base = { formats: ['json', 'html'], log, viewport: { width: 1280, height: 800 } };
  if (!args.includes('--only-b')) {
  const a = await scan({ ...base, url: report.app, urls: report.routes.map((r) => origin + r), outDir: resolve(out, 'a-no-data'), storeDir: resolve(out, 'a-store'), provider: isolated, target: `${origin} as loaded, no backend` });
  console.log(`(a) ${a.report.pages.length} pages, ${a.report.summary.fail} fail, ${a.report.summary.review} review, ${a.report.run.seconds.toFixed(0)} s`);
  }
  if (backend) {
    // --backend live: the app's own backend works; nothing is changed.
    const [from, to] = backend.split('=');
    const provider = backend === 'live' ? asLoaded : proxied(from, to);
    const b = await scan({ ...base, url: report.app, urls: [report.app], pages: Number(flag('--pages') ?? report.routes.length), outDir: resolve(out, 'b-real-backend'), storeDir: resolve(out, 'b-store'), provider, target: backend === 'live' ? `${origin} as loaded, its own backend` : `${origin} as loaded, ${from} answered by ${to}` });
    console.log(`(b) ${b.report.pages.length} pages, ${b.report.summary.fail} fail, ${b.report.summary.review} review, ${b.report.run.seconds.toFixed(0)} s`);
  }
}

if (cmd === 'compare') {
  const [aPath, bPath, cPath, outPath] = args;
  const load = (p) => (p === '-' ? null : JSON.parse(readFileSync(p, 'utf8')));
  const A = load(aPath), B = load(bPath), C = load(cPath);
  // Only fail or review instances count (the checker's own verdicts).
  const counted = (r) => r.findings.filter((f) => f.kind === 'fail' || f.kind === 'review');
  // Findings are compared across worlds by role skeleton: rule + tag + the
  // role path with accessible names and attribute values removed, since
  // names come from data and differ between synthesized and real data.
  // (Coarser than a fingerprint: it can only merge findings, never split.)
  const skeleton = (f) => `${f.rule}|${f.tag}|${f.locator.replace(/ \(under heading "[^"]*"\)/g, '').replace(/ [\w-]+="[^"]*"/g, '').replace(/ "[^"]*"/g, '')}`;
  // Text the explorer synthesizes (infer.js VALUES, shape.js variants), and
  // what a missing synthesized value prints.
  const SYNTHETIC = /Lorem ipsum|item-\d|wrkr-item|data:image\/svg|undefined|"\/@"/;
  const groups = (r) => new Set(r ? counted(r).map(skeleton) : []);
  const exact = (r) => new Set(r ? counted(r).map((f) => `${f.rule}|${f.locator}`) : []);
  const rules = (r) => new Set(r ? counted(r).map((f) => f.rule) : []);
  const gA = groups(A), gB = groups(B), rA = rules(A), rB = rules(B), xA = exact(A), xB = exact(B);
  const pageOf = new Map(C.pages.map((p) => [p.state.id, p]));
  // Per state class: findings (fingerprints) seen in at least one state of the class.
  const byClass = {};
  for (const p of C.pages) {
    const c = (byClass[p.state.class] ??= { states: 0, ok: 0, replayed: 0, fingerprints: new Set(), fail: new Set(), review: new Set(), only: new Set() });
    c.states++;
    if (p.status === 'ok') c.ok++;
    if (p.replay?.sameStructure) c.replayed++;
  }
  const fps = counted(C);
  for (const f of fps) {
    for (const s of f.states) {
      const c = byClass[pageOf.get(s).state.class];
      c.fingerprints.add(f.fingerprint);
      // Kind per occurrence isn't kept after merging: the finding's kind (fail if any instance failed).
      (f.kind === 'fail' ? c.fail : c.review).add(f.fingerprint);
    }
  }
  // Explored-only, strict: a role skeleton no page-level scan reported.
  // Also listed: findings whose exact locator (names included) no page-level
  // scan reported though their skeleton was, if no synthesized text is in it.
  const onlyGroups = new Map();
  for (const f of fps) {
    const key = skeleton(f);
    const strict = !gA.has(key) && !gB.has(key);
    const exactNew = !xA.has(`${f.rule}|${f.locator}`) && !xB.has(`${f.rule}|${f.locator}`);
    const synthetic = SYNTHETIC.test(f.locator) || SYNTHETIC.test(f.evidence.excerpt ?? '');
    if (!strict && !(exactNew && !SYNTHETIC.test(f.locator))) continue;
    const g = onlyGroups.get(key) ?? { skeleton: key, strict, rule: f.rule, kind: f.kind, sc: f.sc, newRule: !rA.has(f.rule) && !rB.has(f.rule), findings: [], states: new Set(), classes: new Set() };
    if (f.kind === 'fail') g.kind = 'fail';
    g.findings.push({ fingerprint: f.fingerprint, kind: f.kind, locator: f.locator, tag: f.tag, synthetic, excerpt: f.evidence.excerpt, screenshot: f.evidence.screenshot, evidenceState: f.evidence.state, details: [...new Set(f.occurrences.flatMap((o) => o.details))].slice(0, 3), states: f.states });
    for (const s of f.states) { g.states.add(s); g.classes.add(pageOf.get(s).state.class); }
    onlyGroups.set(key, g);
  }
  for (const g of onlyGroups.values()) if (g.strict) for (const s of g.states) byClass[pageOf.get(s).state.class].only.add(g.skeleton);
  const out = {
    a: A && { pages: A.pages.length, fail: counted(A).filter((f) => f.kind === 'fail').length, review: counted(A).filter((f) => f.kind === 'review').length, groups: gA.size, rules: [...rA].sort(), seconds: A.run.seconds, errors: A.pages.filter((p) => p.status !== 'ok').length },
    b: B && { pages: B.pages.length, urls: B.pages.map((p) => p.key), fail: counted(B).filter((f) => f.kind === 'fail').length, review: counted(B).filter((f) => f.kind === 'review').length, groups: gB.size, rules: [...rB].sort(), seconds: B.run.seconds, errors: B.pages.filter((p) => p.status !== 'ok').length },
    c: { states: C.pages.length, ok: C.pages.filter((p) => p.status === 'ok').length, withCheckErrors: C.pages.filter((p) => p.checkErrors.length).length, replayedSameStructure: C.pages.filter((p) => p.replay?.sameStructure).length, fail: fps.filter((f) => f.kind === 'fail').length, review: fps.filter((f) => f.kind === 'review').length, groups: groups(C).size, rules: [...rules(C)].sort(), seconds: C.run.seconds, stateSeconds: C.pages.reduce((s, p) => s + p.seconds, 0) },
    byClass: Object.fromEntries(Object.entries(byClass).map(([k, c]) => [k, { states: c.states, ok: c.ok, replayed: c.replayed, findings: c.fingerprints.size, fail: c.fail.size, review: c.review.size, onlySkeletons: c.only.size }])),
    explorationOnly: [...onlyGroups.values()].map((g) => ({ ...g, states: [...g.states].map((s) => ({ id: s, label: pageOf.get(s).state.label, how: pageOf.get(s).state.how, class: pageOf.get(s).state.class })), classes: [...g.classes] })),
    errors: C.pages.filter((p) => p.status !== 'ok' || p.checkErrors.length).map((p) => ({ key: p.key, status: p.status, error: p.error, checkErrors: p.checkErrors })),
  };
  writeFileSync(outPath, JSON.stringify(out, null, 1));
  console.log(JSON.stringify({ a: out.a && { ...out.a, rules: undefined }, b: out.b && { ...out.b, rules: undefined, urls: undefined }, c: { ...out.c, rules: undefined }, byClass: out.byClass, strictOnly: out.explorationOnly.filter((g) => g.strict).length, exactOnly: out.explorationOnly.filter((g) => !g.strict).length }, null, 1));
}
