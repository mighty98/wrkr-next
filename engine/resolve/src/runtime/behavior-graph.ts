import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const BEHAVIOR_KERNEL_SHA256 = createHash("sha256").update(readFileSync(fileURLToPath(import.meta.url))).digest("hex");

export type DeltaDimension =
  | "value" | "shape" | "presence" | "cardinality"
  | "identity" | "authority" | "error" | "timing"
  | "ordering" | "side-effect" | "lifecycle";

export const BEHAVIOR_DELTA_DIMENSIONS: readonly DeltaDimension[] = ["value", "shape", "presence", "cardinality", "identity", "authority", "error", "timing", "ordering", "side-effect", "lifecycle"];

export type BehaviorEntityKind =
  | "symbol" | "parameter" | "return" | "error" | "state"
  | "request" | "response" | "message" | "activation" | "scheduler"
  | "transaction" | "observable";

export interface BehaviorEvidence {
  path: string;
  sourceSha256: string;
  analyzerId: string;
  analyzerSha256: string;
}

export interface BehaviorEntity {
  id: string;
  kind: BehaviorEntityKind;
  name: string;
  authority: string | null;
  contractId: string | null;
  selectorSpace: string[];
  identityDimensions: string[];
  lifetime: "expression" | "request" | "transaction" | "browser-session" | "process" | "deployment" | "durable";
  evidence: BehaviorEvidence[];
  /** Proven activation-local storage/port. Omit for shared or unresolved state;
   * authority names are not a substitute for lexical/runtime ownership. */
  activationOwnerSymbolId?: string;
  observableBinding?: null | { kind: "owned-node-export"; boundaryPath: string; exportName: string; oracleSha256: string; observationReceiptSha256: string };
}

export interface BehaviorTransfer {
  from: string | "$logic";
  to: string;
  dimensions: DeltaDimension[];
  /** Data preserves the dimensions already carried by a value. Control means
   * any change in the premise may choose a different branch/effect and can
   * therefore change every declared target dimension. */
  influence?: "data" | "control";
  selectorMap: "identity" | "unknown" | Array<{ from: string; to: string }>
    | { kind: "all" } | { kind: "field-write" | "field-read"; field: string };
  /** Balanced direct-call boundary, supplied by a source-owned adapter. */
  callContext?: { kind: "enter" | "return"; callSiteId: string; calleeSymbolId: string };
}

export interface BehaviorRule {
  id: string;
  ownerSymbolId: string;
  transfers: BehaviorTransfer[];
  guard: "unknown" | { expression: string; evidence: BehaviorEvidence[] };
  branch: "success" | "error" | "timeout" | "cancel" | "rollback" | "commit" | "postcommit";
  schedule:
    | { kind: "sync" }
    | { kind: "await"; orderingKey: string }
    | { kind: "queue" | "timer" | "retry"; orderingKey: string | null };
  transactionId: string | null;
  idempotencySelectors: string[] | null;
  certainty: "exact" | "conservative" | "observed";
  evidence: BehaviorEvidence[];
}

export interface BehaviorGap {
  id: string;
  frontierEntityId: string;
  reason: "dynamic-dispatch" | "unknown-authority" | "unknown-key" | "external-consumers" | "unsupported-construct" | "runtime-registration" | "version-skew";
  dimensions: DeltaDimension[];
  closureRequirement: "static-resolution" | "host-universe-receipt" | "topology-attestation" | "operator-assumption";
  evidence: BehaviorEvidence[];
}

export interface BehaviorGraph {
  schemaVersion: 1;
  sourceKey: string;
  entities: BehaviorEntity[];
  rules: BehaviorRule[];
  gaps: BehaviorGap[];
}

export interface ImpactSeed {
  source: { kind: "entity"; entityId: string } | { kind: "logic"; ownerSymbolId: string };
  dimensions: DeltaDimension[];
  selectors: string[];
}

export interface BehaviorBarrierReceipt {
  schemaVersion: 1;
  gapId: string;
  graphDigest: string;
  sourceKey: string;
  closureRequirement: Exclude<BehaviorGap["closureRequirement"], "operator-assumption">;
  artifactSha256: string;
  issuer: string;
  nonce: string;
  issuedAt: string;
  expiresAt: string;
  hmacSha256: string;
}

/** A host analyzer's attestation that the graph covers the complete declared
 * source/runtime universe. A locally closed cone is not globally complete
 * without this separate receipt. */
export interface BehaviorUniverseReceipt {
  schemaVersion: 1;
  graphDigest: string;
  sourceKey: string;
  closure: "complete-source-universe" | "runtime-topology-universe";
  inventorySha256: string;
  analyzerSetSha256: string;
  issuer: string;
  nonce: string;
  issuedAt: string;
  expiresAt: string;
  hmacSha256: string;
}

