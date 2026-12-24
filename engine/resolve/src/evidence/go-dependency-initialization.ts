import { goSourceCoordinatesSchema } from "./go-source-coordinates.js";
import { validateGoStartupFlow } from "@thewrkr/worlds/go-startup-flow";
import { assuranceDigest } from "@thewrkr/worlds";
import { z } from "zod";
import { goDependencyPackageSchema, goFunctionInvocationSchema, verifyGoDependencyPackage, type GoDependencyProjection } from "./go-dependency-inventory.js";
import { goEffectReferenceSchema, goEffectReferenceKey, goEffectRegistry, type GoRepositoryEffectsProjection } from "./go-repository-effects.js";

import { verifyGoInitializationCallees } from "./go-initialization-callees.js";

const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/u);
const path = z.string().min(1).max(4096).refine(value => !value.startsWith("/") && !/[\\\0\r\n]/u.test(value) && value.split("/").every(part => part !== "" && part !== "." && part !== ".."));
const extent = { path, fileDigest: digest, startOffset: z.number().int().nonnegative(), endOffset: z.number().int().positive(), startLine: z.number().int().positive(), endLine: z.number().int().positive() };
const evaluation = z.object({ status: z.enum(["verified", "unknown"]), nonlocalState: z.enum(["none", "unknown"]), calls: z.array(goEffectReferenceSchema).max(16384), reasons: z.array(z.string().min(1)) }).strict();
const read = z.object({
  variable: z.string().min(1), initializer: z.string().min(1).nullable(), storage: z.enum(["value-only", "reference-bearing", "unknown"]),
  source: z.object(extent).strict(),
}).strict();
const importedRead = read.extend({ package: path, sourceDigest: digest }).strict();
const initializer = z.object({
  id: z.string().min(1), kind: z.enum(["variable", "function"]), order: z.number().int().nonnegative(), ...extent, bodyDigest: digest,
  targets: z.array(z.string().min(1)).max(16384), evaluation,
}).strict();
const initializerV2 = initializer.extend({ evaluation: evaluation.extend({ reads: z.array(read).max(4096) }).strict() }).strict();
const initializerV3 = initializer.extend({ evaluation: evaluation.extend({ nonlocalState: z.enum(["none", "readonly", "unknown"]), reads: z.array(read).max(4096), importedReads: z.array(importedRead).max(4096) }).strict() }).strict();
const packageManifest = z.object({
  package: path, receipt: goDependencyPackageSchema, imports: z.array(path), fileOrder: z.array(path).max(8192),
  inventoryStatus: z.enum(["complete", "unavailable"]), localStatus: z.enum(["verified", "unknown"]),
  variables: z.array(z.object({ id: z.string().min(1), name: z.string().min(1), type: z.string().min(1), ...extent }).strict()).max(16384),
  initializers: z.array(initializer).max(16384), unknowns: z.array(z.string().min(1)),
}).strict();
const packageManifestV2 = packageManifest.extend({ initializers: z.array(initializerV2).max(16384) }).strict();
const packageManifestV3 = packageManifest.extend({ initializers: z.array(initializerV3).max(16384) }).strict();
const limits = z.object({ maxPackages: z.literal(512), maxInitializers: z.literal(16384), maxVariables: z.literal(16384), maxASTNodesPerInitializer: z.literal(20000), maxArtifactBytes: z.literal(8388608), maxPackageBytes: z.literal(1048576), maxSourceFiles: z.literal(8192) }).strict();
const inventoryV1 = z.object({
  kind: z.literal("GoDependencyInitialization"), version: z.literal(1), scope: z.literal("source-bound-package-initialization-v1"), complete: z.literal(false),
  compiler: z.string().min(1), target: z.string().min(1), compilerFactsDigest: digest, dependencyInventoryDigest: digest, repositoryEffectsDigest: digest, buildDigest: digest, policyDigest: digest, adapterDigest: digest,
  sourceCoordinates: goSourceCoordinatesSchema.optional(),
  limits, packages: z.array(packageManifest).max(512), omittedPackages: z.array(path), omittedPackageCount: z.number().int().nonnegative(), omittedPackagesTruncated: z.boolean(), unknowns: z.array(z.string().min(1)),
}).strict();
const inventoryV2 = inventoryV1.extend({
  version: z.literal(2), scope: z.literal("source-bound-package-initialization-v2"),
  limits: limits.extend({ maxReadsPerInitializer: z.literal(4096) }).strict(), packages: z.array(packageManifestV2).max(512),
}).strict();
const inventoryV3 = inventoryV2.extend({
  version: z.literal(3), scope: z.literal("source-bound-package-initialization-v3"), packages: z.array(packageManifestV3).max(512),
}).strict();
const initializationEffectRef = z.union([goEffectReferenceSchema, z.object({ domain: z.enum(["repository", "dependency"]), authority: z.literal("initialization-effects"), function: z.string().min(1) }).strict()]);
const initializationSymbol = z.object({ id: z.string().min(1), path, name: z.string().min(1), startLine: z.number().int().positive(), endLine: z.number().int().positive(), sourceKind: z.literal("package-initializer").optional() }).strict();
const calleeFunction = goFunctionInvocationSchema.extend({
  domain: z.enum(["repository", "dependency"]), symbol: initializationSymbol.nullable(), path, fileDigest: digest, bodyDigest: digest,
  startOffset: z.number().int().nonnegative(), endOffset: z.number().int().positive(), startLine: z.number().int().positive(), endLine: z.number().int().positive(),
  resultCount: z.number().int().nonnegative(), status: z.literal("verified"), nonlocalState: z.literal("none"), calls: z.array(initializationEffectRef), reasons: z.array(z.string()).max(0),
}).strict();
const refinementId = z.object({ package: path, initializer: z.string().min(1) }).strict();
const calleeEffectsV1 = z.object({
  kind: z.literal("GoInitializationCalleeEffects"), version: z.literal(1), scope: z.literal("initializer-invocation-effects-v1"), complete: z.literal(false),
  limits: z.object({ maxRoots: z.literal(1024), maxFunctions: z.literal(2048), maxPackages: z.literal(128), maxASTNodes: z.literal(20000), maxClosureDepth: z.literal(16), maxRefinements: z.literal(4096), maxRefinementAttempts: z.literal(4096), maxOptionalEvaluationNodes: z.literal(8388608), maxBytes: z.literal(1048576), maxOmittedRootAudit: z.literal(1024) }).strict(),
  sourcePackages: z.array(z.object({ importPath: path, directory: z.union([z.literal("."), path]), scope: z.literal("compiler-selected-go-source-v1"), sourceDigest: digest, files: z.array(z.object({ path, digest, kind: z.literal("go") }).strict()) }).strict()).max(128),
  dependencyPackages: z.array(goDependencyPackageSchema).max(128),
  packageArchives: z.array(z.object({ importPath: path, buildId: z.string().nullable(), exportDigest: digest.nullable() }).strict()).max(128),
  functions: z.array(calleeFunction).max(2048), rootRefs: z.array(initializationEffectRef).max(1024),
  refinements: z.array(refinementId.extend({ bodyDigest: digest, evaluation: initializerV3.shape.evaluation.extend({ status: z.literal("verified"), calls: z.array(initializationEffectRef), reasons: z.array(z.string()).max(0) }).strict() }).strict()).max(4096),
  omittedRoots: z.array(initializationEffectRef).max(1024), omittedRootCount: z.number().int().nonnegative(), omittedRootsTruncated: z.boolean(), omittedRefinementCount: z.number().int().nonnegative(), unknowns: z.array(z.string().min(1)),
  selection: z.object({ requestedRefinements: z.array(refinementId).max(4096), admittedRefinements: z.array(refinementId).max(4096), omittedRefinements: z.array(refinementId).max(4096), nativeFunctionCount: z.number().int().nonnegative().max(2048), nativeRootCount: z.number().int().nonnegative().max(1024), nativeRefinementCount: z.number().int().nonnegative().max(4096) }).strict(),
}).strict();
export const initializationWorkOutcomes = ["budget-unattempted", "budget-incomplete", "prerequisite-unavailable", "analyzed-unsupported", "verified", "native-delivery-omitted"] as const;
const workCount = z.number().int().nonnegative();
const workOutcome = z.enum(initializationWorkOutcomes);
const outcomeCounts = z.object(Object.fromEntries(initializationWorkOutcomes.map(outcome => [outcome, workCount])) as Record<typeof initializationWorkOutcomes[number], typeof workCount>).strict();
const initializationWorkAccounting = z.object({
  kind: z.literal("GoInitializationWorkAccounting"), version: z.literal(1),
  work: z.object({limit:z.literal(8388608),discoveryNodes:workCount,prescanNodes:workCount,evaluationNodes:workCount,totalNodes:workCount}).strict(),
  rootOutcomes:z.array(z.object({root:initializationEffectRef,source:z.object({package:path,path,fileDigest:digest,bodyDigest:digest,startOffset:workCount,endOffset:z.number().int().positive()}).strict().nullable(),outcome:workOutcome,reasons:z.array(z.string().min(1))}).strict()).max(1024),
  initializerOutcomes:z.array(refinementId.extend({bodyDigest:digest,outcome:workOutcome,reasons:z.array(z.string().min(1)),prescanNodes:workCount,evaluationNodes:workCount}).strict()).max(4096),
  counts:z.object({roots:outcomeCounts,initializers:outcomeCounts}).strict(),omittedRootAuditCount:workCount,omittedInitializerAuditCount:workCount,
}).strict();
const priorUnit=refinementId.extend({bodyDigest:digest}).strict();
const priorSelection=z.object({requestDigest:digest,requestedCount:workCount,retainedCount:workCount,unmetCount:workCount,retained:z.array(priorUnit).max(4096),unmet:z.array(priorUnit.extend({reason:z.enum(["current-proof-unavailable","source-body-changed","delivery-budget"])}).strict()).max(4096),auditTruncated:z.boolean()}).strict();
const calleeEffectsV2=calleeEffectsV1.extend({version:z.literal(2),request:z.object({kind:z.literal("discovered-initializers-v1")}).strict(),accounting:initializationWorkAccounting,
  limits:calleeEffectsV1.shape.limits.extend({maxRootOutcomeAudit:z.literal(1024),maxInitializerOutcomeAudit:z.literal(4096)}).strict(),
  selection:calleeEffectsV1.shape.selection.extend({projectionOmittedRootOutcomeCount:workCount,projectionOmittedInitializerOutcomeCount:workCount,omittedRefinementReasons:z.array(refinementId.extend({reason:z.enum(["finalized-authority-unavailable","byte-budget"])}).strict()).max(4096),priorSelection:priorSelection.optional()}).strict(),
}).strict();
const demandRequest=z.object({kind:z.literal("requested-initializers-v1"),version:z.literal(1),digest,revision:z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u),target:z.string().min(1),workAllowance:z.number().int().positive().max(8388608),requestedUnitCount:workCount.max(4096),priorUnitCount:workCount.max(4096),unitCount:workCount.max(4096),startupPackageCount:z.number().int().min(1).max(32).optional(),startupPackages:z.array(path).min(1).max(32).optional(),startupWork:workCount.max(65536).optional()}).strict().superRefine((value,ctx) => {
  if ((value.startupPackageCount === undefined) !== (value.startupPackages === undefined)
    || (value.startupPackageCount === undefined) !== (value.startupWork === undefined)
    || value.startupPackages !== undefined && (value.startupPackageCount !== value.startupPackages.length
      || value.startupPackages.some((name,index) => /\s/u.test(name) || index > 0 && Buffer.compare(Buffer.from(value.startupPackages![index-1]!),Buffer.from(name)) >= 0))
    || value.startupPackageCount === undefined && (value.requestedUnitCount === 0 || value.unitCount === 0))
    ctx.addIssue({code:z.ZodIssueCode.custom,message:"Startup demand requires exact ordered package membership and count; legacy initializer counts must be positive"});
});
const demandOutcome=priorUnit.extend({roles:z.array(z.enum(["prior","requested"])).min(1).max(2),outcome:z.enum(["baseline-verified",...initializationWorkOutcomes]),reasons:z.array(z.string().min(1))}).strict();
const calleeEffectsV3=calleeEffectsV2.extend({version:z.literal(3),request:demandRequest,
 accounting:initializationWorkAccounting.extend({work:initializationWorkAccounting.shape.work.extend({limit:z.number().int().positive().max(8388608)}).strict()}).strict(),
 demandOutcomes:z.array(demandOutcome).max(4096),omittedDemandOutcomeCount:workCount,unrequestedInitializerCount:workCount,
 selection:calleeEffectsV2.shape.selection.extend({projectionOmittedDemandOutcomeCount:workCount}).strict(),
}).strict();
const calleeEffects=z.discriminatedUnion("version",[calleeEffectsV1,calleeEffectsV2,calleeEffectsV3]);
const inventoryV4 = inventoryV3.extend({ version: z.literal(4), scope: z.literal("source-bound-package-initialization-v4"), calleeEffects: calleeEffects.optional() }).strict();
export type GoInitializationCalleeEffects = z.infer<typeof calleeEffects>;
export type GoInitializationEffectReference = z.infer<typeof initializationEffectRef>;
const startupOrderInventory = z.object({kind:z.literal("GoStartupOrderInventory"),version:z.literal(1),dependencyInventoryDigest:digest,buildDigest:digest,
  packages:z.array(z.object({package:path,sourceDigest:digest,imports:z.array(path)}).strict()).max(16384),digest}).strict();
