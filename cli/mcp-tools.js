// The wrkr's MCP tools, apart from the transport (cli/mcp.js) so they can be tested with fakes.
// Five areas, plain names; everything runs on this computer:
//   check_accessibility   in-process: the engine's scan (cli/scan.js)
//   check_agent_readiness in-process: engine/agent
//   review_change         engine/review, as a child process
//   scan_security         engine/security (a prebuilt Rust program), as a child process
//   verify_change         cli/verify: base and head run side by side
//   explain_finding / fix_finding   any finding of the latest reports
// Every result is also kept as the latest report of its area (.wrkr/latest/<area>.json),
// served as an MCP resource. The JSON of the review and security engines: docs/MCP.md.
import { NOTE, all, hide, its, keeper, opened, ours, own, sealed, together, vouch } from '../engine/secrets/index.js';
import { QUESTION } from '../engine/secrets/judge.js';
import { z } from 'zod';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, mkdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { readConfig, gitRoot } from './start.js';
import { ADVICE, QUESTIONS, accessLine, adviceLines, aiFailedLine, droppedLine, prefixed, questionLines, uncheckedLines, unusedLine } from './runs.js';

export const AREAS = ['accessibility', 'agent-readiness', 'review', 'security', 'verify'];

// ---- defaults (real engine, real processes); tests pass fakes ----

export function defaultDeps({ root = process.cwd(), env = process.env, where = 'mcp', aiFlag = null } = {}) {
  let aiCache = null;
  return {
    root, env,
    // Who runs the AI: resolved once per process (cli/ai).
    resolveAi: async ({ flag } = {}) => {
      if (!flag && aiCache) return aiCache;
      const { aiFor } = await import('./ai/index.js');
      const r = await aiFor({ root, env, flag: flag ?? aiFlag });
      if (!flag) aiCache = r;
      return r;
    },
    // Every result is kept as a run (.wrkr/runs, wrkr.report/v1).
    record: async (check, raw, ai = { source: 'none' }, { pr, noAi } = {}) => {
      const { makeRun, saveRun } = await import('./runs.js');
      const { loadConfig, failOn } = await import('#config');
      const eff = loadConfig(root).effective;
      return saveRun(root, makeRun({ root, check, raw, ai, where: env.CI ? 'ci' : where, failOn: failOn(eff, check), standard: eff.accessibility?.standard, pr, noAi }), raw);
    },
    browser: async () => (await import('../engine/browser.js')).resolveBrowser(),
    scan: async (opts) => (await import('./scan.js')).scan(opts),
    agentReadiness: async (opts) => (await import('../engine/agent/run.js')).agentReadiness(opts),
    verify: async (opts) => (await import('./verify/index.js')).verifyLocal(opts),
    serveDir: async (dir) => { const p = await import('../fix/prove.js'); return p.serve(p.serveDir(dir)); },
    runFix: async (opts) => (await import('../fix/index.js')).runFix(opts),
    exec,
    findPackageBin: (area) => packageBin(area),
    log: (s) => process.stderr.write(`${s}\n`),
  };
}

const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

