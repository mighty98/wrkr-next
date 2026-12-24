import {validateJvmModuleCompilerBinding,type JvmCompilerCut} from '@thewrkr/worlds/jvm-source-facts';
import { canonicalAssuranceJson } from "@thewrkr/worlds";
import { validateBoundaryInventory, type BoundaryAdapterIdentityV1, type BoundaryCoordinateV1, type SourceAnchorV1 } from "@thewrkr/worlds/boundary-inventory";
import { moduleGuestPlan, moduleTierPlanJsonSchema, validateModuleTierWorldEvidence } from "@thewrkr/worlds/module-tier";
import { moduleAdapterMechanisms, type ModuleAdapterRegistry, type ModuleAdapterRegistryEntryV1 } from "@thewrkr/worlds/module-adapter";
import { moduleAdapterRegistry } from "@thewrkr/worlds/module-world-adapter";
import { cutFidelity, type CutFidelity } from "@thewrkr/worlds/world-fidelity";

/**
 * Resolve's admission of the module tier of a process world (T5, plan rule 3).
 * The evidence is re-admitted from its parts under one process and module
 * admission; the module adapter must be one this Resolve trusts by digest;
 * every admitted module cut must be exact, installed by the adapter's own
 * mechanism, with no unused or unexpected calls. The receipt is re-derived
 * from the guest's control-runtime audit, so a receipt that flatters the audit
 * is refused. Module escapes, open module candidates (dependency injection,
 * dynamic dispatch and the other limits an adapter names) and inventory gaps
 * become named gaps; fidelity comes from each cut's receipt.
 */
export interface ModuleTierGap { code: string; detail: string; coordinate: BoundaryCoordinateV1 | null; anchors: SourceAnchorV1[] }
export interface VerifiedModuleTierCut {
  candidateId: string; coordinate: BoundaryCoordinateV1; anchors: SourceAnchorV1[]; controlId: string; operations: string[];
  mechanism: string; method: string; sites: number; basis: string; calls: number; fidelity: CutFidelity;
  /** The installed package the guest proved defines the binding, when it is outside the repository. */
  provider: { package: string; version: string } | null;
}
export interface VerifiedModuleTier {
  kind: "ResolveVerifiedModuleTier"; version: 1;
  adapter: BoundaryAdapterIdentityV1; language: string; mechanism: string; admissionDigest: string;
  inventoryDigest: string; planDigest: string; receiptDigest: string; entryPath: string; tiers: string[]; cuts: VerifiedModuleTierCut[]; gaps: ModuleTierGap[];
  /** Every inventoried module boundary, so a discharged module cut can be checked against its importer's other bindings. */
  candidates: Array<{ id: string; coordinate: BoundaryCoordinateV1; completeness: "exact" | "open" }>;
}

/** The module adapters this Resolve release trusts: those of the Worlds it was built with. */
export function trustedModuleAdapters(): ModuleAdapterRegistry { return moduleAdapterRegistry(); }

/** Checks the module tier part of a /boundaries/discover answer and rebuilds its world-author schema from the inventory. */
export function verifyModuleTierDiscovery(value: unknown, request: { revision: string; entryPath: string }, registry: ModuleAdapterRegistry = trustedModuleAdapters()) {
  const answer = value as { kind?: unknown; version?: unknown; language?: unknown; inventory?: unknown; mechanisms?: unknown; manifest?: unknown; planSchema?: unknown } | null;
  if (!answer || answer.kind !== "WorldsModuleTierDiscovery" || answer.version !== 1 || typeof answer.language !== "string") throw new Error("Worlds returned an invalid module tier discovery.");
  const inventory = validateBoundaryInventory(answer.inventory);
  if (inventory.source.revision !== request.revision || inventory.entry.path !== request.entryPath || inventory.entry.symbol !== null) throw new Error("Module tier discovery describes a different entry or revision.");
  const trusted = trustedAdapter(registry, inventory.adapter);
  if (trusted.manifest.language !== answer.language) throw new Error("Module tier discovery names another language than its adapter.");
  const mechanisms = moduleAdapterMechanisms(trusted.manifest);
  if (canonicalAssuranceJson(answer.mechanisms) !== canonicalAssuranceJson(mechanisms)) throw new Error("Module tier discovery claims a mechanism its adapter does not install.");
  if (canonicalAssuranceJson(answer.manifest) !== canonicalAssuranceJson(trusted.manifest)) throw new Error("Module tier discovery carries another manifest than its trusted adapter.");
  if (inventory.candidates.some(candidate => candidate.tier !== "module" || candidate.coordinate.kind !== "module" || candidate.coordinate.language !== answer.language)) throw new Error("Module tier discovery lists a boundary of another tier or language.");
  // The schema is rebuilt here, with the adapter's own modes and port kinds; a model never sees a schema Worlds merely asserted.
  const planSchema = moduleTierPlanJsonSchema(inventory, registry);
  if (canonicalAssuranceJson(planSchema) !== canonicalAssuranceJson(answer.planSchema)) throw new Error("Module tier discovery schema differs from its inventory.");
  return { kind: "WorldsModuleTierDiscovery" as const, version: 1 as const, language: answer.language, inventory, mechanisms, manifest: trusted.manifest, planSchema };
}

