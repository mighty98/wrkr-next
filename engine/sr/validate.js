// Validate the screen-reader cross-checks.
//   node engine/sr/validate.js fixtures            bench/sr-fixtures with expect.json
//   node engine/sr/validate.js act [--limit N]     W3C ACT cases (cached) for the rules below
//   node engine/sr/validate.js apps                rw-react (4101), rw-vue (4102)
//   options: --jobs N (parallel containers, default 2), --only id,id
// Writes bench/out/sr/<set>.json (transcripts, findings) and prints a summary.
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Orca } from './orca.js';
import { auditPage, crossCheck } from './index.js';

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, '../..');
const OUT = resolve(ROOT, 'bench/out/sr');
mkdirSync(OUT, { recursive: true });

const args = process.argv.slice(2);
const set = args[0] ?? 'fixtures';
const opt = (k, d) => (args.includes(k) ? args[args.indexOf(k) + 1] : d);
const jobs = Number(opt('--jobs', 2));
const limit = Number(opt('--limit', Infinity));
const only = opt('--only', null)?.split(',');

// ACT rule -> finding types that mean "this page fails the rule".
export const ACT_RULES = {
  '97a4e1': ['noName'], // Button has non-empty accessible name
  c487ae: ['noName'], // Link has non-empty accessible name
  e086e5: ['noName'], // Form field has non-empty accessible name
  m6b1q3: ['noName'], // Menuitem has non-empty accessible name
  '59796f': ['noName'], // Image button has non-empty accessible name
  '2t702h': ['noName'], // Summary element has non-empty accessible name
  ffd0e9: ['noName'], // Heading has non-empty accessible name
  '674b10': ['wrongRole', 'noRole'], // Role attribute has valid value
  '6cfa84': ['noName', 'noRole'], // Element with aria-hidden has no content in sequential focus navigation
  b40fd1: ['landmarkMissed'], // Document has a landmark with non-repeated content
  '047fe0': ['headingMissed'], // Document has heading for non-repeated content
};

function pages() {
  if (set === 'fixtures') {
    const expect = JSON.parse(readFileSync(resolve(ROOT, 'bench/sr-fixtures/expect.json'), 'utf8'));
    return Object.entries(expect).filter(([k]) => !k.startsWith('_'))
      .map(([id, types]) => ({ id, url: `fixture:${id}.html`, expectTypes: types, expected: types.length ? 'failed' : 'passed', network: 'offline' }));
  }
  if (set === 'act') {
    const cases = JSON.parse(readFileSync(resolve(ROOT, 'bench/act/testcases.json'), 'utf8')).testcases;
    return cases.filter((c) => ACT_RULES[c.ruleId] && c.url.endsWith('.html'))
      .map((c) => ({ id: `${c.ruleId}/${c.testcaseId.slice(0, 8)}`, rule: c.ruleId, url: c.url, expected: c.expected,
        expectTypes: ACT_RULES[c.ruleId], title: `${c.ruleName}: ${c.testcaseTitle}`, network: 'offline' }));
  }
  if (set === 'apps') {
    // rw-react's home page crashes without its API (TypeError reading
    // articlesCount once the blocked request fails), so its sign-in and
    // sign-up routes are used; rw-vue renders its home page.
    return [
      { id: 'rw-react-login', url: 'http://127.0.0.1:4101/login', network: 'loopback' },
      { id: 'rw-react-register', url: 'http://127.0.0.1:4101/register', network: 'loopback' },
      { id: 'rw-vue', url: 'http://127.0.0.1:4102/', network: 'loopback' },
      { id: 'rw-vue-login', url: 'http://127.0.0.1:4102/#/login', network: 'loopback' },
    ];
  }
  throw new Error(`unknown set ${set}`);
}

