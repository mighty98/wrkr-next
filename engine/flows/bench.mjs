// Proof runs for flows.
//   node engine/flows/bench.mjs govuk [--sr] [--pages a,b] [--out dir]
//       GOV.UK accessibility-tool audit pages (bench/independent/govuk-audit),
//       scored against its encoded defects (defects.json)
//   node engine/flows/bench.mjs explored <states.json> [--sr] [--states id,id]
//       explored states of a sandbox app (engine/state); --sr runs Orca on
//       the signed-out states that need no synthesized data (plain URL)
//   node engine/flows/bench.mjs realsite <pageId> --snapshots <dir>
//       a bench/realsites snapshot replayed offline
// Full results (steps, screenshots) go to out/flows/<name>/; a summary
// (parity, findings, form flows without screenshots) to engine/flows/results/.
import { chromium } from 'playwright';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { join, extname, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runFlows } from './index.js';
import { urlState, exploredStates } from './states.js';

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, '../..');
const args = process.argv.slice(2);
const opt = (k) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : null; };
const flag = (k) => args.includes(`--${k}`);
const [target, arg] = args;
const log = (s) => console.error(s);

const TYPES = { '.html': 'text/html', '.css': 'text/css', '.js': 'application/javascript', '.png': 'image/png', '.gif': 'image/gif', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml' };

// GOV.UK pages served from disk under http://govuk.test/; nothing else is reachable.
const GOVUK = join(ROOT, 'bench/independent/govuk-audit/site');
const serveGovuk = (context) => context.route('**/*', (r) => {
  const u = new URL(r.request().url());
  if (u.host !== 'govuk.test') return r.abort();
  const p = join(GOVUK, decodeURIComponent(u.pathname));
  if (!existsSync(p)) return r.fulfill({ status: 404, body: '' });
  return r.fulfill({ body: readFileSync(p), contentType: TYPES[extname(p)] ?? 'application/octet-stream' });
});

// A bench/realsites snapshot, replayed: every request answered from it.
function serveSnapshot(dir) {
  const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
  const noQuery = (u) => u.split('?')[0];
  const byUrl = new Map();
  for (const e of manifest.entries) { if (!byUrl.has(`${e.method} ${e.url}`)) byUrl.set(`${e.method} ${e.url}`, e); if (!byUrl.has(`${e.method} ${noQuery(e.url)}`)) byUrl.set(`${e.method} ${noQuery(e.url)}`, e); }
  return {
    url: manifest.finalUrl ?? manifest.url,
    prepare: async (context) => {
      await context.route('**/*', (route) => {
        const req = route.request();
        const e = byUrl.get(`${req.method()} ${req.url()}`) ?? byUrl.get(`${req.method()} ${noQuery(req.url())}`);
        if (!e) return route.fulfill(req.method() === 'GET' ? { status: 404, body: '' } : { status: 204, body: '' });
        let body;
        try { body = e.body ? readFileSync(join(dir, 'bodies', e.body)) : Buffer.alloc(0); } catch { return route.fulfill({ status: 404, body: '' }); }
        return route.fulfill({ status: e.status, headers: e.headers, body }).catch(() => {});
      });
      await context.addInitScript(() => { let s = 0x2f6b3a1d; Math.random = () => { s ^= s << 13; s ^= s >>> 17; s ^= s << 5; return ((s >>> 0) % 1e9) / 1e9; }; });
    },
  };
}

const summary = (r) => ({
  where: r.where, url: r.url, seconds: r.seconds, discovery: r.discovery,
  tasks: r.tasks.map((t) => ({ id: t.id, kind: t.kind, stages: t.stages.map((s) => ({ action: s.action, target: s.target.path, text: s.target.text, goal: s.goal.url ? { url: s.goal.url } : s.goal.popup ? { popup: s.goal.popup } : s.goal.submit ? s.goal : { [Object.keys(s.goal)[0]]: Object.values(s.goal)[0].length } })) })),
  parity: r.parity,
  formFlows: r.formFlows.map((f) => ({ ...f, flow: f.flow && { ...f.flow, screenshot: undefined } })),
  timing: r.timing,
  findings: r.findings.map(({ evidence, ...f }) => ({ ...f, evidence: evidence && JSON.parse(JSON.stringify(evidence, (k, v) => (k === 'steps' ? v?.map((s) => ({ ...s })) : v))) })),
});

async function main() {
  const name = opt('name') ?? (target === 'realsite' ? arg : target === 'explored' ? 'explored' : target);
  const outDir = resolve(opt('out') ?? join(ROOT, 'out/flows', name));
  mkdirSync(join(outDir, 'shots'), { recursive: true });
  const resultsDir = join(here, 'results');
  mkdirSync(resultsDir, { recursive: true });
  let shotN = 0;
  const shots = (label, buf) => { const f = `shots/${String(++shotN).padStart(4, '0')}.jpg`; writeFileSync(join(outDir, f), buf); return f; };

  let states = [];
  let srFor = () => null;
  let sr = null;
  if (target === 'govuk') {
    const defects = JSON.parse(readFileSync(join(ROOT, 'bench/independent/govuk-audit/defects.json'), 'utf8'));
    let pages = defects.pages.map((p) => p.page);
    // The keyboard-trap test page links to the page with the trap.
    if (!pages.includes('example-pages/keyboardtrap.html')) pages.push('example-pages/keyboardtrap.html');
    if (opt('pages')) { const want = opt('pages').split(','); pages = pages.filter((p) => want.some((w) => p.includes(w))); }
    states = pages.map((p) => { const url = `http://govuk.test/${p}`; return { ...urlState(url, { prepare: serveGovuk }), page: p }; });
    if (flag('sr')) {
      const { Orca } = await import('../sr/index.js');
      sr = await Orca.start({ network: 'offline', fixtures: GOVUK });
      srFor = (s) => `fixture:${s.page}`;
    }
  } else if (target === 'explored') {
    states = exploredStates(arg);
    if (opt('states')) { const want = opt('states').split(','); states = states.filter((s) => want.includes(s.explored)); }
    if (flag('sr')) {
      const { Orca } = await import('../sr/index.js');
      sr = await Orca.start({ network: 'loopback' });
      // Orca's browser cannot get the synthesized world; only states that need none.
      const plain = new Set((opt('sr-states') ?? '').split(',').filter(Boolean));
      srFor = (s) => (plain.has(s.explored) ? s.url : null);
    }
  } else if (target === 'realsite') {
    const snap = serveSnapshot(join(resolve(opt('snapshots')), arg));
    states = [{ ...urlState(snap.url, { prepare: snap.prepare }), id: arg }];
  } else {
    console.error('usage: bench.mjs govuk|explored <states.json>|realsite <pageId> --snapshots <dir>');
    process.exit(2);
  }

  let browser = await chromium.launch();
  // Run-time budget per page state: a stalled browser call costs that state only.
  const STATE_BUDGET_MS = Number(opt('state-budget') ?? 20 * 60 * 1000);
  // --merge: replace only the states run now in an earlier run's results.
  const all = [];
  const earlier = flag('merge') && existsSync(join(outDir, 'results.json')) ? JSON.parse(readFileSync(join(outDir, 'results.json'), 'utf8')) : [];
  const ran = new Set(states.map((s) => s.id));
  const merged = () => [...earlier.filter((x) => !ran.has(x.where)), ...all];
  try {
    for (const s of states) {
      const srUrl = srFor(s);
      try {
        let timer;
        const r = await Promise.race([
          runFlows(browser, s, { sr: srUrl ? sr : null, srUrl, log, shots }),
          new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`over the ${STATE_BUDGET_MS / 60000} min budget for one state`)), STATE_BUDGET_MS); }),
        ]).catch(async (e) => {
          if (/budget/.test(e.message)) { await browser.close().catch(() => {}); browser = await chromium.launch(); }
          throw e;
        }).finally(() => clearTimeout(timer));
        all.push(r);
        log(`  ${s.id}: ${r.tasks.length} tasks, ${r.findings.length} findings, ${r.seconds.toFixed(0)} s`);
      } catch (e) {
        log(`  ${s.id}: ${e.stack ?? e}`);
        all.push({ where: s.id, error: String(e.message ?? e) });
      }
      writeFileSync(join(outDir, 'results.json'), JSON.stringify(merged(), null, 1));
      writeFileSync(join(resultsDir, `${name}.json`), JSON.stringify(merged().map((x) => (x.error ? x : summary(x))), null, 1));
    }
  } finally {
    await browser.close();
    await sr?.close();
  }
}

main();
