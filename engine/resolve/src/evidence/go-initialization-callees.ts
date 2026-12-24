import { createHash } from "node:crypto";
import { verifyGoDependencyPackage, verifyGoInvocationClosure, type GoDependencyProjection } from "./go-dependency-inventory.js";
import { goEffectRegistry, type GoRepositoryEffectsProjection } from "./go-repository-effects.js";
import { initializationWorkOutcomes } from "./go-dependency-initialization.js";
import type { GoDependencyInitializationProjection, GoInitializationCalleeEffects, GoInitializationEffectReference, GoInitializationPackage } from "./go-dependency-initialization.js";

export const goInitializationEffectKey = (ref: GoInitializationEffectReference): string => JSON.stringify([ref.domain, ref.authority, ref.function]);
const compare = (a: string, b: string): number => Buffer.compare(Buffer.from(a), Buffer.from(b));
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const refinementKey = (value: { package: string; initializer: string }): string => JSON.stringify([value.package, value.initializer]);
function ordered(values: readonly string[], name: string): void { if (values.some((value, index) => index > 0 && compare(values[index - 1]!, value) >= 0)) throw new Error(`Initialization callee ${name} are not ordered and unique.`); }
const ownRef = (record: GoInitializationCalleeEffects["functions"][number]): GoInitializationEffectReference => ({ domain: record.domain, authority: "initialization-effects", function: record.id });
const legal = (ref: GoInitializationEffectReference): boolean => ref.domain !== "repository" || ref.authority !== "dependency-effects";