export interface BehaviorImpactOptions {
  /** Demand explanations for these ports, relative to the supplied seeds. */
  explainEntityIds?: string[];
  barrierReceipts?: BehaviorBarrierReceipt[];
  barrierKey?: Uint8Array;
  trustedIssuers?: ReadonlySet<string>;
  universeReceipt?: BehaviorUniverseReceipt;
  universeKey?: Uint8Array;
  trustedUniverseIssuers?: ReadonlySet<string>;
  now?: Date;
}

export interface BehaviorImpactCertificate {
  schemaVersion: 1;
  graphDigest: string;
  sourceKey: string;
  seeds: ImpactSeed[];
  impactedEntityIds: string[];
  entityImpacts: Array<{
    entityId: string;
    kind: BehaviorEntityKind;
    dimensions: DeltaDimension[];
    selectors: string[];
    evidencePaths: string[];
  }>;
  impactedRuleIds: string[];
  entityExplanations?: Array<{ entityId: string; causalRuleIds: string[]; evidencePaths: string[] }>;
  obligations: Array<{
    observableId: string;
    contractId: string;
    dimensions: DeltaDimension[];
    selectors: string[];
    /** Rules in matched derivations of the reached facts. This explains the
     * supplied may-impact model, not an observed execution or path feasibility. */
    causalRuleIds: string[];
    evidencePaths: string[];
  }>;
  cycles: string[][];
  blockingGaps: Array<{ gapId: string; frontierEntityId: string; dimensions: DeltaDimension[]; reason: BehaviorGap["reason"]; closureRequirement: BehaviorGap["closureRequirement"] }>;
  verifiedBarrierIds: string[];
  universeClosure: null | {
    receiptSha256: string;
    closure: BehaviorUniverseReceipt["closure"];
    inventorySha256: string;
    analyzerSetSha256: string;
    issuer: string;
  };
  certifiable: boolean;
}

interface TokenState { dimensions: Set<DeltaDimension>; selectors: Set<string>; }

/**
 * Compute a conservative impact cone over the supplied behavioral model. Its
 * coverage depends on the source/runtime adapters, not only this traversal.
 * This deliberately never prunes an
 * unknown guard or an unobserved branch: traces may add facts and priority, but
 * absence from one execution is not an absence proof. Gap closure is accepted
 * only through barrier IDs already verified by a host-owned adapter.
 */
