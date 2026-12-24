import { assuranceDigest, canonicalAssuranceJson } from "@thewrkr/worlds";
import { validateBoundaryInventory, type BoundaryAdapterIdentityV1, type BoundaryCoordinateV1, type SourceAnchorV1 } from "@thewrkr/worlds/boundary-inventory";
import { admitModuleWorldPlan, moduleWorldPlanJsonSchema, type ModuleAdapterRegistry } from "@thewrkr/worlds/module-adapter";
import { rebindModuleWorld, validateModuleWorldEvidence } from "@thewrkr/worlds/module-world";
import { moduleAdapterRegistry } from "@thewrkr/worlds/module-world-adapter";
import { cutFidelity, type CutFidelity } from "@thewrkr/worlds/world-fidelity";
import { deriveNerveGraphId, type NerveGraph } from "../runtime/nerve-graph.js";

/**
 * Resolve's admission of a module world (plan rule 3) for the module adapters
 * Worlds ships (Python, Ruby, PHP). Worlds's evidence is re-admitted
 * from its parts with the adapter registry this Resolve trusts by digest; the
 * executed plan must be exactly the plan the proof requested; every cut must
 * be installed with no unused or unexpected calls, and the whole control
 * audit (argument ports too) must be clean. Each cut receipt is recomputed
 * from the guest's report, never taken as given. Escapes, open candidates and
 * inventory gaps become named gaps; fidelity comes from each cut's receipt.
 */
export interface ModuleWorldGap { code: string; detail: string; coordinate: BoundaryCoordinateV1 | null; anchors: SourceAnchorV1[] }
export interface VerifiedModuleWorldCut {
  candidateId: string; coordinate: BoundaryCoordinateV1; anchors: SourceAnchorV1[]; operations: string[]; controlId: string;
  mechanism: string; basis: string; calls: number; fidelity: CutFidelity;
  /** Nerve import edges this cut stands on; a cut Nerve cannot see controls the world but discharges nothing. */
  nerveEdgeIds: string[];
  /** The installed package the guest proved defines the binding, when it is outside the repository. */
  provider: { package: string; version: string } | null;
}
export interface VerifiedModuleWorld {
  kind: "ResolveVerifiedModuleWorld"; version: 1; language: string;
  adapter: BoundaryAdapterIdentityV1; inventoryDigest: string; planDigest: string; receiptDigest: string; observationDigest: string;
  entryPath: string; symbol: string; determinismRuns: number; observation: { completed: boolean; value: unknown; error: string | null };
  cuts: VerifiedModuleWorldCut[]; gaps: ModuleWorldGap[];
  /** Every module binding the inventory lists, cut or not, so a discharge can be checked against the bindings of each cut specifier. */
  candidates: Array<{ id: string; coordinate: BoundaryCoordinateV1; completeness: "exact" | "open" }>;
}
export interface ModuleWorldNodeInput { entryPath: string; symbol: string; world: unknown; cuts?: ModuleCutCoordinate[] }

/** The registry this Resolve release trusts: the module adapters of the Worlds it was built with. */
export function trustedModuleAdapterRegistry(): ModuleAdapterRegistry { return moduleAdapterRegistry(); }

/** Checks a /module-boundaries/discover answer and rebuilds its world-author schema from the inventory. */
export function verifyModuleWorldDiscovery(value: unknown, request: { revision: string; entryPath: string; symbol: string }, registry: ModuleAdapterRegistry = trustedModuleAdapterRegistry()) {
  const answer = value as { kind?: unknown; version?: unknown; language?: unknown; inventory?: unknown; manifest?: unknown; planSchema?: unknown } | null;
  if (!answer || answer.kind !== "WorldsModuleWorldDiscovery" || answer.version !== 1 || typeof answer.language !== "string") throw new Error("Worlds returned an invalid module boundary discovery.");
  const inventory = validateBoundaryInventory(answer.inventory);
  if (inventory.source.revision !== request.revision || inventory.entry.path !== request.entryPath || inventory.entry.symbol !== request.symbol) throw new Error("Module boundary discovery describes a different entry or revision.");
  const entry = registry.trusted(inventory.adapter);
  if (!entry || entry.manifest.language !== answer.language) throw new Error("Module boundary discovery came from an untrusted module adapter.");
  if (canonicalAssuranceJson(entry.manifest) !== canonicalAssuranceJson(answer.manifest)) throw new Error("Module boundary discovery names another adapter manifest than the trusted one.");
  // The schema is rebuilt here; a model never sees a schema Worlds merely asserted.
  const planSchema = moduleWorldPlanJsonSchema(inventory, registry);
  if (canonicalAssuranceJson(planSchema) !== canonicalAssuranceJson(answer.planSchema)) throw new Error("Module boundary discovery schema differs from its inventory.");
  return { kind: "WorldsModuleWorldDiscovery" as const, version: 1 as const, language: entry.manifest.language, inventory, manifest: entry.manifest, planSchema };
}

