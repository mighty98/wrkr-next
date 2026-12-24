import { createHash } from "node:crypto";
import { sourceTransitionSeeds, type EcmaSourceTransitionReceipt } from "./ecma-source-transition.js";
import {
  behaviorGraphDigest,
  behaviorImpactCertificateDigest,
  buildBehaviorImpactCertificate,
  type BehaviorGraph,
  type BehaviorImpactCertificate,
  type BehaviorImpactOptions,
  type ImpactSeed,
} from "../runtime/behavior-graph.js";
import {
  MICRO_WORLD_FIDELITY,
  MicroWorldKernel,
  microWorldDimensionsFromBehavior,
  type ClaimReceipt,
  type MicroWorldDimension,
  type MicroWorldFidelity,
} from "./microworld.js";

export interface BehaviorMicroWorldClaimInput {
  graph: BehaviorGraph;
  seeds?: ImpactSeed[];
  seedAuthority: { kind: "explicit-standalone"; rationale: string } | { kind: "changed-source-conservative"; changedPaths: string[]; patchSha256: string }
    | { kind: "source-transition"; phase: "base" | "fixed"; receipt: EcmaSourceTransitionReceipt };
  impactOptions: BehaviorImpactOptions;
  kernel: MicroWorldKernel;
  description: string;
  scope: ClaimReceipt["scope"];
  buggyObservationSha256: string;
  fixedObservationSha256: string;
  fidelityFloor?: MicroWorldFidelity;
  realWorldDependencies?: Array<{ id: string; requirement: "controlled" | "live-only" }>;
}

export interface BehaviorBoundaryBinding {
  boundaryId: string;
  kind: "state" | "request" | "response" | "message" | "scheduler" | "transaction" | "observable";
  dimensions: MicroWorldDimension[];
  selectors: string[];
  evidencePaths: string[];
  contractId: string | null;
  observableBinding: BehaviorGraph["entities"][number]["observableBinding"];
}

export interface BehaviorMicroWorldClaimBundle {
  schemaVersion: 1;
  graph: BehaviorGraph;
  seedAuthority: BehaviorMicroWorldClaimInput["seedAuthority"];
  impact: BehaviorImpactCertificate;
  impactCertificateSha256: string;
  obligationSetSha256: string;
  claim: ClaimReceipt;
  boundaries: BehaviorBoundaryBinding[];
  rootBasis: { kind: "closed-static-slice"; evidenceSha256: string };
}

const BOUNDARY_KINDS = new Set<BehaviorBoundaryBinding["kind"]>([
  "state", "request", "response", "message", "scheduler", "transaction", "observable",
]);

/**
 * The one lossless seam from static causal analysis into executable proof.
 * It recomputes impact inside the host, refuses open-world graphs, and seals the
 * exact graph, universe receipt, observable obligations and boundary dimensions
 * into the MicroWorld claim. Callers cannot downscope a graph after analysis.
 */