function verifyWorkAccounting(callees: Extract<GoInitializationCalleeEffects,{version:2|3}>, packages: readonly GoInitializationPackage[]): void {
  const a=callees.accounting,s=callees.selection,w=a.work;
  if(w.totalNodes!==w.discoveryNodes+w.prescanNodes+w.evaluationNodes||w.totalNodes>w.limit)throw new Error("Initialization optional work exceeds its metered node budget.");
  const byPackage=new Map(packages.map(pkg=>[pkg.package,pkg])),functions=new Map(callees.functions.map(fn=>[goInitializationEffectKey(ownRef(fn)),fn]));
  const refinements=new Map(callees.refinements.map(item=>[refinementKey(item),item]));
  ordered(a.rootOutcomes.map(item=>goInitializationEffectKey(item.root)),"root outcome audit");ordered(a.initializerOutcomes.map(refinementKey),"initializer outcome audit");
  const checkHistogram=(rows:readonly {outcome:typeof initializationWorkOutcomes[number]}[],counts:typeof a.counts.roots,omitted:number,nativeCount:number,nativeOmissions:number)=>{
    const total=initializationWorkOutcomes.reduce((sum,key)=>sum+counts[key],0);
    if(total!==rows.length+omitted||counts.verified!==nativeCount||total!==nativeCount+nativeOmissions)throw new Error("Initialization work outcomes do not conserve native admission and audit counts.");
    for(const outcome of initializationWorkOutcomes)if(rows.filter(row=>row.outcome===outcome).length>counts[outcome])throw new Error("Initialization outcome audit exceeds its native outcome count.");
  };
  checkHistogram(a.rootOutcomes,a.counts.roots,a.omittedRootAuditCount+s.projectionOmittedRootOutcomeCount,s.nativeRootCount,callees.omittedRootCount);
  checkHistogram(a.initializerOutcomes,a.counts.initializers,a.omittedInitializerAuditCount+s.projectionOmittedInitializerOutcomeCount,s.nativeRefinementCount,callees.omittedRefinementCount);
  for(const row of [...a.rootOutcomes,...a.initializerOutcomes]){ordered(row.reasons,"outcome reasons");if((row.outcome==="verified")!==(row.reasons.length===0))throw new Error("Initialization outcome lacks its precise failure or verified status.");}
  for(const row of a.rootOutcomes){
    if(row.root.authority!=="initialization-effects"||!legal(row.root))throw new Error("Initialization outcome names foreign proof authority.");
    const record=functions.get(goInitializationEffectKey(row.root));
    if(row.source&&(row.source.package!==row.root.function.split("#",1)[0]||row.source.endOffset<=row.source.startOffset))throw new Error("Initialization root outcome has inconsistent declaration coordinates.");
    if(record&&row.source&&["package","path","fileDigest","bodyDigest","startOffset","endOffset"].some(key=>row.source![key as keyof NonNullable<typeof row.source>]!==record[key as keyof typeof record]))throw new Error("Initialization root audit changes its admitted declaration.");
    if(callees.rootRefs.some(ref=>goInitializationEffectKey(ref)===goInitializationEffectKey(row.root))&&(row.outcome!=="verified"||!row.source))throw new Error("Admitted initializer root contradicts native analysis outcome.");
  }
  let prescan=0,evaluation=0;
  for(const row of a.initializerOutcomes){
    const pkg=byPackage.get(row.package),base=pkg?.initializers.find(init=>init.id===row.initializer),refinement=refinements.get(refinementKey(row));
    if(pkg&&(!base||base.kind!=="variable"||base.evaluation.status!=="unknown"||base.bodyDigest!==row.bodyDigest))throw new Error("Initialization outcome changes its original unknown RHS.");
    if(refinement&&(row.outcome!=="verified"||refinement.bodyDigest!==row.bodyDigest))throw new Error("Admitted refinement contradicts native analysis outcome.");
    if(row.outcome==="budget-unattempted"&&(row.prescanNodes||row.evaluationNodes))throw new Error("Unattempted initializer records evaluation work.");
    prescan+=row.prescanNodes;evaluation+=row.evaluationNodes;
  }
  if(prescan>w.prescanNodes||evaluation>w.evaluationNodes||a.omittedInitializerAuditCount+s.projectionOmittedInitializerOutcomeCount===0&&(prescan!==w.prescanNodes||evaluation!==w.evaluationNodes))throw new Error("Initialization per-item work differs from its total meter.");
  ordered(s.omittedRefinementReasons.map(refinementKey),"projection omission reasons");
  if(!same(s.omittedRefinements.map(refinementKey),s.omittedRefinementReasons.map(refinementKey)))throw new Error("Initialization projection hides its delivery omission reasons.");
  const prior=s.priorSelection;
  if(prior){
    ordered(prior.retained.map(refinementKey),"retained prior units");ordered(prior.unmet.map(refinementKey),"unmet prior units");
    const retained=new Set(prior.retained.map(refinementKey));
    if(prior.requestedCount>4096||prior.retainedCount>callees.refinements.length||prior.requestedCount!==prior.retainedCount+prior.unmetCount||prior.retained.length>prior.retainedCount||prior.unmet.length>prior.unmetCount||prior.auditTruncated!==(prior.retained.length+prior.unmet.length<prior.requestedCount)||prior.unmet.some(item=>retained.has(refinementKey(item))))throw new Error("Initialization prior selection accounting is inconsistent.");
    for(const item of prior.retained)if(refinements.get(refinementKey(item))?.bodyDigest!==item.bodyDigest)throw new Error("Prior unit was not freshly revalidated and admitted.");
    for(const item of prior.unmet){
      const key=refinementKey(item),base=byPackage.get(item.package)?.initializers.find(init=>init.id===item.initializer);
      if(refinements.get(key)?.bodyDigest===item.bodyDigest)throw new Error("Unmet prior unit is already admitted.");
      if(base&&(item.reason==="source-body-changed")!==(base.bodyDigest!==item.bodyDigest))throw new Error("Prior source-body disposition contradicts current initializer source.");
      if(item.reason==="delivery-budget"&&!s.omittedRefinementReasons.some(row=>refinementKey(row)===key&&row.reason==="byte-budget"))throw new Error("Prior delivery failure lacks its current projection omission.");
    }
    if(!prior.auditTruncated){const requested=[...prior.retained,...prior.unmet].map(({package:pkg,initializer,bodyDigest})=>({package:pkg,initializer,bodyDigest})).sort((a,b)=>compare(refinementKey(a),refinementKey(b)));if(`sha256:${createHash("sha256").update(JSON.stringify(requested)).digest("hex")}`!==prior.requestDigest)throw new Error("Prior selection request digest differs from its complete audit.");}
  }
}


