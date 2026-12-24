import { goSourceCoordinatesSchema } from "./go-source-coordinates.js";
import { createHash } from "node:crypto";
import { z } from "zod";

const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/u);
const relativePath = z.string().min(1).max(4096).refine(value => !value.startsWith("/") && !/[\\\0\r\n]/u.test(value) && value.split("/").every(part => part !== "" && part !== "." && part !== ".."));
const replacement = z.object({ local: z.boolean().optional(), path: relativePath.optional(), version: z.string().optional(), sum: z.string().optional(), goModDigest: digest.optional() }).strict();
const moduleIdentity = z.object({ path: relativePath, version: z.string().optional(), sum: z.string().optional(), goModDigest: digest.optional(), replacement: replacement.optional() }).strict();
const dependencyFile = z.object({ path: relativePath, digest, kind: z.enum(["go", "cgo", "assembly", "native", "embed"]) }).strict();
export const goDependencyPackageSchema = z.object({
  importPath: relativePath,
  origin: z.enum(["standard-library", "module", "unversioned-external"]),
  module: moduleIdentity.optional(),
  sourceDigest: digest,
  files: z.array(dependencyFile),
  imports: z.array(relativePath),
  uncertainties: z.array(z.enum(["effects-not-analyzed", "native-code", "reflection", "unsafe", "callback-parameters"])),
}).strict();

const dependencyPackage = goDependencyPackageSchema;

const functionEffect = z.object({
  id: z.string().min(1), package: relativePath, packageSourceDigest: digest,
  path: relativePath.optional(), fileDigest: digest.optional(), bodyDigest: digest.optional(),
  startLine: z.number().int().positive().optional(), endLine: z.number().int().positive().optional(),
  status: z.enum(["verified", "unknown"]), nonlocalState: z.enum(["none", "input-read-only", "unknown"]),
  controlEffects: z.literal("may-panic-or-diverge"), receiver: z.boolean(),
  parameterCount: z.number().int().nonnegative(), inputInfluence: z.literal("all-arguments-and-receiver"),
  calls: z.array(z.string().min(1)), reasons: z.array(z.string().min(1)),
}).strict();

/** Shared invocation declaration contract; ownership adapters add their own
 * receipt and qualified-reference checks without introducing another analyzer. */
export const goFunctionInvocationSchema = functionEffect;
export function verifyGoInvocationClosure<Ref>(roots: readonly Ref[], resolve: (ref: Ref) => { status: string; nonlocalState: string; calls: readonly Ref[] } | undefined, keyOf: (ref: Ref) => string, maxDepth?: number): void {
  const depths = new Map<string, number>(), active = new Set<string>();
  const visit = (ref: Ref): number => {
    const key = keyOf(ref), prior = depths.get(key); if (prior !== undefined) return prior;
    const item = resolve(ref); if (!item || item.status !== "verified") throw new Error("Verified invocation lacks a closed callee authority.");
    if (active.has(key)) throw new Error("Verified invocation contains recursion.");
    active.add(key); let depth = 0;
    for (const call of item.calls) {
      const child = resolve(call);
      if (!child || child.status !== "verified" || item.nonlocalState === "none" && child.nonlocalState !== "none") throw new Error("Verified invocation retains an open callee obligation.");
      depth = Math.max(depth, 1 + visit(call));
    }
    if (maxDepth !== undefined && depth > maxDepth) throw new Error("Verified invocation exceeds its closure depth bound.");
    active.delete(key); depths.set(key, depth); return depth;
  };
  for (const root of roots) visit(root);
}