/**
 * Checks Worlds's rebinding of a reviewed module world to a repair
 * candidate by recomputing it: the candidate inventory must be the trusted
 * adapter's, at the candidate revision, and the rebound plan and evidence
 * must be exactly what moving every unchanged cut binding gives.
 */
export function verifyModuleWorldRebinding(value: unknown, request: { revision: string; inventory: unknown; plan: unknown }, registry: ModuleAdapterRegistry = trustedModuleAdapterRegistry()) {
  const answer = value as { kind?: unknown; version?: unknown; inventory?: unknown; plan?: unknown; evidence?: { digest?: unknown } } | null;
  if (!answer || answer.kind !== "WorldsModuleWorldRebindingAnswer" || answer.version !== 1) throw new Error("Worlds returned an invalid module world rebinding.");
  const inventory = validateBoundaryInventory(answer.inventory);
  if (inventory.source.revision !== request.revision) throw new Error("Module world rebinding describes another candidate revision.");
  if (!registry.trusted(inventory.adapter)) throw new Error("Module world rebinding came from an untrusted module adapter.");
  const recomputed = rebindModuleWorld({ base: { inventory: request.inventory, plan: request.plan }, candidate: { inventory }, registry });
  if (canonicalAssuranceJson(recomputed.plan) !== canonicalAssuranceJson(answer.plan) || recomputed.evidence.digest !== answer.evidence?.digest) throw new Error("Module world rebinding differs from what the unchanged bindings give.");
  return { kind: "ResolveVerifiedModuleWorldRebinding" as const, version: 1 as const, inventory, plan: recomputed.plan, evidence: recomputed.evidence };
}

/** The bounded input a module-world proof node may carry. */
export function moduleWorldNodeInput(value: unknown): ModuleWorldNodeInput {
  const input = value as Partial<ModuleWorldNodeInput> | null;
  if (!input || typeof input !== "object" || Array.isArray(input) || !["entryPath,symbol,world", "cuts,entryPath,symbol,world"].includes(Object.keys(input).sort().join(","))
    || typeof input.entryPath !== "string" || !input.entryPath || input.entryPath.startsWith("/") || input.entryPath.split("/").some(part => !part || part === "." || part === "..")
    || typeof input.symbol !== "string" || !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/u.test(input.symbol) || !input.world || typeof input.world !== "object")
    throw new Error("A module world proof names one entry function and its reviewed world plan.");
  return input as ModuleWorldNodeInput;
}

/**
 * Before execution: the module-world trigger must enter a file this analysis
 * read, and nothing else may run in the same proof as a product trigger.
 */
export function admitModuleWorldIntent(intent: unknown, graph: Pick<NerveGraph, "fileReceipts">): void {
  const nodes = (intent as { nodes?: Array<{ id?: unknown; role?: unknown; driverId?: unknown; input?: unknown }> } | null)?.nodes;
  if (!Array.isArray(nodes)) return;
  const worlds = nodes.filter(node => node?.driverId === "module-world");
  if (!worlds.length) return;
  if (worlds.length !== 1 || worlds[0]!.role !== "trigger" || nodes.filter(node => node?.role === "trigger").length !== 1) throw new Error("A module world proof has exactly one module-world trigger.");
  const input = moduleWorldNodeInput(worlds[0]!.input);
  if (!graph.fileReceipts.some(receipt => receipt.path === input.entryPath)) throw new Error("A module world enters a file this analysis did not read.");
}

