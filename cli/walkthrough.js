// The walkthrough at the top of the one PR summary of `--post`: what the change
// does in 2-4 plain sentences, a per-file table of what changed and why (collapsed beyond 10 files) and the risk areas from the
// blast radius. All of it comes from the code review's own model call (engine/review writes
// summary.walkthrough per reviewed part), so it costs nothing extra.
import { ours, own } from '../engine/secrets/index.js';

const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : null);
const arr = (v) => (Array.isArray(v) ? v : []);
const str = (v) => (typeof v === 'string' ? v.trim() : '');
const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : null);
const code = (t) => `\`${String(t).replace(/`/g, "'")}\``;
const listed = (xs, max) => xs.slice(0, max).map(code).join(', ') + (xs.length > max ? ` and ${xs.length - max} more` : '');
const cell = (t) => String(t).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
export const OPEN_FILES = 10;

const sentences = (t) => t.replace(/\s+/g, ' ').trim().split(/(?<=[.!?])\s+(?=[A-Z`"'(])/).map((s) => s.trim()).filter(Boolean);

export function overviewOf(summaries) {
  const parts = summaries.map(sentences).filter((p) => p.length);
  const picked = [];
  for (const p of parts) if (picked.length < 4) picked.push(p[0]);
  const target = parts.length === 1 ? 4 : 2; // a one-part change keeps its own sentences
  for (let d = 1; picked.length < target && parts.some((p) => p.length > d); d++) for (const p of parts) if (picked.length < 4 && p[d]) picked.push(p[d]);
  return picked.map((s) => (/[.!?]$/.test(s) ? s : `${s}.`)).join(' ');
}

export function risksOf(blast) {
  const b = obj(blast);
  if (!b) return [];
  const risks = [], files = new Map(), sites = new Map();
  for (const c of arr(b.callers).map(obj)) {
    if (!c || c.in_pr === true || c.test === true || !str(c.symbol) || !str(c.file)) continue;
    files.set(c.symbol, (files.get(c.symbol) ?? new Set()).add(c.file));
    sites.set(c.symbol, (sites.get(c.symbol) ?? 0) + 1);
  }
  for (const [s, fs] of [...files].sort((x, y) => sites.get(y[0]) - sites.get(x[0])).slice(0, 3)) {
    const n = sites.get(s);
    risks.push(ours`${code(s)} changed and is called from ${own(n)} ${n === 1 ? own('place') : own('places')} outside this change, in ${listed([...fs], 3)}.`);
  }
  const routes = [...new Set(arr(b.routes).map((r) => str(obj(r)?.route) || str(r)).filter(Boolean))];
  if (routes.length) risks.push(ours`Changed code serves ${routes.length === 1 ? own('a route') : own('routes')}: ${listed(routes, 4)}.`);
  for (const c of arr(b.cochange_missing).slice(0, 2).map(obj)) if (str(c?.with)) risks.push(ours`${str(c.file) ? ours`${code(c.file)} usually changes` : own('These files usually change')} together with ${code(c.with)}, which this change does not touch.`);
  if (arr(b.changed_symbols).length && !arr(b.tests).length) risks.push(ours('No tests cover the changed code.'));
  return risks.slice(0, 5);
}

/** The walkthrough from a @thewrkr/review report; null when it has none (an older engine, or no AI). */
export function walkthroughOf(report) {
  const r = obj(report);
  if (!r) return null;
  // wrkr.report/v1 keeps the review's walkthrough under details; wrkr-review/1 under summary.
  const d = obj(r.details);
  const s = d && Array.isArray(d.walkthrough) ? d : obj(r.summary);
  const parts = arr(s?.walkthrough).map(obj).filter(Boolean);
  const overview = overviewOf(parts.map((p) => str(p.summary)).filter(Boolean));
  const change = new Map();
  for (const p of parts) {
    for (const c of arr(p.changes).map(obj)) if (str(c?.path) && str(c?.change)) change.set(str(c.path), str(c.change));
    const fs = arr(p.files).map(str).filter(Boolean);
    if (fs.length === 1 && !change.has(fs[0]) && str(p.summary)) change.set(fs[0], sentences(str(p.summary))[0] ?? str(p.summary));
  }
  const byPath = new Map();
  for (const f of arr(s?.files).map(obj)) if (str(f?.path)) byPath.set(f.path, { path: f.path, added: num(f.added), removed: num(f.removed), status: str(f.status) || null, change: f.tier === 'skip' ? ours('Not reviewed: generated, vendored or a lockfile.') : null });
  for (const p of parts) for (const path of arr(p.files).map(str).filter(Boolean)) if (!byPath.has(path)) byPath.set(path, { path, added: null, removed: null, status: null, change: null });
  const files = [...byPath.values()].map((f) => ({ ...f, change: change.get(f.path) ?? f.change }));
  const risks = risksOf(r.blast_radius ?? d?.blast_radius);
  if (!overview && !files.some((f) => f.change) && !risks.length) return null;
  return { overview, files, risks };
}

/** The review's effort (1-5), merge risk and suggested labels (details.assessment / summary.assessment); null when absent. */
export function assessmentOf(report) {
  const r = obj(report), a = obj(obj(r?.details)?.assessment) ?? obj(obj(r?.summary)?.assessment);
  const risk = ['low', 'medium', 'high'].includes(a?.risk) ? a.risk : null;
  const effort = typeof a?.effort === 'number' ? Math.max(1, Math.min(5, Math.round(a.effort))) : null;
  if (!risk || !effort) return null;
  const labels = arr(a.labels).filter((l) => typeof l === 'string' && /^[a-z0-9][a-z0-9 _.-]{0,29}$/.test(l)).slice(0, 5);
  return { effort, risk, riskReason: str(a.risk_reason).slice(0, 300), labels };
}

export const assessmentLine = (a) => `**Review effort** ${a.effort}/5 · **Risk** ${a.risk}${a.riskReason ? `: ${cell(a.riskReason)}` : ''}${a.labels.length ? ` · **Labels** ${a.labels.map((l) => `\`${l}\``).join(' ')}` : ''}`;

/** Markdown lines; html=false (hosts without <details>) never collapses. */
export function walkthroughMarkdown(w, { html = true } = {}) {
  const L = ['### What this change does', '', w.overview || 'The review did not describe this change.'];
  const files = w.files.slice(0, 150);
  if (files.length) {
    const t = ['| File | Lines | What changed and why |', '|---|---|---|'];
    for (const f of files) {
      const lines = f.added === null && f.removed === null ? '-' : `+${f.added ?? 0} −${f.removed ?? 0}`;
      const st = f.status === 'added' ? ' (new)' : f.status === 'deleted' ? ' (deleted)' : f.status === 'renamed' ? ' (renamed)' : '';
      t.push(`| \`${cell(f.path)}\`${st} | ${lines} | ${cell(f.change ?? '-')} |`);
    }
    if (w.files.length > files.length) t.push(`| …and ${w.files.length - files.length} more | | |`);
    if (w.files.length > OPEN_FILES && html) L.push('', `<details><summary>${w.files.length} files changed</summary>`, '', ...t, '', '</details>');
    else L.push('', ...t);
  }
  if (w.risks.length) L.push('', '**Risk areas**', '', ...w.risks.map((x) => `- ${x}`));
  return L;
}
