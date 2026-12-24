// Agent tasks on the nine test apps: real user goals, run by the `script`
// backend (no model: each step finds its control by name) and by a real LLM
// agent (`claude`, repeated: agents are not deterministic), each run in a
// mocked world (engine/agent/world.js: the statemap's recipe, no real sign-in,
// no real backend), judged by what changed on the page. Each run also carries
// the start state's per-state readiness checks (engine/agent/operability.js),
// so a failure can be set beside the accessibility defects wrkr reports there.
//
//   npm run agent:tasks                                     # everything
//   node engine/agent/tasks/run.mjs --apps vikunja,mealie --backends script
//   node engine/agent/tasks/run.mjs --show vikunja:058      # a state's control table, to write tasks
//
// Options: --repeats 3 (claude runs per task), --budget 15 (USD, claude runs
// stop before it), --out out/agent-tasks, --only <task id,...>, --no-lock (the
// caller holds the heavy lock or runs beside its holder by the lock rules).
// Settings: ANTHROPIC_API_KEY, WRKR_AGENT_MODEL (default claude-sonnet-5-5),
// WRKR_AGENT_EFFORT (medium), WRKR_HELDOUT (where the held-out builds are).
import '../../env.js';
import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync, rmSync, appendFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import os from 'node:os';
import { chromium } from 'playwright';
import { openState, DEVICE } from '../world.js';
import { agentFacts, WEBMCP_SHIM } from '../facts.js';
import { scoreState } from '../operability.js';
import { runTask } from '../tasks.js';
import { explain } from './explain.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../../..');
const args = process.argv.slice(2);
const opt = (k, d) => (args.includes(k) ? args[args.indexOf(k) + 1] : d);
process.env.WRKR_AGENT_MODEL ||= 'claude-sonnet-5-5';
const MODEL = process.env.WRKR_AGENT_MODEL;
const BACKENDS = opt('--backends', 'script,claude').split(',');
const REPEATS = Number(opt('--repeats', 3));
const BUDGET = Number(opt('--budget', 15));
const OUT = resolve(ROOT, opt('--out', 'out/agent-tasks'));
const ONLY = opt('--only')?.split(',');
const HELDOUT = process.env.WRKR_HELDOUT || join(os.homedir(), 'wrkr-work', 'heldout');

// USD per million tokens (input, output, cache write, cache read), from the API price list.
const PRICES = {
  'claude-sonnet-5-5': [2, 10, 2.5, 0.1], 'claude-sonnet-5': [2, 10, 2.5, 0.2], 'claude-opus-5-5': [4, 20, 5, 0.2],
  'claude-haiku-5-5': [0.1, 0.5, 0.125, 0.01], 'claude-sonnet-4-6': [3, 15, 3.75, 0.3],
};
export const costOf = (u, model) => { const p = PRICES[model] ?? PRICES['claude-sonnet-5-5']; return (u.input * p[0] + u.output * p[1] + (u.cacheWrite ?? 0) * p[2] + (u.cacheRead ?? 0) * p[3]) / 1e6; };

const appFiles = () => readdirSync(HERE).filter((f) => f.endsWith('.json')).map((f) => f.replace(/\.json$/, ''));
const load = (name) => {
  const def = JSON.parse(readFileSync(join(HERE, `${name}.json`), 'utf8'));
  const world = JSON.parse(readFileSync(join(HERE, 'worlds', `${def.world ?? name}.json`), 'utf8'));
  // (An app that answers its own API in a service worker, react-admin's MSW demo, keeps it.)
  world.ownServiceWorker = !!def.ownServiceWorker;
  world.seed = def.seed ?? null;
  world.headers = def.headers ?? null;
  world.effects = def.effects ?? null;
  return { name, def, world };
};

// The app's build, served on its own port (gate/serve.mjs), for the length of the run.
async function serve(def, port) {
  const dist = def.serve.dist.replace('${HELDOUT}', HELDOUT);
  const dir = /^[A-Za-z]:|^\//.test(dist) ? dist : join(ROOT, dist);
  if (!existsSync(dir)) throw new Error(`no build at ${dir}`);
  const p = spawn(process.execPath, [join(ROOT, 'gate/serve.mjs'), dir, String(port), ...(def.serve.api ? ['--api', def.serve.api] : [])], { stdio: ['ignore', 'pipe', 'pipe'] });
  await new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error(`server for ${dir} did not start`)), 15000);
    p.stdout.on('data', (d) => { if (/serving/.test(d)) { clearTimeout(t); res(); } });
    p.stderr.on('data', (d) => { if (/EADDRINUSE/.test(d)) { clearTimeout(t); rej(new Error(`port ${port} is taken`)); } });
  });
  return p;
}

