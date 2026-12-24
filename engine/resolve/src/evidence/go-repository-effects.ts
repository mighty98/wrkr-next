import { goSourceCoordinatesSchema } from "./go-source-coordinates.js";
import { createHash } from "node:crypto";
import { z } from "zod";
import { goFunctionEffectV3Schema, verifyGoInvocationClosure, type GoDependencyProjection } from "./go-dependency-inventory.js";

const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/u);
const path = z.string().min(1).max(4096).refine(value => !value.startsWith("/") && !/[\\\0\r\n]/u.test(value) && value.split("/").every(part => part !== "" && part !== "." && part !== ".."));
export const goEffectReferenceSchema = z.object({ domain: z.enum(["repository", "dependency"]), authority: z.enum(["repository-effects", "dependency-effects"]), function: z.string().min(1) }).strict();
export type GoEffectReference = z.infer<typeof goEffectReferenceSchema> & {instanceDigest?:string|undefined};
export const goCallableReferenceSchema=goEffectReferenceSchema.extend({instanceDigest:digest.optional()}).strict();
const symbol = z.object({ id: z.string().min(1), sourceKind: z.literal("package-initializer").optional(), path, name: z.string().min(1), startLine: z.number().int().positive(), endLine: z.number().int().positive() }).strict();
export const goCommonFunctionEffectSchema = goFunctionEffectV3Schema.extend({
  calls: z.array(goEffectReferenceSchema),
  inputWrites: goFunctionEffectV3Schema.shape.inputWrites.extend({ writes: z.array(goFunctionEffectV3Schema.shape.inputWrites.shape.writes.element.extend({ via: goEffectReferenceSchema.extend({ writeIndex: z.number().int().nonnegative() }).strict().optional() }).strict()).max(256) }).strict(),
  resultAliases: goFunctionEffectV3Schema.shape.resultAliases.extend({ aliases: z.array(goFunctionEffectV3Schema.shape.resultAliases.shape.aliases.element.extend({ via: goEffectReferenceSchema.extend({ aliasIndex: z.number().int().nonnegative() }).strict().optional() }).strict()).max(256) }).strict(),
}).strict();
const repositoryFunction = goCommonFunctionEffectSchema.extend({ domain: z.literal("repository"), symbol: symbol.nullable() }).strict();
const dependencyExtension = goCommonFunctionEffectSchema.extend({ domain: z.literal("dependency"), baseline: z.object({ function: z.string().min(1) }).strict().nullable() }).strict();
const repositoryPackage = z.object({ importPath: path, directory: z.union([z.literal("."), path]), scope: z.literal("compiler-selected-go-source-v1"), sourceDigest: digest, files: z.array(z.object({ path, digest, kind: z.literal("go") }).strict()) }).strict();
export const goRepositoryEffectsProjectionSchema = z.object({
  kind: z.literal("GoRepositoryEffectsProjection"), version: z.literal(1), policy: z.literal("go-repository-effects-v1"), scope: z.literal("selected-repository-root-effects"), complete: z.literal(false),
  compiler: z.string().min(1), target: z.string().min(1), compilerFactsDigest: digest, dependencyInventoryDigest: digest, buildDigest: digest, policyDigest: digest, adapterDigest: digest, inventoryDigest: digest,
  sourceCoordinates: goSourceCoordinatesSchema.optional(),
  repositoryPackages: z.array(repositoryPackage).max(128), rootRefs: z.array(goEffectReferenceSchema).max(4096), functions: z.array(repositoryFunction).max(2048), dependencyExtensions: z.array(dependencyExtension).max(2048),
  omittedRoots: z.array(goEffectReferenceSchema).max(4096), omittedRootCount: z.number().int().nonnegative(), omittedRootsTruncated: z.boolean(), unknowns: z.array(z.string().min(1)),
  nativeOmissionAuditTruncated: z.boolean(),
  projectionOmittedRoots: z.array(goEffectReferenceSchema).max(4096), projectionOmittedRootCount: z.number().int().nonnegative(), projectionOmittedRootsTruncated: z.boolean(),
  limits: z.object({ maxFunctions: z.literal(2048), maxPackages: z.literal(128), maxAstNodes: z.literal(20000), maxBytes: z.literal(8388608), maxPairs: z.literal(256), maxPathSteps: z.literal(8), maxWitnessEdges: z.literal(16), maxCompositionWork: z.literal(8192), maxRootAudit: z.literal(4096), maxRootAuditBytes: z.literal(1048576) }).strict(),
}).strict();
export type GoRepositoryEffectsProjection = z.infer<typeof goRepositoryEffectsProjectionSchema>;
export type GoCommonFunctionEffect = z.infer<typeof goCommonFunctionEffectSchema>;
export interface GoEffectView { ref: GoEffectReference; effect: GoCommonFunctionEffect; symbol?: z.infer<typeof symbol> | null; baseline?: { function: string } | null }
const order = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));
export const goEffectReferenceKey = (ref: GoEffectReference) => JSON.stringify([ref.domain, ref.authority, ref.function,...(ref.instanceDigest?[ref.instanceDigest]:[])]);
const referenceOrder = (a: GoEffectReference, b: GoEffectReference) => order(a.function, b.function) || order(goEffectReferenceKey(a), goEffectReferenceKey(b));
const baselineRef = (functionId: string): GoEffectReference => ({ domain: "dependency", authority: "dependency-effects", function: functionId });
const validReference = (ref: GoEffectReference) => ref.domain !== "repository" || ref.authority === "repository-effects";
function ordered<T>(values: readonly T[], compare: (a: T, b: T) => number, name: string): void { if (values.some((value, index) => index > 0 && compare(values[index - 1]!, value) >= 0)) throw new Error(`Repository effects ${name} are not ordered and unique.`); }