/** Admits one executed module world and returns its verified cuts and gaps. */
export function verifyModuleWorldExecution(input: { evidence: unknown; output: unknown; revision: string; node: ModuleWorldNodeInput; now: number; registry?: ModuleAdapterRegistry }): VerifiedModuleWorld {
  const execution = input.evidence as { kind?: unknown; moduleWorld?: unknown; outputDigest?: unknown; determinismRuns?: unknown; source?: { revision?: unknown }; entrypointDigest?: unknown } | null;
  if (!execution || execution.kind !== "WorldsRepositoryExecutionEvidence" || execution.moduleWorld === undefined) throw new Error("Module world evidence lacks its world receipt.");
  if (execution.source?.revision !== input.revision) throw new Error("Module world evidence is for another revision.");
  const registry = input.registry ?? trustedModuleAdapterRegistry();
  const world = validateModuleWorldEvidence(execution.moduleWorld, registry);
  const inventory = world.inventory;
  if (inventory.source.revision !== input.revision || inventory.entry.path !== input.node.entryPath || inventory.entry.symbol !== input.node.symbol) throw new Error("Module world inventory describes a different entry or revision.");
  // The executed plan is exactly the reviewed one: re-admitted against the executed inventory.
  const requested = admitModuleWorldPlan(input.node.world, inventory, registry);
  if (requested.planDigest !== world.admission.planDigest) throw new Error("Module world ran a different plan than the proof requested.");
  if (world.determinismRuns < 2) throw new Error("Module world was not replayed to show that its admitted cuts determine the result.");
  if (world.guest.loads !== 1) throw new Error("Module world guest did not load exactly once.");
  if (world.audit.unexpected.length || world.audit.pending.length || world.audit.unused.length)
    throw new Error("Module world control audit reports unexpected, unfinished or unused calls.");
  const candidates = new Map(inventory.candidates.map(candidate => [candidate.id, candidate]));
  const planned = new Map(world.admission.plan.cuts.map(cut => [cut.candidateId, cut]));
  const cuts = world.receipt.cuts.map(cut => {
    const candidate = candidates.get(cut.candidateId)!;
    if (!cut.installed) throw new Error(`Module world cut on ${canonicalAssuranceJson(candidate.coordinate)} was not installed.`);
    if (cut.unused.length || cut.unexpected.length) throw new Error(`Module world cut on ${canonicalAssuranceJson(candidate.coordinate)} reports unused or unexpected calls.`);
    return { candidateId: cut.candidateId, coordinate: candidate.coordinate, anchors: candidate.anchors, operations: [...planned.get(cut.candidateId)!.operations], controlId: planned.get(cut.candidateId)!.controlId!,
      mechanism: cut.mechanism, basis: cut.basis, calls: cut.calls, fidelity: cutFidelity(cut, input.now), nerveEdgeIds: [] as string[], provider: world.guest.providers?.[cut.candidateId] ?? null };
  });
  // Coordinates the proof named for its analysis must be exactly the cuts that ran.
  if (input.node.cuts !== undefined) {
    const key = (cut: ModuleCutCoordinate) => canonicalAssuranceJson([cut.language, cut.importer, cut.specifier, cut.exportName]);
    const ran = cuts.map(cut => cut.coordinate as Extract<BoundaryCoordinateV1, { kind: "module" }>).map(coordinate => key({ language: coordinate.language, importer: coordinate.importer, specifier: coordinate.specifier, exportName: coordinate.exportName })).sort();
    if (canonicalAssuranceJson(ran) !== canonicalAssuranceJson(input.node.cuts.map(key).sort())) throw new Error("Module world cuts differ from the coordinates the proof named.");
  }
  // The output the oracle compares must be exactly what the world observed.
  if (canonicalAssuranceJson(input.output) !== canonicalAssuranceJson(world.observation) || execution.outputDigest !== assuranceDigest(input.output)) throw new Error("Module world output differs from its sealed observation.");
  const gaps: ModuleWorldGap[] = [
    ...world.receipt.escapes.map(escape => ({ code: "uncontrolled-module", detail: `The importer reached the cut binding ${escape.coordinate.kind === "module" ? `${escape.coordinate.exportName} of ${escape.coordinate.specifier}` : "?"} ${escape.attempts} time${escape.attempts === 1 ? "" : "s"} by another binding, which ran for real.`, coordinate: escape.coordinate, anchors: [] })),
    ...inventory.candidates.filter(candidate => candidate.completeness === "open").flatMap(candidate => candidate.openFindings.map(finding => ({ code: finding.code, detail: finding.detail, coordinate: candidate.coordinate, anchors: candidate.anchors }))),
    ...inventory.gaps.map(gap => ({ code: gap.code, detail: gap.detail, coordinate: null, anchors: gap.anchors })),
  ];
  return {
    kind: "ResolveVerifiedModuleWorld", version: 1, language: world.language, adapter: world.receipt.adapter, inventoryDigest: inventory.digest, planDigest: world.admission.planDigest,
    receiptDigest: world.receipt.digest, observationDigest: world.observationDigest, entryPath: input.node.entryPath, symbol: input.node.symbol, determinismRuns: world.determinismRuns,
    observation: structuredClone(world.observation), cuts, gaps,
    candidates: inventory.candidates.map(candidate => ({ id: candidate.id, coordinate: structuredClone(candidate.coordinate), completeness: candidate.completeness })),
  };
}