// Run a program; never through a shell (arguments are passed as they are).
// answer: (list) => list, for a program that asks this one while it runs (review: the tests of its suspicions).
// live: (line) => void, for lines a program writes for whoever waits for it (they begin with `... `).
export function exec(bin, args, { cwd, input, env, answer = null, live = null, timeoutMs = 15 * 60_000 } = {}) {
  return new Promise((ok) => {
    let child;
    try { child = spawn(bin, args, { cwd, stdio: ['pipe', 'pipe', 'pipe', ...(answer ? ['ipc'] : [])], windowsHide: true, shell: false, ...(env ? { env: { ...process.env, ...env } } : {}) }); } catch (e) { ok({ code: -1, stdout: '', stderr: String(e.message ?? e) }); return; }
    const out = [], err = [];
    const t = setTimeout(() => child.kill(), timeoutMs);
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => { err.push(d); if (live) for (const l of d.toString('utf8').split('\n')) if (l.startsWith('... ')) live(l.slice(4).trimEnd()); });
    if (answer) child.on('message', async ({ n, prove }) => { let list = prove; try { list = await answer(prove); } catch { /* unproven, as asked */ } if (child.connected) child.send({ n, list }); });
    child.on('error', (e) => { clearTimeout(t); ok({ code: -1, stdout: '', stderr: String(e.message ?? e) }); });
    child.on('close', (code) => { clearTimeout(t); ok({ code, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') }); });
    child.stdin.on('error', () => {});
    child.stdin.end(input ?? '');
  });
}

// ---- latest reports ----

export const latestFile = (root, area) => join(root, '.wrkr', 'latest', `${area}.json`);

export function readLatest(root, area) {
  const f = latestFile(root, area);
  return existsSync(f) ? opened(JSON.parse(readFileSync(f, 'utf8'))) : null;
}

export function saveLatest(root, area, data) {
  mkdirSync(join(root, '.wrkr', 'latest'), { recursive: true });
  writeFileSync(latestFile(root, area), JSON.stringify(sealed(hide({ area, date: new Date().toISOString(), ...data }), true), null, 1));
}

// ---- helpers ----

// (Without the secrets that are known; what an AI gets of it is for the door to say, below.)
const result = (summary, data) => ({ content: [{ type: 'text', text: hide(summary) }, ...(data === undefined ? [] : [{ type: 'text', text: JSON.stringify(hide(data), null, 1) }])] });
const problem = (s) => ({ content: [{ type: 'text', text: hide(s) }], isError: true });

/**
 * The door of `wrkr mcp`: whoever calls is an AI, and everything it gets goes through here, whichever tool or resource it
 * is from and whichever field a text is in: answers, errors, reports. What nobody has judged is hidden. The memory is one of
 * its own: what the caller clears counts for the caller, and is neither written down nor believed by anybody else.
 */
export function door(deps) {
  const caller = deps.caller ??= keeper({ writes: false });
  const know = (args) => { for (const dir of new Set([deps.root, resolve(deps.root, args?.path ?? '.')])) if (existsSync(dir)) caller.project(dir); };
  const data = (text) => { try { const v = /^[{[]/.test(text) ? JSON.parse(text) : null; return v && typeof v === 'object' ? v : text; } catch { return text; } };
  return {
    /** The answer of a tool. */
    async answer(name, args, r) {
      know(args);
      const value = r.content.map((c) => data(c.text)), at = { said: args }, n = await caller.unseen(value, at), sent = caller.leaving(value, at).map((v) => (typeof v === 'string' ? v : JSON.stringify(v, null, 1)));
      if (n && name !== 'clear_texts') { deps.heldBack = { args, r, value }; sent[0] += ours`\n${own(n)} text${n === 1 ? '' : own('s')} of this answer ${n === 1 ? own('is') : own('are')} hidden: nobody has said yet that ${n === 1 ? own('it is') : own('they are')} no secret of this project. If you need ${n === 1 ? own('it') : own('them')}, call clear_texts with no answers: you get questions about ${n === 1 ? own('it') : own('them')}, and after your answers this answer again.`; }
      return { ...r, content: r.content.map((c, i) => ({ ...c, text: sent[i] })) };
    },
    /** What a resource holds. */
    async resource(value) { know(); await caller.unseen(value, {}); return JSON.stringify(caller.leaving(value), null, 1); },
  };
}

const gitSync = (bin, args, cwd) => spawnSync(bin, args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

// The review and security engines ship inside this package (package.json "imports": #review, #security)
// and run on this same Node.
const PACKAGES = { review: '#review', security: '#security' };
export function packageBin(area) {
  const name = PACKAGES[area];
  if (!name) return null;
  try {
    const pj = createRequire(import.meta.url).resolve(`${name}/package.json`);
    const bin = JSON.parse(readFileSync(pj, 'utf8')).bin;
    const rel = typeof bin === 'string' ? bin : bin?.[`wrkr-${area}`] ?? Object.values(bin ?? {})[0];
    return rel ? join(pj, '..', rel) : null;
  } catch { return null; }
}

function binaryFor(deps, area) {
  const p = deps.findPackageBin(area);
  if (!p) return null;
  return /\.[cm]?js$/i.test(p) ? { bin: process.execPath, pre: [p] } : { bin: p, pre: [] };
}

/** The report of an engine of ours. It says which sentences in it are its own; one that says nothing gets nothing for granted. */
function read(text) {
  const { ours: marks } = JSON.parse(text), data = opened(JSON.parse(text));
  if (marks) { if (data.output_schema) all(data.output_schema); if (data.tool) all(data.tool); }
  return marks && !marks.wrote ? vouch(data) : data;
}
async function runBinary(deps, area, args, { cwd, input, raw = false, env, answer }) {
  const b = binaryFor(deps, area);
  if (!b) return { missing: true };
  const r = await deps.exec(b.bin, [...b.pre, ...args], { cwd, input, env: { ...env, WRKR_OURS: '1', ...(answer ? { WRKR_PROVE: '1' } : {}) }, answer, live: (l) => deps.log?.(ours`  ${l}`) });
  if (raw) return r;
  let data = null;
  try { data = read(r.stdout); } catch { /* reported below */ }
  if (!data || !Array.isArray(data.findings) || (r.code !== 0 && r.code !== 1)) {
    // (what it did comes first in its log, why it stopped comes last)
    const said = data?.error ?? (r.stderr || r.stdout).split('\n').map((l) => l.trim()).filter(Boolean).slice(-3).join(' ').slice(-800);
    return { error: ours`The ${own(area)} engine exited ${own(r.code)}${data ? '' : own(' without a JSON report')}: ${said}` };
  }
  return { data };
}

const SEV = ['critical', 'high', 'medium', 'low', 'info'];
function summarizeCode(area, data) {
  const by = {};
  for (const f of data.findings) by[f.severity ?? 'info'] = (by[f.severity ?? 'info'] ?? 0) + 1;
  const counts = together(SEV.filter((s) => by[s]).map((s) => ours`${own(by[s])} ${own(s)}`), ', ');
  const L = [ours`${area === 'review' ? own('Code review') : own('Security')}: ${data.findings.length ? ours`${own(data.findings.length)} findings (${counts})` : own('nothing found')}${data.target?.base ? ours` on changes since ${data.target.base}` : ''}.`];
  for (const f of [...data.findings].sort((a, b) => SEV.indexOf(a.severity) - SEV.indexOf(b.severity)).slice(0, 15)) {
    L.push(ours`- [${its(f, 'severity') ?? own('info')}] ${f.title ?? its(f, 'rule') ?? own('finding')}${f.file ? ours` (${f.file}${f.line ? ours`:${its(f, 'line')}` : ''})` : ''}  id: ${its(f, 'id')}${f.fix?.patch ? own('  (fix available)') : ''}`);
  }
  if (data.findings.length > 15) L.push(ours`... and ${own(data.findings.length - 15)} more (resource wrkr://report/${own(area)}).`);
  const less = data.details?.show === 'brief' && data.details.less_important;
  if (less) L.push(ours`${own(less)} less important thing${less === 1 ? '' : own('s')} not listed (nothing breaks): show "all" lists them.`);
  if (data.findings.length) L.push(ours('Use explain_finding or fix_finding with an id.'));
  const gaps = area === 'security' ? uncheckedLines(data.details?.unchecked) : [];
  if (gaps.length) L.push(ours('Dependencies not checked for known vulnerabilities:'), ...gaps.map((g) => ours`- ${g}`));
  const apart = area === 'review' ? uncheckedLines(data.details?.unchecked) : [];
  if (apart.length) L.push(ours('What the review did not look at, or not to the end:'), ...apart.map((g) => ours`- ${g}`));
  const unused = area === 'security' ? unusedLine(data.details?.unreachable) : '';
  if (unused) L.push(unused);
  if (area === 'security') {
    const access = accessLine(data.details);
    if (access) L.push(access);
    const asked = questionLines((data.details?.questions ?? []).filter((q) => q.ai)), less = (data.details?.hardening ?? []).filter((f) => f.ai), advice = adviceLines((data.details?.hardening ?? []).filter((f) => !f.ai)), dropped = droppedLine((data.details?.dismissed ?? []));
    if (asked.length) L.push(ours`${own(QUESTIONS)}:`, ...asked.map((q) => ours`- ${q}`));
    if (less.length) L.push(ours('Less important (little to get there, but worth a change):'), ...less.map((f) => ours`- ${f.title} (${f.file}:${its(f, 'line')}): ${f.message}`));
    if (advice.length) L.push(ours`${own(ADVICE)}:`, ...advice.map((a) => ours`- ${a}`));
    if (dropped) L.push(dropped);
  }
  return L.join('\n');
}

// The coding agents we can start (any other ACP agent: WRKR_AGENT_CMD).
export const AGENT_NAMES = ['claude', 'codex', 'gemini', 'copilot', 'opencode'];

/** Review and fix speak Anthropic's API: an OpenAI key alone runs only test & verify. */
export const aiForCode = (ai, env = process.env) => (ai?.source === 'key' && !env.ANTHROPIC_API_KEY?.trim()
  ? { source: 'none', label: ours('no AI: OPENAI_API_KEY is used by test & verify only; code review and fix need a coding agent (`wrkr ai`) or ANTHROPIC_API_KEY'), env: { WRKR_AI: 'none' } } : ai);

const notInstalled = (area) => ours`The ${area === 'review' ? own('code review') : own('security')} engine is missing from this install of the wrkr. Install it again: npm i -g thewrkr`;

// ---- findings across the latest reports ----

export function findFinding(root, id0) {
  // Ids as wrkr.report/v1 writes them (accessibility:<fingerprint>, agent-readiness:<check>) or as the tools do.
  let id = String(id0);
  if (id.startsWith('accessibility:')) id = id.slice('accessibility:'.length);
  if (id.startsWith('agent-readiness:')) id = `agent:${id.slice('agent-readiness:'.length)}`;
  const a11y = readLatest(root, 'accessibility');
  const f = a11y?.report?.findings?.find((x) => x.fingerprint === id || x.fingerprint.startsWith(id));
  if (f) return { area: 'accessibility', finding: f, report: a11y };
  const agent = readLatest(root, 'agent-readiness');
  const check = id.startsWith('agent:') && (agent?.result?.site?.find((c) => `agent:${c.id}` === id) ?? agent?.result?.operability?.find((c) => `agent:${c.id}` === id));
  if (check) return { area: 'agent-readiness', finding: check, report: agent };
  for (const area of ['review', 'security', 'verify']) {
    const r = readLatest(root, area);
    const list = r?.result?.findings ?? [];
    // exact, or the shortened id the CLI lists print, when only one finding starts with it
    const starts = list.filter((y) => y.id.startsWith(id) || prefixed(area, y.id).startsWith(id));
    const x = list.find((y) => y.id === id || prefixed(area, y.id) === id) ?? (starts.length === 1 ? starts[0] : null);
    if (x) return { area, finding: x, report: r };
  }
  return null;
}

// What a tool gives as evidence: the line itself, or (test & verify) what the two versions did.
const evidenceText = (e) => (typeof e === 'string' ? ours`Evidence: ${e}` : [e.call ? ours`Called: ${e.call}` : null, e.base != null ? ours`Before the change: ${typeof e.base === 'string' ? e.base : JSON.stringify(e.base)}` : null, e.head != null ? ours`With the change: ${typeof e.head === 'string' ? e.head : JSON.stringify(e.head)}` : null].filter(Boolean).join('\n') || null);

function explainText(hit) {
  const f = hit.finding;
  if (hit.area === 'accessibility') {
    const ex = f.explanation ?? {};
    return [
      ours`${f.kind === 'fail' ? own('Fails') : own('Needs review against')} WCAG ${f.sc.length ? its(f, 'sc') : own('(best practice)')} (level ${its(f, 'level')}): ${ex.title ?? its(f, 'rule')}`,
      ours`Where: ${f.locator}, on ${own(f.states?.length ?? f.occurrences.length)} page state(s): ${(f.states ?? []).slice(0, 5).join(', ')}`,
      ex.why ? ours`Why it matters: ${ex.why}` : null,
      ex.fix ? ours`How to fix: ${ex.fix}` : null,
      f.evidence?.excerpt ? ours`Markup: ${f.evidence.excerpt}` : null,
      ex.url ? ours`More: ${ex.url}` : null,
      ours`Rule ${its(f, 'rule')}; finding ${its(f, 'fingerprint')} (${its(f, 'delta') ?? own('new')}).`,
    ].filter(Boolean).join('\n');
  }
  if (hit.area === 'agent-readiness') {
    return [ours`Agent readiness check ${its(f, 'id')}: ${f.title}`, f.status ? ours`Status: ${f.status}${f.points ? ours` (${its(f.points, 'earned')}/${its(f.points, 'max')} points)` : ''}` : ours`Across states: ${its(f, 'mean')}% (short in ${its(f, 'failingIn')}/${its(f, 'states')})`, ...(f.evidence ?? []).slice(0, 8).map((e) => ours`- ${e}`), f.fix ? ours`How to fix: ${f.fix}` : null].filter(Boolean).join('\n');
  }
  return [ours`[${its(f, 'severity') ?? own('info')}] ${f.title ?? its(f, 'rule')}${f.file ? ours` in ${f.file}${f.line ? ours`:${its(f, 'line')}` : ''}` : ''}`, f.message, f.cwe ? ours`CWE: ${f.cwe}` : null, f.evidence ? evidenceText(f.evidence) : null, f.fix?.description && f.fix.description !== (f.title ?? f.rule) ? ours`How to fix: ${f.fix.description}` : null, f.fix?.patch ? ours('A patch is available: fix_finding with this id.') : null].filter(Boolean).join('\n');
}

// ---- the tools ----

export function makeTools(deps) {
  deps.caller ??= keeper({ writes: false });
  async function browserOk() {
    const b = await deps.browser();
    return b.ok ? null : problem(ours`No browser to check pages in (${b.reason}). Install one once: wrkr install-browser`);
  }

  // The same path as `wrkr fix <id|report.json>` (codeFixes): the patch is made with the user's own
  // AI and proven on a copy; apply=true is the user's yes and applies proven fixes only.
  const fixTool = {
    name: 'fix',
    title: ours('Fix code review and security findings (proven)'),
    description: 'Fix one finding (id) or every code review / security finding of a report file (report). The patch is written by your own AI (your coding agent over ACP first, e.g. agent "claude"; else your key or endpoint), then proven on a copy of the repository: a small test fails before and passes after, the build and typecheck stay green, and for security the finding no longer fires on a re-scan. Each finding comes back as "proven" (with its diff), "no proven fix" (with why; a patch that failed its proof is not offered) or "suggestion". Nothing is written unless apply=true.',
    schema: {
      id: z.string().min(4).optional().describe('finding id (from wrkr check, review_change or scan_security)'),
      report: z.string().optional().describe('a report file (wrkr.report/v1 JSON): fix all its review and security findings (or only id)'),
      path: z.string().optional().describe('repository folder (default: the current project)'),
      agent: z.enum(AGENT_NAMES).optional().describe(`write the patch with this coding agent on this computer (no key)`),
      apply: z.boolean().optional().describe('apply proven fixes to the working tree (default false: diff only)'),
      deliver: z.enum(['tree', 'pr', 'commit']).optional().describe('with apply: where the fixes go: tree (default: the working tree), pr (a new branch and a fix pull request on your git host), commit (one commit on the current branch, pushed: for a pull request\'s branch)'),
      pr_number: z.number().int().positive().optional().describe('with deliver pr: open the fix pull request into this pull request\'s branch'),
      deps: z.boolean().optional().describe('dependency upgrades instead: every vulnerable dependency (of report, or of a security scan) bumped to the nearest safe version, proven by a re-scan and the tests; one fix (and with deliver pr, one pull request) per ecosystem; no AI'),
    },
    async run({ id, report, path, agent, apply = false, deliver = 'tree', pr_number, deps: depUpgrades = false }) {
      const r = depUpgrades ? await dependencyUpgrades(deps, { report, path }) : await codeFixes(deps, { id, report, path, agent });
      if (r.none) return result(r.none, { fixes: [] });
      if (r.error) return r.area ? makeTools(deps).find((t) => t.name === 'fix_finding').run({ id, path, apply }) : problem(r.error);
      const code = await import('../fix/code.js');
      const L = [codeFixSummary(r), ''];
      const chosen = [];
      for (const fx of r.fixes) {
        L.push(code.fixText(fx));
        if (apply && fx.diff) {
          if (deliver === 'pr') {
            if (!depUpgrades) { chosen.push(fx); L.push(ours('Goes into the fix pull request.')); } else {
              const s = await shipFixes(deps, r.dir, [fx], { mode: 'pr', prNumber: pr_number, title: ours`fix(deps): ${fx.title}` });
              fx.delivered = s;
              L.push(s.error ? ours`Not opened: ${s.error}` : ours`Opened ${s.pr.url ?? `#${s.pr.number}`} (${s.branch} → ${s.base})`);
            }
          } else {
            const a = code.applyFix(r.dir, fx);
            fx.applied = a.ok;
            if (a.ok) chosen.push(fx);
            L.push(a.ok ? ours`Applied to ${r.dir}: ${a.files.join(', ')}` : ours`Not applied: ${a.why}`);
          }
        } else if (fx.diff) L.push(ours('Not applied (apply=true applies it).'));
        L.push('');
      }
      if (chosen.length && deliver !== 'tree') {
        const s = await shipFixes(deps, r.dir, chosen, { mode: deliver, prNumber: pr_number });
        for (const fx of chosen) fx.delivered = s;
        L.push(s.error ? ours`Not delivered: ${s.error}` : deliver === 'pr' ? ours`Opened ${s.pr.url ?? `#${s.pr.number}`} (${s.branch} → ${s.base}) with ${own(chosen.length)} fix(es).` : ours`Committed ${s.commit.slice(0, 12)} on ${s.branch}${s.pushed ? own(' and pushed') : ''}.`);
      }
      const data = { ai: r.ai, cost: r.cost, fixes: r.fixes.map(({ changed, ...f }) => f) };
      return result(L.join('\n').trimEnd(), data);
    },
  };

  return [
    {
      name: 'check_accessibility',
      title: ours('Check accessibility (WCAG 2.2)'),
      description: 'Check a running web page or app, or a folder with a built site, for WCAG 2.2 accessibility failures. Every finding has evidence (element, markup, screenshot) and an id for explain_finding / fix_finding. Give url (e.g. http://localhost:3000) or app (a folder with index.html); with neither, .wrkr.yml is used.',
      schema: {
        url: z.string().optional().describe('page or app URL to check'),
        app: z.string().optional().describe('folder of a built static site (or its project folder: dist/, build/, out/ are looked in)'),
        pages: z.number().int().min(1).max(200).optional().describe('check up to N pages, following same-origin links (default 1, or pages in .wrkr.yml)'),
        base_url: z.string().optional().describe('the version before the change, running: only what the change brings is listed'),
        routes: z.array(z.string()).optional().describe('check exactly these paths of the app (e.g. the screens a change touches: /cart, /items/1), not a crawl'),
      },
      async run({ url, app, pages, routes, base_url: baseUrl }) {
        const cfg = readConfig(deps.root);
        url ??= app ? undefined : cfg.url;
        app ??= url ? undefined : cfg.app;
        if (!url && !app) return problem(ours('Give url (a running page or app) or app (a folder with a built site), or set url in .wrkr.yml (wrkr init).'));
        if (url && !/^https?:\/\//i.test(url)) return problem(ours`Not a web address: ${url}`);
        pages ??= cfg.pages ? Number(cfg.pages) : 1;
        const bad = await browserOk();
        if (bad) return bad;
        let served = null;
        if (app) {
          const dir = resolve(deps.root, app);
          if (!existsSync(dir) || !statSync(dir).isDirectory()) return problem(ours`No such folder: ${dir}`);
          served = await deps.serveDir(dir);
          url = served.url;
        }
        try {
          const outDir = join(deps.root, '.wrkr', 'accessibility');
          const urls = routes?.length ? routes.map((r) => new URL(r, url).href) : [url];
          if (routes?.length) pages = urls.length;
          const { report } = await deps.scan({ url, urls, pages, outDir, formats: ['html', 'json', 'sarif'], storeDir: join(deps.root, '.wrkr', 'memory'), target: app ?? url, log: deps.log });
          let before = 0;
          if (baseUrl) {
            // the same thing (its name, or its place on the page) with the same problem in the version before
            const marks = (f) => [f.fingerprint, ...(f.occurrences ?? []).map((o) => JSON.stringify([f.rule, o.page, f.tag, o.path]))];
            const was = await deps.scan({ url: baseUrl, urls: urls.map((u) => new URL(new URL(u).pathname + new URL(u).search, baseUrl).href), pages, outDir: join(outDir, 'before'), formats: ['json'], storeDir: join(deps.root, '.wrkr', 'memory', 'before'), target: baseUrl, log: () => {} });
            const known = new Set(was.report.findings.flatMap(marks)), all = report.findings;
            report.findings = all.filter((f) => !marks(f).some((m) => known.has(m)));
            before = all.length - report.findings.length;
            if (before) report.there_before = before;
          }
          saveLatest(deps.root, 'accessibility', { target: app ?? url, reportDir: outDir, report });
          await deps.record?.('accessibility', { report });
          const s = report.summary;
          const ok = report.pages.filter((p) => p.status === 'ok').length;
          if (before) deps.log?.(ours`  ${own(before)} there before this change, not listed (all of them: ${join(outDir, 'report.html')})`);
          const L = [ours`Accessibility of ${app ?? url}: ${its(s, 'fail')} failures, ${its(s, 'review')} to review, on ${own(ok)}/${own(report.pages.length)} pages checked.`];
          if (s.delta?.previousRuns) L.push(ours`Since the last check: ${its(s.delta, 'new')} new, ${its(s.delta, 'regressed')} regressed, ${its(s.delta, 'fixed')} fixed.`);
          for (const p of report.pages.filter((x) => x.status !== 'ok')) L.push(ours`Not checked: ${p.key}: ${p.error ?? p.status}`);
          for (const f of report.findings.slice(0, 15)) L.push(ours`- [${its(f, 'kind')}, ${its(f, 'level')}] ${f.explanation?.title ?? its(f, 'rule')} (WCAG ${f.sc.length ? its(f, 'sc') : own('best practice')}): ${f.locator}  id: ${its(f, 'fingerprint', (v) => v.slice(0, 12))}`);
          if (report.findings.length > 15) L.push(ours`... and ${own(report.findings.length - 15)} more (resource wrkr://report/accessibility).`);
          if (ok === 0) L.push(ours('No page could be checked, so this run proves nothing.'));
          L.push(ours`Full report: ${join(outDir, 'report.html')}`);
          return result(L.join('\n'), { summary: s, pages: report.pages.map((p) => ({ key: p.key, status: p.status, fail: p.fail, review: p.review, ...(p.error && { error: p.error }) })), findings: report.findings.slice(0, 50).map((f) => ({ id: f.fingerprint, rule: f.rule, kind: f.kind, level: f.level, sc: f.sc, locator: f.locator, states: f.states, delta: f.delta })) });
        } finally {
          served?.close();
        }
      },
    },
    {
      name: 'check_agent_readiness',
      title: ours('Check agent readiness'),
      description: 'Can AI agents find, read and operate this site? Scores 0-100 (A+..F): llms.txt, robots rules for AI agents, sitemap, markdown, APIs and MCP, and whether each page\'s controls are named and operable. Returns the fixes worth the most points first.',
      schema: {
        url: z.string().optional().describe('site or page URL (default: url in .wrkr.yml)'),
        pages: z.array(z.string()).optional().describe('more pages of the same site to look at'),
      },
      async run({ url, pages = [] }) {
        url ??= readConfig(deps.root).url;
        if (!url) return problem(ours('Give url, or set url in .wrkr.yml (wrkr init).'));
        for (const u of [url, ...pages]) if (!/^https?:\/\//i.test(u)) return problem(ours`Not a web address: ${u}`);
        const bad = await browserOk();
        if (bad) return bad;
        const r = await deps.agentReadiness({ urls: [url, ...pages], log: deps.log });
        saveLatest(deps.root, 'agent-readiness', { target: url, result: r });
        await deps.record?.('agent_readiness', { result: r });
        const L = [ours`Agent readiness of ${r.app}: ${its(r, 'score')}/100, grade ${its(r, 'grade')}${r.uncapped !== r.score ? ours` (capped from ${r.uncapped})` : ''}.`];
        for (const c of r.caps ?? []) L.push(ours`Capped at ${its(c, 'max')}: ${c.why}`);
        for (const c of r.site.filter((x) => x.status === 'fail' || x.status === 'partial')) L.push(ours`- ${its(c, 'status')}: ${c.title}  id: agent:${its(c, 'id')}`);
        if (r.next?.length) { L.push(ours('Fixes worth the most:')); for (const n of r.next.slice(0, 5)) L.push(ours`- +${its(n, 'gain')} points: ${n.fix}  (id: agent:${its(n, 'check')})`); }
        return result(L.join('\n'), { score: r.score, grade: r.grade, caps: r.caps, parts: r.parts, site: r.site.map((c) => ({ id: ours`agent:${its(c, 'id')}`, status: c.status, title: c.title, points: c.points })), operability: r.operability, next: r.next });
      },
    },
    {
      name: 'review_change',
      title: ours('Review code changes'),
      description: 'Review the changes in a git working tree (against a base branch) or a pull request for bugs, risky changes and broken conventions. Runs on this computer, with your own coding agent (over ACP) or key. With no AI set up, returns the packed context and instructions so you (the calling agent) write the review with your own model.',
      schema: {
        path: z.string().optional().describe('repository folder (default: the current project)'),
        base: z.string().optional().describe('base ref to compare with (default: the tool\'s own, usually the default branch)'),
        pr: z.string().optional().describe('pull request number or URL instead of local changes'),
        whole: z.boolean().optional().describe('review files as they are now, not a change (every file, or those in files)'),
        files: z.array(z.string()).optional().describe('only these files or folders'),
        show: z.enum(['brief', 'all']).optional().describe('brief (default): what gives somebody a wrong result, and how many less important things there are; all: those too, among the findings'),
        agent: z.enum(AGENT_NAMES).optional().describe(`run the AI on this coding agent on this computer over ACP (no key; its own plan pays)`),
      },
      async run({ path, base, pr, agent, whole, files, show }) {
        return codeTool(deps, 'review', { path, base, pr, agent, whole, files, show });
      },
    },
    {
      name: 'clear_texts',
      title: ours('Say which texts of the code may be shown'),
      description: 'When an answer of another tool says that texts in it are hidden, or review_change or check_change asks: your answers to the questions, one for each, in the fields its instructions name. With no answers you get the questions about the last answer. You judge by the place of a text alone; what you do not clear stays hidden, and what you clear counts for you alone.',
      schema: { answers: z.array(z.object({ id: z.string(), guesses: z.string().optional(), words: z.string().optional(), clear: z.string().optional(), stay: z.array(z.object({ n: z.number(), says: z.enum(['real', 'example', 'unsure']), is: z.string() })).optional() })).optional() },
      async run({ answers = [] }) {
        const caller = deps.caller, held = deps.heldBack;
        const open = async () => (held ? await caller.pending(held.value, { door: true, said: held.args }) : []);
        const ask = (questions) => { held.ids = new Set(questions.map((q) => q.id)); return result(ours`Follow "instructions" for each of the ${own(questions.length)} "questions" and answer all of them with one call of clear_texts. Then you get the answer that was held back.`, { step: ours('texts'), instructions: QUESTION, questions }); };
        if (!answers.length) { const questions = await open(); return questions.length ? ask(questions) : result(ours('No text of the last answer is hidden for want of a word about it.')); }
        const unknown = [];
        for (const { id, ...a } of answers) try { if (!caller.answer(id, a)) unknown.push(id); } catch (e) { return problem(ours`${id}: ${e.message}`); }
        if (unknown.length === answers.length) return problem(ours`There is no question ${unknown.join(', ')}. Call review_change first, or clear_texts with no answers.`);
        const said = ours`${own(answers.length - unknown.length)} answered${unknown.length ? ours`; there is no question ${unknown.join(', ')}` : ''}.`;
        if (!held?.ids || !answers.some((a) => held.ids.has(a.id))) return result(ours`${said} Now make the call again that asked.`);
        // (names learned with the first ones can bring new ones: a second time at most)
        const more = await open();
        return more.length && !held.again ? (held.again = true, ask(more)) : held.r;
      },
    },
    {
      name: 'scan_security',
      title: ours('Scan for security problems'),
      description: 'Find security problems (injection, secrets, unsafe APIs, vulnerable patterns) in a repository folder or in a diff. Runs on this computer; package names and versions are looked up (osv.dev, deps.dev). The scan needs no AI. With your own AI set up it also drops false findings and reads who may call each request handler: what looks wrong is tried on a copy of the project that the wrkr starts itself (two people sign in, one asks for the other\'s things). Shown there it is a finding; what could not be tried is listed as questions.',
      schema: {
        path: z.string().optional().describe('repository folder (default: the current project)'),
        diff: z.string().optional().describe('a unified diff to scan instead of the whole folder'),
        base: z.string().optional().describe('report only what changed since this git ref (committed and uncommitted)'),
        pr: z.string().optional().describe('pull request number or URL'),
        files: z.array(z.string()).optional().describe('only these files or folders'),
        start: z.string().optional().describe('the command that runs the app, e.g. "npm run dev" (default: what the project says itself)'),
      },
      async run({ path, diff, base, pr, files, start }) {
        return codeTool(deps, 'security', { path, diff, base, pr, files, start: start ?? (deps.env.WRKR_VERIFY_START || null) });
      },
    },
    {
      name: 'verify_change',
      title: ours('Test & verify a change'),
      description: 'Verify that a change does what it should and breaks nothing, on this computer: the wrkr runs your app before (base) and after the change (start: the command that runs it, e.g. "npm run dev"; or url: the change already running), drives the screens the change touches like a person would (signed in when WRKR_VERIFY_USER/WRKR_VERIFY_PASSWORD and WRKR_VERIFY_LOGIN_PATH are set), and reports every flow that broke with a test that reproduces it. The AI part (which flows, broken or intended) runs on your coding agent, key or endpoint.',
      schema: {
        start: z.string().optional().describe('the command that runs the app, e.g. "npm run dev" (it gets a free PORT); the wrkr runs it for head and for the base'),
        url: z.string().optional().describe('the change already running, e.g. http://localhost:3000 (then base_url, or no comparison)'),
        base_url: z.string().optional().describe('the base already running, to compare with'),
        base: z.string().optional().describe('the branch or commit to compare with (default: the default branch)'),
        goal: z.string().optional().describe('what the change should do, in plain words'),
        path: z.string().optional().describe('repository folder (default: the current project)'),
        agent: z.enum(AGENT_NAMES).optional().describe(`run the AI on this coding agent on this computer over ACP`),
        ai: z.string().optional().describe('who runs the AI: auto, agent[:name], key, endpoint[:url], none'),
      },
      async run({ path, url, base_url: baseUrl, start, base, goal, agent, ai: aiFlag}) {
        const dir = resolve(deps.root, path ?? '.');
        start ??= deps.env.WRKR_VERIFY_START || undefined;
        if (!gitRoot(dir)) return problem(ours`${dir} is not in a git repository: verify compares your change with its base.`);
        // A world (cli/verify/world.js) when Docker answers and the repository has a service to run; else the screen diff.
        const worldCheck = deps.worldAvailability ?? (async (d) => (await import('./verify/world.js')).worldAvailability(d, { env: deps.env }));
        const world = deps.env?.WRKR_VERIFY_WORLD === 'off' || deps.worldAvailability === null ? { ok: false } : await worldCheck(dir);
        // With no app, no URL and no world, verify checks the code itself (CLI, library, the changed functions called on base and head).
        for (const u of [url, baseUrl].filter(Boolean)) if (!/^https?:\/\//i.test(u)) return problem(ours`Not a web address: ${u}`);
        if (!world.ok && (start || url)) { const bad = await browserOk(); if (bad) return bad; }
        let ai = { source: 'none', label: ours('no AI') };
        if (deps.resolveAi) { try { ai = await deps.resolveAi({ flag: agent ? ours`agent:${agent}` : aiFlag ?? null }); } catch (e) { return { ...problem(e.message), exitCode: e.exitCode ?? 2 }; } }
        const { providerFor } = await import('./verify/ai.js');
        const provider = deps.verifyProvider ? await deps.verifyProvider(ai) : await providerFor(ai, { root: dir });
        const env = deps.env;
        const login = env.WRKR_VERIFY_USER && env.WRKR_VERIFY_PASSWORD ? { path: env.WRKR_VERIFY_LOGIN_PATH || '/login', user: env.WRKR_VERIFY_USER, password: env.WRKR_VERIFY_PASSWORD } : null;
        let r;
        try {
          // Verify suspects, runs and proves: the same reading as a review, whose tests run here on both versions.
          const read = aiForCode(ai, env).source === 'none' ? null : async (prove) => {
            const x = await codeTool(deps, 'review', { path, base, agent, ai: aiFlag, prove });
            if (x.isError) throw new Error(x.content[0].text);
            return JSON.parse(x.content[1].text);
          };
          r = await deps.verify({ root: dir, base, read, versions: start || url ? null : await deps.versions?.(), later: deps.later, early: !!deps.early, url, baseUrl, start, goal, login, provider, aiLabel: ai.label, log: deps.log, ...(world.ok ? { worldAvailability: world } : { world: false }) });
        } catch (e) {
          return { ...problem(ours`Test & verify could not run: ${e.message}`), exitCode: 2 };
        } finally { try { provider?.close?.(); } catch { /* gone */ } }
        if (r.skipped) return result(ours`Nothing to verify: ${r.skipped}.`, r);
        if (!provider && ai.source !== 'none') r.notes.push(ours`The AI source ${ai.source} is not used by test & verify on this computer; it ran without AI (set up a coding agent or a key, see \`wrkr ai\`).`);
        saveLatest(deps.root, 'verify', { target: dir, result: r });
        await deps.record?.('verify', r, ai);
        const problems = (r.read_only ? ours`checked READ ONLY (${r.read_only}); ` : '') + (r.findings.length ? ours`${own(r.findings.length)} problem${r.findings.length === 1 ? '' : own('s')}` : r.exercised?.state === 'not run' ? ours('not verified, your change was never run') : r.exercised?.state === 'unseen' ? ours('nothing broke on the screens, but your change was not seen running in the browser') : ours('nothing broke'));
        const L = r.mode === 'world'
          ? [ours`Test & verify in a world: ${own(r.flows.length)} request${r.flows.length === 1 ? '' : own('s')} to ${r.world.entry}, base (${r.target.base}) and the change: ${problems}.`, ...(await import('./verify/world.js')).worldLines(r.world)]
          : r.mode === 'code' ? [ours`Test & verify on the code (no app run): ${own(r.changed.length)} changed file${r.changed.length === 1 ? '' : own('s')}, base (${r.target.base}) and the change: ${problems}.`]
          : [ours`Test & verify: ${own(r.flows.length)} flow${r.flows.length === 1 ? '' : own('s')} on ${r.screens.join(' ')}${r.compared ? ours`, base (${r.target.base}) and the change` : own(' (the change only)')}: ${problems}.`];
        for (const f of r.findings) L.push(ours`- ${its(f, 'severity')}: ${f.title}${f.file ? ours` (${f.file}${f.line ? ours`:${its(f, 'line')}` : ''})` : ''}\n  ${f.message}\n  id: verify:${its(f, 'id')}`);
        for (const n of r.notes) L.push(ours`Note: ${own(n)}`);
        L.push(ours`AI: ${provider ? ai.label : own('none (the engine\'s flows only; differences need a person to judge)')}.`);
        return result(L.join('\n'), r);
      },
    },
    {
      name: 'explain_finding',
      title: ours('Explain a finding'),
      description: 'Explain a finding from the latest reports: what is wrong, where, why it matters and how to fix it. Ids come from the other tools (accessibility ids may be shortened to 12 characters).',
      schema: { id: z.string().min(4).describe('finding id') },
      async run({ id }) {
        const hit = findFinding(deps.root, id);
        if (hit) return result(explainText(hit));
        return problem(ours`No finding ${id} in the latest reports (${AREAS.filter((a) => readLatest(deps.root, a)).join(', ') || own('none yet')}). Run a check first.`);
      },
    },
    {
      name: 'fix_finding',
      title: ours('Fix a finding'),
      description: 'Get a fix for a finding. Accessibility: the wrkr builds the repository, applies its fixes, re-checks, and keeps only fixes proven by measurement (path is the repository; slow). Review/security: the same as the tool fix. A patch is offered only when it is proven; apply=true also applies it to the working tree.',
      schema: {
        id: z.string().min(4).describe('finding id'),
        path: z.string().optional().describe('repository folder (default: the current project)'),
        apply: z.boolean().optional().describe('apply the patch to the working tree (default false: return it only)'),
        use_model: z.boolean().optional().describe('accessibility: also let the fix agent write fixes with your own model key (ANTHROPIC_API_KEY; costs model calls). Default false: rule-based fixes only'),
      },
      async run({ id, path, apply = false, use_model = false}) {
        const dir = resolve(deps.root, path ?? '.');
        const hit = findFinding(deps.root, id);
        if (!hit) return problem(ours`No finding ${id} in the latest reports. Run a check first.`);
        if (hit.area === 'agent-readiness') return result(ours`${explainText(hit)}\n\nThis is a change to the site itself (a file or a header); \`wrkr agent <url> --generate-files drafts/\` writes drafts of llms.txt, the robots section and the MCP card.`);
        if (hit.area === 'review' || hit.area === 'security' || hit.area === 'verify') return fixTool.run({ id, path, apply });
        // Accessibility: generate, apply to a copy, rebuild, re-check; only proven fixes are kept.
        if (!existsSync(dir)) return problem(ours`No such folder: ${dir}`);
        if (!existsSync(join(dir, 'package.json')) && !existsSync(join(dir, 'index.html'))) return problem(ours`${dir} does not look like the site's repository (no package.json or index.html). Pass path.`);
        const bad = await browserOk();
        if (bad) return bad;
        const out = join(deps.root, '.wrkr', 'fix');
        const pagesOf = [...new Set(hit.finding.occurrences.map((o) => o.page ?? o.key ?? '/').map((p) => String(p).split(' @')[0]))];
        let r;
        try { r = await deps.runFix({ repo: dir, out, paths: pagesOf.length ? pagesOf : ['/'], pages: Math.max(1, pagesOf.length), viewport: { width: 1280, height: 800 }, apply: false, maxIsolation: 15, keepWork: false, log: deps.log, agent: use_model ? {} : null }); } catch (e) {
          return problem(ours`${explainText(hit)}\n\nNo proven fix: ${e.message}. An accessibility fix is proven on a copy of the built site (a folder with index.html, or what npm run build writes); a site only your server renders cannot be served that way.`);
        }
        const rec = r.fixes.find((x) => x.fingerprint === hit.finding.fingerprint);
        const patchFile = join(out, 'fixes.patch');
        const patchText = existsSync(patchFile) ? readFileSync(patchFile, 'utf8') : '';
        if (!rec) return result(ours`${explainText(hit)}\n\nThe fix run did not see this finding on the rebuilt copy (it checked ${r.pages.join(', ')}). Report: ${join(out, 'FIXES.md')}`);
        if (rec.status !== 'proven') return result(ours`${explainText(hit)}\n\nNo proven fix: ${rec.status}${rec.why ? ours` (${rec.why})` : ''}.${rec.advice ? ours` ${rec.advice}` : ''}${rec.change ? ours` To read before use: ${rec.change}` : ''}\nReport: ${join(out, 'FIXES.md')}`);
        if (apply) return applyPatch(deps, dir, patchText, id);
        return result(ours`Fixed and proven: the finding is gone on the rebuilt copy and nothing regressed.\nPatch (all proven fixes of this run; not applied): ${patchFile}\nApply from the repository's top level: git apply "${patchFile}" (or fix_finding with apply=true).`, { fix: rec, patch: patchFile });
      },
    },
    {
      name: 'background_runs',
      title: ours('Long checks: start, follow, stop'),
      description: 'Checks of a whole app take long (every screen and state of an app can take an hour the first time). Start one in the background here, then follow it: what it is doing, how far, what it found so far. The same runs the person sees in `wrkr ui` and `wrkr status`. Stopped, a run keeps what it learned and resume goes on from there.',
      schema: {
        action: z.enum(['list', 'status', 'start', 'stop', 'resume']).optional().describe('list (default): recent runs; status: one run; start: a new run; stop / resume: that run'),
        id: z.string().optional().describe('the run (status, stop, resume; default: the latest)'),
        checks: z.array(z.enum(['review', 'security', 'accessibility', 'agent_readiness', 'verify', 'accessibility_deep'])).optional().describe('start: which checks (accessibility_deep: every screen and state of the app, the long one)'),
        scope: z.enum(['change', 'whole', 'selected']).optional().describe('start: what the checks look at (default: decided from the git state)'),
        only: z.string().optional().describe('start, scope selected: files, folders or /routes, comma-separated'),
        url: z.string().optional().describe('start: where the app runs (accessibility, agent readiness, verify)'),
      },
      async run({ action = 'list', id, checks, scope, only, url }) {
        const j = await import('./jobs.js');
        const root = deps.root;
        if (action === 'start') {
          const { argsFor } = await import('./ui.js');
          let runs;
          try { runs = argsFor({ checks, scope, only, url }); } catch (e) { return problem(e.message); }
          const started = runs.map(({ args, label }) => j.startJob(root, args, { label }));
          return result(ours`Started ${together(started.map((x) => ours`${x.label} (run ${its(x, 'id')})`), '; ')}. Follow it: background_runs action status.`, { started: started.map((x) => ({ id: x.id, label: x.label })) });
        }
        const all = j.listJobs(root);
        const pick = id ? all.find((x) => x.id === id || x.id.endsWith(id)) : all[0];
        if (action === 'list') return result(all.length ? all.slice(0, 10).map((x) => ours`${its(x, 'id')}: ${x.label}: ${its(x, 'state')}`).join('\n') : ours('No background runs here.'), { runs: all.slice(0, 10).map(({ events, ...x }) => x) });
        if (!pick) return problem(id ? ours`no run ${id} here` : ours('no background run here'));
        try {
          if (action === 'stop') j.stopJob(root, pick.id);
          if (action === 'resume') { const r = j.resumeJob(root, pick.id); return result(ours`Resumed as run ${its(r, 'id')}: it goes on from what the last run saved.`, { id: r.id }); }
        } catch (e) { return problem(e.message); }
        const now = j.readJob(root, pick.id);
        const { events, ...x } = now;
        return result(j.describeJob(now), x);
      },
    },
    {
      name: 'check_change',
      title: ours('Check a change (review + security)'),
      description: 'The one call for an agent loop: review and security on the current changes (working tree vs base, or a pull request). Returns {findings:[{id, check, file, line, severity, how_checked, fix}]}; fix them and call again until it is clean. With no AI set up, the review part comes back as a hand-off pack (handoff) for you to reason over with your own model.',
      schema: {
        path: z.string().optional().describe('repository folder (default: the current project)'),
        base: z.string().optional().describe('base ref to compare with (default: the default branch)'),
        pr: z.string().optional().describe('pull request number or URL instead of local changes'),
        agent: z.enum(AGENT_NAMES).optional().describe(`run the review's AI on this coding agent on this computer (no key)`),
      },
      async run({ path, base, pr, agent }) {
        const rv = await codeTool(deps, 'review', { path, base, pr, agent });
        // (The change, for security too: with no base it would scan the whole folder.)
        const sc = await codeTool(deps, 'security', { path, base: base ?? (pr ? undefined : (await import('./verify/git.js')).baseRef(resolve(deps.root, path ?? '.')) ?? undefined), pr });
        const parse = (r) => { try { return r.content[1] ? JSON.parse(r.content[1].text) : null; } catch { return null; } };
        const out = { findings: [], checks: {} };
        for (const [check, r] of [['review', rv], ['security', sc]]) {
          const data = parse(r);
          if (r.isError) { out.checks[check] = { status: ours('could not run'), why: r.content[0].text }; continue; }
          if (data?.handoff) { out.checks[check] = { status: ours('handed to you') }; out.handoff = data; continue; }
          const fs = (data?.findings ?? []).map((f) => ({ id: f.id, check, file: f.file ?? null, line: f.line ?? null, severity: f.severity ?? 'info', title: f.title ?? f.rule ?? 'finding', how_checked: f.how_checked ?? f.confidence ?? (f.verified ? 'verified' : 'suspected'), fix: f.fix?.patch ?? f.fix?.description ?? null }));
          out.findings.push(...fs);
          const gaps = uncheckedLines(data?.details?.unchecked);
          out.checks[check] = { ...vouch({ status: fs.length ? 'problems' : 'clean', count: fs.length }), ...(gaps.length ? { not_checked: gaps } : {}) };
        }
        const order = ['critical', 'high', 'medium', 'low', 'info'];
        out.findings.sort((a, b) => order.indexOf(a.severity) - order.indexOf(b.severity));
        out.clean = !out.findings.length && !out.handoff && Object.values(out.checks).every((c) => c.status === 'clean');
        const L = [out.clean ? ours('Clean: review and security found nothing in this change.') : ours`${own(out.findings.length)} problem(s) in this change.`];
        for (const [c, s] of Object.entries(out.checks)) L.push(ours`${own(c)}: ${its(s, 'status')}${s.why ? ours` (${s.why.split('\n')[0]})` : ''}`);
        for (const f of out.findings.slice(0, 20)) L.push(ours`- [${its(f, 'severity')}] ${its(f, 'check')}: ${f.title}${f.file ? ours` (${f.file}${f.line ? ours`:${its(f, 'line')}` : ''})` : ''}  id: ${its(f, 'id')}`);
        for (const g of out.checks.security?.not_checked ?? []) L.push(ours`Dependencies not checked for known vulnerabilities: ${g}`);
        if (out.handoff) L.push(out.handoff.step === 'texts' ? ours('The review is handed to you. Before you get the code, say which texts in it may be shown to you: answer the "questions" in "handoff" by its "instructions" with one call of clear_texts, then call check_change again.') : ours('The review is handed to you: see "handoff" (instructions, prompt, output_schema).'));
        return result(L.join('\n'), out);
      },
    },
    {
      name: 'list_findings',
      title: ours('List findings'),
      description: 'The findings of the latest run of each check in this project (review, security, accessibility, agent readiness), with their state (open or dismissed).',
      schema: {
        check: z.enum(['review', 'security', 'accessibility', 'agent-readiness', 'verify']).optional(),
        state: z.enum(['open', 'dismissed', 'all']).optional().describe('default open'),
      },
      async run({ check, state = 'open' }) {
        const { latestFindings } = await import('./runs.js');
        const all = latestFindings(deps.root).filter((f) => (!check || f.check === check) && (state === 'all' || f.state === state));
        if (!all.length) return result(ours`No ${state === 'all' ? '' : ours`${own(state)} `}findings${check ? ours` for ${own(check)}` : ''} in the latest runs.`, { findings: [] });
        return result([ours`${own(all.length)} finding(s):`, ...all.slice(0, 30).map((f) => ours`- [${its(f, 'severity')}] ${its(f, 'check')}: ${f.title}${f.file ? ours` (${f.file}${f.line ? ours`:${its(f, 'line')}` : ''})` : ''}  id: ${its(f, 'id')}${f.state === 'dismissed' ? own(' (dismissed)') : ''}`)].join('\n'), { findings: all });
      },
    },
    {
      name: 'dismiss_finding',
      title: ours('Dismiss a finding'),
      description: 'Mark a finding as not a problem, with the reason. Remembered for this repository, so it is not raised again.',
      schema: { id: z.string().min(4).describe('finding id'), reason: z.string().min(3).describe('why it is not a problem') },
      async run({ id, reason }) {
        const { dismiss } = await import('./runs.js');
        const { learning } = dismiss(deps.root, id, reason);
        const learned = learning ? ours` Learned: findings like "${learning.pattern.title || learning.pattern.rule}" in ${learning.pattern.path} are skipped from now on (.wrkr/learnings.json; commit it to share with your team and CI).` : '';
        return result(ours`Dismissed ${id} in this repository: ${reason}.${learned}`, learning ? { learning } : undefined);
      },
    },
    fixTool,
  ];
}

// ---- wrkr fix for code review and security findings (fix/code.js) ----
// One path for `wrkr fix <id|report.json>` and the MCP tool `fix`: a patch from the user's own AI
// (coding agent over ACP first, then key or endpoint), proven on a copy, labelled proven /
// no proven fix / suggestion. Nothing is applied here (applyCodeFix does, after a yes).
export async function codeFixes(deps, { id, report, path, agent, ai: aiFlag } = {}) {
  const dir = resolve(deps.root, path ?? '.');
  const code = await import('../fix/code.js');
  let items;
  if (report) {
    const p = resolve(deps.root, report);
    if (!existsSync(p)) return { error: ours`No such report: ${p}` };
    let j;
    try { j = JSON.parse(readFileSync(p, 'utf8')); } catch (e) { return { error: ours`${p} is not a JSON report: ${e.message}` }; }
    items = code.findingsOf(j).filter((x) => code.isCodeArea(x.area));
    if (id) items = items.filter((x) => x.finding.id === id || String(x.finding.id).startsWith(id));
    if (!items.length) return { error: ours`${p} has no code review or security finding${id ? ours` with id ${id}` : ''} to fix.` };
  } else {
    if (!id) return { error: ours('Give a finding id or a report (report.json).') };
    const hit = findFinding(deps.root, id);
    if (!hit) return { error: ours`No finding ${id} in the latest reports. Run a check first, or pass the report file.` };
    if (!code.isCodeArea(hit.area)) return { error: ours`${id} is an ${its(hit, 'area')} finding; fix_finding fixes those.`, area: hit.area };
    items = [{ area: hit.area, finding: hit.finding }];
  }
  items = code.groupDependencies(items);
  let ai = { source: 'none', label: ours('no AI') };
  if (deps.resolveAi) {
    try { ai = aiForCode(await deps.resolveAi({ flag: agent ? ours`agent:${agent}` : aiFlag ?? null }), deps.env); } catch (e) { return { error: e.message }; }
  }
  let model = null;
  try { model = deps.fixModel ? await deps.fixModel(ai, { cwd: dir }) : await code.modelFor(ai, { cwd: dir, log: deps.log }); } catch (e) { return { error: e.message }; }
  const scan = code.securityScanner(deps.securityScan ?? ((d) => runBinary(deps, 'security', ['--json', '--path', d], { cwd: d })));
  const fixes = [];
  try {
    for (const it of items) {
      deps.log?.(ours`Fixing ${it.finding.id}: ${it.finding.title ?? it.finding.rule ?? ''}`);
      try { fixes.push(await code.fixOne({ root: dir, area: it.area, finding: it.finding, model, scan, log: deps.log ?? (() => {}) })); } catch (e) {
        fixes.push({ id: it.finding.id, area: it.area, title: it.finding.title ?? it.finding.rule ?? 'finding', file: it.finding.file ?? null, line: it.finding.line ?? null, label: code.LABEL.suggestion, why: ours`the fix could not be made: ${e.message}`, explanation: it.finding.fix?.description ?? '', diff: '', steps: [] });
      }
    }
  } finally { model?.close?.(); }
  return { dir, ai: model?.label ?? ai.label ?? ai.source, cost: model?.cost?.() ?? 0, fixes };
}

export async function applyCodeFix(dir, fx) { return (await import('../fix/code.js')).applyFix(dir, fx); }

/** Dependency-upgrade fixes (one per ecosystem) from a security report, or from a scan of path. */
export async function dependencyUpgrades(deps, { report, path } = {}) {
  const dir = resolve(deps.root, path ?? '.');
  const code = await import('../fix/code.js');
  const { dependencyFixes } = await import('../fix/pr.js');
  const run = deps.securityScan ?? ((d) => runBinary(deps, 'security', ['--json', '--path', d], { cwd: d }));
  let rep;
  if (report) {
    const p = resolve(deps.root, report);
    try { rep = JSON.parse(readFileSync(p, 'utf8')); } catch (e) { return { error: ours`${p}: ${e.message}` }; }
  } else {
    const r = await run(dir);
    if (r.missing) return { error: notInstalled('security') };
    if (r.error) return { error: r.error };
    rep = { check: 'security', ...r.data };
  }
  const fixes = await dependencyFixes({ root: dir, report: rep, scan: code.securityScanner(run), log: deps.log ?? (() => {}) });
  if (!fixes.length) return { dir, ai: ours('the advisories (no AI)'), cost: 0, fixes, none: ours('No vulnerable dependency in the report.') };
  return { dir, ai: ours('the advisories (no AI)'), cost: 0, fixes };
}

/**
 * Deliver fixes as git changes: mode 'pr' opens one fix pull request (into the current branch, or
 * into pull request `prNumber`'s branch); mode 'commit' commits the already applied fixes on the
 * current branch and pushes it (`@wrkr fix` on a pull request, after the caller's permission check).
 */
export async function shipFixes(deps, dir, fixes, { mode, prNumber = null, title, hostFor = null } = {}) {
  const pr = await import('../fix/pr.js');
  if (!fixes.length) return { error: ours('no fix to deliver') };
  if (mode === 'commit') return pr.commitToBranch(dir, fixes);
  let host;
  try {
    if (hostFor) host = await hostFor(dir);
    else {
      const { detectHost, createHost, withGhToken } = await import('./githost/index.js');
      const remoteUrl = pr.git(dir, ['remote', 'get-url', 'origin'], { allowFail: true }).stdout?.trim() || null;
      host = createHost(withGhToken(detectHost(deps.env ?? process.env, { remoteUrl })));
    }
  } catch (e) { return { error: e.message }; }
  let base;
  if (prNumber) {
    try { base = (await host.getPr(Number(prNumber))).headRef; } catch (e) { return { error: ours`pull request ${own(prNumber)}: ${e.message}` }; }
  } else base = pr.git(dir, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (!base || base === 'HEAD') return { error: ours('the checkout has no branch (detached HEAD): pass --pr N, or check out the branch to fix') };
  // Into another pull request: start from its branch as the remote has it.
  let from = 'HEAD';
  if (prNumber && pr.git(dir, ['fetch', '-q', 'origin', base], { allowFail: true }).status === 0) from = pr.git(dir, ['rev-parse', 'FETCH_HEAD']);
  try { return { ...(await pr.openFixPr({ dir, fixes, host, base, from, title })), base, host: host.kind }; } catch (e) { return { error: e.message }; }
}

export function codeFixSummary(r) {
  const n = (l) => r.fixes.filter((f) => f.label === l).length;
  return ours`${own(r.fixes.length)} finding(s): ${own(n('proven'))} proven, ${own(n('no proven fix'))} without a proven fix, ${own(n('suggestion'))} suggestion(s). AI: ${r.ai}; cost $${own((r.cost ?? 0).toFixed(4))}.`;
}

async function applyPatch(deps, dir, patch, id) {
  const check = await deps.exec('git', ['apply', '--check', '-'], { cwd: dir, input: patch });
  if (check.code !== 0) return problem(ours`The patch for ${id} does not apply cleanly to ${dir}: ${check.stderr.trim()}`);
  const r = await deps.exec('git', ['apply', '-'], { cwd: dir, input: patch });
  return r.code === 0 ? result(ours`Applied the fix for ${id} to the working tree in ${dir}. Review it with git diff.`) : problem(ours`git apply failed: ${r.stderr.trim()}`);
}

// The tracked files under some paths (files or folders), relative to dir.
function filesUnder(dir, paths) {
  const all = (gitSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], dir).stdout ?? '').split('\n').filter(Boolean);
  const want = paths.map((p) => p.replace(/^\.\//, '').replace(/\/+$/, ''));
  const hit = all.filter((f) => want.some((q) => !q || q === '.' || f === q || f.startsWith(`${q}/`)));
  return hit.length ? hit : paths;
}

async function codeTool(deps, area, { path, base, pr, diff, agent, ai: aiFlag, whole = false, files = null, show = null, prove = null, start = null }) {
  const dir = resolve(deps.root, path ?? '.');
  if (!existsSync(dir)) return problem(ours`No such folder: ${dir}`);
  // Who runs the AI: agent, key, endpoint, none. (Security scans without one; with one it also sorts
  // out false findings and reads every request handler for who may call it.)
  let ai = { source: 'none', label: ours('no AI needed'), env: {} };
  if (deps.resolveAi) {
    try { ai = aiForCode(await deps.resolveAi({ flag: agent ? ours`agent:${agent}` : aiFlag ?? null }), deps.env); } catch (e) { return { ...problem(e.message), exitCode: e.exitCode ?? 2 }; }
  } else if (area === 'review') ai = { source: agent ? 'agent' : 'auto', agent, label: agent ?? ours('the review tool\'s own choice'), env: agent ? { WRKR_AGENT: agent } : {} };
  // The team's written rules (AGENTS.md, CLAUDE.md, .cursorrules, Copilot/Cursor rules, REVIEW.md,
  // review.instructions), scoped to the changed files: passed to the review as its rules (cli/rules.js).
  let rulesCfg = null;
  if (area === 'review') { try { rulesCfg = (await import('./rules.js')).reviewConfigWithRules(dir, { base, pr }); } catch (e) { deps.log?.(ours`review rules: ${e.message}`); } }
  const withRules = rulesCfg ? ['--config', rulesCfg.file] : [];
  // (Whole: review reads every file as new (--whole); security scans the folder with no base.
  // files: only these; security takes files, so a folder is listed out.)
  const only = files?.length ? (area === 'security' ? filesUnder(dir, files) : files) : null;
  const args = ['--json', '--path', dir, ...withRules, ...(base && !whole ? ['--base', base] : []), ...(pr && !whole ? ['--pr', pr] : []), ...(diff && !whole ? ['--diff', '-'] : []), ...(area === 'review' && whole ? ['--whole'] : []), ...(area === 'review' && deps.early ? ['--early'] : []), ...(only ? ['--files', only.join(',')] : []), ...(area === 'review' && show ? ['--show', show] : []), ...(area === 'review' && ai.source === 'none' ? ['--no-llm'] : []), ...(area === 'security' && ai.source !== 'none' ? ['--ai'] : [])];
  // Review with no AI set up anywhere: the caller is an agent with its own model, so hand it the
  // packed context (diff, context, checklist) instead of a static-only run. Zero spend.
  if (area === 'review' && ai.source === 'none' && deps.handToCaller) {
    const pack = await runBinary(deps, area, ['context', '--json', '--path', dir, ...withRules, ...(base ? ['--base', base] : []), ...(pr ? ['--pr', pr] : [])], { cwd: dir, raw: true });
    if (pack.missing) return problem(notInstalled(area));
    let data = null; try { data = read(pack.stdout); } catch { /* below */ }
    if (data?.prompt) {
      // The caller is an AI: before it gets the code it says itself, seeing none of the texts in it, which may be shown.
      deps.caller.project(dir);
      const asked = await deps.caller.pending(data.prompt), key = asked.map((q) => q.id).join(' ');
      if (asked.length && deps.askedTexts !== key) {
        deps.askedTexts = key;
        return result(ours`No AI is set up for the wrkr review, so you do the review yourself. First, before you get the code: say which texts in it may be shown to you, so that no secret of this project leaves it. Follow "instructions" for each of the ${own(asked.length)} "questions" and answer all of them with one call of clear_texts (name the numbers you clear one by one, a range over all of them is not taken). Then make this call again. (Making it again without that gives you the code with every one of these texts hidden.)`, { handoff: true, step: ours('texts'), instructions: QUESTION, questions: asked });
      }
      return result(ours`No AI is set up for the wrkr review, so please do the review yourself: follow "instructions", read "prompt", and answer with JSON matching "output_schema". ${own(NOTE)} The free static results (checked facts, blast radius) are in "static". To have the wrkr run it instead: pass agent (e.g. "claude"), or run \`wrkr ai\`.`, { handoff: true, ...data, prompt: deps.caller.out(data.prompt, 'prompt') });
    }
  }
  // What security suspects is tried on a copy of the project, when the code scanned is the code here; for a change on the
  // version before it too.
  const copy = area === 'security' && ai.source !== 'none' && !pr && !diff ? (deps.alone ?? (await import('./verify/alone.js')).alone)(dir, { start, base: whole ? null : base ?? null, log: deps.log }) : null;
  let r;
  try { r = await runBinary(deps, area, args, { cwd: dir, input: diff, env: ai.env, answer: prove ?? copy?.ask }); } finally { await copy?.stop?.(); }
  if (copy?.why && r.data?.details?.questions?.length) r.data.details.notes = [...(r.data.details.notes ?? []), ours`access: nothing was tried on a running copy: ${copy.why}`];
  if (r.missing) return problem(notInstalled(area));
  if (r.error) return problem(r.error);
  if (rulesCfg) r.data.rules = rulesCfg.sources;
  // The engine still gives a report when the AI answered nothing. That is not a review, so not a pass.
  const aiFailed = area === 'review' ? r.data.details?.ai_failed : null;
  if (aiFailed && aiFailed.failed === aiFailed.calls) return problem(ours`the AI did not answer (${ai.label}): ${aiFailed.error}. The change was not reviewed.`);
  // No AI: the review did not run. The few checks that need none (secrets, eval) still look at what changed.
  const noAi = area === 'review' && ai.source === 'none';
  if (noAi && !pr && !diff) {
    try { const { quickFindings, baseRef } = await import('./trust.js'); const quick = quickFindings(dir, base ?? baseRef(dir)); r.data.findings.push(...quick.findings); const had = new Set((r.data.details?.unchecked ?? []).map((u) => u.file)), more = quick.unchecked.filter((u) => !had.has(u.file)); if (more.length) r.data.details = { ...r.data.details, unchecked: [...r.data.details?.unchecked ?? [], ...more] }; } catch (e) { deps.log?.(ours`quick rules: ${e.message}`); }
  }
  // The project's own linters (ESLint, Ruff, Hadolint, Gitleaks) on the changed lines, folded in
  // without repeating what the review said (cli/linters.js).
  let lintLine = '';
  if (area === 'review' && !pr && !diff) {
    try {
      const L = deps.lint ? await deps.lint(dir, { base: r.data.target?.base ?? base, review: r.data.findings }) : (await import('./linters.js')).lintChange(dir, { base: r.data.target?.base ?? base, review: r.data.findings });
      r.data.findings.push(...L.findings);
      r.data.linters = { ran: L.ran, skipped: L.skipped };
      const parts = [...L.ran.map((x) => ours`${its(x, 'tool')} ${its(x, 'kept')} on changed lines${x.problems > x.kept ? ours` (${its(x, 'problems')} in the files)` : ''}`), ...L.skipped.map((x) => ours`${its(x, 'tool')} not run (${x.why})`)];
      if (parts.length) lintLine = ours`\nLinters: ${together(parts, '; ')}.${L.findings.length < L.ran.reduce((n, x) => n + x.kept, 0) ? own(' Repeats of the review dropped.') : ''}`;
    } catch (e) { deps.log?.(ours`linters: ${e.message}`); }
  }
  saveLatest(deps.root, area, { target: pr ?? dir, result: r.data });
  await deps.record?.(area, r.data, ai, { pr, noAi });
  const rulesLine = rulesCfg ? ours`\nTeam rules used: ${together(rulesCfg.sources.map((x) => ours`${x.file}${x.scope !== 'all files' ? ours` (${x.scope})` : ''}${x.base ? own(' [base version]') : ''}`), ', ')}.` : '';
  return result(ours`${summarizeCode(area, r.data)}${area === 'review' ? ours`\nAI: ${ai.label}.${noAi ? own(' The AI review did not run: only what needs no AI was checked: published key formats, eval, and calls and requests that this change breaks.') : ''}${aiFailed ? ours` ${aiFailedLine(aiFailed)}` : ''}${rulesLine}${lintLine}` : ''}`, r.data);
}

// MCP resources: the latest report of each area.
export function resources(deps) {
  return AREAS.map((area) => ({
    name: `latest-${area}`,
    uri: `wrkr://report/${area}`,
    title: `Latest ${area} report`,
    description: `The latest ${area} result from this project (.wrkr/latest/${area}.json)`,
    read: () => readLatest(deps.root, area) ?? { area, none: true, hint: ours('no run yet: call the matching tool first') },
  }));
}