const inputRoot = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("receiver") }).strict(),
  z.object({ kind: z.literal("argument"), index: z.number().int().nonnegative() }).strict(),
]);
const inputStep = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("deref") }).strict(),
  z.object({ kind: z.literal("field"), package: z.string().max(4096), ownerType: z.string().min(1).max(2048), name: z.string().min(1), index: z.array(z.number().int().nonnegative()).min(1).max(16) }).strict(),
  z.object({ kind: z.literal("element"), container: z.enum(["slice", "map", "array"]) }).strict(),
]);
const inputWrites = z.object({
  version: z.literal(1), complete: z.literal(false),
  writes: z.array(z.object({
    root: inputRoot, rootType: z.string().min(1).max(2048), steps: z.array(inputStep).max(8), mode: z.enum(["replace", "reachable"]),
    witness: z.object({ startOffset: z.number().int().nonnegative(), endOffset: z.number().int().positive(), startLine: z.number().int().positive(), endLine: z.number().int().positive() }).strict(),
    via: z.object({ function: z.string().min(1), writeIndex: z.number().int().nonnegative() }).strict().optional(),
  }).strict()).max(256), unknowns: z.array(z.string().min(1)),
}).strict();
const functionEffectV2 = functionEffect.extend({
  startOffset: z.number().int().nonnegative().optional(), endOffset: z.number().int().positive().optional(), inputWrites,
}).strict();
const resultAliases = z.object({
  version: z.literal(1), complete: z.literal(false),
  aliases: z.array(z.object({
    resultIndex: z.number().int().nonnegative().max(63), resultSteps: z.array(inputStep).max(8),
    root: inputRoot, rootType: z.string().min(1).max(2048), inputSteps: z.array(inputStep).max(8),
    carrier: z.object({ kind: z.enum(["pointer", "map", "slice"]), type: z.string().min(1).max(2048) }).strict(),
    witness: z.object({ startOffset: z.number().int().nonnegative(), endOffset: z.number().int().positive(), startLine: z.number().int().positive(), endLine: z.number().int().positive() }).strict(),
    via: z.object({ function: z.string().min(1), aliasIndex: z.number().int().nonnegative() }).strict().optional(),
  }).strict()).max(256), unknowns: z.array(z.string().min(1)),
}).strict();
export const goFunctionEffectV3Schema = functionEffectV2.extend({ resultCount: z.number().int().nonnegative().nullable(), resultAliases }).strict();
const functionEffectV3 = goFunctionEffectV3Schema;
const dependencyEffectsV1 = z.object({
  kind: z.literal("GoDependencyEffects"), version: z.literal(1), policy: z.literal("go-value-effects-v1"),
  policyDigest: digest, compilerFactsDigest: digest, sourceCoordinates: goSourceCoordinatesSchema.optional(),
  limits: z.object({ maxFunctions: z.number().int().positive().max(2048), maxPackages: z.number().int().positive().max(128), maxAstNodes: z.number().int().positive().max(20000) }).strict(),
  roots: z.array(z.string().min(1)), omittedRoots: z.array(z.string().min(1)),
  functions: z.array(functionEffect).max(2048), packages: z.array(dependencyPackage).max(128),
}).strict();
const dependencyEffects = z.discriminatedUnion("version", [dependencyEffectsV1, dependencyEffectsV1.extend({
  version: z.literal(2), policy: z.literal("go-input-effects-v2"), functions: z.array(functionEffectV2).max(2048),
}).strict(), dependencyEffectsV1.extend({ version: z.literal(3), policy: z.literal("go-input-effects-v3"), functions: z.array(functionEffectV3).max(2048) }).strict()]);

/** Source identity is a premise for effect analysis. It is deliberately not an
 * effect summary, a purity classification, or an exhaustive call graph. */
