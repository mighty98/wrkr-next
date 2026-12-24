import {assertGoInitializationDemandBinding} from '@thewrkr/worlds-worker/go/go-initialization-demand';
import {assertGoCoordinateParity} from '@thewrkr/worlds-worker/go/go-source-coordinates';
import {createHash} from 'node:crypto';
import {createGoEffectRegistry,goEffectRefKey} from '@thewrkr/worlds-worker/go/go-repository-effects';

export const initializationCalleeLimits=Object.freeze({maxRoots:1024,maxFunctions:2048,maxPackages:128,maxASTNodes:20000,maxClosureDepth:16,maxRefinements:4096,maxRefinementAttempts:4096,maxOptionalEvaluationNodes:8388608,maxBytes:1048576,maxOmittedRootAudit:1024});
export const initializationCalleeLimitsV2=Object.freeze({...initializationCalleeLimits,maxRootOutcomeAudit:1024,maxInitializerOutcomeAudit:4096});
export const initializationWorkOutcomes=Object.freeze(['budget-unattempted','budget-incomplete','prerequisite-unavailable','analyzed-unsupported','verified','native-delivery-omitted']);
const bytes=value=>Buffer.byteLength(JSON.stringify(value));
const digest=value=>'sha256:'+createHash('sha256').update(value).digest('hex');
const compare=(a,b)=>Buffer.compare(Buffer.from(a),Buffer.from(b));
const exact=(value,keys)=>value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).length===keys.length&&keys.every(key=>Object.hasOwn(value,key));
const integer=value=>Number.isSafeInteger(value)&&value>=0;
const sha=value=>typeof value==='string'&&/^sha256:[a-f0-9]{64}$/.test(value);
const relative=value=>typeof value==='string'&&value.length>0&&value.length<=4096&&!value.startsWith('/')&&!/[\\\0\r\n]/u.test(value)&&value.split('/').every(part=>part&&part!=='.'&&part!=='..');
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const refFor=record=>({domain:record.domain,authority:'initialization-effects',function:record.id});
const refinementKey=value=>JSON.stringify([value.package,value.initializer]);
const invocationKeys=['domain','id','package','packageSourceDigest','symbol','path','fileDigest','bodyDigest','startOffset','endOffset','startLine','endLine','receiver','parameterCount','resultCount','status','nonlocalState','controlEffects','inputInfluence','calls','reasons'];
const capabilityKeys=['kind','version','scope','complete','limits','sourcePackages','dependencyPackages','packageArchives','functions','rootRefs','refinements','omittedRoots','omittedRootCount','omittedRootsTruncated','omittedRefinementCount','unknowns'];
const validRef=ref=>exact(ref,['domain','authority','function'])&&['repository','dependency'].includes(ref.domain)&&typeof ref.function==='string'&&ref.function.includes('#')&&(ref.authority==='initialization-effects'||ref.authority==='repository-effects'||ref.authority==='dependency-effects'&&ref.domain==='dependency');
function ordered(values,key=name=>name){
  if(!Array.isArray(values)||values.some((value,index)=>index>0&&compare(key(values[index-1]),key(value))>=0))throw Error('Initializer callee collection is not ordered and unique');
}
const positive=record=>record?.status==='verified'&&record.nonlocalState==='none'&&relative(record.path)&&sha(record.bodyDigest);

