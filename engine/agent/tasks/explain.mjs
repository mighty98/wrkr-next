// A first, mechanical reading of why a task run failed, set beside the start
// state's readiness checks (engine/agent/operability.js). It names a check only
// when the run's own error points at the defect that check measures; anything
// else is "not detected by wrkr" until a person has read the run.
const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim().toLowerCase();

export function explain(run, rec, facts) {
  if (run.verdict === 'satisfied' || run.verdict === 'not_run') return null;
  const errors = (run.steps ?? []).map((s) => s.error).filter(Boolean);
  const failing = new Set((rec.readiness?.failing ?? []).map((c) => c.id));
  const out = [];
  for (const e of errors) {
    const amb = e.match(/^ambiguous: (\d+) controls named "([^"]+)"/);
    if (amb) { out.push({ check: 'unique', flagged: failing.has('unique'), why: `${amb[1]} controls named "${amb[2]}" in the same place` }); continue; }
    const none = e.match(/^no control named "([^"]+)"/);
    if (none) {
      const want = norm(none[1]);
      const ptr = (facts.pointerOnly ?? []).find((p) => norm(p.text).includes(want));
      if (ptr) { out.push({ check: 'native', flagged: failing.has('native'), why: `"${none[1]}" is clickable but has no role: not in the accessibility tree (${ptr.excerpt.slice(0, 100)})` }); continue; }
      const field = facts.controls.find((c) => c.label?.placeholderOnly && norm(c.excerpt).includes(want));
      if (field) { out.push({ check: 'labels', flagged: failing.has('labels'), why: `the field "${none[1]}" is named by its placeholder only` }); continue; }
      const unnamed = facts.controls.filter((c) => !c.name);
      out.push(unnamed.length ? { check: 'named', flagged: failing.has('named'), why: `no control is named "${none[1]}"; ${unnamed.length} controls on the page have no name (one may be it)`, weak: true } : { check: null, why: `no control named "${none[1]}" on the page at that step` });
      continue;
    }
    if (/refused: .*password/.test(e)) { out.push({ check: null, why: 'the task needed a password field (never typed)' }); continue; }
    if (/Timeout|not visible|intercepts pointer|not enabled|detached/i.test(e)) { out.push({ check: null, why: `the control could not be operated: ${e.slice(0, 140)}` }); continue; }
    out.push({ check: null, why: e.slice(0, 160) });
  }
  if (!out.length) out.push({ check: null, why: run.why ?? 'the page did not end in the expected state' });
  return out;
}
