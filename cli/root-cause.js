// One problem, one finding. Findings that point at the same file:line are one root cause:
//   - test & verify flows that broke because of that line (one regression breaks many screens)
//   - the same line reported by more than one check (review + verify, review + security, …)
// The group becomes one finding: the strongest one (highest severity, then review, security, verify,
// …), titled with how many flows it breaks, listing every other finding as evidence (`related`).
// What a person can see happen (a flow) stands before the call that shows it.
// The others stay in their run with `merged_into` (counts per check stay true; lists and the PR
// surface show them once). Two different review findings on one line are not merged: only verify
// repeats itself per flow, and only across checks is "same line" taken as "same problem".
const SEV = ['critical', 'high', 'medium', 'low', 'info'];
const PREF = ['review', 'security', 'verify', 'accessibility', 'agent_readiness', 'agent-readiness'];
const LABEL = { review: 'Code review', security: 'Security', verify: 'Test & verify', accessibility: 'Accessibility', agent_readiness: 'Agent readiness', 'agent-readiness': 'Agent readiness' };

const rank = (f) => SEV.indexOf(f.severity ?? 'info') * 100 + (PREF.indexOf(f.check) < 0 ? 9 : PREF.indexOf(f.check)) * 10 + (/call$/.test(f.rule ?? '') ? 1 : 0);
// What a broken flow is called, for the evidence list.
const flowName = (f) => String(f.title ?? '').replace(/^Broken:\s*/i, '').replace(/^Changed:\s*/i, '');

/**
 * The same thing said of several elements of one page (each button without a visible focus): one
 * finding with its places. Told apart by where they are only: the check, the rule, the words and the
 * page are the same.
 */
function mergePlaces(runs) {
  let merged = 0;
  const first = new Map();
  for (const r of runs) for (const f of r.findings ?? []) {
    if ((f.check ?? r.check) !== 'accessibility' || f.dismissed || f.merged_into) continue;
    const k = JSON.stringify([f.rule, f.severity, f.title, f.url ?? f.route ?? f.file ?? null]), one = first.get(k);
    if (!one) { first.set(k, f); continue; }
    (one.places ??= [one.id]).push(f.id);
    f.merged_into = one.id;
    merged++;
  }
  for (const f of first.values()) if (f.places) f.title = `${f.title} (${f.places.length} places)`;
  return merged;
}

/** Mutates the runs' findings; returns the number of findings merged into another. */
export function mergeRootCauses(runs) {
  const places = mergePlaces(runs);
  const groups = new Map();
  for (const r of runs) for (const f of r.findings ?? []) {
    if (!f.file || !f.line || f.dismissed || f.merged_into) continue;
    f.check ??= r.check;
    const k = `${f.file}:${f.line}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(f);
  }
  let merged = 0;
  for (const list of groups.values()) {
    if (list.length < 2) continue;
    const checks = new Set(list.map((f) => f.check));
    // Same check only: merge only verify's per-flow repeats; other checks' distinct findings stay.
    const members = checks.size > 1 ? list : (list[0].check === 'verify' ? list : null);
    if (!members) continue;
    // Several review (or security) findings on a line that verify also hit: keep the extra ones apart.
    const pool = [];
    const seenOther = new Set();
    for (const f of [...members].sort((a, b) => rank(a) - rank(b))) {
      if (f.check !== 'verify' && seenOther.has(f.check)) continue;
      if (f.check !== 'verify') seenOther.add(f.check);
      pool.push(f);
    }
    if (pool.length < 2) continue;
    const [primary, ...rest] = pool;
    const flows = pool.filter((f) => f.check === 'verify');
    primary.related = [...(primary.related ?? []), ...rest.map((f) => ({ check: f.check, id: f.id, title: f.title, severity: f.severity, ...(f.url ? { url: f.url } : {}), ...(f.repro ? { repro: f.repro } : {}) }))];
    primary.found_by = [...new Set(pool.map((f) => f.check))];
    if (flows.length) primary.broken_flows = flows.map(flowName);
    const tail = [];
    if (flows.length) tail.push(`breaks ${flows.length} flow${flows.length === 1 ? '' : 's'}`);
    const others = primary.found_by.filter((c) => c !== primary.check && c !== 'verify');
    if (others.length) tail.push(`also found by ${others.map((c) => LABEL[c] ?? c).join(', ')}`);
    if (tail.length && !/\(breaks \d+ flows?|also found by/.test(primary.title)) primary.title = `${primary.title} (${tail.join('; ')})`;
    if (flows.length) primary.message = `${primary.message ? `${primary.message}\n\n` : ''}Broken in test & verify: ${primary.broken_flows.join('; ')}.`;
    for (const f of rest) { f.merged_into = primary.id; merged++; }
  }
  return merged + places;
}

/** The findings to list (not dismissed, not merged into another). */
export const shown = (f) => !f.dismissed && !f.merged_into;