export const goDependencyProjectionSchema = z.object({
  kind: z.literal("GoDependencyProjection"), version: z.literal(1),
  scope: z.literal("selected-external-call-packages"), causalCompleteness: z.literal(false),
  compiler: z.string().min(1), target: z.string().min(1),
  build: z.object({
    goos: z.string().regex(/^[a-z][a-z0-9]*$/u), goarch: z.string().regex(/^[a-z][a-z0-9]*$/u),
    cgoEnabled: z.enum(["0", "1"]), goexperiment: z.string(), goFlagsDigest: digest, configurationDigest: digest,
    classifiedGoFlags: z.array(z.union([
      z.enum(["-mod=readonly", "--mod=readonly"]),
      z.string().regex(/^-p=(?:[1-9]|[1-5][0-9]|6[0-4])$/u),
    ])).max(4096).optional(),
    linkerStringAssignments: z.object({
      kind: z.literal("GoLinkerStringAssignments"), version: z.literal(1), flagsDigest: digest,
      targets: z.array(z.object({
        package: z.string().min(1).refine(value => Buffer.byteLength(value) <= 2048 && !/[\s\p{Cc}=]/u.test(value)),
        variable: z.string().regex(/^[\p{L}_][\p{L}\p{Nd}_]*$/u).refine(value => value !== "_" && Buffer.byteLength(value) <= 256),
      }).strict()).min(1).max(128).refine(values => values.every((value,index) => index === 0
        || Buffer.compare(Buffer.from(values[index-1]!.package),Buffer.from(value.package)) < 0
        || values[index-1]!.package === value.package && Buffer.compare(Buffer.from(values[index-1]!.variable),Buffer.from(value.variable)) < 0), "Linker targets must be ordered and unique."),
    }).strict().optional(),
    moduleManifests: z.object({
      GOMOD: digest.optional(), GOMOD_SUM: z.union([digest, z.literal("absent")]).optional(),
      GOWORK: digest.optional(), GOWORK_SUM: z.union([digest, z.literal("absent")]).optional(),
    }).strict().refine(value => (value.GOMOD === undefined) === (value.GOMOD_SUM === undefined)
      && (value.GOWORK === undefined) === (value.GOWORK_SUM === undefined), "Module manifests require their paired sum-file identity.").optional(),
    recipeFlags: z.array(z.string()), toolchain: z.object({ go: digest, compile: digest, link: digest }).strict(),
  }).strict().refine(value => (value.classifiedGoFlags === undefined) === (value.moduleManifests === undefined), "Classified flags and module manifest bindings must appear together.")
    .refine(value => value.linkerStringAssignments === undefined || value.linkerStringAssignments.flagsDigest === value.goFlagsDigest
      && value.classifiedGoFlags !== undefined, "Linker assignments require the exact classified build flags."),
  inventoryDigest: digest,
  buildDigest: digest.optional(),
  buildIdentityScope: z.literal("complete-original-source-build-v2").optional(),
  packages: z.array(dependencyPackage), repositoryPackages: z.array(relativePath), unmappedPackages: z.array(relativePath),
  transitiveEffects: z.literal("not-analyzed"),
  effects: dependencyEffects.optional(),
}).strict();

export type GoDependencyProjection = z.infer<typeof goDependencyProjectionSchema>;

function uniqueSorted(values: readonly string[], name: string): void {
  // Native Go inventories use UTF-8 byte ordering, including Unicode paths.
  if (values.some((value, index) => index > 0 && Buffer.compare(Buffer.from(values[index - 1]!), Buffer.from(value)) >= 0)) throw new Error(`Go dependency ${name} is not a unique sorted inventory.`);
}