/**
 * Every cut must match the source Resolve analysed: an anchor in an analysed
 * file with other bytes refutes the world; an anchor in a file the analysis
 * never read becomes a gap. A cut stands on the Nerve import edges from its
 * importer to the module its specifier resolves to, when Nerve sees one.
 */
export function anchorModuleWorld(world: VerifiedModuleWorld, graph: Pick<NerveGraph, "fileReceipts" | "nodes" | "edges">): VerifiedModuleWorld {
  const files = new Map(graph.fileReceipts.map(receipt => [receipt.path, receipt.sha256] as const));
  const gaps = [...world.gaps];
  for (const cut of world.cuts) for (const anchor of cut.anchors) {
    const sha256 = files.get(anchor.path);
    if (sha256 === undefined || sha256 === null) { gaps.push({ code: "cut-outside-analysis", detail: `A cut is anchored in ${anchor.path}, which the analysis did not read.`, coordinate: cut.coordinate, anchors: [anchor] }); continue; }
    if (`sha256:${sha256.replace(/^sha256:/u, "")}` !== anchor.sourceDigest) throw new Error(`Module world cut anchor in ${anchor.path} differs from the analysed source.`);
  }
  const cuts = world.cuts.map(cut => cut.coordinate.kind === "module" ? { ...cut, nerveEdgeIds: moduleCutEdges(graph, cut.coordinate).map(edge => edge.id) } : cut);
  return { ...world, cuts, gaps };
}

export interface ModuleCutCoordinate {
  language: string; importer: string; specifier: string; exportName: string;
  /** The installed package the analysis attributes the binding to (a Ruby gem of the lock); the module world must prove it at run time. */
  provider?: { package: string; version: string };
}

/** The gems a Gemfile.lock pins: name to locked version (a platform suffix stays part of the version). */
export function rubyGemLock(text: string): Map<string, string> {
  const gems = new Map<string, string>();
  let specs = false;
  for (const line of text.split(/\r?\n/u)) {
    if (/^\S/u.test(line)) specs = false;
    if (/^ {2}specs:$/u.test(line)) { specs = true; continue; }
    const match = specs ? /^ {4}([A-Za-z0-9][A-Za-z0-9._-]*) \(([^()\s]+)\)$/u.exec(line) : null;
    if (match) gems.set(match[1]!, match[2]!.replace(/-(?:x86_64|aarch64|arm64|x64|java|universal|mswin|mingw)[\w.-]*$/u, ""));
  }
  return gems;
}

/** RubyGems' naming rules: a gem's require path and the constant it defines (dashes nest, underscores join). */
const gemRequirePaths = (gem: string) => [gem, gem.replaceAll("-", "/")];
const gemConstant = (gem: string) => gem.split("-").map(part => part.split("_").map(word => word.charAt(0).toUpperCase() + word.slice(1)).join("")).join("::");

/**
 * The gem a Ruby cut of an outside constant (`::Stripe` / `Stripe::Charge`)
 * is attributed to: among the gems its importer requires by a literal
 * require Nerve saw (one dependency edge each) and the lock pins, the one
 * whose RubyGems name gives the constant's top namespace (or, when several
 * do, the one whose full name nests it). Exactly one or none.
 * The attribution follows the naming rules, so it is only a claim: the module
 * world's guest must prove at run time that the constant's definition lies in
 * that gem's require paths (verifyModuleCutDischarge), or the proof fails.
 */