function verifyDemandAccounting(callees:Extract<GoInitializationCalleeEffects,{version:3}>,packages:readonly GoInitializationPackage[],revision:string|undefined,target:string):void{
 const r=callees.request,rows=callees.demandOutcomes,omitted=callees.omittedDemandOutcomeCount+callees.selection.projectionOmittedDemandOutcomeCount;
 if ((r.startupWork ?? 0) + callees.accounting.work.totalNodes > r.workAllowance) throw Error("Startup and initializer analysis exceed their shared request work allowance.");
 if(r.revision!==revision||r.target!==target||callees.accounting.work.limit!==r.workAllowance||r.requestedUnitCount+r.priorUnitCount>4096||r.unitCount>r.requestedUnitCount+r.priorUnitCount||r.unitCount<Math.max(r.requestedUnitCount,r.priorUnitCount)||rows.length+omitted!==r.unitCount)throw Error("Initialization demand request/work/audit binding differs.");
 const byPackage=new Map(packages.map(pkg=>[pkg.package,pkg])),refinements=new Map(callees.refinements.map(item=>[refinementKey(item),item])),analysis=new Map(callees.accounting.initializerOutcomes.map(item=>[refinementKey(item),item]));
 let requested=0,prior=0;if(rows.some((row,index)=>index>0&&(compare(rows[index-1]!.package,row.package)||compare(rows[index-1]!.initializer,row.initializer))>=0))throw Error("Demand outcomes are not ordered and unique.");
 for(const row of rows){ordered(row.roles,"demand roles");ordered(row.reasons,"demand reasons");if(row.roles.includes("requested"))requested++;if(row.roles.includes("prior"))prior++;
  if((["verified","baseline-verified"].includes(row.outcome))!==(row.reasons.length===0))throw Error("Initialization demand outcome lacks its exact disposition.");
  const base=byPackage.get(row.package)?.initializers.find(init=>init.id===row.initializer),proof=refinements.get(refinementKey(row)),work=analysis.get(refinementKey(row));
  if(row.outcome==="verified"&&proof?.bodyDigest!==row.bodyDigest)throw Error("Demand success lacks admitted current refinement.");
  if(row.outcome==="baseline-verified"&&(!base||base.kind!=="variable"||base.bodyDigest!==row.bodyDigest||base.evaluation.status!=="verified"))throw Error("Demand baseline success lacks current baseline proof.");
  if(base&&base.bodyDigest!==row.bodyDigest&&(row.outcome!=="prerequisite-unavailable"||!row.reasons.some(reason=>/body|source/u.test(reason))))throw Error("Demand source mismatch is not explicit.");
  if(work&&work.bodyDigest===row.bodyDigest&&row.outcome!==work.outcome)throw Error("Demand outcome contradicts optional analysis accounting.");
 }
 if(requested>r.requestedUnitCount||prior>r.priorUnitCount)throw Error("Demand roles exceed bound request counts.");
 if(!omitted){if(requested!==r.requestedUnitCount||prior!==r.priorUnitCount)throw Error("Complete demand audit hides requested roles.");
  const membership=new Map(rows.map(row=>[refinementKey(row),row]));for(const proof of callees.refinements)if(membership.get(refinementKey(proof))?.bodyDigest!==proof.bodyDigest||membership.get(refinementKey(proof))?.outcome!=="verified")throw Error("Complete demand audit excludes an admitted requested proof.");
  for(const work of callees.accounting.initializerOutcomes)if(membership.get(refinementKey(work))?.bodyDigest!==work.bodyDigest)throw Error("Complete demand audit excludes analyzed requested work.");
  const unit=(row:typeof rows[number])=>({package:row.package,initializer:row.initializer,bodyDigest:row.bodyDigest});
  const byName=(a:typeof rows[number],b:typeof rows[number])=>compare(a.package,b.package)||compare(a.initializer,b.initializer);
  const request={kind:"GoInitializationDemand",version:1,revision:r.revision,target:r.target,workAllowance:r.workAllowance,units:rows.filter(row=>row.roles.includes("requested")).sort(byName).map(unit),priorUnits:rows.filter(row=>row.roles.includes("prior")).sort(byName).map(unit),...(r.startupPackages === undefined ? {} : {startupPackages:r.startupPackages})};
  if(`sha256:${createHash("sha256").update(JSON.stringify(request)).digest("hex")}`!==r.digest)throw Error("Complete demand audit differs from exact canonical request digest.");
 }
}

/** This registry is deliberately unavailable to general call/writer/alias lookup. */
export function goInitializationCalleeRegistry(callees: GoInitializationCalleeEffects | undefined, deps: GoDependencyProjection, repository: GoRepositoryEffectsProjection) {
  const foreign = goEffectRegistry(deps, repository);
  const records = new Map((callees?.functions ?? []).map(effect => [goInitializationEffectKey(ownRef(effect)), { ref: ownRef(effect), effect, symbol: effect.symbol }]));
  return { records, foreign, get: (ref: GoInitializationEffectReference) => ref.authority === "initialization-effects" ? records.get(goInitializationEffectKey(ref)) : foreign.get(ref) };
}