export function buildBehaviorImpactCertificate(graph: BehaviorGraph, seeds: ImpactSeed[], options: BehaviorImpactOptions = {}): BehaviorImpactCertificate {
  const graphDigest = behaviorGraphDigest(graph);
  const verifiedBarrierIds = verifyBarrierReceipts(graph, graphDigest, options);
  const universeClosure = verifyUniverseReceipt(graph, graphDigest, options);
  validateGraph(graph, seeds, verifiedBarrierIds);
  const entities = new Map(graph.entities.map((entity) => [entity.id, entity]));
  const explanationTargets = new Set(options.explainEntityIds ?? []);
  for (const id of explanationTargets) if (!entities.has(id)) throw new Error(`Unknown behavior explanation target '${id}'.`);
  const rulesBySource = new Map<string, Array<{ rule: BehaviorRule; transfer: BehaviorTransfer }>>();
  const logicRules = new Map<string, BehaviorRule[]>();
  for (const rule of graph.rules) {
    logicRules.set(rule.ownerSymbolId, [...(logicRules.get(rule.ownerSymbolId) ?? []), rule]);
    for (const transfer of rule.transfers) if (transfer.from !== "$logic") rulesBySource.set(transfer.from, [...(rulesBySource.get(transfer.from) ?? []), { rule, transfer }]);
  }

  type Fact = { id: number; entityId: string; dimension: DeltaDimension; selector: string; context: string };
  type Derivation = { ruleIds: string[]; inputs: Fact[]; openContext?: string; callerPremiseKey?: string };
  type CallerPremise = { input: Fact; ruleId: string };
  const states = new Map<string, TokenState>(), impactedRules = new Set<string>();
  const facts = new Map<string, Fact>(), queue: Fact[] = [];
  // A callee summary is independent of the callers that supplied its entry
  // fact. Attach a caller premise only at its matching return. Connecting all
  // callers directly to the shared summary would recreate invalid call paths.
  const explain = explanationTargets.size > 0 || graph.entities.some(entity => entity.kind === "observable");
  const derivations = new Map<number, Set<Derivation>>();
  const internedDerivations = new Map<string, Derivation>();
  const ruleOrdinals = new Map(graph.rules.map((rule, index) => [rule.id, index]));
  const groupOrdinals = new Map<string, number>();
  const groupOrdinal = (group: string | undefined): number => {
    if (group === undefined) return -1;
    let ordinal = groupOrdinals.get(group);
    if (ordinal === undefined) { ordinal = groupOrdinals.size; groupOrdinals.set(group, ordinal); }
    return ordinal;
  };
  const callerPremises = new Map<string, Map<string, CallerPremise>>();
  const contextOrigins = new Map<string, Map<string, CallerPremise>>();
  // Each entry fact summarizes a callee independently of stack depth. Incoming
  // continuations restore their caller context, including recursive callers.
  // Dimension/selector facts stay separate: joining them before return would
  // contaminate calls that supplied different kinds of input to the same port.
  const contextOwners = new Map<string, string>();
  const continuations = new Map<string, Set<string>>();
  const pendingReturns = new Map<string, Set<Fact>>();
  const derivedGaps = new Map<string, BehaviorImpactCertificate["blockingGaps"][number]>();
  const merge = (entityId: string, dimensions: Iterable<DeltaDimension>, selectors: Iterable<string>, context = "", derivation?: Derivation): void => {
    const current = states.get(entityId) ?? { dimensions: new Set<DeltaDimension>(), selectors: new Set<string>() };
    const selected = [...selectors];
    for (const dimension of dimensions) for (const selector of selected) {
      current.dimensions.add(dimension); current.selectors.add(selector);
      const key = JSON.stringify([context, entityId, dimension, selector]);
      let fact = facts.get(key);
      if (!fact) {
        fact = { id: facts.size, entityId, dimension, selector, context };
        facts.set(key, fact); queue.push(fact);
      }
      if (explain && derivation) {
        const entries = derivations.get(fact.id) ?? new Set<Derivation>();
        const inputs = derivation.inputs.filter(input => input.entityId !== "$logic");
        const identity = `${derivation.ruleIds.map(id => ruleOrdinals.get(id)).join(",")}:${inputs.map(input => input.id).join(",")}:${groupOrdinal(derivation.openContext)}:${groupOrdinal(derivation.callerPremiseKey)}`;
        let value = internedDerivations.get(identity);
        if (!value) { value = { ...derivation, inputs }; internedDerivations.set(identity, value); }
        entries.add(value);
        derivations.set(fact.id, entries);
      }
    }
    states.set(entityId, current);
  };
  const apply = (rule: BehaviorRule, transfer: BehaviorTransfer, input: Fact): void => {
    const dimensions = transfer.influence === "control"
      ? transfer.dimensions
      : transfer.dimensions.filter((dimension) => input.dimension === dimension);
    if (!dimensions.length) return;
    const boundary = transfer.callContext;
    let outputContexts = [input.context];
    if (boundary?.kind === "return" && input.context) {
      const key = JSON.stringify([input.context, boundary.callSiteId]);
      const pending = pendingReturns.get(key) ?? new Set<Fact>();
      pending.add(input); pendingReturns.set(key, pending);
      outputContexts = [...(continuations.get(key) ?? [])];
      if (!outputContexts.length) return;
    } else if (!boundary && input.context) {
      const owner = contextOwners.get(input.context);
      if (entities.get(transfer.from)?.activationOwnerSymbolId !== owner || entities.get(transfer.to)?.activationOwnerSymbolId !== owner || rule.ownerSymbolId !== owner) outputContexts = [""];
    }
    impactedRules.add(rule.id);
    const selectorDimensions = dimensions.filter((dimension) => ["value", "shape", "presence", "cardinality", "identity", "authority", "lifecycle"].includes(dimension));
    const declaredGapCoversUnknownSelector = graph.gaps.some((gap) => gap.frontierEntityId === transfer.to && selectorDimensions.every((dimension) => gap.dimensions.includes(dimension)));
    if (transfer.selectorMap === "unknown" && selectorDimensions.length && !declaredGapCoversUnknownSelector) {
      const gapId = `derived:unknown-selector:${digest(`${rule.id}\0${transfer.from}\0${transfer.to}`).slice(0, 16)}`;
      derivedGaps.set(gapId, { gapId, frontierEntityId: transfer.to, dimensions: [...new Set([...(derivedGaps.get(gapId)?.dimensions ?? []), ...selectorDimensions])].sort(), reason: "unknown-key", closureRequirement: "static-resolution" });
    }
    const selectors = mapSelectors(new Set([input.selector]), transfer.selectorMap);
    for (const dimension of dimensions) for (const selector of selectors) {
      if (boundary?.kind === "enter") {
        const context = JSON.stringify([boundary.calleeSymbolId, transfer.to, dimension, selector]);
        contextOwners.set(context, boundary.calleeSymbolId);
        const key = JSON.stringify([context, boundary.callSiteId]);
        const callers = continuations.get(key) ?? new Set<string>();
        if (explain) {
          const premiseKey = JSON.stringify([key, input.context]);
          const entries = callerPremises.get(premiseKey) ?? new Map<string, CallerPremise>();
          const originKey = `${ruleOrdinals.get(rule.id)}:${input.id}`, premise = { input, ruleId: rule.id };
          entries.set(originKey, premise); callerPremises.set(premiseKey, entries);
          const origins = contextOrigins.get(context) ?? new Map<string, CallerPremise>();
          origins.set(originKey, premise); contextOrigins.set(context, origins);
        }
        if (!callers.has(input.context)) {
          callers.add(input.context); continuations.set(key, callers);
          // The callee may already have reached its exit through another call.
          // Replay that summary when a new continuation becomes reachable.
          queue.push(...(pendingReturns.get(key) ?? []));
        }
        merge(transfer.to, [dimension], [selector], context);
      } else for (const context of outputContexts) {
        if (explain && boundary?.kind === "return" && input.context) {
          const key = JSON.stringify([JSON.stringify([input.context, boundary.callSiteId]), context]);
          // Keep a late-bound group, not a cross product of every caller fact
          // and callee-exit fact. New provenance must not reexecute data flow.
          merge(transfer.to, [dimension], [selector], context,
            { ruleIds: [rule.id], inputs: [input], callerPremiseKey: key });
        } else merge(transfer.to, [dimension], [selector], context, { ruleIds: [rule.id], inputs: [input],
          ...(!boundary && input.context && !context ? { openContext: input.context } : {}) });
      }
    }
  };

  for (const seed of seeds) {
    const selectors = seed.selectors.length ? seed.selectors : ["*"];
    if (seed.source.kind === "entity") merge(seed.source.entityId, seed.dimensions, selectors);
    else for (const rule of logicRules.get(seed.source.ownerSymbolId) ?? []) for (const transfer of rule.transfers.filter(({ from }) => from === "$logic")) {
      for (const dimension of seed.dimensions) for (const selector of selectors) apply(rule, transfer, { id: -1, entityId: "$logic", dimension, selector, context: "" });
    }
  }
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const input = queue[cursor]!;
    for (const { rule, transfer } of rulesBySource.get(input.entityId) ?? []) apply(rule, transfer, input);
  }

  const causalRules = (entityId: string): string[] => {
    const selected = [...facts.values()].filter(fact => fact.entityId === entityId);
    const pending = [...selected], seen = new Set<number>(), opened = new Set<string>(), rules = new Set<string>();
    const openContext = (context: string): void => {
      const contexts = [context];
      for (let cursor = 0; cursor < contexts.length; cursor++) {
        const current = contexts[cursor]!;
        if (!current || opened.has(current)) continue;
        opened.add(current);
        for (const premise of contextOrigins.get(current)?.values() ?? []) {
          rules.add(premise.ruleId);
          if (premise.input.entityId !== "$logic") pending.push(premise.input);
          if (premise.input.context) contexts.push(premise.input.context);
        }
      }
    };
    // An observable inside a callee, or an effect that escaped to shared
    // state, can depend on every caller of that entry fact. A matched return
    // instead carries only its own caller premise in the derivation above.
    for (const fact of selected) if (fact.context) openContext(fact.context);
    while (pending.length) {
      const key = pending.pop()!.id;
      if (seen.has(key)) continue;
      seen.add(key);
      for (const derivation of derivations.get(key) ?? []) {
        for (const ruleId of derivation.ruleIds) rules.add(ruleId);
        pending.push(...derivation.inputs);
        if (derivation.callerPremiseKey) for (const premise of callerPremises.get(derivation.callerPremiseKey)?.values() ?? []) {
          rules.add(premise.ruleId);
          if (premise.input.entityId !== "$logic") pending.push(premise.input);
        }
        if (derivation.openContext) openContext(derivation.openContext);
      }
    }
    return [...rules].sort();
  };
  const ruleById = new Map(graph.rules.map(rule => [rule.id, rule]));
  const obligations = graph.entities.filter(({ kind, id }) => kind === "observable" && states.has(id)).map((observable) => {
    const state = states.get(observable.id)!, causalRuleIds = causalRules(observable.id);
    return {
      observableId: observable.id,
      contractId: observable.contractId!,
      dimensions: [...state.dimensions].sort(), selectors: [...state.selectors].sort(), causalRuleIds,
      evidencePaths: [...new Set([...(observable.evidence.map(({ path }) => path)), ...causalRuleIds.flatMap((id) => ruleById.get(id)!.evidence.map(({ path }) => path))])].sort(),
    };
  }).sort((left, right) => left.observableId.localeCompare(right.observableId));
  const entityExplanations = [...explanationTargets].filter(id => states.has(id)).sort().map(entityId => {
    const causalRuleIds = causalRules(entityId);
    return { entityId, causalRuleIds, evidencePaths: [...new Set([
      ...entities.get(entityId)!.evidence.map(item => item.path),
      ...causalRuleIds.flatMap(id => ruleById.get(id)!.evidence.map(item => item.path)),
    ])].sort() };
  });
  const blockingGaps = [...graph.gaps.flatMap((gap) => {
    const state = states.get(gap.frontierEntityId), closed = verifiedBarrierIds.has(gap.id);
    if (!state || closed) return [];
    const dimensions = gap.dimensions.filter((dimension) => state.dimensions.has(dimension));
    return dimensions.length ? [{ gapId: gap.id, frontierEntityId: gap.frontierEntityId, dimensions, reason: gap.reason, closureRequirement: gap.closureRequirement }] : [];
  }), ...derivedGaps.values()].sort((left, right) => left.gapId.localeCompare(right.gapId));
  const entityImpacts = [...states.entries()].map(([entityId, state]) => {
    const entity = entities.get(entityId)!;
    return {
      entityId, kind: entity.kind, dimensions: [...state.dimensions].sort(), selectors: [...state.selectors].sort(),
      evidencePaths: [...new Set(entity.evidence.map(({ path }) => path))].sort(),
    };
  }).sort((left, right) => left.entityId.localeCompare(right.entityId));
  return {
    schemaVersion: 1, graphDigest, sourceKey: graph.sourceKey, seeds: structuredClone(seeds),
    impactedEntityIds: [...states.keys()].sort(), entityImpacts, impactedRuleIds: [...impactedRules].sort(), obligations,
    ...(options.explainEntityIds ? { entityExplanations } : {}),
    cycles: stronglyConnectedComponents(graph, new Set(states.keys())).filter((component) => component.length > 1),
    blockingGaps, verifiedBarrierIds: [...verifiedBarrierIds].sort(),
    universeClosure,
    certifiable: obligations.length > 0 && blockingGaps.length === 0 && universeClosure !== null,
  };
}