// The container is offline: ACT pages come from bench/act/cache only. Pages
// the ACT runner never visited (rules without conformance criteria) are
// fetched here once, with their subresources, in the same cache format.
function actCacheDir() {
  const own = resolve(ROOT, 'bench/act/cache');
  if (existsSync(own)) return own;
  const common = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: ROOT, encoding: 'utf8' }).stdout.trim();
  return resolve(common, '..', 'bench/act/cache');
}
const sha1 = (s) => createHash('sha1').update(s).digest('hex');
async function prefetch(list) {
  const dir = actCacheDir();
  const missing = list.filter((p) => !existsSync(resolve(dir, sha1(p.url))));
  if (!missing.length) return;
  console.log(`fetching ${missing.length} uncached ACT pages into ${dir}`);
  const { chromium } = await import('playwright');
  const browser = await chromium.launch();
  const context = await browser.newContext();
  await context.route('**/*', async (route) => {
    const url = route.request().url();
    const file = resolve(dir, sha1(url));
    if (existsSync(file)) {
      const { status, headers, body } = JSON.parse(readFileSync(file, 'utf8'));
      return route.fulfill({ status, headers, body: Buffer.from(body, 'base64') });
    }
    try {
      const res = await route.fetch({ timeout: 15000 });
      const body = await res.body();
      const headers = { 'content-type': res.headers()['content-type'] ?? 'application/octet-stream' };
      writeFileSync(file, JSON.stringify({ status: res.status(), headers, body: body.toString('base64') }));
      return route.fulfill({ status: res.status(), headers, body });
    } catch { return route.fulfill({ status: 404, body: '' }); }
  });
  const page = await context.newPage();
  for (const p of missing) await page.goto(p.url, { waitUntil: 'load', timeout: 30000 }).catch(() => {});
  await browser.close();
}

let list = pages().filter((p) => !only || only.includes(p.id) || only.includes(p.rule)).slice(0, limit);
const results = [];
async function worker(queue, network) {
  let sr = null;
  for (let p; (p = queue.shift());) {
    if (!sr) sr = await Orca.start({ network });
    const t0 = Date.now();
    try {
      const r = await auditPage(sr, p.url);
      results.push({ ...p, ms: Date.now() - t0, findings: r.findings, transcript: r.transcript, facts: r.facts, probes: r.probes });
      const types = [...new Set(r.findings.map((f) => f.type))];
      console.log(`${p.id.padEnd(22)} ${String(p.expected ?? '').padEnd(12)} ${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s  ${types.join(',') || '-'}`);
    } catch (e) {
      results.push({ ...p, ms: Date.now() - t0, error: String(e.message ?? e) });
      console.log(`${p.id.padEnd(22)} ERROR ${String(e.message ?? e).slice(0, 200)}`);
      await sr.close().catch(() => {});
      sr = null;
    }
  }
  await sr?.close();
}

const t0 = Date.now();
if (args.includes('--rescore')) {
  // Re-run only the cross-checks on saved transcripts (no screen reader).
  for (const r of JSON.parse(readFileSync(resolve(OUT, `${set}.json`), 'utf8')).results) {
    if (r.transcript && r.facts) r.findings = crossCheck(r.transcript, r.facts, r.probes ?? []);
    results.push(r);
  }
} else {
  if (set === 'act') await prefetch(list);
  const byNet = {};
  for (const p of list) (byNet[p.network] ??= []).push(p);
  await Promise.all(Object.entries(byNet).flatMap(([net, q]) => Array.from({ length: Math.min(jobs, q.length) }, () => worker(q, net))));
}

// Scoring. A page "is flagged" when it has a finding of one of its rule's types.
const scored = results.filter((r) => r.expectTypes);
const flagged = (r) => (r.findings ?? []).some((f) => r.expectTypes.includes(f.type));
const tp = scored.filter((r) => r.expected === 'failed' && flagged(r));
const fn = scored.filter((r) => r.expected === 'failed' && !flagged(r) && !r.error);
const fp = scored.filter((r) => r.expected !== 'failed' && flagged(r));
const tn = scored.filter((r) => r.expected !== 'failed' && !flagged(r) && !r.error);
const errors = results.filter((r) => r.error);
const summary = {
  set, pages: results.length, errors: errors.length,
  tp: tp.length, fp: fp.length, fn: fn.length, tn: tn.length,
  precision: tp.length + fp.length ? +(tp.length / (tp.length + fp.length)).toFixed(3) : null,
  recall: tp.length + fn.length ? +(tp.length / (tp.length + fn.length)).toFixed(3) : null,
  medianSeconds: +(results.map((r) => r.ms).sort((a, b) => a - b)[Math.floor(results.length / 2)] / 1000).toFixed(1),
  wallSeconds: Math.round((Date.now() - t0) / 1000), jobs,
  falseAlarms: fp.map((r) => ({ id: r.id, title: r.title, findings: r.findings.filter((f) => r.expectTypes.includes(f.type)).map((f) => f.message) })),
  missed: fn.map((r) => ({ id: r.id, title: r.title })),
  otherFindings: results.flatMap((r) => (r.findings ?? []).filter((f) => !r.expectTypes?.includes(f.type)).map((f) => ({ id: r.id, type: f.type, message: f.message }))),
};
writeFileSync(resolve(OUT, `${set}.json`), JSON.stringify({ summary, results }, null, 1));
console.log(JSON.stringify(summary, null, 1));