function verifyNativeWorkAccounting(value,native,{facts,dependency}){
  const a=value.accounting,w=a?.work;
  if(value.version===2&&(!exact(value.request,['kind'])||value.request.kind!=='discovered-initializers-v1')||!exact(a,['kind','version','work','rootOutcomes','initializerOutcomes','counts','omittedRootAuditCount','omittedInitializerAuditCount'])||a.kind!=='GoInitializationWorkAccounting'||a.version!==1||!exact(w,['limit','discoveryNodes','prescanNodes','evaluationNodes','totalNodes'])||w.limit!==(value.version===3?value.request.workAllowance:8388608)||Object.values(w).some(n=>!integer(n))||w.totalNodes!==w.discoveryNodes+w.prescanNodes+w.evaluationNodes||w.totalNodes>w.limit)throw Error('Invalid initializer work accounting');
  if(!exact(a.counts,['roots','initializers'])||!Array.isArray(a.rootOutcomes)||a.rootOutcomes.length>1024||!Array.isArray(a.initializerOutcomes)||a.initializerOutcomes.length>4096||!integer(a.omittedRootAuditCount)||!integer(a.omittedInitializerAuditCount))throw Error('Invalid initializer outcome audit');
  const check=(rows,counts,omitted,admitted,omissions)=>{if(!exact(counts,initializationWorkOutcomes)||Object.values(counts).some(n=>!integer(n)))throw Error('Invalid initializer outcome histogram');const total=Object.values(counts).reduce((sum,n)=>sum+n,0);if(total!==rows.length+omitted||total!==admitted+omissions||counts.verified!==admitted)throw Error('Initializer outcome audit does not conserve admission counts');for(const outcome of initializationWorkOutcomes)if(rows.filter(row=>row.outcome===outcome).length>counts[outcome])throw Error('Initializer outcome histogram disagrees');};
  check(a.rootOutcomes,a.counts.roots,a.omittedRootAuditCount,value.rootRefs.length,value.omittedRootCount);check(a.initializerOutcomes,a.counts.initializers,a.omittedInitializerAuditCount,value.refinements.length,value.omittedRefinementCount);
  ordered(a.rootOutcomes,row=>goEffectRefKey(row.root));ordered(a.initializerOutcomes,refinementKey);
  for(const row of [...a.rootOutcomes,...a.initializerOutcomes]){if(!initializationWorkOutcomes.includes(row.outcome)||!Array.isArray(row.reasons)||row.reasons.some(reason=>typeof reason!=='string'||!reason)||(row.outcome==='verified')!==(row.reasons.length===0))throw Error('Initializer outcome has inconsistent status/reasons');ordered(row.reasons);}
  const records=new Map(value.functions.map(fn=>[goEffectRefKey(refFor(fn)),fn])),rootKeys=new Set(value.rootRefs.map(goEffectRefKey)),refinements=new Map(value.refinements.map(item=>[refinementKey(item),item])),packages=new Map(native.packages.map(pkg=>[pkg.package,pkg]));
  const dependencyPackages=new Map(dependency.packages.map(pkg=>[pkg.importPath,pkg])),sourceOwners=new Set((facts.directState?.packages??[]).map(pkg=>pkg.package));
  for(const row of a.rootOutcomes){
    if(!exact(row,['root','source','outcome','reasons'])||!validRef(row.root)||row.root.authority!=='initialization-effects')throw Error('Invalid initializer root outcome');
    const key=goEffectRefKey(row.root),record=records.get(key),source=row.source;
    if(source!==null){if(!exact(source,['package','path','fileDigest','bodyDigest','startOffset','endOffset'])||source.package!==row.root.function.split('#')[0]||!relative(source.path)||!sha(source.fileDigest)||!sha(source.bodyDigest)||!integer(source.startOffset)||!integer(source.endOffset)||source.endOffset<=source.startOffset)throw Error('Invalid root outcome declaration');
      if(row.root.domain==='repository'? !sourceOwners.has(source.package)||facts.sourceDigests[source.path]!==source.fileDigest:sourceOwners.has(source.package)||!dependencyPackages.get(source.package)?.files.some(file=>file.kind==='go'&&file.path===source.path&&file.digest===source.fileDigest))throw Error('Root outcome declaration lacks selected source receipt');
      if(record&&Object.keys(source).some(key=>source[key]!==record[key]))throw Error('Root outcome changes its admitted declaration');
    }
    if((row.outcome==='verified')!==rootKeys.has(key)||row.outcome==='verified'&&source===null)throw Error('Admitted root contradicts native outcome');
  }
  let prescan=0,evaluation=0;
  for(const row of a.initializerOutcomes){
    const base=packages.get(row.package)?.initializers.find(init=>init.id===row.initializer),refinement=refinements.get(refinementKey(row));
    if(!exact(row,['package','initializer','bodyDigest','outcome','reasons','prescanNodes','evaluationNodes'])||!base||base.kind!=='variable'||base.evaluation.status!=='unknown'||base.bodyDigest!==row.bodyDigest||!integer(row.prescanNodes)||!integer(row.evaluationNodes)||row.outcome==='budget-unattempted'&&(row.prescanNodes||row.evaluationNodes)||(row.outcome==='verified')!==Boolean(refinement)||refinement&&refinement.bodyDigest!==row.bodyDigest)throw Error('Initializer outcome differs from its original RHS');
    prescan+=row.prescanNodes;evaluation+=row.evaluationNodes;
  }
  if(prescan>w.prescanNodes||evaluation>w.evaluationNodes||a.omittedInitializerAuditCount===0&&(prescan!==w.prescanNodes||evaluation!==w.evaluationNodes))throw Error('Initializer item work differs from global meter');
}

function verifyNativeDemand(value,native,normalized){
 assertGoInitializationDemandBinding(normalized,value.request,normalized?.digest);
 const request=normalized.request,expected=new Map();for(const [role,units]of [['prior',request.priorUnits],['requested',request.units]])for(const unit of units){const key=refinementKey(unit),row=expected.get(key)??{...unit,roles:[]};row.roles.push(role);expected.set(key,row);}
 if(!Array.isArray(value.demandOutcomes)||value.demandOutcomes.length>4096||!integer(value.omittedDemandOutcomeCount)||!integer(value.unrequestedInitializerCount)||value.demandOutcomes.length+value.omittedDemandOutcomeCount!==expected.size)throw Error('Invalid native demand accounting');
 const packages=new Map(native.packages.map(pkg=>[pkg.package,pkg])),refinements=new Map(value.refinements.map(row=>[refinementKey(row),row])),analysis=new Map(value.accounting.initializerOutcomes.map(row=>[refinementKey(row),row]));
 if(value.demandOutcomes.some((row,index)=>index>0&&(compare(value.demandOutcomes[index-1].package,row.package)||compare(value.demandOutcomes[index-1].initializer,row.initializer))>=0))throw Error('Demand rows are not sorted unique');let unrequested=0;for(const pkg of native.packages)for(const init of pkg.initializers)if(init.kind==='variable'&&init.evaluation.status==='unknown'&&!expected.has(refinementKey({package:pkg.package,initializer:init.id})))unrequested++;if(unrequested!==value.unrequestedInitializerCount)throw Error('Unrequested initializer count differs from current baseline');
 for(const row of value.demandOutcomes){const wanted=expected.get(refinementKey(row));if(!exact(row,['package','initializer','bodyDigest','roles','outcome','reasons'])||!wanted||row.bodyDigest!==wanted.bodyDigest||!same(row.roles,wanted.roles)||!['baseline-verified',...initializationWorkOutcomes].includes(row.outcome)||!Array.isArray(row.reasons)||row.reasons.some(reason=>typeof reason!=='string'||!reason)||(['verified','baseline-verified'].includes(row.outcome))!==(row.reasons.length===0))throw Error('Demand outcome differs from exact requested membership');ordered(row.reasons);
  const base=packages.get(row.package)?.initializers.find(init=>init.id===row.initializer),proof=refinements.get(refinementKey(row)),work=analysis.get(refinementKey(row));
  if(row.outcome==='verified'&&proof?.bodyDigest!==row.bodyDigest||row.outcome==='baseline-verified'&&(!base||base.kind!=='variable'||base.bodyDigest!==row.bodyDigest||base.evaluation.status!=='verified'))throw Error('Demand success lacks current proof');
  if((!base||base.kind!=='variable'||base.bodyDigest!==row.bodyDigest)&&(row.outcome!=='prerequisite-unavailable'||!row.reasons.length))throw Error('Unavailable demand is not explicit');
  if(work&&work.bodyDigest===row.bodyDigest&&row.outcome!==work.outcome)throw Error('Demand contradicts acquired analysis outcome');
 }
 for(const proof of value.refinements)if(expected.get(refinementKey(proof))?.bodyDigest!==proof.bodyDigest)throw Error('Native acquired an unrequested refinement');
}