/** Issue a short-lived closure receipt from a host-owned analyzer/control-plane
 * adapter. The key must never enter the model-facing runtime or target process. */
export function issueBehaviorBarrierReceipt(input: Omit<BehaviorBarrierReceipt, "schemaVersion" | "nonce" | "issuedAt" | "hmacSha256"> & { issuedAt?: string }, key: Uint8Array): BehaviorBarrierReceipt {
  if (key.byteLength < 32) throw new Error("Behavior barrier signing key must contain at least 32 bytes.");
  const unsigned = { schemaVersion: 1 as const, gapId: input.gapId, graphDigest: input.graphDigest, sourceKey: input.sourceKey, closureRequirement: input.closureRequirement, artifactSha256: input.artifactSha256, issuer: input.issuer, nonce: randomUUID(), issuedAt: input.issuedAt ?? new Date().toISOString(), expiresAt: input.expiresAt };
  validateBarrierShape(unsigned);
  return { ...unsigned, hmacSha256: signBarrier(unsigned, key) };
}

export function issueBehaviorUniverseReceipt(input: Omit<BehaviorUniverseReceipt, "schemaVersion" | "nonce" | "issuedAt" | "hmacSha256"> & { issuedAt?: string }, key: Uint8Array): BehaviorUniverseReceipt {
  if (key.byteLength < 32) throw new Error("Behavior universe signing key must contain at least 32 bytes.");
  const unsigned = {
    schemaVersion: 1 as const, graphDigest: input.graphDigest, sourceKey: input.sourceKey, closure: input.closure,
    inventorySha256: input.inventorySha256, analyzerSetSha256: input.analyzerSetSha256, issuer: input.issuer,
    nonce: randomUUID(), issuedAt: input.issuedAt ?? new Date().toISOString(), expiresAt: input.expiresAt,
  };
  validateUniverseShape(unsigned);
  return { ...unsigned, hmacSha256: signUniverse(unsigned, key) };
}

