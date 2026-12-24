import {assertGoCoordinateParity} from '@thewrkr/worlds-worker/go/go-source-coordinates';
import {createHash} from 'node:crypto';

const compare=(a,b)=>Buffer.compare(Buffer.from(a),Buffer.from(b));
const sorted=items=>[...new Set(items)].sort(compare);
const digest=raw=>'sha256:'+createHash('sha256').update(raw).digest('hex');
const bytes=value=>Buffer.byteLength(JSON.stringify(value));
const maxBytes=1024*1024;
export const dependencyEffectRef=id=>({domain:'dependency',authority:'dependency-effects',function:id});
export const goEffectRefKey=ref=>JSON.stringify([ref.domain,ref.authority,ref.function]);
const validRef=ref=>ref&&typeof ref.function==='string'&&ref.function.includes('#')&&
  (ref.domain==='repository'&&ref.authority==='repository-effects'||ref.domain==='dependency'&&['repository-effects','dependency-effects'].includes(ref.authority));
const recordRef=record=>({domain:record.domain,authority:'repository-effects',function:record.id});
const compareRefs=(a,b)=>compare(a.function,b.function)||compare(goEffectRefKey(a),goEffectRefKey(b));
const children=(record,ref)=>{
  const normalize=value=>ref.authority==='dependency-effects'?dependencyEffectRef(typeof value==='string'?value:value.function):value;
  return [...record.calls.map(normalize),...(record.inputWrites?.writes??[]).flatMap(write=>write.via?[normalize(write.via)]:[]),
    ...(record.resultAliases?.aliases??[]).flatMap(alias=>alias.via?[normalize(alias.via)]:[])];
};

/** Explicit source authority never overwrites an external record with the
 * same textual function ID. Baseline child references remain baseline-only. */
export function createGoEffectRegistry(dependencyEffects,repositoryEffects){
  const legacy=new Map((dependencyEffects?.functions??[]).map(record=>[record.id,record]));
  if(!repositoryEffects)return {qualified:false,target:id=>legacy.has(id)?{ref:dependencyEffectRef(id),record:legacy.get(id)}:undefined,
    resolve:ref=>ref.domain==='dependency'&&ref.authority==='dependency-effects'?legacy.get(ref.function):undefined};
  assertGoCoordinateParity(dependencyEffects,repositoryEffects);
  const records=new Map(),roots=new Map();
  for(const record of [...repositoryEffects.functions,...repositoryEffects.dependencyExtensions]){
    const ref=recordRef(record),key=goEffectRefKey(ref);if(records.has(key))throw new Error('Duplicate repository effect authority');records.set(key,record);
  }
  for(const ref of repositoryEffects.rootRefs){if(!validRef(ref)||roots.has(ref.function))throw new Error('Ambiguous repository effect root');roots.set(ref.function,ref);}
  const resolve=ref=>ref.authority==='dependency-effects'&&ref.domain==='dependency'?legacy.get(ref.function):records.get(goEffectRefKey(ref));
  return {qualified:true,resolve,target:id=>{
    const ref=roots.get(id)??(legacy.has(id)?dependencyEffectRef(id):undefined),record=ref&&resolve(ref);
    return record?{ref,record}:undefined;
  }};
}

// Internal view only. It is never serialized as a new evidence authority.
export const combineGoEffects=(dependencyEffects,repositoryEffects)=>repositoryEffects?
  {kind:'GoCombinedEffectView',dependencyEffects,repositoryEffects}:dependencyEffects;
export const registryForGoEffects=effects=>effects?.kind==='GoCombinedEffectView'?
  createGoEffectRegistry(effects.dependencyEffects,effects.repositoryEffects):createGoEffectRegistry(effects);