/** Baseline records keep their original authority even when a separate record
 * reanalyzes the same dependency function through repository source. */
export function goEffectRegistry(dependencies: GoDependencyProjection, repository?: GoRepositoryEffectsProjection,instances:readonly GoEffectView[]=[]) {
  const records = new Map<string, GoEffectView>(), roots = new Map<string, GoEffectReference>();
  if (dependencies.effects?.version === 3) for (const item of dependencies.effects.functions) {
    const ref = baselineRef(item.id), effect: GoCommonFunctionEffect = { ...item, calls: item.calls.map(baselineRef),
      inputWrites: { ...item.inputWrites, writes: item.inputWrites.writes.map(write => ({ ...write, via: write.via ? { ...baselineRef(write.via.function), writeIndex: write.via.writeIndex } : undefined })) },
      resultAliases: { ...item.resultAliases, aliases: item.resultAliases.aliases.map(alias => ({ ...alias, via: alias.via ? { ...baselineRef(alias.via.function), aliasIndex: alias.via.aliasIndex } : undefined })) } };
    records.set(goEffectReferenceKey(ref), { ref, effect });
  }
  for (const item of [...repository?.functions ?? [], ...repository?.dependencyExtensions ?? []]) {
    const ref: GoEffectReference = { domain: item.domain, authority: "repository-effects", function: item.id }, key = goEffectReferenceKey(ref);
    if (records.has(key)) throw new Error("Repository effect registry contains duplicate authorities.");
    records.set(key, { ref, effect: item, ...("symbol" in item ? { symbol: item.symbol } : { baseline: item.baseline }) });
  }
  for(const view of instances){if(!view.ref.instanceDigest)throw Error("Instantiated effect lacks its callable identity.");const key=goEffectReferenceKey(view.ref);if(records.has(key))throw Error("Duplicate callable instance authority.");records.set(key,view);}
  for (const ref of repository?.rootRefs ?? []) { if (roots.has(ref.function)) throw new Error("Repository effect root has conflicting authority selections."); roots.set(ref.function, ref); }
  return { records, roots, get: (ref: GoEffectReference) => records.get(goEffectReferenceKey(ref)), target: (id: string,instanceDigest?:string) => records.get(goEffectReferenceKey({...roots.get(id) ?? baselineRef(id),...(instanceDigest?{instanceDigest}:{})})) };
}

