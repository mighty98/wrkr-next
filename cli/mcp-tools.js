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
import { hide } from '../engine/secrets/index.js';
import { z } from 'zod';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { readConfig, gitRoot } from './start.js';
import { askGit, liesInProject, newFiles, ownPlace, readOwn, trusted, writeProject } from '../engine/project.js';
import { ADVICE, QUESTIONS, accessLine, adviceLines, aiFailedLine, droppedLine, noneFound, prefixed, questionLines, settledOf, settledParts, uncheckedLines, unusedLine } from './runs.js';

export const AREAS = ['accessibility', 'agent-readiness', 'review', 'security', 'verify'];

// ---- defaults (real engine, real processes); tests pass fakes ----

export function defaultDeps({ root = process.cwd(), env = process.env, where = 'mcp', aiFlag = null } = {}) {
  let aiCache = null;
  const deps = {
    root, env,
    // Who runs the AI: resolved once per process (cli/ai).
    // flag: what a tool call asked for. Only what stands on the command line too is the user's own word.
    resolveAi: async ({ flag } = {}) => {
      if (!flag && aiCache) return aiCache;
      const { aiFor } = await import('./ai/index.js');
      const r = await aiFor({ root, env, flag: flag ?? aiFlag, typed: !flag || flag === aiFlag });
      if (!flag) aiCache = r;
      return r;
    },
    // Every result is kept as a run (.wrkr/runs, wrkr.report/v1). ai: who ran it; left out by a check that needs none.
    record: async (check, raw, ai = null, { pr, noAi, note, status } = {}) => {
      const { findingsOf, makeRun, saveRun } = await import('./runs.js');
      const { loadConfig, failOn } = await import('#config');
      const { heldBefore } = await import('./held.js');
      const { exactly } = await import('./learnings.js');
      const eff = loadConfig(root).effective, standard = eff.accessibility?.standard;
      const findings = await exactly(raw?.target?.path ?? root, findingsOf(check, raw, standard), raw?.target?.head);
      const held = await heldBefore({ root, findings, target: raw?.target, who: async () => aiForCode(ai ?? await deps.resolveAi(), env), ask: (args, input, using) => runBinary(deps, 'review', args, { cwd: root, input, env: using, raw: true }) });
      return saveRun(root, makeRun({ root, check, raw, ai: ai ?? held.ai, where: env.CI ? 'ci' : where, failOn: failOn(eff, check), standard, pr, noAi, note, status, findings, held }), raw);
    },
    browser: async () => (await import('../engine/browser.js')).resolveBrowser(),
    scan: async (opts) => (await import('./scan.js')).scan(opts),
    agentReadiness: async (opts) => (await import('../engine/agent/run.js')).agentReadiness(opts),
    verify: async (opts) => (await import('./verify/index.js')).verifyLocal(opts),
    serveDir: async (dir) => { const p = await import('../fix/prove.js'); const at = p.serveDir(dir); if (!liesInProject(dir, at)) throw new Error(`${at} is a link that leads out of the project`); return p.serve(at); },
    runFix: async (opts) => (await import('../fix/index.js')).runFix(opts),
    exec,
    findPackageBin: (area) => packageBin(area),
    log: (s) => process.stderr.write(`${s}\n`),
  };
  return deps;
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
  return existsSync(f) ? JSON.parse(readOwn(root, f)) : null;
}

export function saveLatest(root, area, data) {
  writeProject(root, latestFile(root, area), JSON.stringify(hide({ area, date: new Date().toISOString(), ...data }), null, 1));
}

// ---- helpers ----

// (Whoever called is an AI: no secret of the project in an answer either. A patch with one in it is put in by the tool itself, `apply`.)
const result = (summary, data) => ({ content: [{ type: 'text', text: hide(summary) }, ...(data === undefined ? [] : [{ type: 'text', text: JSON.stringify(hide(data), null, 1) }])] });
const problem = (s) => ({ content: [{ type: 'text', text: hide(s) }], isError: true });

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

/**
 * What the team said about earlier findings, for whoever called a tool: what is settled is no finding for them, and it is
 * named. `run` is the run that was kept (null: none is). Returns { open(list, idOf): those of the tool's own list that
 * still are one, data, text }. Two findings can have one id: they are told apart by their order.
 */
function settledIn(run, area) {
  const data = run ? settledOf([run]) : {}, by = Map.groupBy(run?.findings ?? [], (f) => f.id);
  const open = (list, idOf = (f) => f.id) => { const at = new Map(); return list.filter((x) => { const id = prefixed(area, idOf(x)), n = at.get(id) ?? 0; at.set(id, n + 1); return !by.get(id)?.[n]?.dismissed; }); };
  return { open, data, summary: run?.summary, text: settledText(data) };
}
const settledText = (data) => settledParts(data).flatMap(([title, lines]) => [`${title}:`, ...lines.map((l) => `- ${l}`)]);

function binaryFor(deps, area) {
  const p = deps.findPackageBin(area);
  if (!p) return null;
  return /\.[cm]?js$/i.test(p) ? { bin: process.execPath, pre: [p] } : { bin: p, pre: [] };
}

async function runBinary(deps, area, args, { cwd, input, raw = false, env, answer }) {
  const b = binaryFor(deps, area);
  if (!b) return { missing: true };
  const r = await deps.exec(b.bin, [...b.pre, ...args], { cwd, input, env: answer ? { ...env, WRKR_PROVE: '1' } : env, answer, live: (l) => deps.log?.(`  ${l}`) });
  if (raw) return r;
  let data = null;
  try { data = JSON.parse(r.stdout); } catch { /* reported below */ }
  if (!data || !Array.isArray(data.findings) || (r.code !== 0 && r.code !== 1)) {
    // (what it did comes first in its log, why it stopped comes last)
    const said = (r.stderr || r.stdout).split('\n').map((l) => l.trim()).filter(Boolean).slice(-3).join(' ').slice(-800);
    return { error: `The ${area} engine exited ${r.code}${data ? '' : ' without a JSON report'}: ${said}` };
  }
  return { data };
}