const startupDeliveryBase = z.object({kind:z.literal("GoStartupFlowDelivery"),version:z.literal(1),nativeInventoryDigest:digest,
  nativeCapabilityDigest:digest,selectedCapabilityDigest:digest,policyDigest:digest}).strict();
const projectionV1 = z.object({
  kind: z.literal("GoDependencyInitializationProjection"), version: z.literal(1), inventoryDigest: digest,
  inventory: z.discriminatedUnion("version", [inventoryV1, inventoryV2, inventoryV3, inventoryV4]),
  startupFlow: z.unknown().optional(),
  startupFlowBinding: z.discriminatedUnion("version",[startupDeliveryBase,startupDeliveryBase.extend({version:z.literal(2),orderInventory:startupOrderInventory}).strict()]).optional(),
  selection: z.object({ requestedPackages: z.array(path), admittedPackages: z.array(path), omittedPackages: z.array(path), truncated: z.boolean() }).strict(),
}).strict();
const projectionV2 = projectionV1.extend({
  version: z.literal(2),
  allocation: z.object({kind: z.literal("remaining-compiler-envelope-v1"), baselineBytes: z.number().int().nonnegative().max(8388608)}).strict(),
}).strict();
export const goDependencyInitializationProjectionSchema = z.discriminatedUnion("version", [projectionV1, projectionV2]);
export type GoDependencyInitializationProjection = z.infer<typeof goDependencyInitializationProjectionSchema>;
export type GoInitializationPackage = z.infer<typeof packageManifest> | z.infer<typeof packageManifestV2> | z.infer<typeof packageManifestV3>;
const compare = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));
function ordered(values: readonly string[], name: string): void { if (values.some((value, index) => index > 0 && compare(values[index - 1]!, value) >= 0)) throw new Error(`Go initialization ${name} are not ordered and unique.`); }
function same(a: unknown, b: unknown): boolean { return JSON.stringify(a) === JSON.stringify(b); }