export function rubyGemProvider(graph: Pick<NerveGraph, "nodes" | "edges">, cut: ModuleCutCoordinate, gems: ReadonlyMap<string, string>): { package: string; version: string } | null {
  if (cut.language !== "ruby" || !cut.specifier.startsWith("::")) return null;
  const nodes = new Map(graph.nodes.map(node => [node.id, node]));
  const importer = graph.nodes.find(node => node.kind === "file" && node.name === cut.importer)?.id;
  if (!importer) return null;
  const required = new Set(graph.edges.filter(edge => edge.kind === "depends-on" && edge.to === importer && edge.evidencePath === cut.importer)
    .map(edge => /^generic-module:(.+?)@/u.exec(nodes.get(edge.from)?.name ?? "")?.[1]).filter((path): path is string => Boolean(path)));
  // Gems name their top namespace (stripe: Stripe, aws-sdk-s3: Aws); a namespace several required gems share goes to the one whose full name nests the constant.
  const within = (name: string, namespace: string) => name === namespace || name.startsWith(`${namespace}::`);
  const rooted = [...gems].filter(([gem]) => gemRequirePaths(gem).some(path => required.has(path)) && within(cut.exportName, gemConstant(gem).split("::")[0]!));
  const matches = rooted.length > 1 ? rooted.filter(([gem]) => within(cut.exportName, gemConstant(gem))) : rooted;
  return matches.length === 1 ? { package: matches[0]![0], version: matches[0]![1] } : null;
}

/** Ruby cuts of outside constants with the gem they are attributed to; `lock(importer)` reads the Gemfile.lock that governs the importer. */
export function withModuleCutProviders(graph: Pick<NerveGraph, "nodes" | "edges">, cuts: ModuleCutCoordinate[], lock: (importer: string) => string | null): ModuleCutCoordinate[] {
  return cuts.map(cut => {
    if (cut.language !== "ruby" || !cut.specifier.startsWith("::")) return cut;
    const text = lock(cut.importer);
    const provider = text === null ? null : rubyGemProvider(graph, cut, rubyGemLock(text));
    return provider ? { ...cut, provider } : cut;
  });
}

/**
 * The Nerve edges a module cut stands on: the import of its binding into its
 * importer. That is the import edge from the repository file its specifier
 * resolves to (a Python module, a Ruby file a literal require proves, a PHP
 * class whose `use` names it), or the dependency edge from the external
 * package node its specifier names (a Python module outside the repository,
 * a PHP class of a Composer package, the gem a Ruby constant is attributed
 * to). A cut Nerve cannot see stands on none.
 */
export function moduleCutEdges(graph: Pick<NerveGraph, "nodes" | "edges">, cut: ModuleCutCoordinate): NerveGraph["edges"] {
  const nodes = new Map(graph.nodes.map(node => [node.id, node]));
  const importer = graph.nodes.find(node => node.kind === "file" && node.name === cut.importer)?.id;
  if (!importer) return [];
  const qualified = cut.language === "php" ? (cut.specifier === "\\" ? cut.exportName : `${cut.specifier}\\${cut.exportName}`) : null;
  const targets = new Set(moduleTargets(cut.language, cut.importer, cut.specifier));
  // A Ruby constant of a gem stands on the importer's require of that gem, once the analysis attributed it (rubyGemProvider).
  const externals = cut.language === "python" && !cut.specifier.startsWith(".") ? [`python-module:${cut.specifier}@`] : qualified ? [`generic-module:${qualified}@`]
    : cut.language === "ruby" && cut.provider ? gemRequirePaths(cut.provider.package).map(path => `generic-module:${path}@`) : [];
  return graph.edges.filter(edge => {
    if (edge.to !== importer || edge.evidencePath !== cut.importer) return false;
    const from = nodes.get(edge.from);
    if (edge.kind === "imports") return qualified ? (edge.importedNames ?? []).includes(qualified) : targets.has(from?.name ?? "");
    return edge.kind === "depends-on" && from?.kind === "external-system" && externals.some(prefix => from.name.startsWith(prefix));
  }).sort((left, right) => left.id.localeCompare(right.id));
}

/**
 * Analysis-time discharge of the external packages a proof's module cuts
 * replace (recorded as `module-cut`): an external package's unknown-effects
 * frontier is closed only when every importer's edge into that package node
 * is one of the requested cuts. The proof must then run exactly these cuts,
 * each importer cutting every binding of that specifier (see
 * verifyModuleCutDischarge); otherwise it never passes.
 */
