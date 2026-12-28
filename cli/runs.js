// Every check's result as one envelope, wrkr.report/v1, kept in .wrkr/runs/<id>.json.
// Findings carry file, line, severity, how it was checked
// and a fix when there is one; snippets are cut to 5 lines and whole files are never included.
import { hide } from '../engine/secrets/index.js';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { SEEN, addLearning, codeOf, deleteLearning, readLearnings } from './learnings.js';
import { undecidedCount } from '../engine/review/src/report/undecided.js';
import { walkthroughOf, assessmentOf } from './walkthrough.js';
import { ensureWrkrIgnore } from './trust.js';
import { inStandard } from './findings.js';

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

/** What we do with a package: only for development, imported at all, and the places that call what is broken in it, without their line numbers. */
const usedAs = ({ dev_only: dev = false, imported_by: by = [], call_sites: calls = [] }) => [dev, by.length > 0, calls.map((c) => c.replace(/:\d+(?= \(|$)/, '')).sort()];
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
    // (every id that one can be named by, for `security.ignore`)
    ...(f.dependency?.advisory ? { advisories: [f.dependency.advisory, ...f.dependency.aliases ?? []] } : {}),
    ...(f.fix ? { fix: Object.fromEntries(Object.entries({ description: f.fix.description, patch: f.fix.patch }).filter(([, v]) => typeof v === 'string')) } : {}),
    ...(snip(f.snippet ?? f.evidence) ? { snippet: snip(f.snippet ?? f.evidence) } : {}),
    // (A package is what it is, in whatever lock file it stands; what we do with it and how bad that is belongs to it.)
    [SEEN]: f.dependency ? { of: [f.dependency.ecosystem, f.dependency.package, f.dependency.version, f.dependency.advisory, f.severity, usedAs(f.dependency)], alone: true } : { of: f.evidence ?? f.snippet ?? null },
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
    // (what was measured, wherever it was: 4.4:1 and 1.1:1 are two things)
    [SEEN]: { of: [f.kind, [...new Set((f.occurrences ?? []).flatMap((o) => o.details ?? []))].sort(), f.evidence?.excerpt ?? null, f.evidence?.styles ?? null] },
  }));
}

