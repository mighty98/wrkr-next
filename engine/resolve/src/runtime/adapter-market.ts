import { createHash } from "node:crypto";

export interface MeasuredAdapterOffer {
  id: string;
  capabilities: string[];
  /** A missing measurement is never eligible for a certifying plan. */
  measuredCost: { latencyMs: number; privateBytes: number } | null;
  /** Exact implementation/conformance identity. Ordinary declarations do not
   * enter the market. */
  conformanceSha256: string | null;
  conflictsWith?: string[];
}

export interface AdapterPlan {
  selectedIds: string[];
  requiredCapabilities: string[];
  latencyMs: number;
  privateBytes: number;
  planSha256: string;
}

/**
 * Exact, correctness-first adapter composition.
 *
 * This is intentionally not a greedy set cover. A fast broad adapter can hide
 * a cheaper exact composition, and individually cheapest frontier choices can
 * repeat the same collector. We enumerate the Pareto-relevant subsets (the
 * runtime caps one market at 24 offers) and minimize lexicographically:
 * complete coverage, measured latency, private bytes, adapter count, stable ID.
 */
export function selectAdapterPlan(required: readonly string[], offers: readonly MeasuredAdapterOffer[]): AdapterPlan {
  const needs = unique(required);
  if (!needs.length) return plan([], needs);
  const eligible = offers
    .filter(({ id, capabilities, measuredCost, conformanceSha256 }) => id.trim() && measuredCost && measuredCost.latencyMs >= 0 && measuredCost.privateBytes >= 0 && hex(conformanceSha256 ?? "") && capabilities.length)
    .map((offer) => ({ ...offer, capabilities: unique(offer.capabilities), conflictsWith: unique(offer.conflictsWith ?? []) }))
    .filter(({ capabilities }) => capabilities.some((capability) => needs.includes(capability)))
    .sort((left, right) => left.id.localeCompare(right.id));
  if (eligible.length > 24) throw new Error("Adapter market exceeds the exact 24-offer planning bound; partition it by runtime or boundary.");
  let best: AdapterPlan | null = null;
  const covered = new Set<string>(), selected: typeof eligible = [];
  const search = (index: number): void => {
    if (needs.every((capability) => covered.has(capability))) {
      const candidate = plan(selected, needs);
      if (!best || compare(candidate, best) < 0) best = candidate;
      return;
    }
    if (index >= eligible.length) return;
    if (best) {
      const latency = selected.reduce((sum, offer) => sum + offer.measuredCost!.latencyMs, 0);
      if (latency > best.latencyMs) return;
    }
    const remaining = new Set(eligible.slice(index).flatMap(({ capabilities }) => capabilities));
    if (needs.some((capability) => !covered.has(capability) && !remaining.has(capability))) return;
    search(index + 1);
    const offer = eligible[index]!;
    if (selected.some((item) => item.conflictsWith.includes(offer.id) || offer.conflictsWith.includes(item.id))) return;
    selected.push(offer);
    const before = new Set(covered); for (const capability of offer.capabilities) covered.add(capability);
    search(index + 1);
    selected.pop(); covered.clear(); for (const capability of before) covered.add(capability);
  };
  search(0);
  if (!best) {
    const available = new Set(eligible.flatMap(({ capabilities }) => capabilities));
    throw new Error(`No measured conformant adapter composition covers: ${needs.filter((capability) => !available.has(capability)).join(", ") || "the compatible capability set"}.`);
  }
  return best;
}

function plan(selected: readonly MeasuredAdapterOffer[], needs: string[]): AdapterPlan {
  const selectedIds = selected.map(({ id }) => id).sort(), latencyMs = selected.reduce((sum, offer) => sum + offer.measuredCost!.latencyMs, 0), privateBytes = selected.reduce((sum, offer) => sum + offer.measuredCost!.privateBytes, 0);
  const body = { selectedIds, requiredCapabilities: needs, latencyMs, privateBytes };
  return { ...body, planSha256: sha(canonical(body)) };
}
function compare(left: AdapterPlan, right: AdapterPlan): number { return left.latencyMs - right.latencyMs || left.privateBytes - right.privateBytes || left.selectedIds.length - right.selectedIds.length || left.selectedIds.join("\0").localeCompare(right.selectedIds.join("\0")); }
function unique(values: readonly string[]): string[] { return [...new Set(values.filter(Boolean))].sort(); }
function hex(value: string): boolean { return /^[a-f0-9]{64}$/iu.test(value); }
function sha(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function canonical(value: unknown): string { return JSON.stringify(value); }