export function readGoRepositoryEffects(raw,{facts,compilerFactsDigest,dependencyRaw,policyDigest,adapterDigest}){
  if(typeof raw!=='string'||Buffer.byteLength(raw)>8*1024*1024)throw new Error('Repository effects exceed native artifact bound');
  const native=JSON.parse(raw),dependency=JSON.parse(dependencyRaw);
  assertGoCoordinateParity(facts,native,dependency.effects);
  if(native.kind!=='GoRepositoryEffects'||native.version!==1||native.policy!=='go-repository-effects-v1'||native.scope!=='selected-repository-root-effects'||native.complete!==false||
    native.compiler!==facts.compiler||native.target!==facts.target||native.compilerFactsDigest!==compilerFactsDigest||native.dependencyInventoryDigest!==digest(dependencyRaw)||native.buildDigest!==dependency.buildDigest||native.policyDigest!==policyDigest||native.adapterDigest!==adapterDigest)
    throw new Error('Repository effects differ from the selected source/build/adapter');
  for(const field of ['functions','dependencyExtensions','rootRefs','repositoryPackages','omittedRoots','unknowns'])if(!Array.isArray(native[field]))throw new Error('Invalid repository effect collections');
  if(dependency.buildIdentityScope!=='complete-original-source-build-v2'&&
    (native.functions.length||native.dependencyExtensions.length||native.rootRefs.length||native.repositoryPackages.length||!native.unknowns.includes('repository-build-identity-unavailable')))
    throw new Error('Incomplete compiler build cannot authorize repository effects');
  const limits={maxFunctions:2048,maxPackages:128,maxAstNodes:20000,maxBytes:8388608,maxPairs:256,maxPathSteps:8,maxWitnessEdges:16,maxCompositionWork:8192,maxRootAudit:4096,maxRootAuditBytes:1048576};
  if(!native.limits||Object.keys(native.limits).length!==Object.keys(limits).length||Object.entries(limits).some(([key,value])=>native.limits[key]!==value))throw new Error('Unsupported repository effect limits');
  if(native.functions.length+native.dependencyExtensions.length>2048||native.repositoryPackages.length>128||native.rootRefs.length>4096||native.omittedRoots.length>4096||!Number.isSafeInteger(native.omittedRootCount)||native.omittedRootCount<native.omittedRoots.length||typeof native.omittedRootsTruncated!=='boolean')throw new Error('Repository effect inventory exceeds its structural bounds');
  const external=new Map(dependency.packages.map(pkg=>[pkg.importPath,pkg])),repository=new Set(dependency.repositoryPackages),packages=new Map(),symbols=new Map(facts.symbols.map(symbol=>[symbol.id,symbol]));
  for(const pkg of native.repositoryPackages){
    if(packages.has(pkg.importPath)||!repository.has(pkg.importPath)||external.has(pkg.importPath)||pkg.scope!=='compiler-selected-go-source-v1'||!Array.isArray(pkg.files)||typeof pkg.directory!=='string'||
      pkg.directory!=='.'&&(pkg.directory.startsWith('/')||/[\\\0\r\n]/u.test(pkg.directory)||pkg.directory.split('/').some(part=>!part||part==='.'||part==='..')))throw new Error('Ambiguous repository source package authority');
    const paths=new Set();let previous;
    for(const file of pkg.files){
      if(file.kind!=='go'||typeof file.path!=='string'||file.path.startsWith('/')||/[\\\0\r\n]/u.test(file.path)||file.path.split('/').some(part=>!part||part==='.'||part==='..')||
        (file.path.includes('/')?file.path.slice(0,file.path.lastIndexOf('/')):'.')!==pkg.directory||paths.has(file.path)||previous!==undefined&&compare(previous,file.path)>=0||facts.sourceDigests[file.path]!==file.digest)throw new Error('Repository effect source is not compiler selected');
      previous=file.path;paths.add(file.path);
    }
    if(pkg.sourceDigest!==digest(pkg.files.map(file=>`go\0${file.path}\0${file.digest}\n`).join('')))throw new Error('Repository package source digest mismatch');
    packages.set(pkg.importPath,pkg);
  }
  const baseline=new Map((dependency.effects?.functions??[]).map(record=>[record.id,record])),records=new Map();
  for(const [domain,collection] of [['repository',native.functions],['dependency',native.dependencyExtensions]])for(const record of collection){
    const ref=recordRef(record),key=goEffectRefKey(ref);
    if(record.domain!==domain||!validRef(ref)||records.has(key)||record.id.split('#',1)[0]!==record.package||!Array.isArray(record.calls))throw new Error('Invalid repository effect record identity');
    const pkg=(domain==='repository'?packages:external).get(record.package);
    if(!pkg||record.packageSourceDigest!==pkg.sourceDigest)throw new Error('Repository effect record lacks selected package bytes');
    if(record.path!==null&&record.path!==undefined&&!pkg.files.some(file=>file.path===record.path&&file.digest===record.fileDigest))throw new Error('Repository effect declaration lacks selected file bytes');
    if(domain==='repository'){
      const symbol=symbols.get(record.id);
      if(record.symbol===null){if(record.status==='verified'||record.inputWrites?.writes?.length||record.resultAliases?.aliases?.length)throw new Error('Unavailable repository declaration claims effects');}
      else if(!symbol||Object.keys(record.symbol??{}).length!==5||['id','path','name','startLine','endLine'].some(key=>record.symbol[key]!==symbol[key])||record.path!==symbol.path||(native.sourceCoordinates?(record.startLine>symbol.startLine||record.endLine<symbol.endLine):['startLine','endLine'].some(key=>record[key]!==symbol[key])))throw new Error('Repository function differs from its compiler symbol');
    }else{
      const prior=baseline.get(record.id);
      if(prior?record.baseline?.function!==record.id:record.baseline!==null)throw new Error('External extension has an incorrect baseline');
      if(prior?.status==='verified')throw new Error('External extension cannot replace verified baseline authority');
      if(prior)for(const field of ['package','packageSourceDigest','path','fileDigest','bodyDigest','startLine','endLine','startOffset','endOffset'])if(prior[field]!==null&&prior[field]!==undefined&&record[field]!==prior[field])throw new Error('External extension changes baseline source identity');
      if(prior?.bodyDigest&&(prior.receiver!==record.receiver||prior.parameterCount!==record.parameterCount)||prior?.resultCount!==null&&prior?.resultCount!==undefined&&record.path&&prior.resultCount!==record.resultCount)throw new Error('External extension changes baseline signature');
    }
    if(record.status==='verified'||record.inputWrites?.writes?.length||record.resultAliases?.aliases?.length){
      if(!/^sha256:[a-f0-9]{64}$/.test(record.bodyDigest??'')||!/^sha256:[a-f0-9]{64}$/.test(record.fileDigest??'')||typeof record.receiver!=='boolean'||!Number.isSafeInteger(record.parameterCount)||record.parameterCount<0||!Number.isSafeInteger(record.resultCount)||record.resultCount<0||
        !Number.isSafeInteger(record.startOffset)||record.startOffset<0||!Number.isSafeInteger(record.endOffset)||record.endOffset<=record.startOffset||
        !Number.isSafeInteger(record.startLine)||record.startLine<1||!Number.isSafeInteger(record.endLine)||record.endLine<record.startLine)throw new Error('Positive repository effects lack declaration extent');
    }
    if(children(record,ref).some(child=>!validRef(child)))throw new Error('Repository effect child lacks explicit authority');
    records.set(key,record);
  }
  const roots=new Set();for(const ref of native.rootRefs){if(!validRef(ref)||roots.has(ref.function))throw new Error('Duplicate repository effect root choice');roots.add(ref.function);}
  return {...native,inventoryDigest:digest(raw)};
}