export function behaviorGraphDigest(graph: BehaviorGraph): string { return digest(canonicalGraph(graph)); }
export function behaviorImpactCertificateDigest(certificate: BehaviorImpactCertificate): string { return digest(certificate); }

function mapSelectors(input: ReadonlySet<string>, mapping: BehaviorTransfer["selectorMap"]): Set<string> {
  if (mapping === "unknown") return new Set(["*"]);
  if (mapping === "identity") return new Set(input);
  if (!Array.isArray(mapping)) {
    if (mapping.kind === "all") return new Set(["*"]);
    if (mapping.kind === "field-write") return new Set([`resolve:field:${JSON.stringify(mapping.field)}`]);
    const result = new Set<string>();
    for (const selector of input) {
      // Only tagged first-field facts can exclude a sibling. Unknown/whole
      // values and other selector domains stay conservative. Nested contents
      // widen after selection: the finite domain never grows recursive paths.
      if (!selector.startsWith("resolve:field:")) { result.add("*"); continue; }
      try {
        const field: unknown = JSON.parse(selector.slice("resolve:field:".length));
        if (typeof field !== "string" || field === mapping.field) result.add("*");
      } catch { result.add("*"); }
    }
    return result;
  }
  const result = new Set<string>();
  for (const selector of input) {
    if (selector === "*") { result.add("*"); continue; }
    const selected = mapping.filter(({ from }) => from === selector);
    if (!selected.length) result.add("*"); else for (const item of selected) result.add(item.to);
  }
  return result;
}