/** The optional registry is invocation authority only. It never participates
 * in ordinary call exclusion, input writes, returned aliases or freshness. */
export function readGoInitializationCallees(native,{facts,dependency,repositoryNative,initializationDemand}){
  assertGoCoordinateParity(native,facts,dependency.effects,repositoryNative);
  const value=native.calleeEffects;
  if(value===undefined)return;
  const limits=value.version>=2?initializationCalleeLimitsV2:initializationCalleeLimits;
  if(native.version!==4||!exact(value,[...capabilityKeys,...(value.version>=2?['request','accounting']:[]),...(value.version===3?['demandOutcomes','omittedDemandOutcomeCount','unrequestedInitializerCount']:[])])||value.kind!=='GoInitializationCalleeEffects'||![1,2,3].includes(value.version)||value.scope!=='initializer-invocation-effects-v1'||value.complete!==false||!exact(value.limits,Object.keys(limits))||Object.entries(limits).some(([key,n])=>value.limits[key]!==n)||bytes(value)>limits.maxBytes)throw Error('Invalid initialization callee capability');
  for(const name of ['functions','sourcePackages','dependencyPackages','packageArchives','rootRefs','refinements','omittedRoots','unknowns'])if(!Array.isArray(value[name]))throw Error('Invalid initialization callee collections');
  if(value.functions.length>limits.maxFunctions||value.sourcePackages.length+value.dependencyPackages.length>limits.maxPackages||value.packageArchives.length>limits.maxPackages||value.rootRefs.length>limits.maxRoots||value.refinements.length>limits.maxRefinements||value.omittedRoots.length>limits.maxOmittedRootAudit||!integer(value.omittedRootCount)||value.omittedRootCount<value.omittedRoots.length||value.omittedRootsTruncated!==(value.omittedRootCount>value.omittedRoots.length)||!integer(value.omittedRefinementCount))throw Error('Initializer callee bounds or omission accounting differ');
  ordered(value.functions,record=>goEffectRefKey(refFor(record)));ordered(value.sourcePackages,pkg=>pkg.importPath);ordered(value.dependencyPackages,pkg=>pkg.importPath);ordered(value.packageArchives,pkg=>pkg.importPath);ordered(value.rootRefs,goEffectRefKey);ordered(value.omittedRoots,goEffectRefKey);ordered(value.refinements,refinementKey);ordered(value.unknowns);
  if(value.unknowns.some(reason=>typeof reason!=='string'||!reason))throw Error('Invalid initializer callee uncertainty');
  if(dependency.buildIdentityScope!=='complete-original-source-build-v2'&&(value.functions.length||value.refinements.length))throw Error('Incomplete build cannot authorize initializer callees');
  if(value.version>=2)verifyNativeWorkAccounting(value,native,{facts,dependency});
  if(value.version===3)verifyNativeDemand(value,native,initializationDemand);
  const rawDependencies=new Map(dependency.packages.map(pkg=>[pkg.importPath,pkg]));
  const rawArchives=new Map((dependency.selectedPackageArchives?.packages??[]).map(pkg=>[pkg.importPath,pkg]));
  const sourceOwners=new Set((facts.directState?.packages??[]).map(pkg=>pkg.package));
  const sources=new Map(),external=new Map(),archives=new Map();
  for(const pkg of value.sourcePackages){
    if(!exact(pkg,['importPath','directory','scope','sourceDigest','files'])||!relative(pkg.importPath)||!sourceOwners.has(pkg.importPath)||rawDependencies.has(pkg.importPath)||pkg.scope!=='compiler-selected-go-source-v1'||pkg.directory!=='.'&&!relative(pkg.directory)||!Array.isArray(pkg.files)||!pkg.files.length)throw Error('Invalid initializer repository source receipt');
    ordered(pkg.files,file=>file.path);
    for(const file of pkg.files)if(!exact(file,['path','digest','kind'])||file.kind!=='go'||!relative(file.path)||!sha(file.digest)||facts.sourceDigests[file.path]!==file.digest||(file.path.includes('/')?file.path.slice(0,file.path.lastIndexOf('/')):'.')!==pkg.directory)throw Error('Initializer repository file is not compiler selected');
    if(pkg.sourceDigest!==digest(pkg.files.map(file=>'go\0'+file.path+'\0'+file.digest+'\n').join('')))throw Error('Initializer repository package digest differs');
    sources.set(pkg.importPath,pkg);
  }
  for(const pkg of value.dependencyPackages){if(!same(pkg,rawDependencies.get(pkg.importPath)))throw Error('Initializer dependency receipt differs from sealed inventory');external.set(pkg.importPath,pkg);}
  for(const archive of value.packageArchives){if(!exact(archive,['importPath','buildId','exportDigest'])||!same(archive,rawArchives.get(archive.importPath)))throw Error('Initializer callee archive differs from selected build');archives.set(archive.importPath,archive);}
  const symbols=new Map(facts.symbols.map(symbol=>[symbol.id,symbol]));
  const legacy=createGoEffectRegistry(dependency.effects,repositoryNative),records=new Map();
  const oldRecords=new Map();for(const record of [...(dependency.effects?.functions??[]),...(repositoryNative?.functions??[]),...(repositoryNative?.dependencyExtensions??[])]){const entries=oldRecords.get(record.id)??[];entries.push(record);oldRecords.set(record.id,entries);}
  for(const record of value.functions){
    if(!exact(record,invocationKeys)||!['repository','dependency'].includes(record.domain)||!relative(record.package)||typeof record.id!=='string'||!record.id.startsWith(record.package+'#')||!positive(record)||!sha(record.fileDigest)||!sha(record.packageSourceDigest)||!integer(record.startOffset)||!integer(record.endOffset)||record.endOffset<=record.startOffset||!integer(record.startLine)||record.startLine<1||!integer(record.endLine)||record.endLine<record.startLine||typeof record.receiver!=='boolean'||!integer(record.parameterCount)||!integer(record.resultCount)||record.controlEffects!=='may-panic-or-diverge'||record.inputInfluence!=='all-arguments-and-receiver'||!Array.isArray(record.reasons)||record.reasons.length||!Array.isArray(record.calls)||record.calls.some(ref=>!validRef(ref)))throw Error('Invalid initializer invocation declaration');
    ordered(record.calls,goEffectRefKey);
    const pkg=(record.domain==='repository'?sources:external).get(record.package);
    if(!pkg||!archives.has(record.package)||pkg.sourceDigest!==record.packageSourceDigest||!pkg.files.some(file=>file.kind==='go'&&file.path===record.path&&file.digest===record.fileDigest))throw Error('Initializer invocation lacks package/file/archive authority');
    if(record.domain==='repository'){
      const symbol=symbols.get(record.id);
      if(!symbol||symbol.sourceKind||!exact(record.symbol,['id','path','name','startLine','endLine'])||Object.keys(record.symbol).some(key=>record.symbol[key]!==symbol[key])||record.path!==symbol.path)throw Error('Initializer repository invocation lacks its native symbol');
    }else if(record.symbol!==null)throw Error('Dependency invocation cannot claim a repository symbol');
    for(const old of oldRecords.get(record.id)??[]){
      for(const key of ['package','packageSourceDigest','path','fileDigest','bodyDigest','startOffset','endOffset'])if(old[key]!==null&&old[key]!==undefined&&old[key]!==record[key])throw Error('Initializer invocation changes existing source identity');
      if(old.bodyDigest)for(const key of ['receiver','parameterCount','resultCount'])if(old[key]!==null&&old[key]!==undefined&&old[key]!==record[key])throw Error('Initializer invocation changes existing signature');
    }
    records.set(goEffectRefKey(refFor(record)),record);
  }
  const reached=new Set(),active=new Set(),depths=new Map();
  const visit=ref=>{
    if(!validRef(ref))throw Error('Invalid initializer callee reference');
    const key=goEffectRefKey(ref);
    if(ref.authority!=='initialization-effects'){if(!positive(legacy.resolve(ref)))throw Error('Initializer invocation lacks immutable verified callee');return 0;}
    const record=records.get(key);if(!record)throw Error('Initializer invocation has an open closure');
    reached.add(key);if(depths.has(key))return depths.get(key);if(active.has(key))throw Error('Initializer invocation closure is recursive');active.add(key);
    let depth=0;for(const child of record.calls)depth=Math.max(depth,1+visit(child));active.delete(key);
    if(depth>limits.maxClosureDepth)throw Error('Initializer invocation closure exceeds depth bound');depths.set(key,depth);return depth;
  };
  const rootKeys=new Set();
  for(const ref of value.rootRefs){if(!validRef(ref)||ref.authority!=='initialization-effects')throw Error('Invalid initializer invocation root');rootKeys.add(goEffectRefKey(ref));visit(ref);}
  for(const ref of value.omittedRoots)if(!validRef(ref)||ref.authority!=='initialization-effects'||rootKeys.has(goEffectRefKey(ref)))throw Error('Initializer root is both retained and omitted');
  if(reached.size!==records.size)throw Error('Initializer invocation contains unrelated records');
  const usedPackages=new Set(value.functions.map(record=>record.package));
  if(usedPackages.size!==archives.size||value.sourcePackages.some(pkg=>!value.functions.some(record=>record.domain==='repository'&&record.package===pkg.importPath))||value.dependencyPackages.some(pkg=>!value.functions.some(record=>record.domain==='dependency'&&record.package===pkg.importPath)))throw Error('Initializer invocation contains unrelated package authority');
  const packages=new Map(native.packages.map(pkg=>[pkg.package,pkg]));
  for(const refinement of value.refinements){
    const base=packages.get(refinement.package)?.initializers.find(item=>item.id===refinement.initializer),evaluation=refinement.evaluation;
    if(!exact(refinement,['package','initializer','bodyDigest','evaluation'])||!base||base.kind!=='variable'||base.evaluation.status!=='unknown'||refinement.bodyDigest!==base.bodyDigest||!exact(evaluation,['status','nonlocalState','calls','reads','importedReads','reasons'])||evaluation.status!=='verified'||evaluation.nonlocalState!==(base.evaluation.importedReads.length?'readonly':'none')||!same(evaluation.reads,base.evaluation.reads)||!same(evaluation.importedReads,base.evaluation.importedReads)||!Array.isArray(evaluation.reasons)||evaluation.reasons.length||!Array.isArray(evaluation.calls))throw Error('Initializer refinement changes its baseline premises');
    ordered(evaluation.calls,goEffectRefKey);
    const calls=new Set(evaluation.calls.map(goEffectRefKey));
    if(base.evaluation.calls.some(ref=>!calls.has(goEffectRefKey(ref)))||!evaluation.calls.some(ref=>ref.authority==='initialization-effects'))throw Error('Initializer refinement drops old calls or lacks new authority');
    for(const ref of evaluation.calls){if(ref.authority==='initialization-effects'&&!rootKeys.has(goEffectRefKey(ref)))throw Error('Initializer refinement lacks a direct root certificate');visit(ref);}
  }
}