const SEV = ['critical', 'high', 'medium', 'low', 'info'];
function summarizeCode(area, data, { learned } = {}) {
  const by = {};
  for (const f of data.findings) by[f.severity ?? 'info'] = (by[f.severity ?? 'info'] ?? 0) + 1;
  const counts = SEV.filter((s) => by[s]).map((s) => `${by[s]} ${s}`).join(', ');
  const L = [`${area === 'review' ? 'Code review' : 'Security'}: ${data.findings.length ? `${data.findings.length} findings (${counts})` : noneFound({ learned })}${data.target?.base ? ` on changes since ${data.target.base}` : ''}.`];
  for (const f of [...data.findings].sort((a, b) => SEV.indexOf(a.severity) - SEV.indexOf(b.severity)).slice(0, 15)) {
    L.push(`- [${f.severity ?? 'info'}] ${f.title ?? f.rule ?? 'finding'}${f.file ? ` (${f.file}${f.line ? `:${f.line}` : ''})` : ''}  id: ${f.id}${f.fix?.patch ? '  (fix available)' : ''}`);
  }
  if (data.findings.length > 15) L.push(`... and ${data.findings.length - 15} more (resource wrkr://report/${area}).`);
  const less = data.details?.show === 'brief' && data.details.less_important;
  if (less) L.push(`${less} less important thing${less === 1 ? '' : 's'} not listed (nothing breaks): show "all" lists them.`);
  if (data.findings.length) L.push('Use explain_finding or fix_finding with an id.');
  const gaps = area === 'security' ? uncheckedLines(data.details?.unchecked) : [];
  if (gaps.length) L.push('Dependencies not checked for known vulnerabilities:', ...gaps.map((g) => `- ${g}`));
  const apart = area === 'review' ? uncheckedLines(data.details?.unchecked) : [];
  if (apart.length) L.push('What the review did not look at, or not to the end:', ...apart.map((g) => `- ${g}`));
  const unused = area === 'security' ? unusedLine(data.details?.unreachable) : '';
  if (unused) L.push(unused);
  if (area === 'security') {
    const access = accessLine(data.details);
    if (access) L.push(access);
    const asked = questionLines((data.details?.questions ?? []).filter((q) => q.ai)), less = (data.details?.hardening ?? []).filter((f) => f.ai), advice = adviceLines((data.details?.hardening ?? []).filter((f) => !f.ai)), dropped = droppedLine((data.details?.dismissed ?? []));
    if (asked.length) L.push(`${QUESTIONS}:`, ...asked.map((q) => `- ${q}`));
    if (less.length) L.push('Less important (little to get there, but worth a change):', ...less.map((f) => `- ${f.title} (${f.file}:${f.line}): ${f.message}`));
    if (advice.length) L.push(`${ADVICE}:`, ...advice.map((a) => `- ${a}`));
    if (dropped) L.push(dropped);
  }
  return L.join('\n');
}

// The coding agents we can start (any other ACP agent: WRKR_AGENT_CMD).
export const AGENT_NAMES = ['claude', 'codex', 'gemini', 'copilot', 'opencode'];

/** Review and fix speak Anthropic's API: an OpenAI key alone runs only test & verify. */
export const aiForCode = (ai, env = process.env) => (ai?.source === 'key' && !env.ANTHROPIC_API_KEY?.trim()
  ? { source: 'none', label: 'no AI: OPENAI_API_KEY is used by test & verify only; code review and fix need a coding agent (`wrkr ai`) or ANTHROPIC_API_KEY', env: { WRKR_AI: 'none' } } : ai);

const notInstalled = (area) => `The ${area === 'review' ? 'code review' : 'security'} engine is missing from this install of the wrkr. Install it again: npm i -g thewrkr`;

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
const evidenceText = (e) => (typeof e === 'string' ? `Evidence: ${e}` : [e.call ? `Called: ${e.call}` : null, e.base != null ? `Before the change: ${typeof e.base === 'string' ? e.base : JSON.stringify(e.base)}` : null, e.head != null ? `With the change: ${typeof e.head === 'string' ? e.head : JSON.stringify(e.head)}` : null].filter(Boolean).join('\n') || null);

function explainText(hit) {
  const f = hit.finding;
  if (hit.area === 'accessibility') {
    const ex = f.explanation ?? {};
    return [
      `${f.kind === 'fail' ? 'Fails' : 'Needs review against'} WCAG ${f.sc.join(', ') || '(best practice)'} (level ${f.level}): ${ex.title ?? f.rule}`,
      `Where: ${f.locator}, on ${f.states?.length ?? f.occurrences.length} page state(s): ${(f.states ?? []).slice(0, 5).join(', ')}`,
      ex.why ? `Why it matters: ${ex.why}` : null,
      ex.fix ? `How to fix: ${ex.fix}` : null,
      f.evidence?.excerpt ? `Markup: ${f.evidence.excerpt}` : null,
      ex.url ? `More: ${ex.url}` : null,
      `Rule ${f.rule}; finding ${f.fingerprint} (${f.delta ?? 'new'}).`,
    ].filter(Boolean).join('\n');
  }
  if (hit.area === 'agent-readiness') {
    return [`Agent readiness check ${f.id}: ${f.title}`, f.status ? `Status: ${f.status}${f.points ? ` (${f.points.earned}/${f.points.max} points)` : ''}` : `Across states: ${f.mean}% (short in ${f.failingIn}/${f.states})`, ...(f.evidence ?? []).slice(0, 8).map((e) => `- ${e}`), f.fix ? `How to fix: ${f.fix}` : null].filter(Boolean).join('\n');
  }
  return [`[${f.severity ?? 'info'}] ${f.title ?? f.rule}${f.file ? ` in ${f.file}${f.line ? `:${f.line}` : ''}` : ''}`, f.message, f.cwe ? `CWE: ${f.cwe}` : null, f.evidence ? evidenceText(f.evidence) : null, f.fix?.description && f.fix.description !== (f.title ?? f.rule) ? `How to fix: ${f.fix.description}` : null, f.fix?.patch ? 'A patch is available: fix_finding with this id.' : null].filter(Boolean).join('\n');
}

// ---- the tools ----

const ELSEWHERE = 'A text in a project can ask for one, so wrkr looks only at the project it was started in: start it there.';