/** External package receipts and baseline admission must be fixed before
 * pruning. References from the new authority never fabricate package origin. */
export function repositoryDependencyAuditCalls(native){
  const ids=[];
  for(const ref of native.rootRefs)if(ref.domain==='dependency')ids.push(ref.function);
  for(const record of [...native.functions,...native.dependencyExtensions]){
    if(record.domain==='dependency')ids.push(record.id);
    for(const ref of children(record,recordRef(record)))if(ref.domain==='dependency')ids.push(ref.function);
  }
  return sorted(ids).map(target=>({kind:'direct',target}));
}

/** Admit complete root closures before selection; later projections may only
 * remove roots. Partial evidence cannot make a missing writer disappear. */
export function projectGoRepositoryEffects(native,dependencyEffects,targets,admittedReferences,admittedRootReferences,priorityRoots){
  const registry=createGoEffectRegistry(dependencyEffects,native),requested=new Set(targets.filter(target=>typeof target==='string'));
  const choices=new Map(native.rootRefs.filter(ref=>requested.has(ref.function)||priorityRoots?.has(goEffectRefKey(ref))).map(ref=>[ref.function,ref]));
  for(const record of [...native.functions,...native.dependencyExtensions]){const ref=recordRef(record);if(priorityRoots?.has(goEffectRefKey(ref)))choices.set(ref.function,ref);}
  const selected=new Map(),roots=new Map();
  const sizes=new WeakMap();
  const recordBytes=value=>{let size=sizes.get(value);if(size===undefined){size=bytes(value);sizes.set(value,size);}return size;};
  const projectedBytes=value=>{
    const collections=['functions','dependencyExtensions','repositoryPackages','rootRefs'];
    // JSON array size is additive. Serialize each immutable record once,
    // rather than allocating up to 1 MiB for every proposed root closure.
    return bytes({...value,...Object.fromEntries(collections.map(key=>[key,[]]))})+
      collections.reduce((total,key)=>total+value[key].reduce((sum,item)=>sum+recordBytes(item),0)+Math.max(0,value[key].length-1),0);
  };
  const make=(records=selected,rootMap=roots)=>{
    const values=[...records].sort(([a],[b])=>compare(a,b)).map(([,value])=>value);
    const source=values.filter(record=>record.domain==='repository'),extensions=values.filter(record=>record.domain==='dependency');
    const names=new Set(source.map(record=>record.package));
    // Native demand receipts describe scheduling, retained separately in the signed acquisition sibling.
    const {evaluationProvenance:_evaluationProvenance,carrierFlow:_carrierFlow,carrierDemand:_carrierDemand,evaluationSummaryDemand:_evaluationSummaryDemand,...nativeProofs}=native;
    const result={...nativeProofs,kind:'GoRepositoryEffectsProjection',functions:source,dependencyExtensions:extensions,
      repositoryPackages:native.repositoryPackages.filter(pkg=>names.has(pkg.importPath)),rootRefs:[...rootMap.values()].sort(compareRefs),
      nativeOmissionAuditTruncated:false,projectionOmittedRoots:[...choices.values()].filter(ref=>!rootMap.has(ref.function)).sort(compareRefs),projectionOmittedRootCount:choices.size-rootMap.size,projectionOmittedRootsTruncated:false};
    // Audit truncation is explicit and never modifies proof arrays or native
    // omission totals. Reserve space for useful independent certificates.
    let auditBytes=bytes(result.omittedRoots)+bytes(result.projectionOmittedRoots);
    while(auditBytes>128*1024&&(result.omittedRoots.length||result.projectionOmittedRoots.length)){
      if(result.omittedRoots.length>=result.projectionOmittedRoots.length){result.omittedRoots=result.omittedRoots.slice(0,Math.floor(result.omittedRoots.length/2));result.nativeOmissionAuditTruncated=true;}
      else{result.projectionOmittedRoots=result.projectionOmittedRoots.slice(0,Math.floor(result.projectionOmittedRoots.length/2));result.projectionOmittedRootsTruncated=true;}
      auditBytes=bytes(result.omittedRoots)+bytes(result.projectionOmittedRoots);
    }
    return result;
  };
  const ordered=[...choices.values()].sort((a,b)=>Number(priorityRoots?.has(goEffectRefKey(b))??false)-Number(priorityRoots?.has(goEffectRefKey(a))??false)||Number(registry.resolve(b)?.status==='verified')-Number(registry.resolve(a)?.status==='verified')||compare(goEffectRefKey(a),goEffectRefKey(b)));
  for(const root of ordered){
    if(admittedRootReferences&&!admittedRootReferences.has(goEffectRefKey(root)))continue;
    const candidate=new Map(selected),pending=[root],seen=new Set();let complete=true;
    while(pending.length){
      const ref=pending.pop(),key=goEffectRefKey(ref);if(seen.has(key))continue;seen.add(key);
      const record=registry.resolve(ref);
      if(!record||admittedReferences&&!admittedReferences.has(key)){complete=false;break;}
      if(ref.authority==='repository-effects')candidate.set(key,record);
      pending.push(...children(record,ref));
    }
    if(!complete)continue;
    const candidateRoots=new Map(roots);candidateRoots.set(root.function,root);
    if(projectedBytes(make(candidate,candidateRoots))>maxBytes)continue;
    for(const [key,record] of candidate)selected.set(key,record);roots.set(root.function,root);
  }
  const result=make();if(bytes(result)>maxBytes)throw new Error('Repository effect metadata exceeds request bound');return result;
}

export function admittedGoEffectReferences(dependencyEffects,repositoryEffects){
  return new Set([...(dependencyEffects?.functions??[]).map(record=>goEffectRefKey(dependencyEffectRef(record.id))),
    ...[...repositoryEffects.functions,...repositoryEffects.dependencyExtensions].map(record=>goEffectRefKey(recordRef(record)))]);
}