// The heavy-job lock: a shared directory (WRKR_HEAVY_LOCK, unset: no lock) that heavy browser jobs
// queue behind; taken here unless --no-lock.
const LOCK = process.env.WRKR_HEAVY_LOCK || null;
let held = false;
async function lock() {
  if (args.includes('--no-lock') || !LOCK || !existsSync(LOCK)) return;
  for (;;) {
    const reserved = existsSync(join(LOCK, 'reserved.txt')) ? readFileSync(join(LOCK, 'reserved.txt'), 'utf8') : '';
    try { if (!/^RESERVED FOR/m.test(reserved)) { mkdirSync(join(LOCK, 'held')); held = true; break; } } catch {}
    console.log(`${new Date().toISOString()} heavy lock is held; waiting 60 s`);
    await new Promise((r) => setTimeout(r, 60000));
  }
  writeFileSync(join(LOCK, 'held', 'owner.txt'), `who: agent-tasks (engine/agent/tasks/run.mjs, pid ${process.pid})\nwhat: agent tasks on mocked apps, one Chromium\nstarted: ${new Date().toISOString()}\n`);
}
function unlock() { if (!held) return; held = false; rmSync(join(LOCK, 'held', 'owner.txt'), { force: true }); try { rmSync(join(LOCK, 'held'), { recursive: false }); } catch {} }
process.on('exit', unlock);
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => { unlock(); process.exit(130); });

async function opened(browser, world, stateId, origin, signedOut = false) {
  const context = await browser.newContext({ ...DEVICE, serviceWorkers: world.ownServiceWorker ? 'allow' : 'block' });
  await context.addInitScript(WEBMCP_SHIM);
  const o = await openState(context, world, stateId, origin, { signedOut });
  return { context, ...o };
}

const lines = (facts) => facts.controls.map((c) => `${c.i} | ${c.role} | ${c.name || '(no name)'} | ${c.context}${args.includes('--excerpt') ? ` | ${c.excerpt}` : ''}`);