/** Overlay only complete refinements after ordinary initialization and copy
 * admission. Failure to fit leaves those exact baseline facts untouched. */
export function projectGoInitializationCallees(native,projection,options={}){
  const result=projectInitializationCallees(native,projection,options);
  const wrapper=projection.initializationInventory,capability=native?.calleeEffects,repository=projection.repositoryEffects;
  if(!capability||wrapper?.version!==2||!repository)return result;
  const previous=result.initializationInventory?.inventory.calleeEffects;
  const packages=new Set(wrapper.inventory.packages.map(pkg=>pkg.package));
  if((previous?.refinements.length??0)>=capability.refinements.filter(item=>packages.has(item.package)).length)return result;
  // Omission rows describe missing work, not positive effect authority. Keep
  // their exact counts and declare detail truncation before allowing them to
  // crowd out a complete initializer proof and its immutable callee closure.
  if(!repository.omittedRoots.length&&!repository.projectionOmittedRoots.length)return result;
  const compact={...projection,repositoryEffects:{...repository,
    omittedRoots:[],nativeOmissionAuditTruncated:repository.nativeOmissionAuditTruncated||repository.omittedRoots.length>0,
    projectionOmittedRoots:[],projectionOmittedRootsTruncated:repository.projectionOmittedRootsTruncated||repository.projectionOmittedRoots.length>0}};
  const {initializationInventory,...baseline}=compact;
  compact.initializationInventory={...initializationInventory,allocation:{...initializationInventory.allocation,baselineBytes:bytes(baseline)}};
  const candidate=projectInitializationCallees(native,compact,options),next=candidate.initializationInventory?.inventory.calleeEffects;
  if(!next||next.refinements.length<=(previous?.refinements.length??0))return result;
  // A wider greedy pass can choose an earlier unit and displace a later one.
  // Compaction is an optional improvement, never permission to evict proofs.
  for(const [field,key]of [['refinements',refinementKey],['functions',record=>goEffectRefKey(refFor(record))]]){
    const admitted=new Map(next[field].map(item=>[key(item),item]));
    if((previous?.[field]??[]).some(item=>!same(item,admitted.get(key(item)))))return result;
  }
  return candidate;
}

