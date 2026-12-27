// Every check's result as one envelope, wrkr.report/v1, kept in .wrkr/runs/<id>.json.
// Findings carry file, line, severity, how it was checked
// and a fix when there is one; snippets are cut to 5 lines and whole files are never included.
import { hide } from '../engine/secrets/index.js';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { addLearning, applyLearnings, deleteLearning, readLearnings } from './learnings.js';
import { walkthroughOf, assessmentOf } from './walkthrough.js';
import { ensureWrkrIgnore } from './trust.js';
import { inStandard } from './findings.js';
import { openOf, openText, seenText } from './verify/answers.js';
export { openText, seenText };
/** Of a summary: is there something of the change nobody can answer for? */
export const unsure = (s) => ['unproven', 'seen', 'beside', 'cut', 'partly', 'differs', 'unjudged', 'hidden'].some((k) => s?.[k]);

export const SCHEMA = 'wrkr.report/v1';
export const CHECKS = ['review', 'security', 'accessibility', 'agent-readiness', 'verify'];
export const SEVERITIES = ['info', 'low', 'medium', 'high', 'critical'];
const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

export const runsDir = (root) => join(root, '.wrkr', 'runs');

const snip = (s) => (typeof s === 'string' && s ? s.split(/\r?\n/).slice(0, 5).join('\n').slice(0, 600) : undefined);
const IMPACT = { critical: 'critical', serious: 'high', moderate: 'medium', minor: 'low' };

function repoInfo(root) {
  const g = (a) => { const r = spawnSync('git', a, { cwd: root, encoding: 'utf8', windowsHide: true }); return r.status === 0 ? r.stdout.trim() || null : null; };
  const remote = g(['remote', 'get-url', 'origin']);
  return { remote: remote?.replace(/\/\/[^@/]+@/, '//') ?? null, sha: g(['rev-parse', 'HEAD']), branch: g(['rev-parse', '--abbrev-ref', 'HEAD']) };
}

/** Findings of a review / security tool JSON (docs/MCP.md) in the envelope's shape. */
const clean = (s) => String(s).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'x';
export const prefixed = (check, id) => (new RegExp(`^${check}:`).test(String(id)) ? String(id) : `${check}:${clean(String(id).replace(/^[a-z-]+:/, ''))}`);

function codeFindings(check, data) {
  return (data?.findings ?? []).map((f) => ({
    id: prefixed(check, f.id ?? f.fingerprint ?? createHash('sha1').update(JSON.stringify([f.file, f.line, f.title])).digest('hex').slice(0, 12)),
    tool_id: f.id ?? null,
    check,
    ...((f.file ?? f.path) ? { file: f.file ?? f.path } : {}),
    ...(Number.isInteger(f.line ?? f.start_line) && (f.line ?? f.start_line) > 0 ? { line: f.line ?? f.start_line } : {}),
    severity: SEVERITIES.includes(f.severity) ? f.severity : 'info',
    title: f.title ?? f.rule ?? 'finding',
    message: f.message ?? f.body ?? f.description ?? '',
    ...(check === 'review' && f.kind ? { kind: f.kind } : {}),
    how_checked: f.how_checked ?? f.status ?? (typeof f.confidence === 'string' ? f.confidence : f.verified ? 'verified' : 'suspected'),
    ...(f.rule ? { rule: f.rule } : {}),
    ...(f.fix ? { fix: Object.fromEntries(Object.entries({ description: f.fix.description, patch: f.fix.patch }).filter(([, v]) => typeof v === 'string')) } : {}),
    ...(snip(f.snippet ?? f.evidence) ? { snippet: snip(f.snippet ?? f.evidence) } : {}),
    // (Test & verify: the screen, the test that reproduces it, and what base and head did.)
    ...(check === 'verify' && f.url ? { url: f.url } : {}),
    ...(check === 'verify' && f.repro ? { repro: f.repro } : {}),
    ...(check === 'verify' && f.evidence && typeof f.evidence === 'object' ? { evidence: f.evidence } : {}),
  }));
}

