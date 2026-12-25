// A review result (the engine's wrkr-review/1 object) as a wrkr.report/v1 report.
// Findings keep the review's own fields (why, scenario, status, test...) next
// to the envelope's.

import { bySeverity } from '../report.js';
import { ours, own, vouch } from '../../../secrets/index.js';

const AI_SOURCE = { agent: 'agent', key: 'key', endpoint: 'endpoint', none: 'none' };

export function toReport(r, { createdAt = new Date() } = {}) {
  if (r?.schema === 'wrkr.report/v1') return r;
  const shaped = (f) => {
    const out = {
      id: f.id, severity: f.severity, title: f.title, message: f.message || f.why || '',
      file: f.file, line: f.line, endLine: f.endLine ?? f.end_line ?? null,
      kind: f.kind, status: f.status, source: f.source,
      why: f.why, change: f.change, who: f.who, when: f.when, way: f.way, reached: f.reached, also: f.also, test: f.test, untested: f.untested, proof: f.proof, scenario: f.scenario, in_diff: f.in_diff, ref: f.ref, fingerprint: f.fingerprint,
    };
    if (f.evidence?.length) out.evidence = f.evidence;
    for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
    if (!(out.line >= 1)) delete out.line;
    return out;
  };
  const findings = (r.findings || []).map(shaped);
  const ai = r.ai || { mode: 'none' };
  const calls = r.cost?.calls?.length || 0;
  const failed = (r.cost?.calls || []).filter((c) => c.error);
  return vouch({
    schema: 'wrkr.report/v1',
    check: 'review',
    tool: { name: r.tool?.name || 'wrkr-review', version: r.tool?.version || '0.0.0' },
    target: {
      path: r.target?.path ?? r.repo ?? null, repo: r.target?.repo ?? null,
      base: r.target?.base ?? r.base ?? null, head: r.target?.head ?? r.head ?? null,
      pr: r.target?.pr ?? null, url: r.target?.url ?? null,
    },
    created_at: createdAt.toISOString(),
    result: findings.some((f) => f.kind !== 'less') ? 'fail' : 'pass',
    summary: { headline: r.summary?.headline || ours`${own(findings.length)} findings`, findings: findings.length, bySeverity: bySeverity(findings) },
    findings,
    ai: {
      source: AI_SOURCE[ai.mode] || 'none',
      agent: ai.mode === 'agent' ? ai.id ?? null : null,
      model: null,
      label: ai.text || ai.label || ours('static checks only'),
    },
    cost: { usd: r.cost?.total_usd ?? 0, calls, paid_by: ai.mode === 'agent' ? ours('your plan') : ai.mode === 'key' ? ours('your key') : ours('nobody (no AI)') },
    details: {
      repo: r.repo ?? null, mode: r.mode, pr_title: r.pr?.title ?? null,
      walkthrough: r.summary?.walkthrough || [], files: r.summary?.files || [], assessment: r.summary?.assessment ?? null, incremental: r.incremental ?? null, learnings_applied: r.summary?.learnings_applied ?? 0, files_reviewed: r.summary?.files_reviewed ?? 0, units: r.summary?.units || [],
      less_important: r.summary?.less_important ?? 0, show: r.show, reading: r.summary?.reading ?? null, blast_radius: r.blast_radius || null, tokens: r.cost?.tokens || null,
      stats: r.stats || {},
      ...(r.unchecked?.length ? { unchecked: r.unchecked } : {}), ...(r.noted?.length ? { noted: r.noted } : {}),
      ...(r.stats?.sides?.failed ? { sides_not_compared: r.stats.sides.failed } : {}),
      ...(r.stats?.sides?.alone ? { others_not_checked: r.stats.sides.alone } : {}),
      ...(r.stats?.early ? { first_look: r.stats.early } : {}),
      // (Calls the AI did not answer: all of them failed means nothing was reviewed.)
      ...(failed.length ? { ai_failed: { failed: failed.length, calls, error: String(failed[0].error) } } : {}),
    },
  });
}
