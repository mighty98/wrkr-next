// Accessibility fixes on real open-source projects, which are not in this repository. For each: `wrkr fix`, then an
// independent check of what it delivers: git apply to a fresh copy, rebuild, scan again with a fresh store, and every
// (rule, page) count compared with the one before.
//
//   node fix/bench/real.mjs <projects dir> <out dir> [--get yes] [--with <package dir>] [--answers <dir>] [--ai key] [--max-usd N] [--ledger file] [name...]
//
//   --get       clone and install the projects that are not at <projects dir>/<name> yet, at the commits below
//   --with      take the fixer from an installed package, to compare versions: npm i --prefix ../old thewrkr@1.0.2,
//               then --with ../old/node_modules/thewrkr. The independent check is this version's for both
//   --answers   the fix agent asks its questions over files (answers.mjs): no key, no paid call
//   --unnamed   take away the names authors gave to controls that show no words (unname.mjs), to see whether they are found
//               again; what each control was called is kept in <out dir>/<name>.truth.json
//   --ai key    the fix agent asks with your key, up to --max-usd
//
// Results: <out dir>/real.json; everything a run wrote is in <out dir>/<name>/.
import { existsSync, readFileSync, readdirSync, writeFileSync, appendFileSync, rmSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { copyRepo, removeCopy } from '../copy.js';
import { chromium } from 'playwright';
import { launchOptions } from '../../engine/browser.js';
import { buildCopy, measure, evaluate, openKey, serve, serveDir } from '../prove.js';
import { CONTROLS } from '../press.js';
import { unname } from './unname.mjs';
import { buildCommand } from '../suite.js';
import { Answers, fell } from './answers.mjs';

export const APPS = {
  'vue3-realworld-example-app': { url: 'https://github.com/mutoe/vue3-realworld-example-app', commit: '741c215', framework: 'Vue 3 (Vite)', paths: ['/', '/#/login', '/#/register', '/#/settings'] },
  'react-shopping-cart': { url: 'https://github.com/jeffersonRibeiro/react-shopping-cart', commit: '069c143', framework: 'React 18 (CRA, styled-components)', paths: ['/'] },
  'chatgpt-web': { url: 'https://github.com/Niek/chatgpt-web', commit: '2727612', framework: 'Svelte 5 (Vite)', paths: ['/', '/#/chat/new'] },
  'angular-realworld-example-app': { url: 'https://github.com/gothinkster/angular-realworld-example-app', commit: 'dd99ed2', framework: 'Angular 21', paths: ['/', '/login', '/register'] },
  // For names: the fixer was never tried on these while it was built.
  'trellith': { url: 'https://github.com/sakihet/trellith', commit: 'd6dfdd09d88102d151776dd25dd4a8ccce84ea58', framework: 'Preact (Vite)', paths: ['/', '/boards', '/settings'], names: true },
  'word-peaks': { url: 'https://github.com/vegeta897/word-peaks', commit: '301252cd8b470df6a73816e76b1b1a9712a84a74', framework: 'SvelteKit', paths: ['/'], env: { NETLIFY: 'true' }, names: true },
  'vue-solitaire': { url: 'https://github.com/fimion/vue-solitaire', commit: 'f72d53d3603ec85042a522dd43956ce63d98be61', framework: 'Vue 3 (Vite)', paths: ['/'], names: true },
  'pomodoro-timer': { url: 'https://github.com/Jack-Li-Npu/pomodoro-timer', commit: '612038c1f2fdb60740ab74812079a957b015df2f', framework: 'React 18 (Vite)', paths: ['/'], names: true },
};

const argv = process.argv.slice(2);
const opt = (k) => { const i = argv.indexOf(`--${k}`); if (i < 0) return null; const v = argv[i + 1]; argv.splice(i, 2); return v; };
const ai = opt('ai');
const answers = opt('answers');
const get = opt('get');
const unnamed = opt('unnamed');
const from = opt('with');
const { runFix } = await import(from ? pathToFileURL(resolve(from, 'fix', 'index.js')).href : '../index.js');
const maxUsd = Number(opt('max-usd') ?? 5);
const ledgerFile = opt('ledger');
const [appsDir, outDir, ...only] = argv;
if (!appsDir || !outDir) { console.error('usage: node fix/bench/real.mjs <projects dir> <out dir> [options] [name...], see the head of this file'); process.exit(2); }

// Elements by what became of them: one element (rule and locator) can be many findings, one a page or state.
function elements(fixes) {
  const by = new Map(), best = ['proven', 'finding-gone', 'proven-review', 'rejected', 'not-proven', 'suggested'], out = {};
  for (const f of fixes) { const k = `${f.rule} ${f.locator}`, a = by.get(k); if (!a || best.indexOf(f.status) < best.indexOf(a.status)) by.set(k, f); }
  for (const f of by.values()) { const k = `${f.family}: ${f.elsewhere ? 'gone, in a submodule' : f.status}${f.status === 'proven' ? ` by ${f.by}` : ''}`; out[k] = (out[k] ?? 0) + 1; }
  return { all: by.size, ...out };
}

// What the controls of the project are called, page by page, and then without those names.
async function takeNames(dir, name, cfg) {
  execFileSync('git', ['checkout', '--quiet', '--', '.'], { cwd: dir });
  const copy = resolve(outDir, `${name}-named`), browser = await chromium.launch(launchOptions()), truth = {};
  copyRepo(dir, copy);
  buildCopy(copy, { build: buildCommand(dir) });
  const server = await serve(serveDir(copy));
  try {
    for (const path of cfg.paths) { const { page, close } = await openKey(browser, server.url, path, { viewport: { width: 1280, height: 800 } }); try { truth[path] = (await page.evaluate(CONTROLS)).controls; } finally { await close(); } }
  } finally { await browser.close(); server.close(); removeCopy(copy); }
  const gone = await unname(dir);
  // (What gave a name may be used nowhere else now, and a compiler that refuses unused names would refuse the project for what the bench did to it.)
  for (const f of readdirSync(dir).filter((x) => /^tsconfig.*\.json$/.test(x))) { const at = join(dir, f), t = readFileSync(at, 'utf8'); writeFileSync(at, t.replace(/("noUnused(?:Locals|Parameters)"\s*:\s*)true/g, '$1false')); }
  writeFileSync(join(outDir, `${name}.truth.json`), JSON.stringify({ gone, pages: truth }, null, 1));
  console.error(`  ${gone.length} names taken away in the source`);
}

const rows = [];
let spent = 0;
for (const [name, cfg] of Object.entries(APPS)) {
  if (only.length ? !only.includes(name) : cfg.names) continue;
  Object.assign(process.env, cfg.env);
  const dir = resolve(appsDir, name);
  if (get && !existsSync(join(dir, 'node_modules'))) {
    const sh = (cmd, cwd) => execFileSync(cmd, { cwd, shell: true, stdio: ['ignore', 'ignore', 'inherit'] });
    if (!existsSync(dir)) sh(`git clone --quiet ${cfg.url} "${dir}"`);
    sh(`git checkout --quiet ${cfg.commit} && git submodule update --init --quiet`, dir);
    sh('npm install --ignore-scripts --legacy-peer-deps --engine-strict=false --no-audit --no-fund', dir);
  }
  if (!existsSync(join(dir, 'node_modules'))) { console.error(`skip ${name}: not installed`); rows.push({ name, error: 'not installed, so not run' }); continue; }
  if (spent >= maxUsd) { rows.push({ name, error: 'not run: the money was spent' }); console.error(`stopping: $${spent.toFixed(2)} spent of --max-usd ${maxUsd}`); break; }
  const out = resolve(outDir, name);
  rmSync(out, { recursive: true, force: true });
  console.error(`== ${name}`);
  const t0 = Date.now();
  const model = answers && new Answers(resolve(answers), name);
  const agent = model ? { provider: model, memory: false, ledgerFile: join(out, 'ledger.json') } : ai ? { source: ai, cap: maxUsd - spent, memory: false, ledgerFile: join(out, 'ledger.json') } : null;
  let r;
  try {
    if (unnamed) await takeNames(dir, name, cfg);
    r = await runFix({ repo: dir, out, paths: cfg.paths, pages: cfg.paths.length, agent, log: (s) => console.error(`  ${s}`) });
  } catch (e) {
    // one app that cannot build or run is a row, not the end of the bench
    console.error(`  failed: ${e.message.split('\n')[0].slice(0, 300)}`);
    rows.push({ name, framework: cfg.framework, error: e.message.slice(0, 1500), seconds: Math.round((Date.now() - t0) / 1000) });
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, 'real.json'), JSON.stringify(rows, null, 1));
    continue;
  }
  let usd = 0;
  try { usd = JSON.parse(readFileSync(join(out, 'ledger.json'), 'utf8')).cost ?? 0; } catch { /* no model calls */ }
  spent += usd;
  if (ledgerFile && usd) appendFileSync(ledgerFile, `${JSON.stringify({ at: new Date().toISOString().replace(/\.\d+Z$/, 'Z'), usd: +usd.toFixed(4), what: `a11y fix bench ${name} (${ai})` })}\n`);
  const before = JSON.parse(readFileSync(join(out, 'reports/before/report.json'), 'utf8'));
  const proven = r.fixes.filter((f) => f.status === 'proven');
  let check = null;
  if (proven.length) {
    const copy = join(out, 'check');
    copyRepo(dir, copy);
// (As if in no repository: inside one, git passes over files that are not at its top, without a word.)
    const files = [...readFileSync(join(out, 'fixes.patch'), 'utf8').matchAll(/^\+\+\+ b\/(.+)$/gm)].map((m) => m[1].split('/').slice((r.patchRoot ?? '').split('/').filter(Boolean).length).join('/'));
    const textOf = () => files.map((f) => readFileSync(join(copy, f), 'utf8')).join('\0'), was = textOf();
    execFileSync('git', ['apply', '--whitespace=nowarn', `-p${1 + (r.patchRoot ?? '').split('/').filter(Boolean).length}`, join(out, 'fixes.patch')], { cwd: copy, env: { ...process.env, GIT_CEILING_DIRECTORIES: resolve(out) } });
    if (textOf() === was) throw new Error('the patch changed nothing in the copy it was applied to');
    rmSync(join(out, 'check-store'), { recursive: true, force: true });
    let after = null, buildError = null;
    try {
      after = await measure(copy, { build: buildCommand(dir), paths: r.pages, pages: r.pages.length, outDir: join(out, 'reports/check'), storeDir: join(out, 'check-store'), viewport: before.run.viewport, log: () => {} });
    } catch (e) { buildError = e.message.slice(0, 400); }
    const ev = after ? evaluate(before, after, proven) : null;
    check = { buildError, regressions: ev ? ev.regressions.reduce((n, x) => n + x.excess, 0) : null, lostPages: ev?.lost.length ?? null, stillThere: ev ? proven.filter((f) => !ev.gone.has(f.fingerprint)).length : null };
    removeCopy(copy);
  }
  const fam = r.fixes.filter((f) => f.family);
  const why = {};
  for (const f of r.fixes.filter((x) => x.status !== 'proven')) { const k = f.reason ?? f.why ?? f.status ?? 'unknown'; why[k] = (why[k] ?? 0) + 1; }
  // (What fell over although the run came to its end: our own code, or the build of what was delivered.)
  const error = r.unwritten ? `FIXES.md: ${r.unwritten}` : r.summary.agent?.failed ? `the fix agent: ${r.summary.agent.failed}` : check?.buildError ? `the independent check: ${check.buildError}` : null;
  rows.push({
    name, ...(error && { error }), framework: cfg.framework, pages: r.pages, findings: r.summary.findings, fixableFamily: fam.length,
    repairs: r.summary.repairs, generated: r.summary.auto, proven: r.summary.proven, byModel: proven.filter((f) => f.by === 'agent').length, rejected: r.summary.rejected, notProven: r.summary.notProven, suggested: r.summary.suggested, notCovered: r.summary.notCovered,
    mapping: Object.fromEntries(['mapped', 'ambiguous', 'unmapped'].map((s) => [s, fam.filter((f) => f.mapping?.status === s).length])),
    elements: elements(fam), ...(model && { open: model.open }), visual: r.summary.visual, unsteady: r.summary.unsteady, unsteadyFindings: r.summary.unsteadyFindings,
    usd: +usd.toFixed(4), check, seconds: Math.round((Date.now() - t0) / 1000), why,
    edits: proven.map((f) => `${f.rule} ${f.change}`),
  });
  console.error(`  ${r.summary.repairs.proven} changes proven, ${r.summary.proven} of ${r.summary.findings} findings gone ($${usd.toFixed(3)}); independent check: ${JSON.stringify(check)}`);
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'real.json'), JSON.stringify(rows, null, 1));
}
console.log(JSON.stringify(rows.map(({ edits, why, ...r }) => r), null, 1));
// One that fell over is a row, and the bench is not green.
if (fell(rows)) process.exitCode = 1;