function stronglyConnectedComponents(graph: BehaviorGraph, impacted: ReadonlySet<string>): string[][] {
  const adjacency = new Map<string, Set<string>>();
  for (const rule of graph.rules) for (const transfer of rule.transfers) if (transfer.from !== "$logic" && impacted.has(transfer.from) && impacted.has(transfer.to)) adjacency.set(transfer.from, new Set([...(adjacency.get(transfer.from) ?? []), transfer.to]));
  let nextIndex = 0; const indices = new Map<string, number>(), low = new Map<string, number>(), stack: string[] = [], onStack = new Set<string>(), output: string[][] = [];
  const visit = (node: string): void => {
    indices.set(node, nextIndex); low.set(node, nextIndex); nextIndex += 1; stack.push(node); onStack.add(node);
    for (const target of adjacency.get(node) ?? []) {
      if (!indices.has(target)) { visit(target); low.set(node, Math.min(low.get(node)!, low.get(target)!)); }
      else if (onStack.has(target)) low.set(node, Math.min(low.get(node)!, indices.get(target)!));
    }
    if (low.get(node) !== indices.get(node)) return;
    const component: string[] = []; let selected: string;
    do { selected = stack.pop()!; onStack.delete(selected); component.push(selected); } while (selected !== node);
    output.push(component.sort());
  };
  for (const node of [...impacted].sort()) if (!indices.has(node)) visit(node);
  return output.sort((left, right) => left[0]!.localeCompare(right[0]!));
}

function validateGraph(graph: BehaviorGraph, seeds: ImpactSeed[], barriers: ReadonlySet<string>): void {
  if (graph.schemaVersion !== 1 || !graph.sourceKey.trim()) throw new Error("Behavior Graph requires schemaVersion 1 and an exact source key.");
  unique("entity", graph.entities); unique("rule", graph.rules); unique("gap", graph.gaps);
  const entities = new Map(graph.entities.map((entity) => [entity.id, entity]));
  for (const entity of graph.entities) {
    if (!entity.name.trim() || !entity.evidence.length) throw new Error(`Behavior entity '${entity.id}' lacks a name or source evidence.`);
    if (entity.kind === "observable" && !entity.contractId?.trim()) throw new Error(`Observable '${entity.id}' lacks a product contract.`);
    if (entity.observableBinding && (entity.kind !== "observable" || entity.observableBinding.kind !== "owned-node-export" || !entity.observableBinding.boundaryPath || entity.observableBinding.boundaryPath.startsWith("/") || entity.observableBinding.boundaryPath.split(/[\\/]/u).includes("..") || !entity.observableBinding.exportName.trim() || !hex(entity.observableBinding.oracleSha256) || !hex(entity.observableBinding.observationReceiptSha256))) throw new Error(`Behavior entity '${entity.id}' has an invalid observable binding.`);
    validateEvidence(entity.evidence, `entity '${entity.id}'`);
    if (entity.activationOwnerSymbolId !== undefined && entities.get(entity.activationOwnerSymbolId)?.kind !== "symbol") throw new Error(`Behavior entity '${entity.id}' has an invalid activation owner.`);
  }
  const callSites = new Map<string, string>();
  for (const rule of graph.rules) {
    if (entities.get(rule.ownerSymbolId)?.kind !== "symbol") throw new Error(`Behavior rule '${rule.id}' has no owning symbol.`);
    if (!rule.transfers.length || !rule.evidence.length) throw new Error(`Behavior rule '${rule.id}' lacks transfers or source evidence.`);
    validateEvidence(rule.evidence, `rule '${rule.id}'`);
    for (const transfer of rule.transfers) {
      if (transfer.from !== "$logic" && !entities.has(transfer.from)) throw new Error(`Behavior rule '${rule.id}' consumes unknown entity '${transfer.from}'.`);
      if (!entities.has(transfer.to) || !transfer.dimensions.length) throw new Error(`Behavior rule '${rule.id}' has an invalid target or empty dimension set.`);
      validateDimensions(transfer.dimensions, `rule '${rule.id}'`);
      const mapping = transfer.selectorMap;
      const validMapping = mapping === "identity" || mapping === "unknown" || (Array.isArray(mapping)
        ? mapping.every(item => item && typeof item.from === "string" && typeof item.to === "string")
        : mapping && typeof mapping === "object" && (mapping.kind === "all" && Object.keys(mapping).length === 1
          || ["field-read", "field-write"].includes(mapping.kind) && "field" in mapping && typeof mapping.field === "string" && Object.keys(mapping).length === 2));
      if (!validMapping) throw new Error(`Behavior rule '${rule.id}' has an invalid selector mapping.`);
      if (transfer.influence !== undefined && !["data", "control"].includes(transfer.influence)) throw new Error(`Behavior rule '${rule.id}' has an invalid influence mode.`);
      const boundary = transfer.callContext;
      if (boundary !== undefined) {
        if (!boundary || !["enter", "return"].includes(boundary.kind) || typeof boundary.callSiteId !== "string" || !boundary.callSiteId.trim() || entities.get(boundary.calleeSymbolId)?.kind !== "symbol" || transfer.from === "$logic") throw new Error(`Behavior rule '${rule.id}' has an invalid call context.`);
        const sourceOwner = entities.get(transfer.from)?.activationOwnerSymbolId;
        const targetOwner = entities.get(transfer.to)?.activationOwnerSymbolId;
        if (boundary.kind === "enter" ? targetOwner !== boundary.calleeSymbolId || (sourceOwner !== undefined && sourceOwner !== rule.ownerSymbolId) : sourceOwner !== boundary.calleeSymbolId || (targetOwner !== undefined && targetOwner !== rule.ownerSymbolId)) throw new Error(`Behavior rule '${rule.id}' has inconsistent call context ownership.`);
        const identity = JSON.stringify([rule.ownerSymbolId, boundary.calleeSymbolId]);
        if (callSites.has(boundary.callSiteId) && callSites.get(boundary.callSiteId) !== identity) throw new Error(`Behavior call site '${boundary.callSiteId}' has conflicting owners.`);
        callSites.set(boundary.callSiteId, identity);
      }
    }
  }
  for (const gap of graph.gaps) {
    if (!entities.has(gap.frontierEntityId) || !gap.dimensions.length || !gap.evidence.length) throw new Error(`Behavior gap '${gap.id}' is invalid.`);
    validateDimensions(gap.dimensions, `gap '${gap.id}'`);
    validateEvidence(gap.evidence, `gap '${gap.id}'`);
  }
  for (const barrier of barriers) if (!graph.gaps.some(({ id }) => id === barrier)) throw new Error(`Verified barrier '${barrier}' does not close a known graph gap.`);
  if (!seeds.length) throw new Error("Behavior impact requires at least one semantic delta seed.");
  for (const seed of seeds) {
    if (!seed.dimensions.length) throw new Error("Behavior impact seed has no delta dimensions.");
    validateDimensions(seed.dimensions, "impact seed");
    if (!Array.isArray(seed.selectors) || seed.selectors.some(selector => typeof selector !== "string")) throw new Error("Behavior impact seed has invalid selectors.");
    if (seed.source.kind === "entity" && !entities.has(seed.source.entityId)) throw new Error(`Behavior impact seed references unknown entity '${seed.source.entityId}'.`);
    if (seed.source.kind === "logic" && entities.get(seed.source.ownerSymbolId)?.kind !== "symbol") throw new Error(`Behavior impact seed references unknown symbol '${seed.source.ownerSymbolId}'.`);
  }
}