function a11yFindings(report, standard) {
  return (report?.findings ?? []).map((f) => ({
    id: prefixed('accessibility', f.fingerprint),
    tool_id: f.fingerprint,
    check: 'accessibility',
    ...(f.source?.file ? { file: f.source.file } : {}),
    ...(f.source?.line > 0 ? { line: f.source.line } : {}),
    url: f.occurrences?.[0]?.page ?? f.states?.[0] ?? null,
    rule: f.rule,
    severity: IMPACT[f.impact] ?? (f.kind === 'fail' ? 'high' : 'low'),
    title: f.explanation?.title ?? f.rule,
    message: `${f.kind === 'fail' ? 'Fails' : 'Review against'} WCAG ${(f.sc ?? []).join(', ') || '(best practice)'}: ${f.locator}`,
    how_checked: f.kind === 'fail' ? 'measured in a browser' : 'needs a person to confirm',
    kind: f.kind,
    ...(f.level ? { level: f.level } : {}),
    ...(inStandard(f.level, standard) ? {} : { above_standard: true }),
    ...(snip(f.evidence?.excerpt) ? { snippet: snip(f.evidence.excerpt) } : {}),
  }));
}

function agentFindings(r) {
  return [...(r?.site ?? []), ...(r?.operability ?? [])].filter((c) => c.status === 'fail' || c.status === 'partial').map((c) => ({
    id: prefixed('agent-readiness', c.id), tool_id: `agent:${c.id}`, check: 'agent-readiness',
    severity: c.status === 'fail' ? 'medium' : 'low', title: c.title ?? c.id, message: c.fix ?? '', how_checked: 'checked on the live site',
  }));
}

const rank = (s) => SEVERITIES.indexOf(s);

/**
 * What the security check or the review did not look at (details.unchecked of its report: { file, ecosystem,
 * reason, packages }), one line per reason. Nothing found and nothing looked at are not the same.
 */
export function uncheckedLines(list) {
  const some = (v, n) => (v.length > n ? `${v.slice(0, n).join(', ')} and ${v.length - n} more` : v.join(', '));
  const by = new Map();
  for (const u of Array.isArray(list) ? list : []) {
    const e = by.get(u.reason) ?? by.set(u.reason, { files: new Set(), packages: new Set() }).get(u.reason);
    e.files.add(u.file);
    for (const p of u.packages ?? []) e.packages.add(p);
  }
  return [...by].map(([why, e]) => `${some([...e.files], 3)}: ${why}${e.packages.size ? ` (${e.packages.size} package${e.packages.size === 1 ? '' : 's'}: ${some([...e.packages].sort(), 8)})` : ''}`);
}

/** The same of several runs, each check under a title of its own: [title, lines]. */
export const gapsOf = (runs) => [['Dependencies not checked for known vulnerabilities', 'security'], ['What the review did not look at, or not to the end', 'review']]
  .map(([title, check]) => [title, runs.filter((r) => r.check === check).flatMap((r) => uncheckedLines(r.details?.unchecked))]).filter(([, l]) => l.length);

/** Some of the review's AI calls failed (when all did, there is no review: cli/mcp-tools.js). */
export const notListedLine = (n) => `${n} less important thing${n === 1 ? '' : 's'} in the review ${n === 1 ? 'is' : 'are'} not listed: nothing breaks. See ${n === 1 ? 'it' : 'them'} with --show all, or "show: all" under review in .wrkr.yml.`;
export const aiFailedLine = (f) => `${f.failed} of ${f.calls} AI calls failed (${f.error}): part of the change may not have been reviewed.`;

/** Known vulnerabilities in packages the code never imports: not problems, but not hidden either. '' when none. */
export function unusedLine(list) {
  const n = Array.isArray(list) ? list.length : 0;
  if (!n) return '';
  const packages = [...new Set(list.map((f) => String(f.title).split(':')[0]))];
  return `Not counted: ${n} known vulnerabilit${n === 1 ? 'y' : 'ies'} in packages your code never imports (${packages.slice(0, 5).join(', ')}${packages.length > 5 ? `, and ${packages.length - 5} more` : ''}). --json lists them.`;
}

