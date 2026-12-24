'use strict';
// Pure logic, no vscode import: turns `wrkr check --json` (schema wrkr.check/v1) into what the
// editor shows. Tested with node:test.

const SEVERITY_ORDER = ['critical', 'high', 'medium', 'low', 'info'];
const CHECK_NAMES = {
  review: 'Code review', security: 'Security', accessibility: 'Accessibility',
  'agent-readiness': 'Agent readiness', verify: 'Test and verify',
};
const CHECK_ORDER = ['review', 'verify', 'security', 'accessibility', 'agent-readiness'];

const checkName = (c) => CHECK_NAMES[c] ?? c;

/** critical/high are errors in the editor, medium warnings, low information, info hints. */
function diagnosticLevel(severity) {
  return { critical: 'error', high: 'error', medium: 'warning', low: 'information' }[severity] ?? 'hint';
}

class WrkrError extends Error {
  constructor(message, { exitCode = 2, stderr = '' } = {}) {
    super(message);
    this.name = 'WrkrError';
    this.exitCode = exitCode;
    this.stderr = stderr;
  }
}

/**
 * Parses the stdout of `wrkr check --json`. Exit code 1 (blocking findings) is a normal result;
 * the JSON is what counts. Throws WrkrError when there is no usable JSON.
 */
function parseCheck(stdout, { root = '' } = {}) {
  let doc;
  try { doc = JSON.parse(stdout); } catch { throw new WrkrError('the wrkr printed something that is not JSON'); }
  if (!doc || doc.schema !== 'wrkr.check/v1' || !Array.isArray(doc.runs)) throw new WrkrError('the wrkr answered in a format this extension does not know (expected wrkr.check/v1)');
  const findings = [];
  const runs = [];
  for (const run of doc.runs) {
    runs.push({
      check: run.check, status: run.summary?.status ?? 'pass', headline: run.summary?.headline ?? '',
      note: run.summary?.note ?? null, blocking: run.summary?.blocking ?? 0,
      ai: run.ai?.label ?? null, usd: run.cost?.usd ?? 0, paidBy: run.cost?.paid_by ?? null,
    });
    for (const f of run.findings ?? []) {
      if (f.dismissed || f.merged_into) continue;
      if (f.state && f.state !== 'open') continue;
      findings.push(normalize(f, run, root));
    }
  }
  // Same order as `wrkr check` prints and `wrkr fix 1` counts: worst first, stable.
  findings.sort((a, b) => SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity));
  findings.forEach((f, i) => { f.n = i + 1; });
  return { findings, runs, exit: doc.exit ?? 0, ai: runs.find((r) => r.ai)?.ai ?? null };
}

function normalize(f, run, root) {
  const line = Number.isInteger(f.line) && f.line > 0 ? f.line : null;
  return {
    id: String(f.id),
    check: f.check ?? run.check,
    severity: SEVERITY_ORDER.includes(f.severity) ? f.severity : 'info',
    title: String(f.title ?? 'finding'),
    message: String(f.message ?? ''),
    howChecked: f.how_checked ?? '',
    rule: f.rule ?? null,
    file: f.file ? String(f.file).replace(/\\/g, '/') : null,
    line,
    url: f.url ?? null,
    snippet: f.snippet ?? null,
    fix: f.fix ?? null,
    repro: f.repro ?? null,
    root,
    ai: run.ai?.label ?? null,
    costUsd: run.cost?.usd ?? 0,
  };
}

/** Counts for the filters: by check and by severity group. */
function counts(findings) {
  const byCheck = {};
  for (const f of findings) byCheck[f.check] = (byCheck[f.check] ?? 0) + 1;
  const sev = { high: 0, medium: 0, low: 0 };
  for (const f of findings) sev[f.severity === 'critical' || f.severity === 'high' ? 'high' : f.severity === 'medium' ? 'medium' : 'low']++;
  return { total: findings.length, byCheck, severity: sev };
}

function applyFilter(findings, { check = 'all', severity = 'any' } = {}) {
  return findings.filter((f) => (check === 'all' || f.check === check)
    && (severity === 'any'
      || (severity === 'high' && (f.severity === 'critical' || f.severity === 'high'))
      || (severity === 'medium' && f.severity === 'medium')
      || (severity === 'low' && (f.severity === 'low' || f.severity === 'info'))));
}

/** The `wrkr check` argument list for a run. */
function checkArgs({ checks, base = '', ai = 'auto', url = '', start = '' } = {}) {
  const args = ['check', '--json'];
  const list = (checks ?? []).map((c) => String(c).replace(/_/g, '-'));
  if (list.length) args.push('--checks', list.join(','));
  if (base) args.push('--base', base);
  if (ai && ai !== 'auto') args.push('--ai', ai);
  if (url) args.push('--url', url);
  if (start && list.includes('verify')) args.push('--start', start);
  return args;
}

/** Findings that have a place in a file, grouped by file (for diagnostics and lenses). */
function byFile(findings) {
  const m = new Map();
  for (const f of findings) {
    if (!f.file) continue;
    if (!m.has(f.file)) m.set(f.file, []);
    m.get(f.file).push(f);
  }
  return m;
}

module.exports = { SEVERITY_ORDER, CHECK_ORDER, checkName, diagnosticLevel, WrkrError, parseCheck, counts, applyFilter, checkArgs, byFile };