export function verifyGoDependencyProjection(dependencies: GoDependencyProjection, compiler: string, unresolved: readonly { kind?: string | undefined; target?: string | undefined }[], compilerFactsDigest?: string, identityPackages: readonly string[] = []): void {
  if (dependencies.compiler !== compiler) throw new Error("Go dependencies use a different compiler.");
  if (dependencies.buildIdentityScope && !dependencies.buildDigest) throw new Error("Complete Go source build identity lacks its digest.");
  uniqueSorted(dependencies.packages.map(item => item.importPath), "packages");
  uniqueSorted(dependencies.repositoryPackages, "repository packages");
  uniqueSorted(dependencies.unmappedPackages, "unmapped packages");
  const expected = new Set(unresolved.flatMap(site => {
    if (!site.target) return [];
    const separator = site.target.indexOf("#");
    if (separator < 1) throw new Error("Go unresolved target lacks its compiler package identity.");
    return [site.target.slice(0, separator)];
  }));
  // Declaration identity can name either a dependency declaration or an
  // original repository declaration. Both must already be in this sealed
  // dependency projection; identity remains package membership only and does
  // not add an effect root.
  const selectedPackageNames=new Set([...dependencies.packages.map(item=>item.importPath),...dependencies.repositoryPackages]);
  if (identityPackages.length > 512 || identityPackages.some(name => !selectedPackageNames.has(name))) throw new Error("Declaration package identities lack selected source authority.");
  for (const name of identityPackages) expected.add(name);
  const classified = [...dependencies.packages.map(item => item.importPath), ...dependencies.repositoryPackages, ...dependencies.unmappedPackages];
  if (classified.length !== new Set(classified).size || classified.length !== expected.size || classified.some(name => !expected.has(name))) throw new Error("Go dependency projection hides or adds unresolved package targets.");
  for (const item of dependencies.packages) verifyGoDependencyPackage(item);
  const effects = dependencies.effects;
  if (!effects) return;
  if (!compilerFactsDigest || effects.compilerFactsDigest !== compilerFactsDigest) throw new Error("Dependency effects belong to another compiler inventory.");
  uniqueSorted(effects.roots, "effect roots");
  uniqueSorted(effects.omittedRoots, "omitted effect roots");
  uniqueSorted(effects.functions.map(item => item.id), "effect functions");
  uniqueSorted(effects.packages.map(item => item.importPath), "effect packages");
  if (effects.functions.length > effects.limits.maxFunctions || effects.packages.length > effects.limits.maxPackages) throw new Error("Dependency effect inventory exceeds its declared bounds.");
  const external = new Set(dependencies.packages.map(item => item.importPath));
  const expectedRoots = [...new Set(unresolved.flatMap(site => site.kind === "direct" && site.target && external.has(site.target.split("#", 1)[0]!) ? [site.target] : []))].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  if (JSON.stringify(effects.roots) !== JSON.stringify(expectedRoots)) throw new Error("Dependency effect roots differ from the direct external call frontier.");
  const functions = new Set(effects.functions.map(item => item.id));
  if (JSON.stringify(effects.omittedRoots) !== JSON.stringify(effects.roots.filter(id => !functions.has(id)))) throw new Error("Dependency effects hide an omitted root.");
  verifyGoDependencyEffectRecords(dependencies, compilerFactsDigest, effects.roots);
}

/** Shared record/closure verification for a selected projection or authenticated
 * authority units. Omitting roots checks every supplied record; it does not
 * establish a native root selection or exhaustive provider universe. */