const at = (f) => (f.file ? ` (${f.file}${f.line ? `:${f.line}` : ''})` : '');
/** What neither the reading of the code nor a run settled, each with why: for a person to look at, never findings. */
export const questionLines = (list) => (list ?? []).map((q) => `${q.title}${at(q)}: ${q.message}`);
export const QUESTIONS = 'Not settled (nobody could tell from the code or a run; please look)';
/** Settings that would make an attack harder: advice, not problems. One line per kind. */
export function adviceLines(list) {
  const by = new Map();
  for (const f of list ?? []) by.set(f.title, [...(by.get(f.title) ?? []), `${f.file}${f.line ? `:${f.line}` : ''}`]);
  return [...by].map(([title, places]) => `${title} (${places.slice(0, 3).join(', ')}${places.length > 3 ? ` and ${places.length - 3} more` : ''})`);
}
export const ADVICE = 'Advice (hardening; not counted as problems)';
/** What the reading dropped, so that nothing is gone without a word. '' when nothing was. */
export const droppedLine = (list) => (list?.length ? `Dropped: ${list.length} the engine named and the reading of the code found harmless (${[...new Set(list.map((f) => f.title))].slice(0, 4).join(', ')}). --json says why for each.` : '');
/** What an AI did with the findings, and how far its reading of the request handlers got; '' when there was none. */
export const accessLine = (details) => (details?.notes ?? []).filter((n) => /^(findings:|access:|AI triage stopped)/.test(n)).join('\n');

/** Is a finding blocking under this check's fail_on (from .wrkr.yml)? */
export function blocks(f, failOn) {
  if (!failOn || failOn === 'never' || (f.check === 'review' && f.kind === 'less')) return false;
  if (f.check === 'accessibility') {
    if (f.above_standard) return false;
    if (failOn === 'fail') return f.kind === 'fail';
    if (failOn === 'review') return true;
    const want = IMPACT[failOn];
    return want ? rank(f.severity) >= rank(want) : false;
  }
  return rank(f.severity) >= rank(failOn);
}

/**
 * Build one wrkr.report/v1 envelope (schema: engine/config/schema/wrkr-report-v1.json, the same
 * as the review engine's). raw is what the tool gave (kept in .wrkr/raw).
 * check: review | security | accessibility | agent_readiness (or agent-readiness) | verify.
 * status (internal): pass | fail | skipped | error; result: pass | fail | neutral.
 */