export function createBehaviorBoundMicroWorldClaim(input: BehaviorMicroWorldClaimInput): BehaviorMicroWorldClaimBundle {
  if (!input.description.trim()) throw new Error("Behavior-bound MicroWorld claim needs a human-readable invariant.");
  if (!MICRO_WORLD_FIDELITY.includes(input.fidelityFloor ?? "symbol")) throw new Error("Behavior-bound MicroWorld claim has an invalid fidelity floor.");
  const seeds = input.seedAuthority.kind === "changed-source-conservative" ? conservativePureSeeds(input.graph, input.seedAuthority)
    : input.seedAuthority.kind === "source-transition" ? sourceTransitionSeeds(input.graph, input.seedAuthority.phase, input.seedAuthority.receipt, input.impactOptions.universeKey ?? new Uint8Array()) : input.seeds;
  if (input.seedAuthority.kind === "explicit-standalone" && !input.seedAuthority.rationale.trim()) throw new Error("Explicit Behavior impact seeds require a rationale.");
  if (!seeds?.length) throw new Error("Behavior-bound MicroWorld claim has no host-derived or explicit delta seeds.");
  const impact = buildBehaviorImpactCertificate(input.graph, seeds, input.impactOptions);
  if (!impact.certifiable || !impact.universeClosure) {
    const gaps = impact.blockingGaps.map(({ gapId }) => gapId).join(", ");
    throw new Error(`Behavioral impact is not globally certifiable${gaps ? `; blocking gaps: ${gaps}` : "; complete-universe evidence is absent"}.`);
  }
  const entities = new Map(input.graph.entities.map((entity) => [entity.id, entity]));
  const boundaries: BehaviorBoundaryBinding[] = impact.entityImpacts.flatMap((item) => {
    if (!BOUNDARY_KINDS.has(item.kind as BehaviorBoundaryBinding["kind"])) return [];
    const entity = entities.get(item.entityId);
    if (!entity) throw new Error(`Behavior impact references missing entity '${item.entityId}'.`);
    // Call arguments/results are represented as state-shaped value slots in
    // the behavior graph so dataflow can cross a call edge. They are not an
    // independently controlled state boundary. Treating expression lifetime
    // as persistent state makes every multi-function pure program require a
    // stateful simulator and destroys the lightest-correct-world rule.
    if (item.kind === "state" && entity.lifetime === "expression") return [];
    return [{
      boundaryId: item.entityId, kind: item.kind as BehaviorBoundaryBinding["kind"],
      dimensions: uniqueDimensions(microWorldDimensionsFromBehavior(item.dimensions)), selectors: [...item.selectors],
      evidencePaths: [...item.evidencePaths], contractId: entity.contractId, observableBinding: entity.observableBinding,
    }];
  });
  if (!boundaries.some(({ kind }) => kind === "observable")) throw new Error("Behavior impact has no product-observable proof boundary.");
  const claimDimensions = uniqueDimensions(boundaries.flatMap(({ dimensions }) => dimensions));
  const impactCertificateSha256 = behaviorImpactCertificateDigest(impact);
  const obligationSetSha256 = sha256(stableJson(impact.obligations));
  const claim = input.kernel.claim({
    description: input.description,
    scope: structuredClone(input.scope),
    provenance: {
      kind: "behavior-impact", sourceKey: impact.sourceKey, graphDigest: impact.graphDigest,
      impactCertificateSha256, universeReceiptSha256: impact.universeClosure.receiptSha256, obligationSetSha256,
    },
    fidelityFloor: input.fidelityFloor ?? "symbol", dimensions: claimDimensions,
    boundaryRequirements: boundaries.map(({ boundaryId, dimensions }) => ({ boundaryId, dimensions })),
    realWorldDependencies: [...(input.realWorldDependencies ?? [])],
    buggyObservationSha256: input.buggyObservationSha256,
    fixedObservationSha256: input.fixedObservationSha256,
  });
  return {
    schemaVersion: 1, graph: structuredClone(input.graph), seedAuthority: structuredClone(input.seedAuthority), impact, impactCertificateSha256, obligationSetSha256, claim, boundaries,
    rootBasis: { kind: "closed-static-slice", evidenceSha256: impactCertificateSha256 },
  };
}

function conservativePureSeeds(graph: BehaviorGraph, authority: Extract<BehaviorMicroWorldClaimInput["seedAuthority"], { kind: "changed-source-conservative" }>): ImpactSeed[] {
  if (!/^[a-f0-9]{64}$/iu.test(authority.patchSha256) || !authority.changedPaths.length) throw new Error("Conservative patch seed authority requires an exact patch digest and changed source paths.");
  const paths = [...new Set(authority.changedPaths.map((path) => cleanPath(path)))].sort();
  const symbolsByPath = new Map(paths.map((path) => [path, graph.entities.filter(({ kind, evidence }) => kind === "symbol" && evidence.some((item) => cleanPath(item.path) === path))]));
  const unrepresented = paths.filter((path) => !symbolsByPath.get(path)?.length);
  if (unrepresented.length) throw new Error(`Conservative patch seed authority cannot certify changed paths absent from the executable graph: ${unrepresented.join(", ")}.`);
  const symbols = [...new Map(paths.flatMap((path) => symbolsByPath.get(path)!).map((symbol) => [symbol.id, symbol])).values()];
  const dimensions = ["value", "shape", "presence", "cardinality", "identity", "error"] as const;
  return symbols.map(({ id }) => ({ source: { kind: "logic" as const, ownerSymbolId: id }, dimensions: [...dimensions], selectors: ["*"] }));
}