/** Missing manifests terminate traversal at an explicit unresolved frontier.
 * They never certify that the missing package has no further prerequisites. */
export function goInitializationFrontier(packages: readonly GoInitializationPackage[], roots: readonly string[], repositoryPackages: ReadonlySet<string> = new Set()) {
  const byPackage = new Map(packages.map(item => [item.package, item]));
  const seen = new Set<string>(), missing = new Set<string>(), pending = [...roots];
  while (pending.length) { const name = pending.pop()!; if (seen.has(name) || repositoryPackages.has(name)) continue; seen.add(name); const pkg = byPackage.get(name); if (pkg) pending.push(...pkg.imports); else missing.add(name); }
  return { byPackage, reached: [...seen].sort(compare), omitted: [...missing].sort(compare) };
}

export function verifyGoDependencyInitialization(value: GoDependencyInitializationProjection, context: {
  revision?: string; compiler: string; inventoryDigest: string; dependencyInventory: GoDependencyProjection; repositoryEffects: GoRepositoryEffectsProjection;
  sourceDigests?: Record<string, string>; symbols?: readonly z.infer<typeof initializationSymbol>[];
  directState?: { packages: readonly { package: string; imports: readonly string[]; zeroInitializers: readonly string[]; variableInitializers: readonly {owner:string;variables:readonly string[]}[]; functionInitializers:readonly string[] }[] } | undefined;
}, compilerProjection?: Record<string, unknown>): void {
  const inventory = value.inventory, deps = context.dependencyInventory, repository = context.repositoryEffects;
  if (Boolean(inventory.sourceCoordinates) !== Boolean(repository.sourceCoordinates)) throw new Error("Initialization and repository coordinate capabilities differ.");
  if (inventory.compiler !== context.compiler || inventory.target !== deps.target || inventory.compilerFactsDigest !== context.inventoryDigest || inventory.dependencyInventoryDigest !== deps.inventoryDigest || inventory.repositoryEffectsDigest !== repository.inventoryDigest || inventory.buildDigest !== deps.buildDigest || inventory.policyDigest !== repository.policyDigest) throw new Error("Go initialization evidence belongs to another source build or authority.");
  if ((value.startupFlow === undefined) !== (value.startupFlowBinding === undefined)) throw new Error("Startup flow lacks its acquisition binding.");
  if (value.startupFlow !== undefined) {
    if (inventory.version !== 4) throw new Error("Legacy initialization cannot carry startup flow.");
    const startup = validateGoStartupFlow(value.startupFlow,inventory.packages,context.sourceDigests && context.directState ? {sourceDigests:context.sourceDigests,repositoryPackages:repository.repositoryPackages,compilerPackages:context.directState.packages,dependencyPackages:deps.packages,...(value.startupFlowBinding?.version===2?{orderInventory:value.startupFlowBinding.orderInventory,dependencyInventoryDigest:deps.inventoryDigest,buildDigest:deps.buildDigest}:{})}:undefined), binding = value.startupFlowBinding!;
    const demand = inventory.calleeEffects?.version === 3 ? inventory.calleeEffects.request : undefined;
    if (demand?.startupPackages !== undefined && (startup.work !== demand.startupWork
      || JSON.stringify(startup.requestedPackages) !== JSON.stringify(demand.startupPackages)))
      throw new Error("Startup flow work or package selection differs from its demand request.");
    if (binding.nativeInventoryDigest !== value.inventoryDigest || binding.selectedCapabilityDigest !== assuranceDigest(startup)
      || binding.policyDigest !== startup.policyDigest) throw new Error("Startup flow differs from its acquired initialization artifact.");
  }
  if (deps.buildIdentityScope !== "complete-original-source-build-v2" && (inventory.packages.length || !inventory.unknowns.includes("initialization-build-identity-unavailable"))) throw new Error("Incomplete original build cannot authorize initialization manifests.");
  const wrapperBytes = Buffer.byteLength(JSON.stringify(value));
  if (value.version === 1) {
    if (wrapperBytes > 1048576) throw new Error("Go initialization wrapper exceeds its legacy projection bound.");
  } else {
    if (!compilerProjection || compilerProjection.initializationInventory !== value) throw new Error("Shared initialization allocation lacks its complete compiler projection.");
    const {initializationInventory: _initialization, ...baseline} = compilerProjection;
    const baselineBytes = Buffer.byteLength(JSON.stringify(baseline));
    // The baseline is a nonempty compiler object; adding this property retains
    // its existing braces and inserts exactly this comma/key/colon framing.
    const framingBytes = Buffer.byteLength(',"initializationInventory":');
    if (value.allocation.baselineBytes !== baselineBytes) throw new Error("Go initialization allocation baseline differs from the complete compiler projection.");
    if (baselineBytes + framingBytes + wrapperBytes > 8388608 || Buffer.byteLength(JSON.stringify(compilerProjection)) > 8388608) throw new Error("Shared initialization evidence exceeds the compiler projection bound.");
  }
  if (Buffer.byteLength(JSON.stringify(inventory)) > inventory.limits.maxArtifactBytes) throw new Error("Go initialization evidence exceeds its native artifact bound.");
  for (const [name, entries] of Object.entries({ packages: inventory.packages.map(pkg => pkg.package), nativeOmissions: inventory.omittedPackages, unknowns: inventory.unknowns, requested: value.selection.requestedPackages, admitted: value.selection.admittedPackages, omitted: value.selection.omittedPackages })) ordered(entries, name);
  if (inventory.omittedPackageCount < inventory.omittedPackages.length || inventory.omittedPackagesTruncated !== (inventory.omittedPackageCount > inventory.omittedPackages.length)) throw new Error("Go initialization native omission accounting is inconsistent.");
  const sourcePackages = new Set(context.directState?.packages.map(pkg => pkg.package) ?? []);
  const roots = [...new Set((context.directState?.packages ?? []).flatMap(pkg => pkg.imports).filter(name => !sourcePackages.has(name)))].sort(compare);
  if (!same(roots, value.selection.requestedPackages) || !same(inventory.packages.map(pkg => pkg.package), value.selection.admittedPackages)) throw new Error("Go initialization requested/admitted package frontier differs from the compiler imports.");
  const frontier = goInitializationFrontier(inventory.packages, roots, sourcePackages);
  if (!same(frontier.omitted, value.selection.omittedPackages) || value.selection.truncated !== (frontier.omitted.length > 0) || inventory.packages.some(pkg => !frontier.reached.includes(pkg.package))) throw new Error("Go initialization projection hides or adds import prerequisites.");
  const providerDeclarations = new Map(inventory.packages.map(pkg => [pkg.package, new Map(pkg.variables.map(variable => [variable.id, variable]))]));
  const providerOrigins = new Map(inventory.packages.map(pkg => {
    const origins = new Map<string, string>();
    for (const initializer of pkg.initializers) for (const target of initializer.targets) {
      if (origins.has(target)) throw new Error("Go initializer has a repeated provider target.");
      origins.set(target, initializer.id);
    }
    return [pkg.package, origins] as const;
  }));
  const registry = goEffectRegistry(deps, repository);
  const knownReceipts = new Map([...deps.packages, ...deps.effects?.packages ?? []].map(pkg => [pkg.importPath, pkg]));
  let variableCount = 0, initializerCount = 0, fileCount = 0;
  const finished = new Set<string>();
  const verifyCallee = (ref: z.infer<typeof goEffectReferenceSchema>): void => {
    const key = goEffectReferenceKey(ref); if (finished.has(key)) return;
    const view = registry.get(ref); if (!view || view.effect.status !== "verified" || view.effect.nonlocalState !== "none" || !view.effect.path || !view.effect.bodyDigest) throw new Error("Go initializer lacks a closed verified nonlocal-effect certificate.");
    // Existing D/R verification owns the callee closure; a none effect may
    // legitimately call an input-read-only helper on freshly created storage.
    finished.add(key);
  };
  for (const pkg of inventory.packages) {
    verifyGoDependencyPackage(pkg.receipt);
    const known = knownReceipts.get(pkg.package);
    if (pkg.package !== pkg.receipt.importPath || known && JSON.stringify(known) !== JSON.stringify(pkg.receipt) || !same(pkg.imports, pkg.receipt.imports)) throw new Error("Go initialization package identity differs from selected dependency receipts.");
    if (Buffer.byteLength(JSON.stringify(pkg)) > inventory.limits.maxPackageBytes || inventory.omittedPackages.includes(pkg.package)) throw new Error("Go initialization package is oversized or simultaneously omitted.");
    ordered(pkg.variables.map(variable => variable.id), "variables"); ordered(pkg.unknowns, "package unknowns");
    const files = new Map(pkg.receipt.files.map(file => [file.path, file]));
    if (new Set(pkg.fileOrder).size !== pkg.fileOrder.length || pkg.fileOrder.some(file => files.get(file)?.kind !== "go")) throw new Error("Go initializer compiler file order lacks selected Go source.");
    if (pkg.inventoryStatus === "complete" && !same([...pkg.fileOrder].sort(compare), pkg.receipt.files.filter(file => file.kind === "go").map(file => file.path))) throw new Error("Complete initialization inventory omits selected Go source files.");
    const checkExtent = (item: Pick<GoInitializationPackage["variables"][number], "path" | "fileDigest" | "startOffset" | "endOffset" | "startLine" | "endLine">) => { if (files.get(item.path)?.digest !== item.fileDigest || files.get(item.path)?.kind !== "go" || item.endOffset <= item.startOffset || item.endLine < item.startLine) throw new Error("Go initializer source witness is invalid."); };
    const variables = new Set<string>();
    const variableRecords = new Map(pkg.variables.map(variable => [variable.id, variable]));
    // Build this from every group before validating reads: a future RHS is
    // never mistaken for a declaration initialized only by the zero phase.
    const variableInitializers = new Map<string, GoInitializationPackage["initializers"][number]>();
    for (const group of pkg.initializers) for (const target of group.targets) {
      if (variableInitializers.has(target)) throw new Error("Go initializer has a repeated target.");
      variableInitializers.set(target, group);
    }
    for (const variable of pkg.variables) { checkExtent(variable); if (variable.name === "_" || variable.id !== `${pkg.package}#var:${variable.name}`) throw new Error("Go initialization variable has another package identity."); variables.add(variable.id); }
    let functionsStarted = false, previousFunctionFile = -1, previousFunctionOffset = -1; const targeted = new Set<string>(), ids = new Set<string>();
    for (const [index, init] of pkg.initializers.entries()) {
      checkExtent(init);
      if (init.order !== index || init.id !== `${pkg.package}#${init.path}:${init.kind}-init@${init.startOffset}` || ids.has(init.id)) throw new Error("Go initializer identity or evaluation order is inconsistent."); ids.add(init.id);
      if (init.kind === "function") {
        functionsStarted = true; if (init.targets.length) throw new Error("Function initializer cannot impersonate variable initialization.");
        const fileIndex = pkg.fileOrder.indexOf(init.path);
        if (fileIndex < previousFunctionFile || fileIndex === previousFunctionFile && init.startOffset <= previousFunctionOffset) throw new Error("Go init functions differ from compiler file/declaration order.");
        previousFunctionFile = fileIndex; previousFunctionOffset = init.startOffset;
      }
      else if (functionsStarted) throw new Error("Go variable initialization follows an init function.");
      for (const target of init.targets) { if (!variables.has(target) || targeted.has(target)) throw new Error("Go initializer has an unavailable or repeated target."); targeted.add(target); }
      if ("reads" in init.evaluation) {
        let previousRead: z.infer<typeof read> | undefined;
        for (const occurrence of init.evaluation.reads as z.infer<typeof read>[]) {
          const variable = variableRecords.get(occurrence.variable), source = occurrence.source;
          if (!variable || source.path !== init.path || source.fileDigest !== init.fileDigest || source.startOffset < init.startOffset || source.endOffset > init.endOffset || source.endOffset <= source.startOffset || source.startLine < init.startLine || source.endLine > init.endLine || source.endLine !== source.startLine || source.endOffset - source.startOffset !== Buffer.byteLength(variable.name)) throw new Error("Go initializer read lacks an exact same-package identifier occurrence.");
          if (previousRead && (source.startOffset < previousRead.source.endOffset || source.startOffset === previousRead.source.startOffset)) throw new Error("Go initializer reads are unordered, overlapping, or duplicate occurrences.");
          const producer = variableInitializers.get(occurrence.variable);
          if (producer ? occurrence.initializer !== producer.id || producer.order >= init.order : occurrence.initializer !== null) throw new Error("Go initializer read has a missing, future, or false zero-initialization dependency.");
          previousRead = occurrence;
        }
      }
      if ("importedReads" in init.evaluation) {
        const ownReads = init.evaluation.reads;
        const importedReads = init.evaluation.importedReads;
        if (ownReads.length + importedReads.length > 4096) throw new Error("Go initializer exceeds the shared read witness bound.");
        let previousImported: z.infer<typeof importedRead> | undefined;
        for (const occurrence of importedReads) {
          const source = occurrence.source;
          if (occurrence.package === pkg.package || !pkg.imports.includes(occurrence.package) || !occurrence.variable.startsWith(`${occurrence.package}#var:`)) throw new Error("Go imported initializer read lacks a direct provider import.");
          const name = occurrence.variable.slice(`${occurrence.package}#var:`.length);
          if (!name || name === "_" || source.path !== init.path || source.fileDigest !== init.fileDigest || source.startOffset < init.startOffset || source.endOffset > init.endOffset || source.endOffset <= source.startOffset || source.startLine < init.startLine || source.endLine > init.endLine || source.endLine !== source.startLine || source.endOffset - source.startOffset !== Buffer.byteLength(name)) throw new Error("Go imported initializer read lacks an exact identifier occurrence.");
          if (previousImported && source.startOffset < previousImported.source.endOffset) throw new Error("Go imported initializer reads are unordered, overlapping, or duplicate occurrences.");
          previousImported = occurrence;
          const provider = frontier.byPackage.get(occurrence.package);
          if (!provider) {
            // This is a retained native witness, not projected provider authority.
            // The graph must block it and add no positive state/origin edge.
            if (!frontier.omitted.includes(occurrence.package)) throw new Error("Go imported initializer read hides its missing provider frontier.");
            continue;
          }
          const variable = providerDeclarations.get(occurrence.package)?.get(occurrence.variable);
          if (provider.inventoryStatus !== "complete" || provider.receipt.sourceDigest !== occurrence.sourceDigest || !variable || variable.name !== name) throw new Error("Go imported initializer read differs from its provider declaration or receipt.");
          const producer = providerOrigins.get(occurrence.package)?.get(occurrence.variable);
          if (occurrence.initializer !== (producer ?? null)) throw new Error("Go imported initializer read has a false provider declaration origin.");
        }
        const occurrences = [...ownReads, ...importedReads].sort((a, b) => a.source.startOffset - b.source.startOffset || a.source.endOffset - b.source.endOffset);
        for (let index = 1; index < occurrences.length; index++) if (occurrences[index]!.source.startOffset < occurrences[index - 1]!.source.endOffset) throw new Error("Go initializer own/imported read occurrences overlap.");
      }
      ordered(init.evaluation.reasons, "initializer reasons");
      const refs = init.evaluation.calls.map(goEffectReferenceKey); if (new Set(refs).size !== refs.length) throw new Error("Go initializer has duplicate call authorities.");
      ordered(refs, "initializer call authorities");
      for (const call of init.evaluation.calls) verifyCallee(call);
      const expectedNonlocal = "importedReads" in init.evaluation && init.evaluation.importedReads.length ? "readonly" : "none";
      if (init.evaluation.status === "verified" ? init.evaluation.nonlocalState !== expectedNonlocal || init.evaluation.reasons.length > 0 : init.evaluation.nonlocalState !== "unknown" || !init.evaluation.reasons.length) throw new Error("Go initializer evaluation hides its uncertainty.");
    }
    if (pkg.localStatus === "verified" && (pkg.inventoryStatus !== "complete" || pkg.unknowns.length || pkg.initializers.some(init => init.evaluation.status !== "verified") || pkg.receipt.files.some(file => file.kind !== "go"))) throw new Error("Go package initialization lacks complete local effect authority.");
    if (pkg.inventoryStatus === "unavailable" && (pkg.localStatus === "verified" || !pkg.unknowns.length)) throw new Error("Unavailable initialization package hides uncertainty.");
    variableCount += pkg.variables.length; initializerCount += pkg.initializers.length; fileCount += pkg.receipt.files.length;
  }
  if (variableCount > inventory.limits.maxVariables || initializerCount > inventory.limits.maxInitializers || fileCount > inventory.limits.maxSourceFiles) throw new Error("Go initialization projection exceeds its declaration bound.");
  const visiting = new Set<string>(), visited = new Set<string>();
  const repositoryImports = new Map(context.directState?.packages.map(pkg => [pkg.package, pkg.imports] as const) ?? []);
  const visit = (name: string): void => { if (visited.has(name)) return; if (visiting.has(name)) throw new Error("Go initialization package prerequisite cycle."); visiting.add(name); for (const child of frontier.byPackage.get(name)?.imports ?? repositoryImports.get(name) ?? []) visit(child); visiting.delete(name); visited.add(name); };
  for (const root of roots) visit(root);
  if (inventory.version === 4 && inventory.calleeEffects) verifyGoInitializationCallees(inventory.calleeEffects, inventory.packages, { ...context, dependencyInventory: deps, repositoryEffects: repository });
}