export function verifyGoDependencyEffectRecords(dependencies: GoDependencyProjection, compilerFactsDigest: string, roots?: readonly string[]): void {
  const effects = dependencies.effects;
  if (!effects || effects.compilerFactsDigest !== compilerFactsDigest) throw new Error("Dependency effect units belong to another compiler inventory.");
  uniqueSorted(effects.functions.map(item => item.id), "effect functions");
  uniqueSorted(effects.packages.map(item => item.importPath), "effect packages");
  if (effects.functions.length > effects.limits.maxFunctions || effects.packages.length > effects.limits.maxPackages) throw new Error("Dependency effect units exceed native record bounds.");
  const packages = new Map(effects.packages.map(item => [item.importPath, item]));
  for (const item of effects.packages) {
    verifyGoDependencyPackage(item);
    const prior = dependencies.packages.find(candidate => candidate.importPath === item.importPath);
    if (prior && JSON.stringify(prior) !== JSON.stringify(item)) throw new Error("Dependency effects disagree with the selected package bytes.");
  }
  const functions = new Map(effects.functions.map(item => [item.id, item]));
  const reached = new Set<string>(), active = new Set<string>();
  const visit = (id: string): void => {
    const item = functions.get(id);
    if (!item || reached.has(id)) return;
    if (active.has(id)) {
      if (item.status === "verified") throw new Error("Dependency effect certificate contains recursion.");
      return;
    }
    active.add(id);
    const pkg = packages.get(item.package);
    if (!pkg || !id.startsWith(`${item.package}#`) || item.packageSourceDigest !== pkg.sourceDigest) throw new Error("Dependency function lacks its selected package binding.");
    uniqueSorted(item.calls, "effect callees"); uniqueSorted(item.reasons, "effect reasons");
    if (item.path !== undefined && (!item.fileDigest || !pkg.files.some(file => file.kind === "go" && file.path === item.path && file.digest === item.fileDigest))) throw new Error("Dependency function source is absent from the package inventory.");
    if ("inputWrites" in item) {
      const partial = item.inputWrites;
      uniqueSorted(partial.unknowns, "partial input-write unknowns");
      uniqueSorted(partial.writes.map(write => JSON.stringify(write)), "partial input writes");
      if (item.path !== undefined && (!Number.isSafeInteger(item.startOffset) || !Number.isSafeInteger(item.endOffset) || item.endOffset! <= item.startOffset!)) throw new Error("Dependency function lacks its source byte range.");
      if (partial.writes.length && (item.status !== "unknown" || item.nonlocalState !== "unknown" || !item.path || !item.bodyDigest || !item.startLine || !item.endLine)) throw new Error("Partial input writes require source-bound unknown effects.");
      if (!item.path && (!partial.unknowns.length || partial.writes.length || item.startOffset !== undefined || item.endOffset !== undefined)) throw new Error("Unavailable dependency source cannot authorize input writes.");
      for (const write of partial.writes) {
        if (write.root.kind === "receiver" ? !item.receiver : write.root.index >= item.parameterCount) throw new Error("Partial input write names an unavailable formal input.");
        const witness = write.witness;
        if (witness.startOffset < item.startOffset! || witness.endOffset > item.endOffset! || witness.endOffset <= witness.startOffset || witness.startLine < item.startLine! || witness.endLine > item.endLine! || witness.endLine < witness.startLine) throw new Error("Partial input-write witness lies outside its function.");
        if (write.via) {
          const child = functions.get(write.via.function);
          if (!item.calls.includes(write.via.function) || !child || !("inputWrites" in child) || !child.inputWrites.writes[write.via.writeIndex]) throw new Error("Composed input write lacks its retained direct callee witness.");
        }
      }
    }
    if ("resultAliases" in item) {
      const partial = item.resultAliases;
      uniqueSorted(partial.unknowns, "partial result-alias unknowns");
      uniqueSorted(partial.aliases.map(alias => JSON.stringify(alias)), "partial result aliases");
      if (!item.path && (partial.aliases.length || !partial.unknowns.length)) throw new Error("Unavailable dependency source cannot authorize result aliases.");
      if (partial.aliases.length && (!item.path || !item.bodyDigest || !item.startLine || !item.endLine || item.startOffset === undefined || item.endOffset === undefined)) throw new Error("Result alias lacks its function source witness.");
      for (const alias of partial.aliases) {
        if (item.resultCount === null || alias.resultIndex >= item.resultCount || (alias.root.kind === "receiver" ? !item.receiver : alias.root.index >= item.parameterCount)) throw new Error("Result alias names an unavailable result or input.");
        const witness = alias.witness;
        if (witness.startOffset < item.startOffset! || witness.endOffset > item.endOffset! || witness.endOffset <= witness.startOffset || witness.startLine < item.startLine! || witness.endLine > item.endLine! || witness.endLine < witness.startLine) throw new Error("Result-alias witness lies outside its function.");
        if (alias.via) {
          const child = functions.get(alias.via.function);
          if (!item.calls.includes(alias.via.function) || !child || !("resultAliases" in child) || !child.resultAliases.aliases[alias.via.aliasIndex]) throw new Error("Composed result alias lacks its retained direct callee witness.");
        }
      }
    }
    if (item.status === "verified") {
      if (item.nonlocalState === "unknown" || item.reasons.length || !item.path || !item.bodyDigest || !item.startLine || !item.endLine || item.endLine < item.startLine || item.calls.some(target => functions.get(target)?.status !== "verified" || item.nonlocalState === "none" && functions.get(target)?.nonlocalState !== "none")) throw new Error("Dependency effect certificate has an open source or callee obligation.");
    } else if (item.nonlocalState !== "unknown" || !item.reasons.length) throw new Error("Unknown dependency effects require an explicit reason.");
    for (const target of item.calls) visit(target);
    active.delete(id); reached.add(id);
  };
  for (const id of roots ?? functions.keys()) visit(id);
  const checkingWrites = new Set<string>(), checkedWrites = new Set<string>();
  const verifyWriteChain = (id: string, index: number): void => {
    const key = JSON.stringify([id, index]);
    if (checkedWrites.has(key)) return;
    if (checkingWrites.has(key)) throw new Error("Composed input writes contain a recursive witness.");
    checkingWrites.add(key);
    const item = functions.get(id)!;
    const write = "inputWrites" in item ? item.inputWrites.writes[index] : undefined;
    if (!write) throw new Error("Composed input write targets an unavailable witness.");
    if (write.via) verifyWriteChain(write.via.function, write.via.writeIndex);
    checkingWrites.delete(key); checkedWrites.add(key);
  };
  for (const item of effects.functions) if ("inputWrites" in item) item.inputWrites.writes.forEach((_, index) => verifyWriteChain(item.id, index));
  const activeAliases = new Set<string>(), aliasDepths = new Map<string, number>();
  const verifyAliasChain = (id: string, index: number): number => {
    const key = JSON.stringify([id, index]), prior = aliasDepths.get(key);
    if (prior !== undefined) return prior;
    if (activeAliases.has(key)) throw new Error("Composed result aliases contain a recursive witness.");
    const item = functions.get(id), alias = item && "resultAliases" in item ? item.resultAliases.aliases[index] : undefined;
    if (!alias) throw new Error("Composed result alias targets an unavailable witness.");
    activeAliases.add(key);
    const depth = alias.via ? 1 + verifyAliasChain(alias.via.function, alias.via.aliasIndex) : 0;
    if (depth > 16) throw new Error("Composed result alias exceeds its witness depth bound.");
    activeAliases.delete(key); aliasDepths.set(key, depth); return depth;
  };
  for (const item of effects.functions) if ("resultAliases" in item) item.resultAliases.aliases.forEach((_, index) => verifyAliasChain(item.id, index));
  if (reached.size !== functions.size) throw new Error("Dependency effect projection includes unrelated functions.");
  if (new Set(effects.functions.map(item => item.package)).size !== packages.size) throw new Error("Dependency effect projection includes unrelated packages.");
}