function agentFindings(r) {
  return [...(r?.site ?? []), ...(r?.operability ?? [])].filter((c) => c.status === 'fail' || c.status === 'partial').map((c) => ({
    id: prefixed('agent-readiness', c.id), tool_id: `agent:${c.id}`, check: 'agent-readiness',
    severity: c.status === 'fail' ? 'medium' : 'low', title: c.title ?? c.id, message: c.fix ?? '', how_checked: 'checked on the live site',
    // (which site, and what was found there)
    ...(r.app ? { url: r.app } : {}), ...(c.evidence?.length ? { snippet: snip(c.evidence.join('\n')) } : {}), [SEEN]: { of: [c.status, c.evidence ?? []] },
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
export const gapsOf = (runs) => [['Dependencies not checked for known vulnerabilities', 'security'], ['What the review did not look at, or not to the end', 'review'], ['What the review did not check there', 'review', 'noted']]
  .map(([title, check, of = 'unchecked']) => [title, runs.filter((r) => r.check === check).flatMap((r) => uncheckedLines(r.details?.[of]))]).filter(([, l]) => l.length);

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

/** The findings of a check's own report, as every run keeps them. */
export function findingsOf(check, raw, standard = 'wcag22-aa') {
  const name = check === 'agent_readiness' ? 'agent-readiness' : check;
  if (name === 'review' || name === 'security' || name === 'verify') return codeFindings(name, raw);
  if (name === 'accessibility') return a11yFindings(raw?.report ?? raw, standard);
  return name === 'agent-readiness' ? agentFindings(raw?.result ?? raw) : [];
}

/**
 * What the team's reasons for earlier findings did to these: { held_back, shown_again } with the reason of each and why
 * it holds or no longer does (a held back one without `because` is the same finding in unchanged code), and
 * not_settled: why nobody could say whether they hold.
 */
export function settledOf(runs) {
  const all = runs.flatMap((r) => r.findings), list = (key) => all.filter((f) => f[key]).map((f) => ({ id: f.id, check: f.check, title: f.title, file: f.file ?? null, line: f.line ?? null, ...(f.url ? { url: f.url } : {}), learning: f[key].id, reason: f[key].reason, because: f[key].because ?? null, shown_by: f[key].line ?? null, ...(f[key].page ? { shown_on: f[key].page } : {}), ...(f[key].added ? { shown_by_this_change: f[key].added } : {}) }));
  const held = list('learned'), again = list('again'), failed = [...new Set(runs.map((r) => r.summary.learned_unasked).filter(Boolean))].join('; ');
  return { ...(held.length ? { held_back: held } : {}), ...(again.length ? { shown_again: again } : {}), ...(failed ? { not_settled: failed } : {}) };
}
/** The same in words, each by name with its place and the reason: [title, lines]. Every place that lists findings says this. */
export function settledParts({ held_back: held = [], shown_again: again = [], not_settled: failed = '' }) {
  const one = (h, says = '') => `${h.title}${h.file ? at(h) : h.url ? ` (${h.url})` : ''}: "${h.reason}"${says}${h.because ? ` ${h.because}${h.shown_by ? ` Shown by ${h.shown_by}${h.shown_on ? ` on ${h.shown_on}` : ''}${h.shown_by_this_change === true ? ', a line that this change itself brings' : h.shown_by_this_change ? '; whether this change brought it is not known' : ''}.` : ''}` : ''}`;
  return [
    ['Dismissed before, and shown again: the reason no longer holds', again.map((h) => one(h))],
    ['Held back: what your team said about an earlier finding holds for these too (wrkr learnings)', held.filter((h) => h.because).map((h) => one(h, ' holds here too.'))],
    ['Dismissed before, found again in unchanged code (wrkr learnings)', held.filter((h) => !h.because).map((h) => one(h))],
    ...(failed ? [['Whether the reasons your team gave for earlier findings hold', [`not settled (${failed}): what was dismissed before and is unchanged stays dismissed, everything else is shown`]]] : []),
  ].filter(([, lines]) => lines.length);
}

/**
 * Build one wrkr.report/v1 envelope (schema: engine/config/schema/wrkr-report-v1.json, the same
 * as the review engine's). raw is what the tool gave (kept in .wrkr/raw).
 * check: review | security | accessibility | agent_readiness (or agent-readiness) | verify.
 * status (internal): pass | fail | skipped | error; result: pass | fail | neutral.
 * findings: those of raw, when somebody has them already (with what each is to the letter: learnings.js `exactly`);
 * held: which of them are dismissed, and why (cli/held.js).
 */
export function makeRun({ root, check, raw, ai = { source: 'none' }, where = process.env.CI ? 'ci' : 'laptop', failOn = 'never', standard = 'wcag22-aa', pr = null, base = null, url = null, cost = null, status, note: note0, noAi = false, findings = findingsOf(check, raw, standard), held = null }) {
  const note = note0 ?? (noAi ? 'AI review not run (no AI); only what needs no AI was checked: secrets, eval, and calls and requests that this change breaks' : undefined);
  const name = check === 'agent_readiness' ? 'agent-readiness' : check;
  for (const f of findings) {
    if (held?.by.has(f)) { f.dismissed = true; f.learned = held.by.get(f); }
    if (held?.again.has(f)) f.again = held.again.get(f);
  }
  const learned = findings.filter((f) => f.learned).length;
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
  const undecided = name === 'review' ? raw?.details?.undecided ?? [] : [], noted = name === 'review' ? raw?.details?.noted ?? [] : [];
  const aiFailed = name === 'review' ? raw?.details?.ai_failed ?? null : null;
  const apart = name === 'review' ? raw?.details?.sides_not_compared ?? null : null, alone = name === 'review' ? raw?.details?.others_not_checked ?? null : null, first = (name === 'review' ? raw?.details?.first_look : name === 'verify' ? raw?.first_look : null) ?? null;
  const unused = name === 'security' ? (raw?.details?.unreachable ?? []).map((f) => ({ id: f.id, title: f.title, file: f.file ?? null, severity: f.severity })) : [];
  // verify that never ran the change has not verified it: say so wherever "nothing found" would stand
  const unproven = name === 'verify' && !open.length ? raw?.not_compared ?? { 'not run': 'your change was never run by this check', unseen: 'your change was not seen running in the browser' }[raw?.exercised?.state] ?? (raw?.read_only ? `checked read only: ${raw.read_only}` : undefined) : undefined;
  const st = status ?? (blocking ? 'fail' : noAi ? 'skipped' : 'pass');
  const also = undecided.length ? `, and ${undecidedCount(undecided.length)}` : '';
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
    result: unproven || (undecided.length && !blocking) ? 'neutral' : st === 'pass' ? 'pass' : st === 'fail' ? 'fail' : 'neutral',
    summary: {
      headline: note ? `${note}${also}` : (open.length ? `${open.length} finding${open.length === 1 ? '' : 's'}${blocking ? `, ${blocking} blocking` : ''}${name === 'verify' && raw?.read_only ? ', checked read only' : ''}${also}` : noneFound({ learned, unproven, undecided: undecided.length })),
      findings: open.length, bySeverity: by, blocking, fail_on: failOn, status: st,
      ...(note ? { note } : {}), ...(unproven ? { unproven } : {}), ...(undecided.length ? { undecided: undecided.length } : {}), ...(score != null ? { score } : {}), ...(learned ? { learned } : {}), ...(held?.failed ? { learned_unasked: held.failed } : {}), ...(notListed ? { less_important: notListed } : {}),
    },
    findings,
    ...(less.length ? { less } : {}),
    ...(walkthrough ? { walkthrough } : {}),
    ...(assessment ? { assessment } : {}),
    ...(undecided.length || noted.length || unchecked.length || unused.length || aiFailed || apart || alone || first || raw?.screens_not_checked || Object.keys(kept).length ? { details: { ...kept, ...(undecided.length ? { undecided } : {}), ...(noted.length ? { noted } : {}), ...(aiFailed ? { ai_failed: aiFailed } : {}), ...(apart ? { sides_not_compared: apart } : {}), ...(alone ? { others_not_checked: alone } : {}), ...(first ? { first_look: first } : {}), ...(unchecked.length ? { unchecked } : {}), ...(unused.length ? { unreachable: unused } : {}), ...(raw?.screens_not_checked ? { screens_not_checked: raw.screens_not_checked } : {}) } } : {}),
    ai: { source: src, agent: ai.agent ?? null, model: ai.model ?? null, label: ai.label ?? (src === 'none' ? 'no AI' : src) },
    cost: { usd: (cost?.usd ?? raw?.cost?.usd ?? raw?.cost?.total_usd ?? 0) + (held?.usd ?? 0), paid_by: src === 'agent' ? 'your plan' : src === 'key' || src === 'endpoint' ? 'your key' : 'nobody' },
    provenance: { where, branch: repo.branch },
  });
}
const SOURCES = ['agent', 'key', 'endpoint', 'none'];
/** What to say of checks that list no finding: the one place that does. `learned`: how many of them the team had answered; `undecided`: how many it could not decide; `unproven`: what stands against taking it as proof. */
export const noneFound = ({ learned = 0, undecided = 0, unproven = '' } = {}) => `${learned ? `nothing new found; ${learned} finding${learned === 1 ? '' : 's'} your team already answered` : undecided ? 'nothing certain found' : 'nothing found'}${undecided ? `, and ${undecidedCount(undecided)}` : ''}${unproven ? `, but ${unproven}` : ''}`;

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

/** The latest run of each check that ran. */
export function latestRuns(root) {
  const latest = {};
  for (const r of listRuns(root)) if (r.summary.status !== 'skipped') latest[r.check] = r;
  return Object.values(latest);
}

/** Findings of the latest run of each check, dismissed ones marked. */
export function latestFindings(root) {
  const known = new Map(readLearnings(root).map((l) => [l.id, l]));
  // (Dismissed because of a learning that somebody took back since: open again.)
  return latestRuns(root).flatMap((r) => r.findings.map(({ dismissed, ...f }) => {
    const l = dismissed && known.get(f.learned?.id);
    return { check: r.check, ...f, run: r.id, state: l ? 'dismissed' : 'open', ...(l ? { dismissed: { reason: l.reason, at: l.at ?? null } } : {}) };
  }));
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

/**
 * Not a problem here: the finding of the latest run is kept with its reason and its code (.wrkr/learnings.json,
 * committed), so that it stays dismissed and one the reason holds for too is held back. `learning` is null when no
 * latest run has it.
 */
export function dismiss(root, id, reason, { by = null } = {}) {
  const finding = latestFindings(root).find((f) => f.id === id || f.tool_id === id);
  if (!finding) return { learning: null };
  const run = listRuns(root).find((r) => r.id === finding.run), kept = run.findings.find((f) => f.id === finding.id);
  // (The code of a pull request that was only fetched is not in the files here.)
  const learning = addLearning(root, kept, reason, { by, code: run.target?.pr ? null : codeOf(root, kept) });
  Object.assign(kept, { dismissed: true, learned: { id: learning.id, reason } });
  delete kept.again;
  saveRun(root, run);
  return { learning };
}

/** Taken back: it is a problem again, and what was learned from it is forgotten. */
export function reopen(root, id) {
  const learned = latestFindings(root).find((f) => f.id === id)?.learned;
  if (learned) deleteLearning(root, learned.id);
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
  const gaps = r.check === 'security' && r.details?.unchecked?.length ? ', some dependencies not checked' : found && r.summary.undecided ? `, and ${undecidedCount(r.summary.undecided)}` : '';
  return `${name}: ${found || noneFound(r.summary)}${r.summary.blocking ? `, ${r.summary.blocking} blocking` : ''}${r.summary.score != null ? `, score ${r.summary.score}/100` : ''}${gaps}`;
}