function verifyBarrierReceipts(graph: BehaviorGraph, graphDigest: string, options: BehaviorImpactOptions): Set<string> {
  const receipts = options.barrierReceipts ?? [];
  if (!receipts.length) return new Set();
  if (!options.barrierKey || options.barrierKey.byteLength < 32) throw new Error("Behavior barrier receipts require a host verification key of at least 32 bytes.");
  if (!options.trustedIssuers?.size) throw new Error("Behavior barrier receipts require an explicit trusted issuer policy.");
  const now = (options.now ?? new Date()).getTime(), verified = new Set<string>(), nonces = new Set<string>();
  for (const receipt of receipts) {
    validateBarrierShape(receipt);
    if (receipt.graphDigest !== graphDigest || receipt.sourceKey !== graph.sourceKey) throw new Error(`Behavior barrier '${receipt.gapId}' belongs to another graph or source revision.`);
    const gap = graph.gaps.find(({ id }) => id === receipt.gapId);
    if (!gap || gap.closureRequirement === "operator-assumption" || gap.closureRequirement !== receipt.closureRequirement) throw new Error(`Behavior barrier '${receipt.gapId}' cannot close the declared graph gap.`);
    if (!options.trustedIssuers.has(receipt.issuer)) throw new Error(`Behavior barrier '${receipt.gapId}' has an untrusted issuer.`);
    if (new Date(receipt.issuedAt).getTime() > now || new Date(receipt.expiresAt).getTime() < now) throw new Error(`Behavior barrier '${receipt.gapId}' is not currently valid.`);
    if (nonces.has(receipt.nonce)) throw new Error("Behavior barrier receipt nonce was replayed."); nonces.add(receipt.nonce);
    const { hmacSha256, ...unsigned } = receipt, expected = signBarrier(unsigned, options.barrierKey);
    if (!safeEqual(hmacSha256, expected)) throw new Error(`Behavior barrier '${receipt.gapId}' failed host authentication.`);
    verified.add(receipt.gapId);
  }
  return verified;
}