function projectInitializationCallees(native,projection,options={}){
  const capability=native?.calleeEffects,wrapper=projection.initializationInventory;
  if(native?.version!==4||!capability||!wrapper||wrapper.inventory.version!==4||wrapper.version!==2)return projection;
  if(wrapper.inventory.calleeEffects!==undefined)throw Error('Initializer callee overlay was already applied');
  if(capability.version>=2)return projectInitializationCalleesV2(native,projection,options);
  if(options.priorSelection?.length)throw Error('Legacy initializer capability cannot report prior-selection revalidation');
  const limits=initializationCalleeLimits,available=new Map(capability.functions.map(record=>[goEffectRefKey(refFor(record)),record]));
  const legacy=createGoEffectRegistry(projection.dependencyInventory?.effects,projection.repositoryEffects);
  const packages=new Set(wrapper.inventory.packages.map(pkg=>pkg.package));
  const requested=capability.refinements.filter(item=>packages.has(item.package));
  const accepted=new Map(),selected=new Map(),measured=new WeakMap(),itemSizes=new WeakMap();
  const identity=item=>({package:item.package,initializer:item.initializer});
  const identities=new Map(requested.map(item=>[refinementKey(item),identity(item)]));
  const allIdentities=requested.map(item=>identities.get(refinementKey(item)));
  const collectionBytes=items=>Math.max(0,items.length-1)+items.reduce((sum,item)=>{let size=itemSizes.get(item);if(size===undefined){size=bytes(item);itemSizes.set(item,size);}return sum+size;},0);
  const selectionHeader={requestedRefinements:allIdentities,admittedRefinements:[],omittedRefinements:[],nativeFunctionCount:capability.functions.length,nativeRootCount:capability.rootRefs.length,nativeRefinementCount:capability.refinements.length};
  const variableArrays=['sourcePackages','dependencyPackages','packageArchives','functions','rootRefs','refinements'];
  const extensionHeaderBytes=bytes({...capability,...Object.fromEntries(variableArrays.map(key=>[key,[]])),selection:selectionHeader});
  const originalBytes=bytes(projection),sourceCount=Object.keys(projection.sourceDigests).length;
  const {initializationInventory:originalInitialization,...originalBaseline}=projection;
  const baselineBytes=bytes(originalBaseline);
  if(wrapper.allocation.baselineBytes!==baselineBytes)throw Error('Initializer overlay baseline allocation differs from final prior projection');
  const fieldBytes=new Map();for(const pkg of capability.sourcePackages)for(const file of pkg.files)fieldBytes.set(file.path,Buffer.byteLength(JSON.stringify(file.path)+':'+JSON.stringify(file.digest)));
  const propertyBytes=Buffer.byteLength(',"calleeEffects":');
  const make=(refinements=accepted,functions=selected)=>{
    const records=[...functions.values()].sort((a,b)=>compare(goEffectRefKey(refFor(a)),goEffectRefKey(refFor(b))));
    const sourceNames=new Set(records.filter(record=>record.domain==='repository').map(record=>record.package));
    const dependencyNames=new Set(records.filter(record=>record.domain==='dependency').map(record=>record.package));
    const names=new Set([...sourceNames,...dependencyNames]),sourcePackages=capability.sourcePackages.filter(pkg=>sourceNames.has(pkg.importPath));
    const roots=new Map();for(const refinement of refinements.values())for(const ref of refinement.evaluation.calls)if(ref.authority==='initialization-effects')roots.set(goEffectRefKey(ref),ref);
    const extension={...capability,sourcePackages,dependencyPackages:capability.dependencyPackages.filter(pkg=>dependencyNames.has(pkg.importPath)),packageArchives:capability.packageArchives.filter(pkg=>names.has(pkg.importPath)),functions:records,rootRefs:[...roots.values()].sort((a,b)=>compare(goEffectRefKey(a),goEffectRefKey(b))),refinements:[...refinements.values()].sort((a,b)=>compare(refinementKey(a),refinementKey(b))),selection:{...selectionHeader,admittedRefinements:requested.filter(item=>refinements.has(refinementKey(item))).map(item=>identities.get(refinementKey(item))),omittedRefinements:requested.filter(item=>!refinements.has(refinementKey(item))).map(item=>identities.get(refinementKey(item)))}};
    const addedSources={};for(const pkg of sourcePackages)for(const file of pkg.files){if(projection.sourceDigests[file.path]!==undefined&&projection.sourceDigests[file.path]!==file.digest)throw Error('Initializer refinement changes selected source bytes');addedSources[file.path]=file.digest;}
    const result={...projection,sourceDigests:Object.keys(addedSources).length?Object.fromEntries(Object.entries({...projection.sourceDigests,...addedSources}).sort(([a],[b])=>compare(a,b))):projection.sourceDigests,initializationInventory:{...wrapper,inventory:{...wrapper.inventory,calleeEffects:extension}}};
    const newPaths=Object.keys(addedSources).filter(path=>!Object.hasOwn(projection.sourceDigests,path));
    const sourceDelta=newPaths.reduce((sum,path)=>sum+fieldBytes.get(path),0)+(sourceCount?newPaths.length:Math.max(0,newPaths.length-1));
    const nextBaseline=baselineBytes+sourceDelta;
    result.initializationInventory.allocation={...wrapper.allocation,baselineBytes:nextBaseline};
    const extensionBytes=extensionHeaderBytes+variableArrays.reduce((sum,key)=>sum+collectionBytes(extension[key]),0)+collectionBytes(extension.selection.admittedRefinements)+collectionBytes(extension.selection.omittedRefinements);
    const totalBytes=originalBytes+propertyBytes+extensionBytes+sourceDelta+String(nextBaseline).length-String(baselineBytes).length;
    measured.set(result,{extensionBytes,totalBytes});return result;
  };
  const fits=result=>measured.get(result).extensionBytes<=limits.maxBytes&&measured.get(result).totalBytes<=8*1024*1024;
  if(!fits(make()))return projection;
  for(const refinement of requested){
    const records=new Map(selected),pending=[...refinement.evaluation.calls],seen=new Set();let closed=true;
    while(pending.length){
      const ref=pending.pop(),key=goEffectRefKey(ref);if(seen.has(key))continue;seen.add(key);
      if(ref.authority!=='initialization-effects'){if(!positive(legacy.resolve(ref))){closed=false;break;}continue;}
      const record=available.get(key);if(!record){closed=false;break;}records.set(key,record);pending.push(...record.calls);
    }
    if(!closed)continue;
    const candidate=new Map(accepted);candidate.set(refinementKey(refinement),refinement);
    if(!fits(make(candidate,records)))continue;
    accepted.set(refinementKey(refinement),refinement);for(const [key,record] of records)selected.set(key,record);
  }
  const result=make(),size=measured.get(result);
  // One final exact serialization checks the additive accounting. Candidate
  // admission never repeatedly serializes the unchanged multi-MiB envelope.
  if(bytes(result)!==size.totalBytes||bytes(result.initializationInventory.inventory.calleeEffects)!==size.extensionBytes)throw Error('Initializer overlay byte accounting differs from serialization');
  return result;
}