/** Admits one executed process world with a module tier and returns its verified module cuts and gaps. */
export function verifyModuleTierExecution(input: { evidence: unknown; revision: string; entryPath: string; now: number; networkWorld?: { inventory?: unknown; plan?: unknown }; storageWorld?: unknown; registry?: ModuleAdapterRegistry }): VerifiedModuleTier {
  const execution = input.evidence as { moduleTier?: unknown; moduleTierSet?: unknown; moduleCompilerBinding?: unknown; image?:unknown; session?:{image?:unknown}; source?: string | { revision?: unknown } } | null;
  if (!execution || execution.moduleTier === undefined || execution.moduleTierSet === undefined) throw new Error("The evidence lacks its module tier receipt.");
  if (execution.source !== undefined && (typeof execution.source === "string" ? execution.source : execution.source?.revision) !== input.revision) throw new Error("Module tier evidence is for another revision.");
  const registry = input.registry ?? trustedModuleAdapters();
  // Every tier the run had is re-admitted here: the process world of a CLI, the network and storage worlds the proof asked for.
  const verified = validateModuleTierWorldEvidence(execution as never, registry, { ...(input.networkWorld ? { networkPlan: input.networkWorld.plan, networkInventory: input.networkWorld.inventory } : {}), ...(input.storageWorld !== undefined ? { storageWorld: input.storageWorld } : {}), now: input.now });
  const { inventory, receipt, guestAudit, admission } = verified.module;
  if (inventory.source.revision !== input.revision || inventory.entry.path !== input.entryPath) throw new Error("Module tier inventory describes a different entry or revision.");
  const trusted = trustedAdapter(registry, receipt.adapter);
  const language = trusted.manifest.language, mechanism = trusted.manifest.mechanism;
  if(language==='jvm')validateJvmModuleCompilerBinding(execution.moduleCompilerBinding,{repositoryId:inventory.source.repository,revision:input.revision,image:execution.session?.image??execution.image,cuts:moduleGuestPlan(admission,inventory).cuts as JvmCompilerCut[]});
  const candidates = new Map(inventory.candidates.map(candidate => [candidate.id, candidate]));
  const ports = new Map(admission.plan.cuts.map(cut => [cut.candidateId, cut]));
  const cuts = receipt.cuts.map(cut => {
    const candidate = candidates.get(cut.candidateId)!;
    const where = `${candidate.coordinate.kind === "module" ? `${candidate.coordinate.specifier}.${candidate.coordinate.exportName}` : canonicalAssuranceJson(candidate.coordinate)}`;
    if (candidate.completeness !== "exact") throw new Error(`Module tier cut on ${where} is not an exact boundary.`);
    if (cut.mechanism !== mechanism) throw new Error(`Module tier cut on ${where} was installed by ${cut.mechanism}, not by its adapter's ${mechanism}.`);
    if (!cut.installed) throw new Error(`Module tier cut on ${where} was not installed: ${guestAudit.refused.find(item => item.candidateId === cut.candidateId)?.reason ?? "the guest did not report it"}.`);
    if (cut.unused.length || cut.unexpected.length) throw new Error(`Module tier cut on ${where} reports unused or unexpected calls.`);
    const install = guestAudit.installed.find(item => item.candidateId === cut.candidateId)!;
    const planned = ports.get(cut.candidateId)!;
    return { candidateId: cut.candidateId, coordinate: candidate.coordinate, anchors: candidate.anchors, controlId: planned.controlId as string, operations: [...planned.operations],
      mechanism: cut.mechanism, method: install.method, sites: install.sites, basis: cut.basis, calls: cut.calls, fidelity: cutFidelity(cut, input.now), provider: install.provider ?? null };
  });
  const gaps: ModuleTierGap[] = [
    ...verified.gaps.filter(gap => gap.tier === "module").map(gap => ({ code: gap.code, detail: `The world observed ${gap.attempts} call${gap.attempts === 1 ? "" : "s"} of a cut module boundary that reached the real code.`, coordinate: gap.coordinate, anchors: [] })),
    ...inventory.candidates.filter(candidate => candidate.completeness === "open").flatMap(candidate => candidate.openFindings.map(finding => ({ code: finding.code, detail: finding.detail, coordinate: candidate.coordinate, anchors: candidate.anchors }))),
    ...inventory.gaps.map(gap => ({ code: gap.code, detail: gap.detail, coordinate: null, anchors: gap.anchors })),
  ];
  return {
    kind: "ResolveVerifiedModuleTier", version: 1, adapter: receipt.adapter, language, mechanism, admissionDigest: verified.admission.digest,
    inventoryDigest: inventory.digest, planDigest: admission.planDigest, receiptDigest: receipt.digest, entryPath: input.entryPath, tiers: verified.admission.body.tiers.map(tier => tier.tier), cuts, gaps,
    candidates: inventory.candidates.map(candidate => ({ id: candidate.id, coordinate: structuredClone(candidate.coordinate), completeness: candidate.completeness })),
  };
}

/**
 * Every module cut must match the source Resolve analysed: an anchor in an
 * analysed file with other bytes refutes the world; one in a file the
 * analysis never read leaves that cut undischarged and becomes a gap.
 */
export function anchorModuleTier(world: VerifiedModuleTier, analysedFiles: ReadonlyMap<string, string | null>): VerifiedModuleTier {
  const gaps = [...world.gaps];
  for (const cut of world.cuts) for (const anchor of cut.anchors) {
    const sha256 = analysedFiles.get(anchor.path);
    if (sha256 === undefined || sha256 === null) { gaps.push({ code: "cut-outside-analysis", detail: `A module cut is anchored in ${anchor.path}, which the analysis did not read.`, coordinate: cut.coordinate, anchors: [anchor] }); continue; }
    if (`sha256:${sha256.replace(/^sha256:/u, "")}` !== anchor.sourceDigest) throw new Error(`Module tier cut anchor in ${anchor.path} differs from the analysed source.`);
  }
  return { ...world, gaps };
}

function trustedAdapter(registry: ModuleAdapterRegistry, identity: unknown): ModuleAdapterRegistryEntryV1 {
  const entry = registry.trusted(identity);
  if (!entry) throw new Error("The module boundaries were discovered by an adapter this Resolve does not trust by digest.");
  return entry;
}