function verifyUniverseReceipt(graph: BehaviorGraph, graphDigest: string, options: BehaviorImpactOptions): BehaviorImpactCertificate["universeClosure"] {
  const receipt = options.universeReceipt;
  if (!receipt) return null;
  if (!options.universeKey || options.universeKey.byteLength < 32) throw new Error("Behavior universe receipt requires a host verification key of at least 32 bytes.");
  if (!options.trustedUniverseIssuers?.size) throw new Error("Behavior universe receipt requires an explicit trusted issuer policy.");
  validateUniverseShape(receipt);
  if (receipt.graphDigest !== graphDigest || receipt.sourceKey !== graph.sourceKey) throw new Error("Behavior universe receipt belongs to another graph or source revision.");
  if (!options.trustedUniverseIssuers.has(receipt.issuer)) throw new Error("Behavior universe receipt has an untrusted issuer.");
  const now = (options.now ?? new Date()).getTime();
  if (new Date(receipt.issuedAt).getTime() > now || new Date(receipt.expiresAt).getTime() < now) throw new Error("Behavior universe receipt is not currently valid.");
  const { hmacSha256, ...unsigned } = receipt;
  if (!safeEqual(hmacSha256, signUniverse(unsigned, options.universeKey))) throw new Error("Behavior universe receipt failed host authentication.");
  return {
    receiptSha256: digest(receipt), closure: receipt.closure, inventorySha256: receipt.inventorySha256,
    analyzerSetSha256: receipt.analyzerSetSha256, issuer: receipt.issuer,
  };
}

function validateBarrierShape(receipt: Omit<BehaviorBarrierReceipt, "hmacSha256"> | BehaviorBarrierReceipt): void {
  const issued = new Date(receipt.issuedAt).getTime(), expires = new Date(receipt.expiresAt).getTime();
  if (receipt.schemaVersion !== 1 || !receipt.gapId.trim() || !hex(receipt.graphDigest) || !receipt.sourceKey.trim() || !["static-resolution", "host-universe-receipt", "topology-attestation"].includes(receipt.closureRequirement)
    || !hex(receipt.artifactSha256) || !receipt.issuer.trim() || !receipt.nonce.trim() || !Number.isFinite(issued) || !Number.isFinite(expires) || expires <= issued
    || ("hmacSha256" in receipt && !hex(receipt.hmacSha256))) throw new Error("Behavior barrier receipt is malformed.");
}

function signBarrier(receipt: Omit<BehaviorBarrierReceipt, "hmacSha256">, key: Uint8Array): string {
  return createHmac("sha256", key).update(canonical(receipt)).digest("hex");
}

function validateUniverseShape(receipt: Omit<BehaviorUniverseReceipt, "hmacSha256"> | BehaviorUniverseReceipt): void {
  const issued = new Date(receipt.issuedAt).getTime(), expires = new Date(receipt.expiresAt).getTime();
  if (receipt.schemaVersion !== 1 || !hex(receipt.graphDigest) || !receipt.sourceKey.trim()
    || !["complete-source-universe", "runtime-topology-universe"].includes(receipt.closure)
    || !hex(receipt.inventorySha256) || !hex(receipt.analyzerSetSha256) || !receipt.issuer.trim() || !receipt.nonce.trim()
    || !Number.isFinite(issued) || !Number.isFinite(expires) || expires <= issued
    || ("hmacSha256" in receipt && !hex(receipt.hmacSha256))) throw new Error("Behavior universe receipt is malformed.");
}

function signUniverse(receipt: Omit<BehaviorUniverseReceipt, "hmacSha256">, key: Uint8Array): string {
  return createHmac("sha256", key).update(canonical(receipt)).digest("hex");
}

function safeEqual(left: string, right: string): boolean {
  if (!hex(left) || !hex(right)) return false;
  return timingSafeEqual(Buffer.from(left, "hex"), Buffer.from(right, "hex"));
}

function validateEvidence(values: BehaviorEvidence[], label: string): void {
  for (const value of values) if (!value.path || value.path.startsWith("/") || value.path.split(/[\\/]/u).includes("..") || !hex(value.sourceSha256) || !value.analyzerId.trim() || !hex(value.analyzerSha256)) throw new Error(`Behavior ${label} contains invalid evidence.`);
}
function unique(label: string, values: Array<{ id: string }>): void {
  const ids = values.map(({ id }) => id); if (ids.some((id) => !id.trim()) || new Set(ids).size !== ids.length) throw new Error(`Behavior Graph contains invalid or duplicate ${label} IDs.`);
}
function validateDimensions(values: DeltaDimension[], label: string): void {
  if (new Set(values).size !== values.length || values.some((value) => !BEHAVIOR_DELTA_DIMENSIONS.includes(value))) throw new Error(`Behavior ${label} has invalid or duplicate delta dimensions.`);
}
function canonicalGraph(graph: BehaviorGraph): BehaviorGraph {
  return { ...graph, entities: [...graph.entities].sort(byId), rules: [...graph.rules].sort(byId), gaps: [...graph.gaps].sort(byId) };
}
function byId<T extends { id: string }>(left: T, right: T): number { return left.id.localeCompare(right.id); }
function hex(value: string): boolean { return /^[a-f0-9]{64}$/iu.test(value); }
function canonical(value: unknown): string { return JSON.stringify(stable(value)); }
function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => [key, stable(item)]));
  return value;
}
function digest(value: unknown): string { return createHash("sha256").update(canonical(value)).digest("hex"); }