export function goRepositoryDependencyFrontier(repository: GoRepositoryEffectsProjection): { kind: "direct"; target: string }[] {
  const refs = [...repository.rootRefs, ...repository.dependencyExtensions.map(item => ({ domain: "dependency" as const, authority: "repository-effects" as const, function: item.id })), ...[...repository.functions, ...repository.dependencyExtensions].flatMap(item => [...item.calls, ...item.inputWrites.writes.flatMap(write => write.via ? [write.via] : []), ...item.resultAliases.aliases.flatMap(alias => alias.via ? [alias.via] : [])])];
  return [...new Set([...repository.functions.map(item => item.id), ...refs.filter(ref => ref.domain === "dependency").map(ref => ref.function)])].sort(order).map(target => ({ kind: "direct", target }));
}

export function verifyGoRepositoryEffects(repository: GoRepositoryEffectsProjection, context: {
  compiler: string; inventoryDigest: string; sourceDigests: Record<string, string>; symbols: readonly z.infer<typeof symbol>[];
  dependencyInventory: GoDependencyProjection;
}): void {
  const deps = context.dependencyInventory;
  if (Boolean(repository.sourceCoordinates) !== Boolean(deps.effects?.sourceCoordinates)) throw new Error("Repository and dependency coordinate capabilities differ.");
  const unavailableBuild = deps.buildIdentityScope !== "complete-original-source-build-v2";
  if (unavailableBuild && (repository.functions.length || repository.dependencyExtensions.length || repository.rootRefs.length || repository.repositoryPackages.length || !repository.unknowns.includes("repository-build-identity-unavailable"))) throw new Error("Incomplete original build cannot authorize repository effects.");
  if (Buffer.byteLength(JSON.stringify(repository)) > 1048576 || repository.compiler !== context.compiler || repository.target !== deps.target || repository.compilerFactsDigest !== context.inventoryDigest || repository.dependencyInventoryDigest !== deps.inventoryDigest || repository.buildDigest !== deps.buildDigest || deps.effects?.version !== 3 || repository.policyDigest !== deps.effects.policyDigest) throw new Error("Repository effects lack their exact compiler/dependency/source-build binding or exceed the request allowance.");
  ordered(repository.rootRefs, referenceOrder, "root references"); ordered(repository.omittedRoots, referenceOrder, "omitted roots"); ordered(repository.unknowns, order, "unknowns");
  ordered(repository.repositoryPackages, (a, b) => order(a.importPath, b.importPath), "packages"); ordered(repository.functions, (a, b) => order(a.id, b.id), "functions"); ordered(repository.dependencyExtensions, (a, b) => order(a.id, b.id), "extensions");
  if (repository.functions.length + repository.dependencyExtensions.length > 2048 || repository.omittedRootCount < repository.omittedRoots.length || !repository.omittedRootsTruncated && !repository.nativeOmissionAuditTruncated && repository.omittedRootCount !== repository.omittedRoots.length || repository.omittedRootsTruncated && !repository.unknowns.length) throw new Error("Repository effect omissions or record limits are inconsistent.");
  ordered(repository.projectionOmittedRoots, referenceOrder, "projection omitted roots");
  if (repository.projectionOmittedRootCount < repository.projectionOmittedRoots.length || !repository.projectionOmittedRootsTruncated && repository.projectionOmittedRootCount !== repository.projectionOmittedRoots.length) throw new Error("Repository projection hides omitted effect roots.");
  verifyGoRepositoryAuthorityRecords(repository, context, true);
}

export interface GoRepositoryAuthorityContext {
  compiler: string; inventoryDigest: string; sourceDigests: Record<string, string>; symbols: readonly z.infer<typeof symbol>[];
  dependencyInventory: GoDependencyProjection;
}

/** Shared source and qualified-effect closure checks. Unit admission does not
 * establish an exhaustive selected-root projection. */