function projectInitializationCalleesV2(native,projection,{priorSelection=[]}={}){
  const capability=native.calleeEffects,wrapper=projection.initializationInventory,limits=initializationCalleeLimitsV2;
  if(!Array.isArray(priorSelection)||priorSelection.length>4096)throw Error('Invalid initializer prior selection bound');
  const prior=priorSelection.map(unit=>{if(!exact(unit,['package','initializer','bodyDigest'])||!relative(unit.package)||typeof unit.initializer!=='string'||!unit.initializer||!sha(unit.bodyDigest))throw Error('Invalid initializer prior unit');return{package:unit.package,initializer:unit.initializer,bodyDigest:unit.bodyDigest};}).sort((a,b)=>compare(refinementKey(a),refinementKey(b)));
  ordered(prior,refinementKey);
  const packages=new Map(wrapper.inventory.packages.map(pkg=>[pkg.package,pkg])),available=new Map(capability.functions.map(fn=>[goEffectRefKey(refFor(fn)),fn]));
  const requested=capability.refinements.filter(item=>packages.has(item.package)),byId=new Map(requested.map(item=>[refinementKey(item),item]));
  const identity=item=>({package:item.package,initializer:item.initializer}),identities=requested.map(identity);
  const legacy=createGoEffectRegistry(projection.dependencyInventory?.effects,projection.repositoryEffects),closures=new Map(),omissionReasons=new Map();
  for(const item of requested){const closure=new Map(),seen=new Set(),pending=[...item.evaluation.calls];let closed=true;while(pending.length){const ref=pending.pop(),key=goEffectRefKey(ref);if(seen.has(key))continue;seen.add(key);if(ref.authority!=='initialization-effects'){if(!positive(legacy.resolve(ref))){closed=false;break;}continue;}const record=available.get(key);if(!record){closed=false;break;}closure.set(key,record);pending.push(...record.calls);}closures.set(refinementKey(item),closed?closure:null);omissionReasons.set(refinementKey(item),closed?'byte-budget':'finalized-authority-unavailable');}
  const originalBytes=bytes(projection),{initializationInventory:_init,...baseline}=projection,baselineBytes=bytes(baseline),sourceCount=Object.keys(projection.sourceDigests).length;
  if(wrapper.allocation.baselineBytes!==baselineBytes)throw Error('Initializer overlay baseline allocation differs from prior projection');
  const sourceFieldBytes=new Map();for(const pkg of capability.sourcePackages)for(const file of pkg.files)sourceFieldBytes.set(file.path,Buffer.byteLength(JSON.stringify(file.path)+':'+JSON.stringify(file.digest)));
  const measured=new WeakMap(),itemSizes=new WeakMap(),collectionBytes=items=>Math.max(0,items.length-1)+items.reduce((sum,item)=>{let size=itemSizes.get(item);if(size===undefined){size=bytes(item);itemSizes.set(item,size);}return sum+size;},0);
  const requestDigest=digest(JSON.stringify(prior)),rootAudit=[],initializerAudit=[],demandAudit=[],priorAudit=new Set();
  const make=(accepted,selected)=>{
    const records=[...selected.values()].sort((a,b)=>compare(goEffectRefKey(refFor(a)),goEffectRefKey(refFor(b)))),sourceNames=new Set(records.filter(fn=>fn.domain==='repository').map(fn=>fn.package)),dependencyNames=new Set(records.filter(fn=>fn.domain==='dependency').map(fn=>fn.package)),names=new Set([...sourceNames,...dependencyNames]);
    const refinements=[...accepted.values()].sort((a,b)=>compare(refinementKey(a),refinementKey(b))),roots=new Map();for(const item of refinements)for(const ref of item.evaluation.calls)if(ref.authority==='initialization-effects')roots.set(goEffectRefKey(ref),ref);
    const selection={requestedRefinements:identities,admittedRefinements:requested.filter(item=>accepted.has(refinementKey(item))).map(identity),omittedRefinements:requested.filter(item=>!accepted.has(refinementKey(item))).map(identity),nativeFunctionCount:capability.functions.length,nativeRootCount:capability.rootRefs.length,nativeRefinementCount:capability.refinements.length,
      projectionOmittedRootOutcomeCount:capability.accounting.rootOutcomes.length-rootAudit.length,projectionOmittedInitializerOutcomeCount:capability.accounting.initializerOutcomes.length-initializerAudit.length,
      omittedRefinementReasons:requested.filter(item=>!accepted.has(refinementKey(item))).map(item=>({...identity(item),reason:omissionReasons.get(refinementKey(item))}))};
    if(capability.version===3)selection.projectionOmittedDemandOutcomeCount=capability.demandOutcomes.length-demandAudit.length;
    if(prior.length){const retained=[],unmet=[];let retainedCount=0;for(const unit of prior){const key=refinementKey(unit),current=byId.get(key);if(accepted.get(key)?.bodyDigest===unit.bodyDigest){retainedCount++;if(priorAudit.has(key))retained.push(unit);}else if(priorAudit.has(key)){const base=packages.get(unit.package)?.initializers.find(init=>init.id===unit.initializer);unmet.push({...unit,reason:base&&base.bodyDigest!==unit.bodyDigest?'source-body-changed':!current||current.bodyDigest!==unit.bodyDigest||!closures.get(key)?'current-proof-unavailable':'delivery-budget'});}}
      selection.priorSelection={requestDigest,requestedCount:prior.length,retainedCount,unmetCount:prior.length-retainedCount,retained,unmet,auditTruncated:priorAudit.size<prior.length};}
    const extension={...capability,sourcePackages:capability.sourcePackages.filter(pkg=>sourceNames.has(pkg.importPath)),dependencyPackages:capability.dependencyPackages.filter(pkg=>dependencyNames.has(pkg.importPath)),packageArchives:capability.packageArchives.filter(pkg=>names.has(pkg.importPath)),functions:records,rootRefs:[...roots.values()].sort((a,b)=>compare(goEffectRefKey(a),goEffectRefKey(b))),refinements,
      ...(capability.version===3?{demandOutcomes:[...demandAudit]}:{}),
      accounting:{...capability.accounting,rootOutcomes:[...rootAudit].sort((a,b)=>compare(goEffectRefKey(a.root),goEffectRefKey(b.root))),initializerOutcomes:[...initializerAudit].sort((a,b)=>compare(refinementKey(a),refinementKey(b)))},selection};
    const added={};for(const pkg of extension.sourcePackages)for(const file of pkg.files){if(projection.sourceDigests[file.path]!==undefined&&projection.sourceDigests[file.path]!==file.digest)throw Error('Initializer refinement changes source bytes');added[file.path]=file.digest;}
    const newPaths=Object.keys(added).filter(name=>!Object.hasOwn(projection.sourceDigests,name)),sourceDelta=newPaths.reduce((sum,name)=>sum+sourceFieldBytes.get(name),0)+(sourceCount?newPaths.length:Math.max(0,newPaths.length-1)),nextBaseline=baselineBytes+sourceDelta;
    const result={...projection,sourceDigests:Object.keys(added).length?Object.fromEntries(Object.entries({...projection.sourceDigests,...added}).sort(([a],[b])=>compare(a,b))):projection.sourceDigests,initializationInventory:{...wrapper,allocation:{...wrapper.allocation,baselineBytes:nextBaseline},inventory:{...wrapper.inventory,calleeEffects:extension}}};
    const fields=['sourcePackages','dependencyPackages','packageArchives','functions','rootRefs','refinements'],selectionFields=['requestedRefinements','admittedRefinements','omittedRefinements','omittedRefinementReasons'];
    const skeleton={...extension,...(capability.version===3?{demandOutcomes:[]}:{}),...Object.fromEntries(fields.map(key=>[key,[]])),accounting:{...extension.accounting,rootOutcomes:[],initializerOutcomes:[]},selection:{...selection,...Object.fromEntries(selectionFields.map(key=>[key,[]])),...(selection.priorSelection?{priorSelection:{...selection.priorSelection,retained:[],unmet:[]}}:{})}};
    const extensionBytes=bytes(skeleton)+(capability.version===3?collectionBytes(extension.demandOutcomes):0)+fields.reduce((n,key)=>n+collectionBytes(extension[key]),0)+selectionFields.reduce((n,key)=>n+collectionBytes(selection[key]),0)+collectionBytes(extension.accounting.rootOutcomes)+collectionBytes(extension.accounting.initializerOutcomes)+(selection.priorSelection?collectionBytes(selection.priorSelection.retained)+collectionBytes(selection.priorSelection.unmet):0);
    measured.set(result,{extensionBytes,totalBytes:originalBytes+Buffer.byteLength(',"calleeEffects":')+extensionBytes+sourceDelta+String(nextBaseline).length-String(baselineBytes).length});return result;
  };
  const fits=result=>{const size=measured.get(result);return size.extensionBytes<=limits.maxBytes&&size.totalBytes<=8388608;};
  const accepted=new Map(),selected=new Map();if(!fits(make(accepted,selected)))return projection;
  const schedule=[...prior.flatMap(unit=>{const item=byId.get(refinementKey(unit));return item?.bodyDigest===unit.bodyDigest?[item]:[];}),...requested];
  const tried=new Set();for(const item of schedule){const key=refinementKey(item);if(tried.has(key))continue;tried.add(key);const closure=closures.get(key);if(!closure)continue;const candidate=new Map(accepted),records=new Map(selected);candidate.set(key,item);for(const [id,fn]of closure)records.set(id,fn);if(!fits(make(candidate,records)))continue;accepted.set(key,item);for(const [id,fn]of closure)selected.set(id,fn);}
  // Proof units and complete closures precede all optional audit detail.
  for(const unit of prior){const key=refinementKey(unit);priorAudit.add(key);if(!fits(make(accepted,selected)))priorAudit.delete(key);}
  if(capability.version===3)for(const row of capability.demandOutcomes){const base=packages.get(row.package)?.initializers.find(init=>init.id===row.initializer);if(row.outcome==='verified'&&accepted.get(refinementKey(row))?.bodyDigest!==row.bodyDigest||row.outcome==='baseline-verified'&&(!base||base.bodyDigest!==row.bodyDigest||base.evaluation.status!=='verified'))continue;demandAudit.push(row);if(!fits(make(accepted,selected)))demandAudit.pop();}
  for(const row of capability.accounting.initializerOutcomes){initializerAudit.push(row);if(!fits(make(accepted,selected)))initializerAudit.pop();}
  for(const row of capability.accounting.rootOutcomes){rootAudit.push(row);if(!fits(make(accepted,selected)))rootAudit.pop();}
  const result=make(accepted,selected),size=measured.get(result);if(bytes(result)!==size.totalBytes||bytes(result.initializationInventory.inventory.calleeEffects)!==size.extensionBytes)throw Error('Initializer work overlay byte accounting differs from serialization');return result;
}