export function goInitializationRefinements(projection: GoDependencyInitializationProjection) {
  const registry = projection.inventory.version === 4 ? projection.inventory.calleeEffects : undefined;
  return new Map((registry?.refinements ?? []).map(value => [refinementKey(value), value]));
}
export function effectiveGoInitializerEvaluation(refinements: ReturnType<typeof goInitializationRefinements>, pkg: string, initializer: GoInitializationPackage["initializers"][number]) {
  return refinements.get(refinementKey({ package: pkg, initializer: initializer.id }))?.evaluation ?? initializer.evaluation;
}
export function effectiveGoInitializationLocalStatus(refinements: ReturnType<typeof goInitializationRefinements>, pkg: GoInitializationPackage): "verified" | "unknown" {
  if (!pkg.initializers.some(init => refinements.has(refinementKey({ package: pkg.package, initializer: init.id })))) return pkg.localStatus;
  return pkg.inventoryStatus === "complete" && !pkg.unknowns.length && pkg.receipt.files.every(file => file.kind === "go") && pkg.initializers.every(init => effectiveGoInitializerEvaluation(refinements, pkg.package, init).status === "verified") ? "verified" : "unknown";
}

export function verifyGoInitializationCallees(callees: GoInitializationCalleeEffects, packages: readonly GoInitializationPackage[], context: {
  revision?: string; dependencyInventory: GoDependencyProjection; repositoryEffects: GoRepositoryEffectsProjection;
  sourceDigests?: Record<string, string>; symbols?: readonly { id: string; path: string; name: string; startLine: number; endLine: number; sourceKind?: "package-initializer" | undefined }[];
  directState?: { packages: readonly { package: string; imports: readonly string[] }[] } | undefined;
}): void {
  const deps = context.dependencyInventory;
  if(callees.version===2||callees.version===3)verifyWorkAccounting(callees,packages);
  if(callees.version===3)verifyDemandAccounting(callees,packages,context.revision,deps.target);
  if (Buffer.byteLength(JSON.stringify(callees)) > callees.limits.maxBytes) throw new Error("Initialization callee projection exceeds its fixed byte bound.");
  if (deps.buildIdentityScope !== "complete-original-source-build-v2" && (callees.functions.length || callees.refinements.length || callees.sourcePackages.length || callees.dependencyPackages.length || callees.packageArchives.length || callees.rootRefs.length)) throw new Error("Incomplete original build cannot authorize initialization invocations.");
  if (callees.sourcePackages.length + callees.dependencyPackages.length > callees.limits.maxPackages) throw new Error("Initialization invocation package receipts exceed their shared bound.");
  const selection = callees.selection;
  for (const [name, values] of Object.entries({ sources: callees.sourcePackages.map(pkg => pkg.importPath), dependencies: callees.dependencyPackages.map(pkg => pkg.importPath), archives: callees.packageArchives.map(pkg => pkg.importPath), functions: callees.functions.map(item => goInitializationEffectKey(ownRef(item))), roots: callees.rootRefs.map(goInitializationEffectKey), omittedRoots: callees.omittedRoots.map(goInitializationEffectKey), refinements: callees.refinements.map(refinementKey), requested: selection.requestedRefinements.map(refinementKey), admitted: selection.admittedRefinements.map(refinementKey), omitted: selection.omittedRefinements.map(refinementKey), unknowns: callees.unknowns })) ordered(values, name);
  if (callees.omittedRootCount < callees.omittedRoots.length || callees.omittedRootsTruncated !== (callees.omittedRootCount > callees.omittedRoots.length) || callees.functions.length > selection.nativeFunctionCount || callees.rootRefs.length > selection.nativeRootCount || selection.requestedRefinements.length > selection.nativeRefinementCount) throw new Error("Initialization callee omission/native counts are inconsistent.");
  const admitted = callees.refinements.map(refinementKey), requested = selection.requestedRefinements.map(refinementKey), omitted = selection.omittedRefinements.map(refinementKey);
  if (!same(admitted, selection.admittedRefinements.map(refinementKey)) || !same([...admitted, ...omitted].sort(compare), requested)) throw new Error("Initialization refinements hide their requested/admitted/omitted partition.");
  const byPackage = new Map(packages.map(pkg => [pkg.package, pkg])), sourceNames = new Set(context.directState?.packages.map(pkg => pkg.package) ?? []);
  for (const entry of selection.requestedRefinements) {
    const init = byPackage.get(entry.package)?.initializers.find(init => init.id === entry.initializer);
    if (!init || init.kind !== "variable" || init.evaluation.status !== "unknown") throw new Error("Initialization refinement request lacks its original unknown variable RHS.");
  }
  const registry = goInitializationCalleeRegistry(callees, deps, context.repositoryEffects), sources = new Map(callees.sourcePackages.map(pkg => [pkg.importPath, pkg])), archives = new Map(callees.packageArchives.map(pkg => [pkg.importPath, pkg]));
  const receipts = new Map([...deps.packages, ...deps.effects?.packages ?? []].map(pkg => [pkg.importPath, pkg]));
  for (const pkg of packages) { const known = receipts.get(pkg.package); if (known && !same(known, pkg.receipt)) throw new Error("Initialization callee package has conflicting source receipts."); receipts.set(pkg.package, pkg.receipt); }
  const dependencyReceipts = new Map(callees.dependencyPackages.map(pkg => [pkg.importPath, pkg]));
  for (const pkg of callees.dependencyPackages) {
    verifyGoDependencyPackage(pkg);
    if (sourceNames.has(pkg.importPath) || receipts.has(pkg.importPath) && !same(receipts.get(pkg.importPath), pkg)) throw new Error("Initialization invocation dependency receipt conflicts with existing source authority.");
  }
  for (const pkg of callees.sourcePackages) {
    if (!sourceNames.has(pkg.importPath) || receipts.has(pkg.importPath)) throw new Error("Initialization repository source has conflicting ownership.");
    ordered(pkg.files.map(file => file.path), "repository files");
    for (const file of pkg.files) if (context.sourceDigests?.[file.path] !== file.digest || (file.path.includes("/") ? file.path.slice(0, file.path.lastIndexOf("/")) : ".") !== pkg.directory) throw new Error("Initialization repository file differs from compiler source authority.");
    const body = pkg.files.map(file => `go\0${file.path}\0${file.digest}\n`).join("");
    if (`sha256:${createHash("sha256").update(body).digest("hex")}` !== pkg.sourceDigest) throw new Error("Initialization repository package digest is inconsistent.");
  }
  const symbols = new Map(context.symbols?.map(symbol => [symbol.id, symbol]) ?? []), usedSources = new Set<string>(), usedDependencies = new Set<string>(), usedPackages = new Set<string>();
  for (const item of callees.functions) {
    if (!item.id.startsWith(`${item.package}#`) || item.endOffset <= item.startOffset || item.endLine < item.startLine) throw new Error("Initialization invocation declaration has inconsistent identity or extent.");
    const archive = archives.get(item.package); if (!archive?.buildId || !archive.exportDigest) throw new Error("Initialization invocation lacks its selected archive receipt.");
    usedPackages.add(item.package);
    ordered(item.calls.map(goInitializationEffectKey), "invocation calls");
    if (item.calls.some(ref => !legal(ref))) throw new Error("Initialization invocation has an illegal authority reference.");
    if (item.domain === "repository") {
      const pkg = sources.get(item.package), symbol = item.symbol;
      if (!pkg || !symbol || symbol.sourceKind || symbol.id !== item.id || symbol.path !== item.path || pkg.sourceDigest !== item.packageSourceDigest || !pkg.files.some(file => file.path === item.path && file.digest === item.fileDigest)) throw new Error("Initialization repository invocation lacks exact declaration/source authority.");
      const known = symbols.get(item.id); if (known && ["id", "path", "name", "startLine", "endLine", "sourceKind"].some(key => known[key as keyof typeof known] !== symbol[key as keyof typeof symbol])) throw new Error("Initialization invocation contradicts its existing compiler symbol.");
      usedSources.add(item.package);
    } else {
      const pkg = dependencyReceipts.get(item.package); if (!pkg || sourceNames.has(item.package) || item.symbol !== null || item.packageSourceDigest !== pkg.sourceDigest || !pkg.files.some(file => file.kind === "go" && file.path === item.path && file.digest === item.fileDigest)) throw new Error("Initialization dependency invocation lacks its selected declaration receipt.");
      usedDependencies.add(item.package);
    }
    for (const known of registry.foreign.records.values()) if (known.effect.id === item.id) {
      const before = known.effect;
      if (before.status === "verified") throw new Error("Initialization invocation duplicates immutable verified function authority.");
      for (const field of ["package", "packageSourceDigest", "path", "fileDigest", "bodyDigest", "startOffset", "endOffset", "startLine", "endLine"] as const) if (before[field] !== undefined && before[field] !== null && before[field] !== item[field]) throw new Error("Initialization invocation changes a known function source identity.");
      if (before.path && before.bodyDigest && (before.receiver !== item.receiver || before.parameterCount !== item.parameterCount) || before.resultCount !== null && before.path && before.resultCount !== item.resultCount) throw new Error("Initialization invocation changes a known declaration signature.");
    }
  }
  if (usedSources.size !== sources.size || usedDependencies.size !== dependencyReceipts.size || usedPackages.size !== archives.size || [...usedPackages].some(name => !archives.has(name))) throw new Error("Initialization invocation retains unrelated source/archive receipts.");
  const direct = new Map<string, GoInitializationEffectReference>();
  for (const refinement of callees.refinements) {
    const original = byPackage.get(refinement.package)?.initializers.find(init => init.id === refinement.initializer), evaluation = refinement.evaluation;
    if (!original || original.kind !== "variable" || original.evaluation.status !== "unknown" || original.bodyDigest !== refinement.bodyDigest || !("importedReads" in original.evaluation) || !same(evaluation.reads, original.evaluation.reads) || !same(evaluation.importedReads, original.evaluation.importedReads)) throw new Error("Initialization refinement changes its original RHS or read provenance.");
    if (evaluation.nonlocalState !== (evaluation.importedReads.length ? "readonly" : "none")) throw new Error("Initialization refinement hides imported reads.");
    ordered(evaluation.calls.map(goInitializationEffectKey), "refined calls");
    const selected = new Set(evaluation.calls.map(goInitializationEffectKey));
    if (!evaluation.calls.some(ref => ref.authority === "initialization-effects") || original.evaluation.calls.some(ref => !selected.has(goInitializationEffectKey(ref)))) throw new Error("Initialization refinement drops an existing invocation premise.");
    for (const ref of evaluation.calls) { if (!legal(ref)) throw new Error("Initialization refinement has an illegal callee authority."); direct.set(goInitializationEffectKey(ref), ref); }
  }
  if (!same([...direct.values()].filter(ref => ref.authority === "initialization-effects").map(goInitializationEffectKey).sort(compare), callees.rootRefs.map(goInitializationEffectKey))) throw new Error("Initialization callee roots differ from admitted refinement invocations.");
  const rootKeys = new Set(callees.rootRefs.map(goInitializationEffectKey));
  if (callees.omittedRoots.some(ref => rootKeys.has(goInitializationEffectKey(ref)))) throw new Error("Initialization invocation root is both admitted and omitted.");
  for (const ref of [...callees.rootRefs, ...callees.omittedRoots]) if (!legal(ref) || ref.authority !== "initialization-effects") throw new Error("Initialization callee audit has an illegal authority.");
  const reached = new Set<string>(), pending = [...direct.values()];
  while (pending.length) {
    const ref = pending.pop()!, key = goInitializationEffectKey(ref); if (reached.has(key)) continue;
    const view = registry.get(ref); if (!view || view.effect.status !== "verified" || view.effect.nonlocalState !== "none" || !view.effect.path || !view.effect.bodyDigest || view.effect.reasons.length) throw new Error("Initialization invocation closure lacks exact verified-none authority.");
    reached.add(key); if (ref.authority === "initialization-effects") pending.push(...view.effect.calls);
  }
  for (const key of registry.records.keys()) if (!reached.has(key)) throw new Error("Initialization invocation contains unrelated function authority.");
  // Foreign D/R records are already fully validated immutable leaves. The new
  // closure budget applies to new invocation edges, never rewrites old proofs.
  verifyGoInvocationClosure(callees.rootRefs, ref => { const view = registry.get(ref); return view ? { ...view.effect, calls: ref.authority === "initialization-effects" ? view.effect.calls : [] } : undefined; }, goInitializationEffectKey, callees.limits.maxClosureDepth);
}