export function verifyGoRepositoryAuthorityRecords(repository: GoRepositoryEffectsProjection, context: GoRepositoryAuthorityContext, requireRootSelection = false): void {
  const deps = context.dependencyInventory;
  if (Boolean(repository.sourceCoordinates) !== Boolean(deps.effects?.sourceCoordinates)
    || repository.compiler !== context.compiler || repository.target !== deps.target
    || repository.compilerFactsDigest !== context.inventoryDigest || repository.dependencyInventoryDigest !== deps.inventoryDigest
    || repository.buildDigest !== deps.buildDigest || deps.effects?.version !== 3 || repository.policyDigest !== deps.effects.policyDigest)
    throw new Error("Repository authority units lack exact build and policy binding.");
  if (deps.buildIdentityScope !== "complete-original-source-build-v2" && (repository.functions.length || repository.dependencyExtensions.length || repository.rootRefs.length || repository.repositoryPackages.length)) throw new Error("Unavailable original build cannot authorize repository units.");
  if (repository.functions.length + repository.dependencyExtensions.length > 2048 || repository.repositoryPackages.length > 128 || Buffer.byteLength(JSON.stringify(repository)) > 8388608) throw new Error("Repository authority units exceed native record bounds.");
  ordered(repository.rootRefs, referenceOrder, "root references");
  ordered(repository.repositoryPackages, (a, b) => order(a.importPath, b.importPath), "packages");
  ordered(repository.functions, (a, b) => order(a.id, b.id), "functions");
  ordered(repository.dependencyExtensions, (a, b) => order(a.id, b.id), "extensions");
  const registry = goEffectRegistry(deps, repository), packages = new Map(repository.repositoryPackages.map(pkg => [pkg.importPath, pkg])), sourceSymbols = new Map(context.symbols.map(item => [item.id, item]));
  const externalPackages = new Map([...deps.packages, ...deps.effects.packages].map(pkg => [pkg.importPath, pkg]));
  for (const pkg of repository.repositoryPackages) {
    if (!deps.repositoryPackages.includes(pkg.importPath) || externalPackages.has(pkg.importPath)) throw new Error("Repository and dependency package authorities overlap.");
    ordered(pkg.files, (a, b) => order(a.path, b.path), "selected source files");
    for (const file of pkg.files) if (context.sourceDigests[file.path] !== file.digest || (file.path.includes("/") ? file.path.slice(0, file.path.lastIndexOf("/")) : ".") !== pkg.directory) throw new Error("Repository package files differ from compiler-selected source bytes.");
    const bytes = pkg.files.map(file => `go\0${file.path}\0${file.digest}\n`).join("");
    if (`sha256:${createHash("sha256").update(bytes).digest("hex")}` !== pkg.sourceDigest) throw new Error("Repository package digest differs from its selected source inventory.");
  }
  for (const ref of [...repository.rootRefs, ...repository.omittedRoots, ...repository.projectionOmittedRoots]) if (!validReference(ref)) throw new Error("Repository effect reference has an illegal authority.");
  for (const ref of repository.rootRefs) if (!registry.get(ref)) throw new Error("Repository effect root hides an unavailable authority.");
  for (const item of [...repository.functions, ...repository.dependencyExtensions]) {
    const ref: GoEffectReference = { domain: item.domain, authority: "repository-effects", function: item.id };
    if (!item.id.startsWith(`${item.package}#`)) throw new Error("Repository effect function has a different package identity.");
    ordered(item.calls, referenceOrder, "callees"); ordered(item.reasons, order, "reasons");
    for (const call of item.calls) if (!validReference(call)) throw new Error("Repository effect call has an illegal authority.");
    const positive = item.status === "verified" || item.inputWrites.writes.length > 0 || item.resultAliases.aliases.length > 0;
    if (item.domain === "repository") {
      const pkg = packages.get(item.package);
      if (!pkg || item.packageSourceDigest !== pkg.sourceDigest) throw new Error("Repository function lacks its own selected package binding.");
      if (item.symbol && (item.symbol.id !== item.id || item.symbol.sourceKind || item.symbol.endLine < item.symbol.startLine || item.path && (item.symbol.path !== item.path || (repository.sourceCoordinates ? item.startLine === undefined || item.endLine === undefined || item.startLine > item.symbol.startLine || item.endLine < item.symbol.endLine : item.symbol.startLine !== item.startLine || item.symbol.endLine !== item.endLine)))) throw new Error("Repository effect differs from its native named function symbol.");
      const known = sourceSymbols.get(item.id); if (known && item.symbol && ["id", "path", "name", "startLine", "endLine", "sourceKind"].some(key => known[key as keyof typeof known] !== item.symbol![key as keyof typeof known])) throw new Error("Repository function symbol differs from the selected compiler symbol.");
      if (positive && !item.symbol) throw new Error("Positive repository effects lack a native source symbol.");
      if (item.path && (!item.fileDigest || !pkg.files.some(file => file.path === item.path && file.digest === item.fileDigest))) throw new Error("Repository function source is absent from its selected package.");
    } else {
      const pkg = externalPackages.get(item.package), baseline = deps.effects.functions.find(effect => effect.id === item.id);
      if (!pkg || item.packageSourceDigest !== pkg.sourceDigest || item.path && !pkg.files.some(file => file.kind === "go" && file.path === item.path && file.digest === item.fileDigest)) throw new Error("Dependency extension lacks its original package/file authority.");
      if (baseline?.status === "verified") throw new Error("Dependency extension attempts to replace an immutable verified baseline.");
      if (item.baseline ? item.baseline.function !== item.id : Boolean(baseline)) throw new Error("Dependency extension baseline pointer differs from the original inventory.");
      if (baseline?.path && baseline.bodyDigest && (baseline.receiver !== item.receiver || baseline.parameterCount !== item.parameterCount) || baseline && "resultCount" in baseline && baseline.resultCount !== null && item.path && baseline.resultCount !== item.resultCount) throw new Error("Dependency extension changes its known source signature.");
      if (baseline) for (const name of ["package", "packageSourceDigest", "path", "fileDigest", "bodyDigest", "startOffset", "endOffset", "startLine", "endLine"] as const) if (baseline[name] !== undefined && baseline[name] !== null && baseline[name] !== item[name]) throw new Error("Dependency extension changes its baseline source or signature identity.");
    }
    if (item.path && (!item.fileDigest || !item.bodyDigest || item.startOffset === undefined || item.endOffset === undefined || item.endOffset <= item.startOffset || !item.startLine || !item.endLine || item.endLine < item.startLine)) throw new Error("Repository effect source has an incomplete declaration extent.");
    if (!item.path && (item.startOffset !== undefined || item.endOffset !== undefined || item.bodyDigest !== undefined)) throw new Error("Unavailable repository effect retains a false body witness.");
    if (positive && (!item.path || !item.fileDigest || !item.bodyDigest || item.startOffset === undefined || item.endOffset === undefined || item.endOffset <= item.startOffset || !item.startLine || !item.endLine || item.endLine < item.startLine)) throw new Error("Positive repository effects lack a complete declaration witness.");
    if (!item.path && (positive || !item.inputWrites.unknowns.length || !item.resultAliases.unknowns.length)) throw new Error("Unavailable repository source cannot authorize effects.");
    if (item.status === "verified" ? item.nonlocalState === "unknown" || item.reasons.length > 0 : item.nonlocalState !== "unknown" || !item.reasons.length) throw new Error("Repository effect classification hides uncertainty.");
    ordered(item.inputWrites.unknowns, order, "input-write unknowns"); ordered(item.resultAliases.unknowns, order, "result-alias unknowns");
    ordered(item.inputWrites.writes, (a, b) => order(JSON.stringify(a), JSON.stringify(b)), "input writes"); ordered(item.resultAliases.aliases, (a, b) => order(JSON.stringify(a), JSON.stringify(b)), "result aliases");
    if (item.inputWrites.writes.length && item.status !== "unknown") throw new Error("Partial source input writes cannot authorize a read-only effect.");
    const witness = (value: { startOffset: number; endOffset: number; startLine: number; endLine: number }) => { if (value.startOffset < item.startOffset! || value.endOffset > item.endOffset! || value.endOffset <= value.startOffset || value.startLine < item.startLine! || value.endLine > item.endLine! || value.endLine < value.startLine) throw new Error("Repository effect witness escapes its declaration."); };
    for (const write of item.inputWrites.writes) { if (write.root.kind === "receiver" ? !item.receiver : write.root.index >= item.parameterCount) throw new Error("Repository input write names an unavailable formal."); witness(write.witness); if (write.via && (!validReference(write.via) || !item.calls.some(call => goEffectReferenceKey(call) === goEffectReferenceKey(write.via!)) || !registry.get(write.via)?.effect.inputWrites.writes[write.via.writeIndex])) throw new Error("Repository input write lacks its exact mixed-authority child."); }
    for (const alias of item.resultAliases.aliases) { if (item.resultCount === null || alias.resultIndex >= item.resultCount || (alias.root.kind === "receiver" ? !item.receiver : alias.root.index >= item.parameterCount)) throw new Error("Repository alias names an unavailable result/formal."); witness(alias.witness); if (alias.via && (!validReference(alias.via) || !item.calls.some(call => goEffectReferenceKey(call) === goEffectReferenceKey(alias.via!)) || !registry.get(alias.via)?.effect.resultAliases.aliases[alias.via.aliasIndex])) throw new Error("Repository result alias lacks its exact mixed-authority child."); }
    if (!registry.get(ref)) throw new Error("Repository function lacks registry authority.");
  }
  if (requireRootSelection) {
  const reached = new Set<string>(), pending = [...repository.rootRefs];
  while (pending.length) {
    const ref = pending.pop()!, key = goEffectReferenceKey(ref); if (reached.has(key)) continue;
    const view = registry.get(ref); if (!view) throw new Error("Repository effect projection retains an open authority reference.");
    reached.add(key); pending.push(...view.effect.calls);
  }
  for (const item of [...repository.functions, ...repository.dependencyExtensions]) if (!reached.has(goEffectReferenceKey({ domain: item.domain, authority: "repository-effects", function: item.id }))) throw new Error("Repository effect projection contains unrelated authority records.");
  if (new Set(repository.functions.map(item => item.package)).size !== packages.size) throw new Error("Repository effect projection contains unrelated source packages.");
  }
  verifyGoEffectRegistryClosure(registry);
}

