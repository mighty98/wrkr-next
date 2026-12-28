// What the local page (cli/ui.js) knows: what changed, the runs, what they found, the settings. Everything is
// read when it is asked for; nothing is kept in between. What needs git stands apart, because git takes its time.
import { readFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { basename, join, relative } from 'node:path';
import { loadConfig, setConfig, CHECKS } from '#config';
import { listJobs, readJob } from './jobs.js';
import { latestFindings, listRuns, uncheckedLines, unsure, aiFailedLine, asideTexts, keptAt, openTexts } from './runs.js';
import { readLearnings } from './learnings.js';
import { resolveScope } from './scope.js';
import { baseRef } from './verify/git.js';
import { ownApp } from './verify/apps.js';
import { readFix } from './fixes.js';

const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const git = (root, args) => new Promise((ok) => { execFile('git', args, { cwd: root, windowsHide: true, maxBuffer: 64 * 1024 * 1024 }, (e, out) => ok(e ? null : out.trim())); });
const startOf = (root, base) => (base ? git(root, ['merge-base', base, 'HEAD']) : null);

/** What a run would look at now: what changed since this work left its base, and how many lines came and went. */
export async function change(root) {
  let scope;
  try { scope = resolveScope({ root, config: loadConfig(root).effective, baseRef, env: {} }); } catch (e) { scope = { mode: 'whole', why: e.message }; }
  const [branch, from] = await Promise.all([git(root, ['rev-parse', '--abbrev-ref', 'HEAD']), startOf(root, scope.base)]);
  const counts = new Map(((from && await git(root, ['diff', '--numstat', '--no-renames', '--ignore-cr-at-eol', from])) || '').split('\n').filter(Boolean).map((l) => { const [added, removed, ...p] = l.split('\t'); return [p.join('\t'), { added: Number(added) || 0, removed: Number(removed) || 0 }]; }));
  const app = ownApp(root, (scope.files ?? []).map((f) => f.path));
  return { branch, app: app && { said: app.said.replaceAll('`', ''), barred: app.barred }, auto: scope.mode, why: scope.why, base: scope.base ?? null, changed: (scope.files ?? []).map((f) => ({ ...f, ...counts.get(f.path) })), changeOk: !!scope.base || scope.mode === 'change' };
}

/** The lines that changed in one file, without what stands around them. */
export async function diffOf(root, path) {
  const from = await startOf(root, baseRef(root)), whole = join(root, path);
  if (!from || relative(root, whole).startsWith('..')) return [];
  const text = await git(root, ['diff', '--unified=0', '--no-renames', '--ignore-cr-at-eol', '--no-color', from, '--', path]);
  if (!text) return await git(root, ['ls-files', '--others', '--exclude-standard', '--', path]) ? readFileSync(whole, 'utf8').split('\n').map((line) => ({ sign: '+', line })) : [];
  const lines = text.split('\n');
  return lines.slice(lines.findIndex((l) => l.startsWith('@@'))).filter((l) => /^[-+@]/u.test(l)).map((l) => (l.startsWith('@@') ? { sign: '@', line: /\+(\d+)/u.exec(l)?.[1] ?? '' } : { sign: l[0], line: l.slice(1) }));
}

const nameOf = (id) => id.replace('-', '_');
/** A run in the background, without its event log. */
const brief = ({ events, logFile, root, found, ...job }) => ({ ...job, found: found.slice(-5) });
export const jobs = (root) => listJobs(root).map(brief);
/** One run with what it said so far, line by line. (Its progress events are for programs.) */
export function job(root, id) {
  const j = readJob(root, id);
  if (!j) return null;
  let said = '';
  try { said = readFileSync(j.logFile, 'utf8'); } catch { /* it has said nothing yet */ }
  return { ...brief(j), lines: said.split(/\r?\n/u).filter((l) => l.trim() && !l.startsWith('{"t":')).slice(-400) };
}

/** The line a finding points at, as it is in the file now. */
function lineAt(root, f) {
  if (!f.file || !f.line) return null;
  try { return readFileSync(join(root, f.file), 'utf8').split(/\r?\n/u)[f.line - 1]?.trim() || null; } catch { return null; }
}

/** The project, the runs, the findings, the settings. */
export function state(root) {
  const cfg = loadConfig(root), eff = cfg.effective, learned = readLearnings(root);
  const all = listJobs(root), last = {};
  for (const r of listRuns(root)) last[r.check] = r;
  const writing = new Map(all.filter((j) => j.args[0] === 'fix').reverse().map((j) => [j.args[1], brief(j)]));
  const findings = latestFindings(root).filter((f) => !f.merged_into).map((f) => {
    const fix = readFix(root, f.id);
    return { ...f, at: last[f.check]?.created_at ?? null, code: f.snippet ?? lineAt(root, f), writing: writing.get(f.id) ?? null, kept: fix && { label: fix.label, why: fix.why ?? null, explanation: fix.explanation ?? null, steps: fix.steps ?? [], diff: fix.diff ?? fix.patch ?? '', taken: fix.taken ?? null } };
  });
  return {
    version: VERSION,
    project: { name: basename(root), root },
    defaults: {
      url: eff.accessibility?.urls?.find((u) => /^https?:/iu.test(u)) ?? eff.agent_readiness?.url ?? process.env.WRKR_PREVIEW_URL ?? '',
      start: process.env.WRKR_VERIFY_START ?? '',
      checks: CHECKS.filter((k) => eff[k]?.enabled !== false),
    },
    last: Object.values(last).map((r) => ({ id: r.id, check: nameOf(r.check), at: r.created_at, status: r.summary.status, says: r.summary.headline, unproven: unsure(r.summary), findings: r.summary.findings, blocking: r.summary.blocking, ai: r.ai?.source === 'none' ? null : r.ai?.label ?? null, overview: r.walkthrough?.overview ?? null, why: r.details?.aside?.find((x) => x.rests)?.why ?? null, gaps: [...uncheckedLines(r.details?.unchecked), ...(r.details?.ai_failed ? [aiFailedLine(r.details.ai_failed)] : []), ...openTexts(r.details?.open ?? [], 20, keptAt(r)), ...asideTexts((r.details?.aside ?? []).filter((x) => !x.rests), 20, keptAt(r)).flatMap(([title, l]) => l.map((x) => `${title}: ${x}`))] })),
    // (Nobody has to do anything about these: what the security check would harden, and how many less important things
    // the review noticed, which it only lists when asked to: cli/runs.js.)
    small: last.security?.less ?? [], not_listed: last.review?.summary?.less_important ?? 0,
    jobs: all.map(brief), findings, learned,
    settings: { file: cfg.file ? relative(root, cfg.file) : null, values: eff, written: cfg.config, problems: [...cfg.errors, ...cfg.warnings].map((p) => p.message) },
  };
}

/** Writes one setting: "review.enabled" to true. `null` goes back to what we suggest. */
export function setSetting(root, name, value) { setConfig(root, String(name).split('.'), value); }