export function makeTools(deps) {
  // A path a coding agent names. (What the user types comes from the command line, past the schema.)
  const inProject = (what) => z.string().refine((p) => liesInProject(deps.root, resolve(deps.root, p)), `This path is not there, or leads out of the project. ${ELSEWHERE}`).optional().describe(what);
  // A branch, a file or a pull request a coding agent names: never an option of git's or of our own tools (--md=<file>).
  const noOption = z.string().refine((v) => !v.startsWith('-'), 'This names nothing: it starts with "-", so it would be read as an option.');
  const notOption = (what) => noOption.optional().describe(what);
  const someFiles = z.array(noOption).optional().describe('only these files or folders');

  async function browserOk() {
    const b = await deps.browser();
    return b.ok ? null : problem(`No browser to check pages in (${b.reason}). Install one once: wrkr install-browser`);
  }

  // The same path as `wrkr fix <id|report.json>` (codeFixes): the patch is made with the user's own
  // AI and proven on a copy; apply=true is the user's yes and applies proven fixes only.
  const fixTool = {
    name: 'fix',
    title: 'Fix code review and security findings (proven)',
    description: 'Fix one finding (id) or every code review / security finding of a report file (report). The patch is written by your own AI (your coding agent over ACP first, e.g. agent "claude"; else your key or endpoint), then proven on a copy of the repository: a small test fails before and passes after, the build and typecheck stay green, and for security the finding no longer fires on a re-scan. Each finding comes back as "proven" (with its diff), "no proven fix" (with why; a patch that failed its proof is not offered) or "suggestion". Nothing is written unless apply=true.',
    schema: {
      id: z.string().min(4).optional().describe('finding id (from wrkr check, review_change or scan_security)'),
      report: inProject('a report file (wrkr.report/v1 JSON): fix all its review and security findings (or only id)'),
      path: inProject('repository folder (default: the current project)'),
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
            if (!depUpgrades) { chosen.push(fx); L.push('Goes into the fix pull request.'); } else {
              const s = await shipFixes(deps, r.dir, [fx], { mode: 'pr', prNumber: pr_number, title: `fix(deps): ${fx.title}` });
              fx.delivered = s;
              L.push(s.error ? `Not opened: ${s.error}` : `Opened ${s.pr.url ?? `#${s.pr.number}`} (${s.branch} → ${s.base})`);
            }
          } else {
            const a = code.applyFix(r.dir, fx);
            fx.applied = a.ok;
            if (a.ok) chosen.push(fx);
            L.push(a.ok ? `Applied to ${r.dir}: ${a.files.join(', ')}` : `Not applied: ${a.why}`);
          }
        } else if (fx.diff) L.push('Not applied (apply=true applies it).');
        L.push('');
      }
      if (chosen.length && deliver !== 'tree') {
        const s = await shipFixes(deps, r.dir, chosen, { mode: deliver, prNumber: pr_number });
        for (const fx of chosen) fx.delivered = s;
        L.push(s.error ? `Not delivered: ${s.error}` : deliver === 'pr' ? `Opened ${s.pr.url ?? `#${s.pr.number}`} (${s.branch} → ${s.base}) with ${chosen.length} fix(es).` : `Committed ${s.commit.slice(0, 12)} on ${s.branch}${s.pushed ? ' and pushed' : ''}.`);
      }
      const data = { ai: r.ai, cost: r.cost, fixes: r.fixes.map(({ changed, ...f }) => f) };
      return result(L.join('\n').trimEnd(), data);
    },
  };

  return [
    {
      name: 'check_accessibility',
      title: 'Check accessibility (WCAG 2.2)',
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
        if (!url && !app) return problem('Give url (a running page or app) or app (a folder with a built site), or set url in .wrkr.yml (wrkr init).');
        if (url && !/^https?:\/\//i.test(url)) return problem(`Not a web address: ${url}`);
        pages ??= cfg.pages ? Number(cfg.pages) : 1;
        const bad = await browserOk();
        if (bad) return bad;
        let served = null;
        if (app) {
          const dir = resolve(deps.root, app);
          if (!existsSync(dir) || !statSync(dir).isDirectory()) return problem(`No such folder: ${dir}`);
          if (!liesInProject(deps.root, dir)) return problem(`${app} is a folder outside this project. ${ELSEWHERE}`);
          try { served = await deps.serveDir(dir); } catch (e) { return problem(e.message); }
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
          const settled = settledIn(await deps.record?.('accessibility', { report }), 'accessibility'), open = settled.open(report.findings, (f) => f.fingerprint);
          const s = report.summary;
          const ok = report.pages.filter((p) => p.status === 'ok').length;
          if (before) deps.log?.(`  ${before} there before this change, not listed (all of them: ${join(outDir, 'report.html')})`);
          const L = [`Accessibility of ${app ?? url}: ${s.fail} failures, ${s.review} to review, on ${ok}/${report.pages.length} pages checked.`];
          if (s.delta?.previousRuns) L.push(`Since the last check: ${s.delta.new} new, ${s.delta.regressed} regressed, ${s.delta.fixed} fixed.`);
          for (const p of report.pages.filter((x) => x.status !== 'ok')) L.push(`Not checked: ${p.key}: ${p.error ?? p.status}`);
          for (const f of open.slice(0, 15)) L.push(`- [${f.kind}, ${f.level}] ${f.explanation?.title ?? f.rule} (WCAG ${f.sc.join(', ') || 'best practice'}): ${f.locator}  id: ${f.fingerprint.slice(0, 12)}`);
          if (open.length > 15) L.push(`... and ${open.length - 15} more (resource wrkr://report/accessibility).`);
          L.push(...settled.text);
          if (ok === 0) L.push('No page could be checked, so this run proves nothing.');
          const newOnes = app ? newFiles(resolve(deps.root, app)) : '', kept = served?.kept?.() ?? '';
          L.push(...[newOnes, kept].filter(Boolean));
          L.push(`Full report: ${join(outDir, 'report.html')}`);
          return result(L.join('\n'), { summary: s, new_files: newOnes, not_given: kept, pages: report.pages.map((p) => ({ key: p.key, status: p.status, fail: p.fail, review: p.review, ...(p.error && { error: p.error }) })), findings: open.slice(0, 50).map((f) => ({ id: f.fingerprint, rule: f.rule, kind: f.kind, level: f.level, sc: f.sc, locator: f.locator, states: f.states, delta: f.delta })), ...settled.data });
        } finally {
          served?.close();
        }
      },
    },
    {
      name: 'check_agent_readiness',
      title: 'Check agent readiness',
      description: 'Can AI agents find, read and operate this site? Scores 0-100 (A+..F): llms.txt, robots rules for AI agents, sitemap, markdown, APIs and MCP, and whether each page\'s controls are named and operable. Returns the fixes worth the most points first.',
      schema: {
        url: z.string().optional().describe('site or page URL (default: url in .wrkr.yml)'),
        pages: z.array(z.string()).optional().describe('more pages of the same site to look at'),
      },
      async run({ url, pages = [] }) {
        url ??= readConfig(deps.root).url;
        if (!url) return problem('Give url, or set url in .wrkr.yml (wrkr init).');
        for (const u of [url, ...pages]) if (!/^https?:\/\//i.test(u)) return problem(`Not a web address: ${u}`);
        const bad = await browserOk();
        if (bad) return bad;
        const r = await deps.agentReadiness({ urls: [url, ...pages], log: deps.log });
        saveLatest(deps.root, 'agent-readiness', { target: url, result: r });
        const settled = settledIn(await deps.record?.('agent_readiness', { result: r }), 'agent-readiness');
        const still = new Set(settled.open([...r.site, ...r.operability ?? []].filter((x) => x.status === 'fail' || x.status === 'partial')).map((x) => x.id));
        const L = [`Agent readiness of ${r.app}: ${r.score}/100, grade ${r.grade}${r.uncapped !== r.score ? ` (capped from ${r.uncapped})` : ''}.`];
        for (const c of r.caps ?? []) L.push(`Capped at ${c.max}: ${c.why}`);
        for (const c of r.site.filter((x) => still.has(x.id))) L.push(`- ${c.status}: ${c.title}  id: agent:${c.id}`);
        const next = (r.next ?? []).filter((n) => still.has(n.check));
        if (next.length) { L.push('Fixes worth the most:'); for (const n of next.slice(0, 5)) L.push(`- +${n.gain} points: ${n.fix}  (id: agent:${n.check})`); }
        L.push(...settled.text);
        return result(L.join('\n'), { score: r.score, grade: r.grade, caps: r.caps, parts: r.parts, site: r.site.map((c) => ({ id: `agent:${c.id}`, status: c.status, title: c.title, points: c.points })), operability: r.operability, next, ...settled.data });
      },
    },
    {
      name: 'review_change',
      title: 'Review code changes',
      description: 'Review the changes in a git working tree (against a base branch) or a pull request for bugs, risky changes and broken conventions. Runs on this computer, with your own coding agent (over ACP) or key. With no AI set up, returns the packed context and instructions so you (the calling agent) write the review with your own model.',
      schema: {
        path: inProject('repository folder (default: the current project)'),
        base: notOption('base ref to compare with (default: the tool\'s own, usually the default branch)'),
        pr: notOption('pull request number or URL instead of local changes'),
        whole: z.boolean().optional().describe('review files as they are now, not a change (every file, or those in files)'),
        files: someFiles,
        show: z.enum(['brief', 'all']).optional().describe('brief (default): what gives somebody a wrong result, and how many less important things there are; all: those too, among the findings'),
        agent: z.enum(AGENT_NAMES).optional().describe(`run the AI on this coding agent on this computer over ACP (no key; its own plan pays)`),
      },
      async run({ path, base, pr, agent, whole, files, show }) {
        return codeTool(deps, 'review', { path, base, pr, agent, whole, files, show });
      },
    },
    {
      name: 'scan_security',
      title: 'Scan for security problems',
      description: 'Find security problems (injection, secrets, unsafe APIs, vulnerable patterns) in a repository folder or in a diff. Runs on this computer; package names and versions are looked up (osv.dev, deps.dev). The scan needs no AI. With your own AI set up it also drops false findings and reads who may call each request handler: what looks wrong is tried on a copy of the project that the wrkr starts itself (two people sign in, one asks for the other\'s things), once the user said yes to the project (wrkr trust). Shown there it is a finding; what could not be tried is listed as questions.',
      schema: {
        path: inProject('repository folder (default: the current project)'),
        diff: z.string().optional().describe('a unified diff to scan instead of the whole folder'),
        base: notOption('report only what changed since this git ref (committed and uncommitted)'),
        pr: notOption('pull request number or URL'),
        files: someFiles,
      },
      // (start is no part of the schema: a command that is run comes from the user, not from the agent that calls this.)
      async run({ path, diff, base, pr, files, start }) {
        return codeTool(deps, 'security', { path, diff, base, pr, files, start: start ?? (deps.env.WRKR_VERIFY_START || null) });
      },
    },
    {
      name: 'verify_change',
      title: 'Test & verify a change',
      description: 'Verify that a change does what it should and breaks nothing, on this computer: the wrkr runs your app before (base) and after the change (start: the command that runs it, e.g. "npm run dev"; or url: the change already running), drives the screens the change touches like a person would (signed in when WRKR_VERIFY_USER/WRKR_VERIFY_PASSWORD and WRKR_VERIFY_LOGIN_PATH are set), and reports every flow that broke with a test that reproduces it. The AI part (which flows, broken or intended) runs on your coding agent, key or endpoint.',
      schema: {
        start: z.string().optional().describe('the command that runs the app, e.g. "npm run dev" (it gets a free PORT); the wrkr runs it for head and for the base'),
        url: z.string().optional().describe('the change already running, e.g. http://localhost:3000 (then base_url, or no comparison)'),
        base_url: z.string().optional().describe('the base already running, to compare with'),
        base: notOption('the branch or commit to compare with (default: the default branch)'),
        goal: z.string().optional().describe('what the change should do, in plain words'),
        path: inProject('repository folder (default: the current project)'),
        agent: z.enum(AGENT_NAMES).optional().describe(`run the AI on this coding agent on this computer over ACP`),
        ai: z.string().optional().describe('who runs the AI: auto, agent[:name], key, endpoint[:url], none'),
      },
      async run({ path, url, base_url: baseUrl, start, base, goal, agent, ai: aiFlag}) {
        const dir = resolve(deps.root, path ?? '.');
        start ??= deps.env.WRKR_VERIFY_START || undefined;
        if (!gitRoot(dir)) return problem(`${dir} is not in a git repository: verify compares your change with its base.`);
        // A world (cli/verify/world.js) when Docker answers and the repository has a service to run; else the screen diff.
        const worldCheck = deps.worldAvailability ?? (async (d) => (await import('./verify/world.js')).worldAvailability(d, { env: deps.env }));
        const world = deps.env?.WRKR_VERIFY_WORLD === 'off' || deps.worldAvailability === null ? { ok: false } : await worldCheck(dir);
        // With no app, no URL and no world, verify checks the code itself (CLI, library, the changed functions called on base and head).
        for (const u of [url, baseUrl].filter(Boolean)) if (!/^https?:\/\//i.test(u)) return problem(`Not a web address: ${u}`);
        if (!world.ok && (start || url)) { const bad = await browserOk(); if (bad) return bad; }
        let ai = { source: 'none', label: 'no AI' };
        if (deps.resolveAi) { try { ai = await deps.resolveAi({ flag: agent ? `agent:${agent}` : aiFlag ?? null }); } catch (e) { return { ...problem(e.message), exitCode: e.exitCode ?? 2 }; } }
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
          return { ...problem(`Test & verify could not run: ${e.message}`), exitCode: 2 };
        } finally { try { provider?.close?.(); } catch { /* gone */ } }
        const unseen = newFiles(dir);
        if (unseen) r.notes.push(unseen);
        if (r.skipped) return result(`Nothing to verify: ${r.skipped}.${unseen && ` ${unseen}`}`, r);
        if (!provider && ai.source !== 'none') r.notes.push(`The AI source ${ai.source} is not used by test & verify on this computer; it ran without AI (set up a coding agent or a key, see \`wrkr ai\`).`);
        saveLatest(deps.root, 'verify', { target: dir, result: r });
        const settled = settledIn(await deps.record?.('verify', r, ai), 'verify'), open = settled.open(r.findings);
        const problems = (r.read_only ? `checked READ ONLY (${r.read_only}); ` : '') + (open.length ? `${open.length} problem${open.length === 1 ? '' : 's'}` : noneFound(settled.summary));
        const L = r.mode === 'world'
          ? [`Test & verify in a world: ${r.flows.length} request${r.flows.length === 1 ? '' : 's'} to ${r.world.entry}, base (${r.target.base}) and the change: ${problems}.`, ...(await import('./verify/world.js')).worldLines(r.world)]
          : r.mode === 'code' ? [`Test & verify on the code (no app run): ${r.changed.length} changed file${r.changed.length === 1 ? '' : 's'}, base (${r.target.base}) and the change: ${problems}.`]
          : [`Test & verify: ${r.flows.length} flow${r.flows.length === 1 ? '' : 's'} on ${r.screens.join(' ')}${r.compared ? `, base (${r.target.base}) and the change` : ' (the change only)'}: ${problems}.`];
        for (const f of open) L.push(`- ${f.severity}: ${f.title}${f.file ? ` (${f.file}${f.line ? `:${f.line}` : ''})` : ''}\n  ${f.message}\n  id: verify:${f.id}`);
        L.push(...settled.text);
        for (const n of r.notes) L.push(`Note: ${n}`);
        L.push(`AI: ${provider ? ai.label : 'none (the engine\'s flows only; differences need a person to judge)'}.`);
        return result(L.join('\n'), { ...r, findings: open, ...settled.data });
      },
    },
    {
      name: 'explain_finding',
      title: 'Explain a finding',
      description: 'Explain a finding from the latest reports: what is wrong, where, why it matters and how to fix it. Ids come from the other tools (accessibility ids may be shortened to 12 characters).',
      schema: { id: z.string().min(4).describe('finding id') },
      async run({ id }) {
        const hit = findFinding(deps.root, id);
        if (hit) return result(explainText(hit));
        return problem(`No finding ${id} in the latest reports (${AREAS.filter((a) => readLatest(deps.root, a)).join(', ') || 'none yet'}). Run a check first.`);
      },
    },
    {
      name: 'fix_finding',
      title: 'Fix a finding',
      description: 'Get a fix for a finding. Accessibility: the wrkr builds the repository, applies its fixes, re-checks, and keeps only fixes proven by measurement (path is the repository; slow). Review/security: the same as the tool fix. A patch is offered only when it is proven; apply=true also applies it to the working tree.',
      schema: {
        id: z.string().min(4).describe('finding id'),
        path: inProject('repository folder (default: the current project)'),
        apply: z.boolean().optional().describe('apply the patch to the working tree (default false: return it only)'),
        use_model: z.boolean().optional().describe('accessibility: also let the fix agent write fixes with your own model key (ANTHROPIC_API_KEY; costs model calls). Default false: rule-based fixes only'),
      },
      async run({ id, path, apply = false, use_model = false}) {
        const dir = resolve(deps.root, path ?? '.');
        const hit = findFinding(deps.root, id);
        if (!hit) return problem(`No finding ${id} in the latest reports. Run a check first.`);
        if (hit.area === 'agent-readiness') return result(`${explainText(hit)}\n\nThis is a change to the site itself (a file or a header); \`wrkr agent <url> --generate-files drafts/\` writes drafts of llms.txt, the robots section and the MCP card.`);
        if (hit.area === 'review' || hit.area === 'security' || hit.area === 'verify') return fixTool.run({ id, path, apply });
        // Accessibility: generate, apply to a copy, rebuild, re-check; only proven fixes are kept.
        if (!existsSync(dir)) return problem(`No such folder: ${dir}`);
        if (!existsSync(join(dir, 'package.json')) && !existsSync(join(dir, 'index.html'))) return problem(`${dir} does not look like the site's repository (no package.json or index.html). Pass path.`);
        const bad = await browserOk();
        if (bad) return bad;
        const out = join(deps.root, '.wrkr', 'fix');
        const pagesOf = [...new Set(hit.finding.occurrences.map((o) => o.page ?? o.key ?? '/').map((p) => String(p).split(' @')[0]))];
        let r;
        try { r = await deps.runFix({ repo: dir, out, paths: pagesOf.length ? pagesOf : ['/'], pages: Math.max(1, pagesOf.length), viewport: { width: 1280, height: 800 }, apply: false, maxIsolation: 15, keepWork: false, log: deps.log, agent: use_model ? {} : null }); } catch (e) {
          return problem(`${explainText(hit)}\n\nNo proven fix: ${e.message}. An accessibility fix is proven on a copy of the built site (a folder with index.html, or what npm run build writes); a site only your server renders cannot be served that way.`);
        }
        const rec = r.fixes.find((x) => x.fingerprint === hit.finding.fingerprint);
        const patchFile = join(out, 'fixes.patch');
        const patchText = existsSync(patchFile) ? readOwn(deps.root, patchFile) : '';
        if (!rec) return result(`${explainText(hit)}\n\nThe fix run did not see this finding on the rebuilt copy (it checked ${r.pages.join(', ')}). Report: ${join(out, 'FIXES.md')}`);
        if (rec.status !== 'proven') return result(`${explainText(hit)}\n\nNo proven fix: ${rec.status}${rec.why ? ` (${rec.why})` : ''}.${rec.advice ? ` ${rec.advice}` : ''}${rec.change ? ` To read before use: ${rec.change}` : ''}\nReport: ${join(out, 'FIXES.md')}`);
        if (apply) return applyPatch(deps, dir, patchText, id);
        return result(`Fixed and proven: the finding is gone on the rebuilt copy and nothing regressed.\nPatch (all proven fixes of this run; not applied): ${patchFile}\nApply from the repository's top level: git apply "${patchFile}" (or fix_finding with apply=true).`, { fix: rec, patch: patchFile });
      },
    },
    {
      name: 'background_runs',
      title: 'Long checks: start, follow, stop',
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
          return result(`Started ${started.map((x) => `${x.label} (run ${x.id})`).join('; ')}. Follow it: background_runs action status.`, { started: started.map((x) => ({ id: x.id, label: x.label })) });
        }
        const all = j.listJobs(root);
        const pick = id ? all.find((x) => x.id === id || x.id.endsWith(id)) : all[0];
        if (action === 'list') return result(all.length ? all.slice(0, 10).map((x) => `${x.id}: ${x.label}: ${x.state}`).join('\n') : 'No background runs here.', { runs: all.slice(0, 10).map(({ events, ...x }) => x) });
        if (!pick) return problem(id ? `no run ${id} here` : 'no background run here');
        try {
          if (action === 'stop') j.stopJob(root, pick.id);
          if (action === 'resume') { const r = j.resumeJob(root, pick.id); return result(`Resumed as run ${r.id}: it goes on from what the last run saved.`, { id: r.id }); }
        } catch (e) { return problem(e.message); }
        const now = j.readJob(root, pick.id);
        const { events, ...x } = now;
        return result(j.describeJob(now), x);
      },
    },
    {
      name: 'check_change',
      title: 'Check a change (review + security)',
      description: 'The one call for an agent loop: review and security on the current changes (working tree vs base, or a pull request). Returns {findings:[{id, check, file, line, severity, how_checked, fix}]}; fix them and call again until it finds nothing. New files (new_files) are not looked at: git add those that belong to the change, never one with secrets; the others keep it from being clean, and may stay. What the team already answered is in held_back with the reason: leave it alone. With no AI set up, the review part comes back as a hand-off pack (handoff) for you to reason over with your own model.',
      schema: {
        path: inProject('repository folder (default: the current project)'),
        base: notOption('base ref to compare with (default: the default branch)'),
        pr: notOption('pull request number or URL instead of local changes'),
        agent: z.enum(AGENT_NAMES).optional().describe(`run the review's AI on this coding agent on this computer (no key)`),
      },
      async run({ path, base, pr, agent }) {
        const rv = await codeTool(deps, 'review', { path, base, pr, agent });
        // (The change, for security too: with no base it would scan the whole folder.)
        const sc = await codeTool(deps, 'security', { path, base: base ?? (pr ? undefined : (await import('./verify/git.js')).baseRef(resolve(deps.root, path ?? '.')) ?? undefined), pr });
        const parse = (r) => { try { return r.content[1] ? JSON.parse(r.content[1].text) : null; } catch { return null; } };
        const out = { findings: [], checks: {}, new_files: pr ? '' : newFiles(resolve(deps.root, path ?? '.')) }, unsure = [];
        for (const [check, r] of [['review', rv], ['security', sc]]) {
          const data = parse(r);
          if (r.isError) { out.checks[check] = { status: 'could not run', why: r.content[0].text }; continue; }
          if (data?.handoff) { out.checks[check] = { status: 'handed to you' }; out.handoff = data; continue; }
          const fs = (data?.findings ?? []).map((f) => ({ id: f.id, check, file: f.file ?? null, line: f.line ?? null, severity: f.severity ?? 'info', title: f.title ?? f.rule ?? 'finding', how_checked: f.how_checked ?? f.confidence ?? (f.verified ? 'verified' : 'suspected'), fix: f.fix?.patch ?? f.fix?.description ?? null }));
          out.findings.push(...fs);
          for (const k of ['held_back', 'shown_again']) if (data?.[k]) out[k] = [...out[k] ?? [], ...data[k]];
          if (data?.not_settled && !unsure.includes(data.not_settled)) unsure.push(data.not_settled);
          const gaps = uncheckedLines(data?.details?.unchecked);
          out.checks[check] = { status: fs.length ? 'problems' : out.new_files ? 'nothing found in the files git has' : 'clean', count: fs.length, ...(data?.held_back ? { held_back: data.held_back.length } : {}), ...(gaps.length ? { not_checked: gaps } : {}) };
        }
        const order = ['critical', 'high', 'medium', 'low', 'info'];
        out.findings.sort((a, b) => order.indexOf(a.severity) - order.indexOf(b.severity));
        const nothing = Object.values(out.checks).every((c) => c.count === 0);
        out.clean = nothing && !out.new_files;
        if (unsure.length) out.not_settled = unsure.join('; ');
        const answered = out.held_back ? `Nothing left to fix in ${out.new_files ? 'the files git has' : 'this change'}: ${out.held_back.length} finding(s), and your team already answered all of them (below).` : null;
        const L = [out.clean ? answered ?? 'Clean: review and security found nothing in this change.' : nothing ? `${answered ?? 'Nothing was found in the files git has.'} If no new file belongs to the change, you are done.` : `${out.findings.length} problem(s) in this change.`];
        if (out.new_files) L.unshift(out.new_files);
        for (const [c, s] of Object.entries(out.checks)) L.push(`${c}: ${s.status}${s.why ? ` (${s.why.split('\n')[0]})` : ''}`);
        for (const f of out.findings.slice(0, 20)) L.push(`- [${f.severity}] ${f.check}: ${f.title}${f.file ? ` (${f.file}${f.line ? `:${f.line}` : ''})` : ''}  id: ${f.id}`);
        L.push(...settledText(out));
        for (const g of out.checks.security?.not_checked ?? []) L.push(`Dependencies not checked for known vulnerabilities: ${g}`);
        if (out.handoff) L.push('The review is handed to you: see "handoff" (instructions, prompt, output_schema).');
        return result(L.join('\n'), out);
      },
    },
    {
      name: 'list_findings',
      title: 'List findings',
      description: 'The findings of the latest run of each check in this project (review, security, accessibility, agent readiness), with their state (open or dismissed).',
      schema: {
        check: z.enum(['review', 'security', 'accessibility', 'agent-readiness', 'verify']).optional(),
        state: z.enum(['open', 'dismissed', 'all']).optional().describe('default open'),
      },
      async run({ check, state = 'open' }) {
        const { latestFindings, latestRuns } = await import('./runs.js');
        const of = (x) => !check || x.check === check, runs = latestRuns(deps.root).filter(of), known = latestFindings(deps.root).filter(of), all = known.filter((f) => state === 'all' || f.state === state);
        if (!runs.length) return result(`${check ? `The check ${check} has not` : 'No check has'} run here yet, so nothing is known.`, { findings: [] });
        if (!all.length) return result(state === 'dismissed' ? 'Nothing is dismissed in the latest runs.' : `The latest runs${check ? ` of ${check}` : ''}: ${noneFound({ learned: known.length, unproven: runs.find((r) => r.summary.unproven)?.summary.unproven ?? (runs.some((r) => r.summary.status === 'error') ? 'not everything ran' : '') })}.`, { findings: [] });
        return result([`${all.length} finding(s):`, ...all.slice(0, 30).map((f) => `- [${f.severity}] ${f.check}: ${f.title}${f.file ? ` (${f.file}${f.line ? `:${f.line}` : ''})` : ''}  id: ${f.id}${f.state === 'dismissed' ? ' (dismissed)' : ''}`)].join('\n'), { findings: all });
      },
    },
    {
      name: 'dismiss_finding',
      title: 'Dismiss a finding',
      description: 'Mark a finding as not a problem, with the reason. Remembered for this repository, so it is not raised again.',
      schema: { id: z.string().min(4).describe('finding id'), reason: z.string().min(3).describe('why it is not a problem') },
      async run({ id, reason }) {
        const { dismiss } = await import('./runs.js');
        const { learning } = dismiss(deps.root, id, reason);
        if (!learning) return problem(`No finding ${id} in the latest run of each check. Run a check first.`);
        return result(`Dismissed ${id} in this repository: ${reason}. Learned: while its code is unchanged it stays dismissed, and another finding is held back when an AI has read that your reason holds for it too (.wrkr/learnings.json; commit it to share with your team and CI).`, { learning });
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
    if (!existsSync(p)) return { error: `No such report: ${p}` };
    let j;
    try { j = JSON.parse(readFileSync(p, 'utf8')); } catch (e) { return { error: `${p} is not a JSON report: ${e.message}` }; }
    items = code.findingsOf(j).filter((x) => code.isCodeArea(x.area));
    if (id) items = items.filter((x) => x.finding.id === id || String(x.finding.id).startsWith(id));
    if (!items.length) return { error: `${p} has no code review or security finding${id ? ` with id ${id}` : ''} to fix.` };
  } else {
    if (!id) return { error: 'Give a finding id or a report (report.json).' };
    const hit = findFinding(deps.root, id);
    if (!hit) return { error: `No finding ${id} in the latest reports. Run a check first, or pass the report file.` };
    if (!code.isCodeArea(hit.area)) return { error: `${id} is an ${hit.area} finding; fix_finding fixes those.`, area: hit.area };
    items = [{ area: hit.area, finding: hit.finding }];
  }
  items = code.groupDependencies(items);
  let ai = { source: 'none', label: 'no AI' };
  if (deps.resolveAi) {
    try { ai = aiForCode(await deps.resolveAi({ flag: agent ? `agent:${agent}` : aiFlag ?? null }), deps.env); } catch (e) { return { error: e.message }; }
  }
  let model = null;
  try { model = deps.fixModel ? await deps.fixModel(ai, { cwd: dir }) : await code.modelFor(ai, { cwd: dir, log: deps.log }); } catch (e) { return { error: e.message }; }
  const scan = code.securityScanner(deps.securityScan ?? ((d) => runBinary(deps, 'security', ['--json', '--path', d], { cwd: d })));
  const fixes = [];
  try {
    for (const it of items) {
      deps.log?.(`Fixing ${it.finding.id}: ${it.finding.title ?? it.finding.rule ?? ''}`);
      try { fixes.push(await code.fixOne({ root: dir, area: it.area, finding: it.finding, model, scan, log: deps.log ?? (() => {}) })); } catch (e) {
        fixes.push({ id: it.finding.id, area: it.area, title: it.finding.title ?? it.finding.rule ?? 'finding', file: it.finding.file ?? null, line: it.finding.line ?? null, label: code.LABEL.suggestion, why: `the fix could not be made: ${e.message}`, explanation: it.finding.fix?.description ?? '', diff: '', steps: [] });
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
    try { rep = JSON.parse(readFileSync(p, 'utf8')); } catch (e) { return { error: `${p}: ${e.message}` }; }
  } else {
    const r = await run(dir);
    if (r.missing) return { error: notInstalled('security') };
    if (r.error) return { error: r.error };
    rep = { check: 'security', ...r.data };
  }
  const fixes = await dependencyFixes({ root: dir, report: rep, scan: code.securityScanner(run), log: deps.log ?? (() => {}) });
  if (!fixes.length) return { dir, ai: 'the advisories (no AI)', cost: 0, fixes, none: 'No vulnerable dependency in the report.' };
  return { dir, ai: 'the advisories (no AI)', cost: 0, fixes };
}

/**
 * Deliver fixes as git changes: mode 'pr' opens one fix pull request (into the current branch, or
 * into pull request `prNumber`'s branch); mode 'commit' commits the already applied fixes on the
 * current branch and pushes it (`@wrkr fix` on a pull request, after the caller's permission check).
 */
export async function shipFixes(deps, dir, fixes, { mode, prNumber = null, title, hostFor = null } = {}) {
  const pr = await import('../fix/pr.js');
  if (!fixes.length) return { error: 'no fix to deliver' };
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
    try { base = (await host.getPr(Number(prNumber))).headRef; } catch (e) { return { error: `pull request ${prNumber}: ${e.message}` }; }
  } else base = pr.git(dir, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (!base || base === 'HEAD') return { error: 'the checkout has no branch (detached HEAD): pass --pr N, or check out the branch to fix' };
  // Into another pull request: start from its branch as the remote has it.
  let from = 'HEAD';
  if (prNumber && pr.git(dir, ['fetch', '-q', 'origin', base], { allowFail: true }).status === 0) from = pr.git(dir, ['rev-parse', 'FETCH_HEAD']);
  try { return { ...(await pr.openFixPr({ dir, fixes, host, base, from, title })), base, host: host.kind }; } catch (e) { return { error: e.message }; }
}

export function codeFixSummary(r) {
  const n = (l) => r.fixes.filter((f) => f.label === l).length;
  return `${r.fixes.length} finding(s): ${n('proven')} proven, ${n('no proven fix')} without a proven fix, ${n('suggestion')} suggestion(s). AI: ${r.ai}; cost $${(r.cost ?? 0).toFixed(4)}.${newFiles(r.dir).replace(/^(?=.)/, '\n')}`;
}

async function applyPatch(deps, dir, patch, id) {
  const check = await deps.exec('git', ['apply', '--check', '-'], { cwd: dir, input: patch });
  if (check.code !== 0) return problem(`The patch for ${id} does not apply cleanly to ${dir}: ${check.stderr.trim()}`);
  const r = await deps.exec('git', ['apply', '-'], { cwd: dir, input: patch });
  return r.code === 0 ? result(`Applied the fix for ${id} to the working tree in ${dir}. Review it with git diff.`) : problem(`git apply failed: ${r.stderr.trim()}`);
}

// The files git has under some paths (files or folders), relative to dir.
function filesUnder(dir, paths) {
  const all = (askGit(dir, 'ls-files', '-z').stdout ?? '').split('\0').filter(Boolean);
  const want = paths.map((p) => p.replace(/^\.\//, '').replace(/\/+$/, ''));
  const hit = all.filter((f) => want.some((q) => !q || q === '.' || f === q || f.startsWith(`${q}/`)));
  return hit.length ? hit : paths;
}

async function codeTool(deps, area, { path, base, pr, diff, agent, ai: aiFlag, whole = false, files = null, show = null, prove = null, start = null }) {
  const dir = resolve(deps.root, path ?? '.');
  if (!existsSync(dir)) return problem(`No such folder: ${dir}`);
  for (const f of [`latest/${area}.json`, 'runs']) ownPlace(deps.root, join('.wrkr', f)); // before the work, and what it costs, starts
  const unseen = pr || diff ? '' : newFiles(dir).replace(/^(?=.)/, '\n');
  // Who runs the AI: agent, key, endpoint, none. (Security scans without one; with one it also sorts
  // out false findings and reads every request handler for who may call it.)
  let ai = { source: 'none', label: 'no AI needed', env: {} };
  if (deps.resolveAi) {
    try { ai = aiForCode(await deps.resolveAi({ flag: agent ? `agent:${agent}` : aiFlag ?? null }), deps.env); } catch (e) { return { ...problem(e.message), exitCode: e.exitCode ?? 2 }; }
  } else if (area === 'review') ai = { source: agent ? 'agent' : 'auto', agent, label: agent ?? 'the review tool\'s own choice', env: agent ? { WRKR_AGENT: agent } : {} };
  // The team's written rules (AGENTS.md, CLAUDE.md, .cursorrules, Copilot/Cursor rules, REVIEW.md,
  // review.instructions), scoped to the changed files: passed to the review as its rules (cli/rules.js).
  let rulesCfg = null;
  if (area === 'review') { try { rulesCfg = (await import('./rules.js')).reviewConfigWithRules(dir, { base, pr }); } catch (e) { return { ...problem(`The team's rules cannot be given to the review, so it did not run: ${e.message}`), exitCode: 2 }; } }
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
    let data = null; try { data = JSON.parse(pack.stdout); } catch { /* below */ }
    if (data?.prompt) rulesCfg?.done();
    if (data?.prompt) return result(`No AI is set up for the wrkr review, so please do the review yourself: follow "instructions", read "prompt", and answer with JSON matching "output_schema". The free static results (checked facts, blast radius) are in "static". To have the wrkr run it instead: pass agent (e.g. "claude"), or run \`wrkr ai\`.${unseen}`, { handoff: true, ...data });
  }
  // What security suspects is tried on a copy of the project, when the code scanned is the code here; for a change on the
  // version before it too. Looking at a project starts nothing of it: that waits for the user's yes, or for a command they gave.
  const wanted = area === 'security' && ai.source !== 'none' && !pr && !diff;
  const copy = !wanted ? null : start || trusted(dir) ? (deps.alone ?? (await import('./verify/alone.js')).alone)(dir, { start, base: whole ? null : base ?? null, log: deps.log })
    : { why: 'that starts what the project brings. If you know this project, say yes to it once: wrkr trust. Or give --start' };
  let r;
  try { r = await runBinary(deps, area, args, { cwd: dir, input: diff, env: ai.env, answer: prove ?? copy?.ask }); } finally { rulesCfg?.done(); await copy?.stop?.(); }
  if (copy?.why && r.data?.details?.questions?.length) r.data.details.notes = [...(r.data.details.notes ?? []), `access: nothing was tried on a running copy: ${copy.why}`];
  if (r.missing) return problem(notInstalled(area));
  if (r.error) return problem(r.error);
  if (rulesCfg) r.data.rules = rulesCfg.sources;
  // The engine still gives a report when the AI answered nothing. That is not a review, so not a pass.
  const aiFailed = area === 'review' ? r.data.details?.ai_failed : null;
  if (aiFailed && aiFailed.failed === aiFailed.calls) return problem(`the AI did not answer (${ai.label}): ${aiFailed.error}. The change was not reviewed.`);
  // No AI: the review did not run. The few checks that need none (secrets, eval) still look at what changed.
  const noAi = area === 'review' && ai.source === 'none';
  if (noAi && !pr && !diff) {
    try { const { quickFindings, baseRef } = await import('./trust.js'); const quick = quickFindings(dir, base ?? baseRef(dir)); r.data.findings.push(...quick.findings); const had = new Set((r.data.details?.unchecked ?? []).map((u) => u.file)), more = quick.unchecked.filter((u) => !had.has(u.file)); if (more.length) r.data.details = { ...r.data.details, unchecked: [...r.data.details?.unchecked ?? [], ...more] }; } catch (e) { deps.log?.(`quick rules: ${e.message}`); }
  }
  // The project's own linters (ESLint, Ruff, Hadolint, Gitleaks) on the changed lines, folded in
  // without repeating what the review said (cli/linters.js).
  let lintLine = '';
  if (area === 'review' && !pr && !diff) {
    try {
      const L = deps.lint ? await deps.lint(dir, { base: r.data.target?.base ?? base, review: r.data.findings }) : (await import('./linters.js')).lintChange(dir, { base: r.data.target?.base ?? base, review: r.data.findings });
      r.data.findings.push(...L.findings);
      r.data.linters = { ran: L.ran, skipped: L.skipped };
      const theirs = L.skipped.filter((x) => x.needsYes).map((x) => x.tool);
      if (theirs.length) deps.log?.(`Not run: ${theirs.join(', ')}, which this project brings itself. If the user knows this project, they can say yes to it once: wrkr trust`);
      const parts = [...L.ran.map((x) => `${x.tool} ${x.kept} on changed lines${x.problems > x.kept ? ` (${x.problems} in the files)` : ''}`), ...L.skipped.map((x) => `${x.tool} not run (${x.why})`)];
      if (parts.length) lintLine = `\nLinters: ${parts.join('; ')}.${L.findings.length < L.ran.reduce((n, x) => n + x.kept, 0) ? ' Repeats of the review dropped.' : ''}`;
    } catch (e) { deps.log?.(`linters: ${e.message}`); }
  }
  saveLatest(deps.root, area, { target: pr ?? dir, result: r.data });
  // What the team said is no problem is no finding for whoever called either; it is named.
  const settled = settledIn(await deps.record?.(area, r.data, ai, { pr, noAi }), area);
  r.data.findings = settled.open(r.data.findings);
  Object.assign(r.data, settled.data);
  const heldText = settled.text.map((l) => `\n${l}`).join('');
  const rulesLine = rulesCfg?.sources.length ? `\nTeam rules used: ${rulesCfg.sources.map((x) => `${x.file}${x.scope !== 'all files' ? ` (${x.scope})` : ''}${x.base ? ' [base version]' : ''}`).join(', ')}.` : '';
  return result(`${summarizeCode(area, r.data, settled.summary)}${unseen}${heldText}${area === 'review' ? `\nAI: ${ai.label}.${noAi ? ' The AI review did not run: only what needs no AI was checked: secrets, eval, and calls and requests that this change breaks.' : ''}${aiFailed ? ` ${aiFailedLine(aiFailed)}` : ''}${rulesLine}${lintLine}` : ''}`, r.data);
}

// MCP resources: the latest report of each area.
export function resources(deps) {
  return AREAS.map((area) => ({
    name: `latest-${area}`,
    uri: `wrkr://report/${area}`,
    title: `Latest ${area} report`,
    description: `The latest ${area} result from this project (.wrkr/latest/${area}.json)`,
    read: () => readLatest(deps.root, area) ?? { area, none: true, hint: 'no run yet: call the matching tool first' },
  }));
}