export function makeRun({ root, check, raw, ai = { source: 'none' }, where = process.env.CI ? 'ci' : 'laptop', failOn = 'never', standard = 'wcag22-aa', pr = null, base = null, url = null, cost = null, status, note: note0, noAi = false }) {
  const note = note0 ?? (noAi ? 'AI review not run (no AI); only what needs no AI was checked: secrets, eval, and calls and requests that this change breaks' : undefined);
  const name = check === 'agent_readiness' ? 'agent-readiness' : check;
  let findings = [];
  if (name === 'review' || name === 'security' || name === 'verify') findings = codeFindings(name, raw);
  else if (name === 'accessibility') findings = a11yFindings(raw?.report ?? raw, standard);
  else if (name === 'agent-readiness') findings = agentFindings(raw?.result ?? raw);
  // What this repository learned from dismissals (.wrkr/learnings.json): matching findings arrive dismissed.
  const learned = root ? applyLearnings(findings, readLearnings(root)) : 0;
  const open = findings.filter((f) => !f.dismissed);
  const by = Object.fromEntries(SEVERITIES.map((s) => [s, open.filter((f) => f.severity === s).length]).filter(([, n]) => n));
  const blocking = open.filter((f) => blocks(f, failOn)).length;
  const less = (name === 'security' ? (raw?.details?.hardening ?? []).filter((f) => f.ai) : []).map((f) => ({ file: f.file, line: f.line, title: f.title, message: f.message }));
  const notListed = name === 'review' && raw?.details?.show === 'brief' ? raw.details.less_important ?? 0 : 0;   // the less important things of a review: how many, not which
  const walkthrough = name === 'review' ? walkthroughOf(raw) : null;
  const assessment = name === 'review' ? assessmentOf(raw) : null;
  const place = (f) => ({ id: f.id, title: f.title, file: f.file ?? null, line: f.line ?? null });
  const security = name === 'security' ? {
    questions: (raw?.details?.questions ?? []).filter((q) => q.ai).map((q) => ({ ...place(q), message: q.message, ...(q.ai.confidence != null ? { confidence: q.ai.confidence } : {}) })),
    advice: (raw?.details?.hardening ?? []).filter((f) => !f.ai).map(place),
    dropped: (raw?.details?.dismissed ?? []).map((f) => ({ ...place(f), why: f.ai?.run ?? f.ai?.reason ?? null, ...(f.ai?.stopped_by ? { stopped_by: f.ai.stopped_by } : {}) })), notes: raw?.details?.notes ?? [],
  } : {};
  const kept = Object.fromEntries(Object.entries(security).filter(([, v]) => v.length));
  const unchecked = name === 'security' || name === 'review' ? raw?.details?.unchecked ?? [] : [];
  const aiFailed = name === 'review' ? raw?.details?.ai_failed ?? null : null;
  const apart = name === 'review' ? raw?.details?.sides_not_compared ?? null : null, alone = name === 'review' ? raw?.details?.others_not_checked ?? null : null, first = (name === 'review' ? raw?.details?.first_look : name === 'verify' ? raw?.first_look : null) ?? null;
  const unused = name === 'security' ? (raw?.details?.unreachable ?? []).map((f) => ({ id: f.id, title: f.title, file: f.file ?? null, severity: f.severity })) : [];
  // verify that never ran the change has not verified it: say so wherever "nothing found" would stand
  const unproven = name === 'verify' && !open.length ? raw?.not_compared ?? { 'not run': 'your change was never run by this check', unseen: 'your change was not seen running in the browser' }[raw?.exercised?.state] ?? (raw?.read_only ? `checked read only: ${raw.read_only}` : undefined) : undefined;
  // Nor has it where part of the changed lines never ran, or was not compared (`partly`). Or it is checked; but there is a
  // value at which the versions differ that nobody was seen to reach, lines could not be judged, or what they call has cases
  // that were never met, or a part of a page was not looked into, and nobody should have to open the details to learn that.
  // What was seen to differ and is no finding is counted beside the findings as well, and where the check came to a stop
  // before its end that stands there too (`cut`). Open is neither: whoever has nothing found and something open has not passed.
  const all = name === 'verify' ? openOf(raw?.lines ?? [], raw?.unread, raw) : {}, rest = !open.length && !unproven ? all : { ...Object.fromEntries(['seen', 'meant', 'beside'].filter((k) => all[k]).map((k) => [k, all[k]])), ...(open.length && name === 'verify' && raw?.not_compared ? { cut: raw.not_compared } : {}) };
  const st = status ?? (blocking ? 'fail' : noAi ? 'skipped' : 'pass');
  const id = `${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}-${name}-${randomBytes(3).toString('hex')}`;
  const repo = repoInfo(root);
  const src = SOURCES.includes(ai.source) ? ai.source : 'none';
  const score = name === 'agent-readiness' ? (raw?.result?.score ?? raw?.score) : undefined;
  // kept, posted and sent to a server: no secret of the code or of a page in it
  return hide({
    schema: SCHEMA, id, check: name,
    tool: { name: 'thewrkr', version: VERSION },
    target: { path: root, repo: repo.remote, base: base ?? raw?.target?.base ?? null, head: repo.sha, pr: pr ?? null, url: url ?? raw?.target?.url ?? null },
    created_at: new Date().toISOString(),
    result: unproven || (!open.length && (rest.partly || rest.seen || rest.beside)) ? 'neutral' : st === 'pass' ? 'pass' : st === 'fail' ? 'fail' : 'neutral',
    summary: {
      headline: note ?? (open.length ? `${open.length} finding${open.length === 1 ? '' : 's'}${blocking ? `, ${blocking} blocking` : ''}${name === 'verify' && raw?.read_only ? ', checked read only' : ''}${seenText(rest)}` : unproven ? `nothing found, but ${unproven}${seenText(rest)}` : openText(rest) ?? 'nothing found'),
      findings: open.length, bySeverity: by, blocking, fail_on: failOn, status: st,
      ...(note ? { note } : {}), ...(unproven ? { unproven } : {}), ...rest, ...(score != null ? { score } : {}), ...(learned ? { learned } : {}), ...(notListed ? { less_important: notListed } : {}),
    },
    findings,
    ...(less.length ? { less } : {}),
    ...(walkthrough ? { walkthrough } : {}),
    ...(assessment ? { assessment } : {}),
    ...(unchecked.length || unused.length || aiFailed || apart || alone || first || raw?.screens_not_checked || Object.keys(kept).length ? { details: { ...kept, ...(aiFailed ? { ai_failed: aiFailed } : {}), ...(apart ? { sides_not_compared: apart } : {}), ...(alone ? { others_not_checked: alone } : {}), ...(first ? { first_look: first } : {}), ...(unchecked.length ? { unchecked } : {}), ...(unused.length ? { unreachable: unused } : {}), ...(raw?.screens_not_checked ? { screens_not_checked: raw.screens_not_checked } : {}) } } : {}),
    ai: { source: src, agent: ai.agent ?? null, model: ai.model ?? null, label: ai.label ?? (src === 'none' ? 'no AI' : src) },
    cost: { usd: cost?.usd ?? raw?.cost?.usd ?? raw?.cost?.total_usd ?? 0, paid_by: src === 'agent' ? 'your plan' : src === 'key' || src === 'endpoint' ? 'your key' : 'nobody' },
    provenance: { where, branch: repo.branch },
  });
}
const SOURCES = ['agent', 'key', 'endpoint', 'none'];