/** A value-only summary removes uncertainty about hidden state access. It does
 * not remove return-value influence or establish termination/correct output. */
export function verifiedGoValueEffect(dependencies: GoDependencyProjection | undefined, target: string | undefined) {
  return target ? dependencies?.effects?.functions.find(item => item.id === target && item.status === "verified" && item.nonlocalState === "none") : undefined;
}

/** Reads through arguments are known input-state effects, not value purity.
 * Consumers must retain caller alias-state premises and their open provenance. */
export function verifiedGoInputReadEffect(dependencies: GoDependencyProjection | undefined, target: string | undefined) {
  return target ? dependencies?.effects?.functions.find(item => item.id === target && item.status === "verified" && item.nonlocalState === "input-read-only") : undefined;
}

export function verifyGoDependencyPackage(item: z.infer<typeof dependencyPackage>): void {
    uniqueSorted(item.files.map(file => file.path), "source files");
    uniqueSorted(item.imports, "imports");
    uniqueSorted(item.uncertainties, "uncertainties");
    if (!item.uncertainties.includes("effects-not-analyzed")) throw new Error("Dependency source inventory cannot certify effects.");
    if (item.origin === "module" && !item.module || item.origin === "standard-library" && item.module) throw new Error("Go dependency module origin is inconsistent.");
    if (item.module?.replacement?.local && item.module.replacement.path !== undefined) throw new Error("Local dependency replacement must not expose a host path.");
    if (item.module?.replacement && !item.module.replacement.local && !item.module.replacement.path) throw new Error("Versioned dependency replacement lacks its module identity.");
    const bytes = item.files.map(file => `${file.kind}\0${file.path}\0${file.digest}\n`).join("");
    if (`sha256:${createHash("sha256").update(bytes).digest("hex")}` !== item.sourceDigest) throw new Error("Go dependency source digest differs from its file inventory.");
}