function cleanPath(path: string): string { const value = path.replace(/\\/gu, "/").replace(/^\.\//u, ""); if (!value || value.startsWith("/") || value.split("/").includes("..")) throw new Error("Behavior patch seed path is unsafe."); return value; }

export function verifyBehaviorMicroWorldClaimBundle(bundle: BehaviorMicroWorldClaimBundle, key?: Uint8Array): void {
  if (behaviorGraphDigest(bundle.graph) !== bundle.impact.graphDigest || behaviorImpactCertificateDigest(bundle.impact) !== bundle.impactCertificateSha256) throw new Error("Behavior-bound MicroWorld bundle graph or impact was mutated after certification.");
  if (bundle.claim.provenance.kind !== "behavior-impact" || bundle.claim.provenance.graphDigest !== bundle.impact.graphDigest || bundle.claim.provenance.impactCertificateSha256 !== bundle.impactCertificateSha256 || bundle.claim.provenance.obligationSetSha256 !== sha256(stableJson(bundle.impact.obligations)) || bundle.obligationSetSha256 !== bundle.claim.provenance.obligationSetSha256 || bundle.rootBasis.evidenceSha256 !== bundle.impactCertificateSha256) throw new Error("Behavior-bound MicroWorld bundle provenance is inconsistent.");
  const entities = new Map(bundle.graph.entities.map((entity) => [entity.id, entity]));
  if (bundle.seedAuthority.kind === "changed-source-conservative" && stableJson(bundle.impact.seeds) !== stableJson(conservativePureSeeds(bundle.graph, bundle.seedAuthority))) throw new Error("Behavior-bound MicroWorld impact seeds are not the conservative consequence of the exact patch.");
  if (bundle.seedAuthority.kind === "source-transition" && stableJson(bundle.impact.seeds) !== stableJson(sourceTransitionSeeds(bundle.graph, bundle.seedAuthority.phase, bundle.seedAuthority.receipt, key ?? new Uint8Array()))) throw new Error("Behavior impact seeds do not match the authenticated source transition.");
  for (const boundary of bundle.boundaries) {
    const impact = bundle.impact.entityImpacts.find(({ entityId }) => entityId === boundary.boundaryId), entity = entities.get(boundary.boundaryId);
    if (!impact || !entity || boundary.kind !== impact.kind || boundary.contractId !== entity.contractId || stableJson(boundary.dimensions) !== stableJson(uniqueDimensions(microWorldDimensionsFromBehavior(impact.dimensions))) || stableJson(boundary.selectors) !== stableJson(impact.selectors) || stableJson(boundary.evidencePaths) !== stableJson(impact.evidencePaths) || stableJson(boundary.observableBinding ?? null) !== stableJson(entity.observableBinding ?? null)) throw new Error(`Behavior-bound MicroWorld boundary '${boundary.boundaryId}' was mutated or is not impact-derived.`);
  }
}

function uniqueDimensions(values: MicroWorldDimension[]): MicroWorldDimension[] {
  return [...new Set(values)].sort((left, right) => MICRO_WORLD_DIMENSION_ORDER.get(left)! - MICRO_WORLD_DIMENSION_ORDER.get(right)!);
}

const MICRO_WORLD_DIMENSION_ORDER = new Map<string, number>([
  "value", "shape", "presence", "cardinality", "identity", "authority", "error", "timing", "ordering", "side-effect", "lifecycle", "state", "failure",
].map((value, index) => [value, index]));

function stableJson(value: unknown): string { return JSON.stringify(stable(value)); }
function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => [key, stable(item)]));
  return value;
}
function sha256(value: string): string { return createHash("sha256").update(value).digest("hex"); }