export function saveRun(root, run, raw) {
  ensureWrkrIgnore(root);
  mkdirSync(runsDir(root), { recursive: true });
  writeFileSync(join(runsDir(root), `${run.id}.json`), JSON.stringify(run, null, 1));
  if (raw !== undefined) { mkdirSync(join(root, '.wrkr', 'raw'), { recursive: true }); writeFileSync(join(root, '.wrkr', 'raw', `${run.id}.json`), JSON.stringify(hide(raw))); }
  return run;
}

export function listRuns(root) {
  const d = runsDir(root);
  if (!existsSync(d)) return [];
  return readdirSync(d).filter((f) => f.endsWith('.json')).sort().map((f) => { try { return JSON.parse(readFileSync(join(d, f), 'utf8')); } catch { return null; } }).filter((r) => r?.schema === SCHEMA);
}

/** Findings of the latest run of each check, dismissed ones marked. */
export function latestFindings(root) {
  const latest = {};
  for (const r of listRuns(root)) if (r.summary.status !== 'skipped') latest[r.check] = r;
  const dismissed = readDismissed(root), known = new Set(readLearnings(root).map((l) => l.id));
  // (Dismissed because of a learning that somebody took back since: open again.)
  const off = (f) => dismissed[f.id] || (f.dismissed && !(f.learned && !known.has(f.learned.id)));
  return Object.values(latest).flatMap((r) => r.findings.map((f) => ({ check: r.check, ...f, run: r.id, state: off(f) ? 'dismissed' : 'open', ...(dismissed[f.id] ? { dismissed: dismissed[f.id] } : {}) })));
}