async function main() {
  const browser = await chromium.launch();
  const servers = [];
  try {
    // --show app:state: the state as an agent sees it.
    if (opt('--show')) for (const one of opt('--show').split(',')) {
      const [name, id, out] = one.split(':');
      const { def, world } = load(name);
      const port = 5960 + appFiles().indexOf(name);
      if (!servers[port]) servers[port] = await serve(def, port);
      const origin = `http://127.0.0.1:${port}`;
      const { page, landed, at } = await opened(browser, world, id, origin, out === 'out');
      const facts = await agentFacts(page);
      const text = await page.evaluate(() => document.body.innerText.split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 60).join('\n'));
      const r = scoreState(facts);
      console.log(`${name} ${id} landed=${landed} at=${at} title=${facts.title}\n${lines(facts).join('\n')}\n--- text\n${text}\n--- checks\n${r.checks.filter((c) => c.status !== 'pass').map((c) => `${c.id} ${c.status}: ${c.evidence.join(' | ')}`).join('\n')}\n--- pointer-only\n${(facts.pointerOnly ?? []).map((p) => p.text).join(' | ')}`);
      if (args.includes('--shot')) { mkdirSync(OUT, { recursive: true }); await page.screenshot({ path: join(OUT, `${name}-${id}.png`) }); }
      await page.context().close();
    }
    if (opt('--show')) return;
    await lock();
    mkdirSync(OUT, { recursive: true });
    const file = join(OUT, 'results.json');
    const prev = args.includes('--fresh') || !existsSync(file) ? null : JSON.parse(readFileSync(file, 'utf8'));
    const results = prev ?? { tool: 'wrkr agent tasks', model: MODEL, effort: process.env.WRKR_AGENT_EFFORT || 'medium', repeats: REPEATS, budgetUsd: BUDGET, started: new Date().toISOString(), apps: {} };
    const spent = () => Object.values(results.apps).flatMap((a) => a.tasks).flatMap((t) => t.runs).reduce((s, r) => s + (r.costUsd ?? 0), 0);
    const save = () => { results.updated = new Date().toISOString(); results.spentUsd = Math.round(spent() * 10000) / 10000; writeFileSync(file, JSON.stringify(results, null, 1)); };
    const apps = opt('--apps')?.split(',') ?? appFiles();
    for (const name of apps) {
      const { def, world } = load(name);
      const port = 5960 + appFiles().indexOf(name);
      const srv = await serve(def, port); servers.push(srv);
      const origin = `http://127.0.0.1:${port}`;
      const app = results.apps[name] ?? (results.apps[name] = { app: def.title ?? name, heldOut: !!def.heldOut, world: { from: world.source?.dir ?? null, states: world.states.length }, tasks: [] });
      for (const task of def.tasks) {
        if (ONLY && !ONLY.includes(task.id)) continue;
        let rec = app.tasks.find((t) => t.id === task.id);
        if (!rec) { rec = { id: task.id, goal: task.goal, state: task.state, signedIn: task.signedOut ? false : world.states.find((s) => s.id === task.state)?.auth ?? null, expect: task.expect, runs: [] }; app.tasks.push(rec); }
        for (const backend of BACKENDS) {
          const want = backend === 'claude' ? REPEATS : 1;
          // (A rerun redoes this backend's runs of the task.)
          rec.runs = rec.runs.filter((r) => r.backend !== backend);
          for (let k = 0; k < want; k++) {
            if (backend === 'script' && !task.steps) { rec.runs.push({ backend, verdict: 'not_run', why: 'the task has no script steps' }); continue; }
            if (backend === 'claude' && spent() >= BUDGET - 0.05) { rec.runs.push({ backend, verdict: 'not_run', why: `budget: USD ${spent().toFixed(2)} of ${BUDGET} spent` }); continue; }
            let o;
            try {
              o = await opened(browser, world, task.state, origin, !!task.signedOut);
              const facts = await agentFacts(o.page);
              const ready = scoreState(facts);
              if (!rec.readiness) rec.readiness = { landed: o.landed, at: o.at, score: Math.round(ready.score * 100), controls: facts.controls.length, pointerOnly: (facts.pointerOnly ?? []).length, failing: ready.checks.filter((c) => c.status !== 'pass' && c.status !== 'na').map((c) => ({ id: c.id, status: c.status, score: Math.round(c.score * 100), evidence: c.evidence })) };
              const r = await runTask(o.page, task, { backend, mocked: true, force: true });
              // (expectWrite: the app must also have sent this to its API, "METHOD path body" matched
              // as a regex: a save that changes nothing visible is still graded.)
              if (task.expectWrite && r.verdict === 'satisfied' && !o.writes.some((w) => new RegExp(task.expectWrite, 'i').test(`${w.method} ${w.path} ${JSON.stringify(w.sent)}`))) Object.assign(r, { verdict: 'unsatisfied', why: `the app never sent ${task.expectWrite} to its API` });
              const run = { backend, n: k + 1, verdict: r.verdict, why: r.why, status: r.status, steps: r.steps, nSteps: r.steps?.length ?? 0, ms: r.ms, change: r.change, writes: o.writes.slice(0, 10) };
              if (r.usage) { run.model = r.model; run.usage = r.usage; run.costUsd = Math.round(costOf(r.usage, r.model) * 100000) / 100000; }
              run.explained = explain(run, rec, facts);
              // (Where a failed run ended, as an agent sees it: for reading the failure.)
              if (r.verdict !== 'satisfied') {
                const end = await agentFacts(o.page).catch(() => null);
                if (end) run.end = { url: o.page.url(), controls: lines(end).slice(0, 80) };
                if (process.env.WRKR_TASKS_DEV && end) console.log(`  ended at ${o.page.url()}\n  ${lines(end).join('\n  ')}`);
              }
              rec.runs.push(run);
              console.log(`${name} ${task.id} ${backend}#${k + 1}: ${r.verdict} (${r.status}; ${run.nSteps} steps${run.costUsd !== undefined ? `; $${run.costUsd.toFixed(4)}` : ''}) ${r.verdict === 'satisfied' ? '' : r.why ?? ''}`);
            } catch (e) {
              rec.runs.push({ backend, n: k + 1, verdict: 'error', why: String(e.message ?? e).split('\n')[0] });
              console.log(`${name} ${task.id} ${backend}#${k + 1}: error ${String(e.message ?? e).split('\n')[0]}`);
            } finally {
              await o?.context.close().catch(() => {});
            }
            save();
          }
        }
      }
      try { srv.kill(); } catch {}
    }
    save();
    console.log(`done: USD ${spent().toFixed(4)} spent; ${file}`);
  } finally {
    for (const s of Object.values(servers)) try { s?.kill(); } catch {}
    await browser.close().catch(() => {});
    unlock();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