export function applyModuleWorldCuts(graph: NerveGraph, cuts: ModuleCutCoordinate[]): void {
  const covered = new Set(cuts.flatMap(cut => moduleCutEdges(graph, cut).map(edge => edge.id)));
  const nodes = new Map(graph.nodes.map(node => [node.id, node]));
  const discharged = new Map((graph.dischargedUncertainties ?? []).map(item => [item.id, item]));
  graph.uncertainties = graph.uncertainties.map(gap => {
    const node = gap.nodeId ? nodes.get(gap.nodeId) : undefined;
    if (!gap.blocking || (gap.kind !== "analysis-incomplete" && gap.kind !== "external-visibility") || node?.kind !== "external-system") return gap;
    const into = graph.edges.filter(edge => edge.from === node.id && edge.kind === "depends-on");
    if (!into.length || into.some(edge => !covered.has(edge.id))) return gap;
    discharged.set(gap.id, { id: gap.id, by: "module-cut" });
    return { ...gap, blocking: false };
  });
  if (discharged.size) graph.dischargedUncertainties = [...discharged.values()].sort((left, right) => left.id.localeCompare(right.id));
  graph.certifiable = !graph.uncertainties.some(gap => gap.blocking);
  graph.graphId = deriveNerveGraphId(graph);
}

/**
 * After execution: a proof whose analysis discharged module cuts passes only
 * when its verified module world (a function world or a module tier) ran exactly those cuts, and each of their
 * importers cut every binding it imports from that specifier.
 */
/** The part of a verified function world or module tier a module-cut discharge is checked against. */
export interface ModuleCutWorld { cuts: Array<{ candidateId: string; coordinate: BoundaryCoordinateV1; provider?: { package: string; version: string } | null }>; candidates: VerifiedModuleWorld["candidates"] }
export function verifyModuleCutDischarge(analysisCuts: ModuleCutCoordinate[], world: ModuleCutWorld): void {
  const key = (cut: ModuleCutCoordinate) => canonicalAssuranceJson([cut.language, cut.importer, cut.specifier, cut.exportName]);
  const ran = world.cuts.map(cut => cut.coordinate as Extract<BoundaryCoordinateV1, { kind: "module" }>).map(coordinate => key({ language: coordinate.language, importer: coordinate.importer, specifier: coordinate.specifier, exportName: coordinate.exportName }));
  if (canonicalAssuranceJson([...ran].sort()) !== canonicalAssuranceJson(analysisCuts.map(key).sort())) throw new Error("The module world ran other cuts than the analysis discharged.");
  const cutIds = new Set(world.cuts.map(cut => cut.candidateId));
  for (const cut of analysisCuts) {
    if (cut.provider) {
      const proven = world.cuts.find(item => key(item.coordinate as ModuleCutCoordinate) === key(cut))?.provider;
      if (!proven || proven.package !== cut.provider.package || proven.version !== cut.provider.version)
        throw new Error(`The analysis attributed ${cut.exportName} to gem ${cut.provider.package} ${cut.provider.version}, but the module world ${proven ? `found it defined in ${proven.package} ${proven.version}` : "did not prove where it is defined"}.`);
    }
    const siblings = world.candidates.filter(candidate => candidate.coordinate.kind === "module" && candidate.coordinate.importer === cut.importer && candidate.coordinate.specifier === cut.specifier);
    if (siblings.some(candidate => !cutIds.has(candidate.id) || candidate.completeness !== "exact")) throw new Error(`The importer ${cut.importer} reaches ${cut.specifier} through a binding the world did not cut, so its package was not replaced.`);
  }
}

/** Repository files a module specifier can name, by language. */
export function moduleTargets(language: string, importer: string, specifier: string): string[] {
  const directory = importer.includes("/") ? importer.slice(0, importer.lastIndexOf("/")) : "";
  if (language === "python") {
    const level = /^\.*/u.exec(specifier)![0].length;
    const rest = specifier.slice(level).split(".").filter(Boolean);
    const base = level ? directory.split("/").filter(Boolean).slice(0, Math.max(0, directory.split("/").filter(Boolean).length - (level - 1))) : [];
    const stem = [...base, ...rest].join("/");
    return stem ? [`${stem}.py`, `${stem}/__init__.py`, `src/${stem}.py`, `src/${stem}/__init__.py`] : [`${directory ? `${directory}/` : ""}__init__.py`];
  }
  // Ruby and PHP specifiers are already a repository file when discovery proved one.
  return specifier.startsWith("::") || specifier.includes("\\") ? [] : [specifier];
}