// The findings a person was just shown, in order, so `wrkr fix 2` means the second one on screen.
const listFile = (root) => join(root, '.wrkr', 'last-list.json');
export function rememberList(root, ids) {
  try { mkdirSync(join(root, '.wrkr'), { recursive: true }); writeFileSync(listFile(root), JSON.stringify(ids)); } catch { /* read-only checkout: numbers fall back to the global order */ }
}
export function lastList(root) {
  try { const ids = JSON.parse(readFileSync(listFile(root), 'utf8')); return Array.isArray(ids) && ids.length ? ids : null; } catch { return null; }
}
/** The finding whose id (or check-prefixed id) is `id` or starts with it. { id } | { ambiguous: n } | {}. */
export function matchId(findings, id) {
  const full = (f) => [f.id, f.tool_id, f.check && f.tool_id ? `${f.check}:${f.tool_id}` : null].filter(Boolean);
  const exact = findings.find((f) => full(f).includes(id));
  if (exact) return { id: exact.id };
  const hits = [...new Set(findings.filter((f) => full(f).some((x) => x.startsWith(id))).map((f) => f.id))];
  return hits.length === 1 ? { id: hits[0] } : hits.length > 1 ? { ambiguous: hits.length } : {};
}

const dismissedFile = (root) => join(root, '.wrkr', 'dismissed.json');
export function readDismissed(root) { try { return JSON.parse(readFileSync(dismissedFile(root), 'utf8')); } catch { return {}; } }
/**
 * Not a problem here: remembered by id (.wrkr/dismissed.json) and learned as a pattern
 * (.wrkr/learnings.json, committed) so findings like it in that folder are skipped too.
 */
export function dismiss(root, id, reason, { by = null } = {}) {
  const all = readDismissed(root);
  all[id] = { reason, at: new Date().toISOString() };
  mkdirSync(join(root, '.wrkr'), { recursive: true });
  writeFileSync(dismissedFile(root), JSON.stringify(all, null, 1));
  const finding = latestFindings(root).find((f) => f.id === id || f.tool_id === id);
  const learning = finding ? addLearning(root, finding, reason, { by }) : null;
  return { ...all[id], learning };
}

/** Taken back: it is a problem again, and what was learned from it is forgotten. */
export function reopen(root, id) {
  const all = readDismissed(root), finding = latestFindings(root).find((f) => f.id === id);
  delete all[id];
  writeFileSync(dismissedFile(root), JSON.stringify(all, null, 1));
  for (const l of readLearnings(root)) if (l.fingerprint === id || l.id === finding?.learned?.id) deleteLearning(root, l.id);
}

/** One-line summary of a run, for people. */
export function runLine(r) {
  const name = { review: 'Code review', security: 'Security', accessibility: 'Accessibility', 'agent-readiness': 'Agent readiness', verify: 'Test & verify' }[r.check] ?? r.check;
  if (r.summary.status === 'skipped' || r.summary.status === 'error') return `${name}: ${r.summary.status === 'skipped' ? 'skipped' : 'could not run'}${r.summary.note ? `: ${r.summary.note}` : ''}`;
  // as listed: what was joined to another finding is not counted again, only said when that one is another check's
  const all = r.findings?.filter((f) => !f.dismissed), ids = new Set(all?.map((f) => f.id)), mine = all?.filter((f) => !f.merged_into), away = all?.filter((f) => f.merged_into && !ids.has(f.merged_into)).length ?? 0;
  const joined = all && mine.length < all.length, n = joined ? mine.length : r.summary.findings, count = joined ? Object.groupBy(mine, (f) => f.severity) : r.summary.bySeverity;
  const by = SEVERITIES.slice().reverse().filter((s) => count[s]).map((s) => `${count[s].length ?? count[s]} ${s}`).join(', ');
  const found = [n ? `${n} problem${n === 1 ? '' : 's'} (${by})` : '', away ? `${away} ${n ? 'more' : `problem${away === 1 ? '' : 's'}`} joined to what another check found` : ''].filter(Boolean).join(', ');
  const gaps = r.check === 'security' && r.details?.unchecked?.length ? ', some dependencies not checked' : '';
  return `${name}: ${found ? `${found}${seenText(r.summary)}` : r.summary.unproven ? `nothing found, but ${r.summary.unproven}${seenText(r.summary)}` : openText(r.summary) ?? 'nothing found'}${r.summary.blocking ? `, ${r.summary.blocking} blocking` : ''}${r.summary.score != null ? `, score ${r.summary.score}/100` : ''}${gaps}`;
}