export function verifyGoEffectRegistryClosure(registry:Pick<ReturnType<typeof goEffectRegistry>,"records"|"get">):void{
  verifyGoInvocationClosure([...registry.records.values()].filter(view => view.effect.status === "verified").map(view => view.ref), ref => registry.get(ref)?.effect, goEffectReferenceKey);
  const depths = new Map<string, number>(), checking = new Set<string>();
  const chain = (ref: GoEffectReference, kind: "alias" | "write", index: number): number => { const key = JSON.stringify([goEffectReferenceKey(ref), kind, index]), previous = depths.get(key); if (previous !== undefined) return previous; if (checking.has(key)) throw new Error("Mixed-authority source witness is recursive."); const record = registry.get(ref)?.effect, value = kind === "alias" ? record?.resultAliases.aliases[index] : record?.inputWrites.writes[index]; if (!value) throw new Error("Mixed-authority source witness is unavailable."); checking.add(key); const via = value.via; const depth = via ? 1 + chain(via, kind, "aliasIndex" in via ? via.aliasIndex : via.writeIndex) : 0; if (depth > 16) throw new Error("Mixed-authority source witness exceeds its depth bound."); checking.delete(key); depths.set(key, depth); return depth; };
  for (const view of registry.records.values()) { view.effect.resultAliases.aliases.forEach((_, index) => chain(view.ref, "alias", index)); view.effect.inputWrites.writes.forEach((_, index) => chain(view.ref, "write", index)); }
}
