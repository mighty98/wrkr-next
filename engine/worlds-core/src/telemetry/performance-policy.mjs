import assert from 'node:assert/strict';

export function enforcePerformancePolicy({ policy, runtimes }) {
  assert.equal(policy?.kind, 'WorldsPerformancePolicy');
  assert.equal(policy?.version, 1);
  assert.ok(Number.isInteger(policy.minimumSamples) && policy.minimumSamples > 0, 'policy minimumSamples required');
  const byRuntime = new Map(runtimes.map(entry => [entry.runtime, entry]));
  const results = [];
  for (const [runtime, limits] of Object.entries(policy.limitsMs ?? {})) {
    const observed = byRuntime.get(runtime)?.distribution;
    assert.ok(observed, `missing required performance class: ${runtime}`);
    assert.ok(observed.count >= policy.minimumSamples, `insufficient samples for ${runtime}`);
    assert.ok(Number.isFinite(limits.p50) && Number.isFinite(limits.p95), `invalid limits for ${runtime}`);
    const verdict = observed.p50 <= limits.p50 && observed.p95 <= limits.p95;
    results.push({ runtime, observed: { count: observed.count, p50: observed.p50, p95: observed.p95 }, limits, passed: verdict });
  }
  return { kind: 'WorldsPerformancePolicyVerdict', version: 1, policyId: policy.policyId, passed: results.every(result => result.passed), classes: results };
}
