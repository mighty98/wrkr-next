import {assertGoCoordinateParity} from '@thewrkr/worlds-worker/go/go-source-coordinates';
import {readGoInitializationCallees} from '@thewrkr/worlds-worker/go/go-initialization-callees';
import {validateGoStartupFlow,createGoStartupOrderInventory} from '@thewrkr/worlds-contracts/go-startup-flow';
import {assuranceDigest} from '@thewrkr/worlds-contracts/assurance-json';
import {createHash} from 'node:crypto';
import {createGoEffectRegistry,goEffectRefKey} from '@thewrkr/worlds-worker/go/go-repository-effects';

const digest=bytes=>'sha256:'+createHash('sha256').update(bytes).digest('hex');
const compare=(a,b)=>Buffer.compare(Buffer.from(a),Buffer.from(b));
const sorted=values=>[...new Set(values)].sort(compare);
const bytes=value=>Buffer.byteLength(JSON.stringify(value));
const sha=value=>typeof value==='string'&&/^sha256:[a-f0-9]{64}$/.test(value);
const relative=value=>typeof value==='string'&&value.length>0&&value.length<=4096&&!value.startsWith('/')&&!/[\\\0\r\n]/u.test(value)&&value.split('/').every(part=>part&&part!=='.'&&part!=='..');
const limits={maxPackages:512,maxInitializers:16384,maxVariables:16384,maxASTNodesPerInitializer:20000,maxArtifactBytes:8388608,maxPackageBytes:1048576,maxSourceFiles:8192};
const maxProjectionBytes=1024*1024;
const maxCompilerProjectionBytes=8*1024*1024;
const initializationPropertyBytes=Buffer.byteLength(',"initializationInventory":');

/** Spend only residual envelope space on complete startup packages. Existing
 * baseline/refinement choices are immutable; omitted packages stay unknown. */
export function projectGoStartupFlow(native,projection,acquiredRepositoryContext){
  const capability=native?.startupFlow,wrapper=projection.initializationInventory;
  if(!capability||!wrapper)return projection;
  const repositoryContext={sourceDigests:projection.sourceDigests,repositoryPackages:projection.repositoryEffects?.repositoryPackages??[],compilerPackages:projection.directState?.packages??[],dependencyPackages:projection.dependencyInventory?.packages??[]};
  validateGoStartupFlow(capability,native.packages,acquiredRepositoryContext??repositoryContext);
  const orderInventory=capability.version===3&&acquiredRepositoryContext?.dependencyPackages
    ?createGoStartupOrderInventory(acquiredRepositoryContext.dependencyPackages,{dependencyInventoryDigest:projection.dependencyInventory.inventoryDigest,buildDigest:projection.dependencyInventory.buildDigest}):undefined;
  const selectedContext=orderInventory?{...repositoryContext,orderInventory,dependencyInventoryDigest:projection.dependencyInventory.inventoryDigest,buildDigest:projection.dependencyInventory.buildDigest}:repositoryContext;
  const admitted=new Set(wrapper.inventory.packages.map(pkg=>pkg.package));
  for(const manifest of capability.repositoryManifests??[])if(repositoryContext.compilerPackages.some(pkg=>pkg.package===manifest.package)&&manifest.receipt.files.every(file=>repositoryContext.sourceDigests[file.path]===file.digest))admitted.add(manifest.package);
  let selected=[];
  const make=packages=>{
    const names=new Set(packages.map(pkg=>pkg.package));
    const startupFlow={...capability,packages,...(capability.version>=2?{repositoryManifests:capability.repositoryManifests.filter(manifest=>names.has(manifest.package))}:{}),omittedPackages:capability.requestedPackages.filter(name=>!names.has(name))};
    const startupFlowBinding={kind:'GoStartupFlowDelivery',version:orderInventory?2:1,...(orderInventory?{orderInventory}:{}),nativeInventoryDigest:native.inventoryDigest,
      nativeCapabilityDigest:assuranceDigest(capability),selectedCapabilityDigest:assuranceDigest(startupFlow),policyDigest:capability.policyDigest};
    return {...projection,initializationInventory:{...wrapper,startupFlow,startupFlowBinding}};
  };
  const byPackage=new Map(capability.packages.map(pkg=>[pkg.package,pkg]));
  for(const pkg of capability.packages){
    // A startup result and its exact predecessor/provider states are one unit
    // of delivery. Never publish a consumer after cropping its prerequisites.
    const closure=new Set(selected.map(item=>item.package)),pending=[pkg.package];
    let available=true;
    while(pending.length){
      const name=pending.pop();if(closure.has(name))continue;
      const item=byPackage.get(name);
      if(!item||!admitted.has(name)){available=false;break;}
      closure.add(name);
      if(capability.version>=3)for(const prerequisite of item.flow.prerequisites)pending.push(prerequisite.package);
    }
    if(!available)continue;
    const candidate=capability.packages.filter(item=>closure.has(item.package));
    if(bytes(make(candidate))<=maxCompilerProjectionBytes)selected=candidate;
  }
  if(!selected.length)return projection;
  const result=make(selected);
  validateGoStartupFlow(result.initializationInventory.startupFlow,wrapper.inventory.packages,selectedContext);
  return result;
}
const exact=(value,keys)=>value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).length===keys.length&&keys.every(key=>Object.hasOwn(value,key));
const uniqueSorted=(values,predicate=value=>typeof value==='string'&&value.length>0)=>Array.isArray(values)&&values.every((value,index)=>predicate(value)&&(index===0||compare(values[index-1],value)<0));
const validRef=ref=>exact(ref,['domain','authority','function'])&&typeof ref.function==='string'&&ref.function.includes('#')&&(ref.domain==='repository'&&ref.authority==='repository-effects'||ref.domain==='dependency'&&['dependency-effects','repository-effects'].includes(ref.authority));
const refsAvailable=(pkg,registry)=>pkg.initializers.every(initializer=>initializer.evaluation.calls.every(ref=>{const record=registry.resolve(ref);return record?.status==='verified'&&record.nonlocalState==='none'&&record.path&&sha(record.bodyDigest);}));

/** This authority describes package-local startup evaluation. Imports remain
 * prerequisites even for a verified local record; it is never a purity or
 * complete-runtime certificate. The old call-effect inventory stays intact. */
export function readGoDependencyInitialization(raw,{facts,compilerFactsDigest,dependencyRaw,repositoryNative,policyDigest,adapterDigest,version=1,initializationDemand,startupPolicyDigest}){
  if(![1,2,3,4].includes(version))throw Error('Unsupported initialization authority version');
  const selectedLimits=version>=2?{...limits,maxReadsPerInitializer:4096}:limits;
  if(!facts.directState||!Array.isArray(facts.directState.packages))throw Error('Initialization authority requires typed package import prerequisites');
  if(typeof raw!=='string'||Buffer.byteLength(raw)>limits.maxArtifactBytes)throw Error('Initialization artifact exceeds its byte limit');
  const native=JSON.parse(raw),dependency=JSON.parse(dependencyRaw);
  const physical=assertGoCoordinateParity(facts,native,dependency.effects,repositoryNative);
  const {calleeEffects,startupFlow,...baselineNative}=native;
  if(version!==4&&(calleeEffects!==undefined||startupFlow!==undefined))throw Error('Legacy initialization cannot carry startup refinements');
  if(!exact(version===4?baselineNative:native,['kind','version','scope','complete','compiler','target','compilerFactsDigest','dependencyInventoryDigest','repositoryEffectsDigest','buildDigest','policyDigest','adapterDigest','limits','packages','omittedPackages','omittedPackageCount','omittedPackagesTruncated','unknowns',...(physical?['sourceCoordinates']:[])])||
    native.kind!=='GoDependencyInitialization'||native.version!==version||native.scope!==`source-bound-package-initialization-v${version}`||native.complete!==false||native.compiler!==facts.compiler||native.target!==facts.target||native.compilerFactsDigest!==compilerFactsDigest||native.dependencyInventoryDigest!==digest(dependencyRaw)||native.repositoryEffectsDigest!==repositoryNative?.inventoryDigest||native.buildDigest!==dependency.buildDigest||native.policyDigest!==policyDigest||native.adapterDigest!==adapterDigest)
    throw Error('Initialization authority differs from the selected compiler/source build');
  if(!exact(native.limits,Object.keys(selectedLimits))||Object.entries(selectedLimits).some(([key,value])=>native.limits[key]!==value)||!Array.isArray(native.packages)||native.packages.length>limits.maxPackages||!uniqueSorted(native.omittedPackages,relative)||!Number.isSafeInteger(native.omittedPackageCount)||native.omittedPackageCount<native.omittedPackages.length||typeof native.omittedPackagesTruncated!=='boolean'||native.omittedPackagesTruncated!==(native.omittedPackageCount>native.omittedPackages.length)||!uniqueSorted(native.unknowns))throw Error('Invalid initialization limits or omission accounting');
  const external=new Map(dependency.packages.map(pkg=>[pkg.importPath,pkg])),registry=createGoEffectRegistry(dependency.effects,repositoryNative);
  const providerManifests=new Map(native.packages.map(pkg=>[pkg.package,pkg]));
  const providerDeclarations=new Map(),providerOrigins=new Map();
  if(version>=3)for(const pkg of native.packages){
    if(!Array.isArray(pkg.variables)||!Array.isArray(pkg.initializers))throw Error('Invalid imported initialization provider inventory');
    providerDeclarations.set(pkg.package,new Map(pkg.variables.map(variable=>[variable.id,variable])));
    const origins=new Map();
    for(const initializer of pkg.initializers){
      if(!Array.isArray(initializer.targets))throw Error('Invalid imported initialization provider targets');
      for(const target of initializer.targets){if(origins.has(target))throw Error('Imported initialization provider has duplicate target origins');origins.set(target,initializer.id);}
    }
    providerOrigins.set(pkg.package,origins);
  }
  let initializers=0,variables=0,files=0,previous;
  for(const pkg of native.packages){
    if(!exact(pkg,['package','receipt','imports','fileOrder','inventoryStatus','localStatus','variables','initializers','unknowns'])||!relative(pkg.package)||previous!==undefined&&compare(previous,pkg.package)>=0||JSON.stringify(pkg.receipt)!==JSON.stringify(external.get(pkg.package))||!uniqueSorted(pkg.imports,relative)||JSON.stringify(pkg.imports)!==JSON.stringify(pkg.receipt.imports)||!Array.isArray(pkg.fileOrder)||new Set(pkg.fileOrder).size!==pkg.fileOrder.length||pkg.fileOrder.some(file=>!relative(file)||!pkg.receipt.files.some(entry=>entry.kind==='go'&&entry.path===file))||!['complete','unavailable'].includes(pkg.inventoryStatus)||!['verified','unknown'].includes(pkg.localStatus)||!Array.isArray(pkg.variables)||!Array.isArray(pkg.initializers)||!uniqueSorted(pkg.unknowns)||bytes(pkg)>limits.maxPackageBytes)throw Error('Invalid selected initialization package');
    previous=pkg.package;initializers+=pkg.initializers.length;variables+=pkg.variables.length;files+=pkg.receipt.files.length;
    const selectedFiles=new Map(pkg.receipt.files.filter(file=>file.kind==='go').map(file=>[file.path,file.digest]));
    if(pkg.inventoryStatus==='complete'&&(pkg.fileOrder.length!==selectedFiles.size||[...selectedFiles.keys()].some(file=>!pkg.fileOrder.includes(file))))throw Error('Complete initialization manifest omits selected Go source');
    const extent=owner=>relative(owner.path)&&selectedFiles.get(owner.path)===owner.fileDigest&&Number.isSafeInteger(owner.startOffset)&&owner.startOffset>=0&&Number.isSafeInteger(owner.endOffset)&&owner.endOffset>owner.startOffset&&Number.isSafeInteger(owner.startLine)&&owner.startLine>0&&Number.isSafeInteger(owner.endLine)&&owner.endLine>=owner.startLine;
    const ids=new Set();
    if(!uniqueSorted(pkg.variables.map(variable=>variable.id)))throw Error('Initialization variables are not ordered and unique');
    for(const variable of pkg.variables){
      if(!exact(variable,['id','name','type','path','fileDigest','startOffset','endOffset','startLine','endLine'])||typeof variable.name!=='string'||!variable.name||variable.name==='_'||variable.id!==pkg.package+'#var:'+variable.name||ids.has(variable.id)||typeof variable.type!=='string'||!variable.type||!extent(variable))throw Error('Invalid initializer variable source binding');
      ids.add(variable.id);
    }
    if(pkg.inventoryStatus==='unavailable'&&!pkg.unknowns.length)throw Error('Unavailable initialization inventory lacks a reason');
    const owners=new Set(),assigned=new Set(),producers=new Map();let functionsStarted=false;
    for(let index=0;index<pkg.initializers.length;index++){
      const owner=pkg.initializers[index],evaluation=owner.evaluation;
      if(!exact(owner,['id','kind','order','path','fileDigest','bodyDigest','startOffset','endOffset','startLine','endLine','targets','evaluation'])||!['variable','function'].includes(owner.kind)||owner.order!==index||owner.id!==pkg.package+'#'+owner.path+':'+owner.kind+'-init@'+owner.startOffset||owners.has(owner.id)||!extent(owner)||!sha(owner.bodyDigest)||!Array.isArray(owner.targets)||new Set(owner.targets).size!==owner.targets.length||owner.targets.some(id=>!ids.has(id))||owner.kind==='function'&&owner.targets.length||owner.kind==='variable'&&functionsStarted||!exact(evaluation,version>=3?['status','nonlocalState','calls','reasons','reads','importedReads']:version===2?['status','nonlocalState','calls','reasons','reads']:['status','nonlocalState','calls','reasons'])||!['verified','unknown'].includes(evaluation.status)||evaluation.nonlocalState!==(evaluation.status==='verified'?(version>=3&&Array.isArray(evaluation.importedReads)&&evaluation.importedReads.length?'readonly':'none'):'unknown')||!uniqueSorted(evaluation.reasons)||!Array.isArray(evaluation.calls)||evaluation.calls.some(ref=>!validRef(ref))||new Set(evaluation.calls.map(goEffectRefKey)).size!==evaluation.calls.length||evaluation.status==='verified'&&evaluation.reasons.length||evaluation.status==='unknown'&&!evaluation.reasons.length)throw Error('Invalid ordered initialization evaluation');
      functionsStarted ||= owner.kind==='function';owners.add(owner.id);
      for(const target of owner.targets){if(assigned.has(target))throw Error('Variable has multiple initialization evaluations');assigned.add(target);producers.set(target,owner);}
    }
    if(version>=2){
      const variableRecords=new Map(pkg.variables.map(variable=>[variable.id,variable]));
      for(const owner of pkg.initializers){
        const reads=owner.evaluation.reads;
        if(!Array.isArray(reads)||reads.length>selectedLimits.maxReadsPerInitializer)throw Error('Invalid initialization read budget');
        let prior;
        for(const read of reads){
          if(!exact(read,['variable','initializer','storage','source'])||!['value-only','reference-bearing','unknown'].includes(read.storage)||!exact(read.source,['path','fileDigest','startOffset','endOffset','startLine','endLine']))throw Error('Invalid initialization read witness');
          const variable=variableRecords.get(read.variable),source=read.source,producer=producers.get(read.variable);
          if(!variable||!extent(source)||source.path!==owner.path||source.fileDigest!==owner.fileDigest||source.startOffset<owner.startOffset||source.endOffset>owner.endOffset||source.startLine<owner.startLine||source.endLine>owner.endLine||source.startLine!==source.endLine||source.endOffset-source.startOffset!==Buffer.byteLength(variable.name)||prior&&source.startOffset<prior.endOffset)throw Error('Initialization read lacks an ordered same-package source occurrence');
          // Inspect every target before validating a null producer. A later
          // RHS must never be mistaken for a declaration with no RHS at all.
          if(producer?read.initializer!==producer.id||producer.order>=owner.order:read.initializer!==null)throw Error('Initialization read has a missing, future, or false zero-initialization dependency');
          prior=source;
        }
      }
    }
    if(version>=3){
      for(const owner of pkg.initializers){
        const imported=owner.evaluation.importedReads;
        if(!Array.isArray(imported)||imported.length+owner.evaluation.reads.length>selectedLimits.maxReadsPerInitializer)throw Error('Invalid combined initialization read budget');
        let prior;
        for(const read of imported){
          if(!exact(read,['package','sourceDigest','variable','initializer','storage','source'])||!relative(read.package)||read.package===pkg.package||!pkg.imports.includes(read.package)||!sha(read.sourceDigest)||!['value-only','reference-bearing','unknown'].includes(read.storage)||!exact(read.source,['path','fileDigest','startOffset','endOffset','startLine','endLine']))throw Error('Invalid imported initialization read witness');
          // Native authority may only claim a typed read after its provider's
          // complete declaration inventory was retained. Bounded projection
          // may later omit that provider, leaving an explicit import frontier.
          const provider=providerManifests.get(read.package);
          const variable=providerDeclarations.get(read.package)?.get(read.variable),origin=providerOrigins.get(read.package)?.get(read.variable);
          if(!provider||provider.inventoryStatus!=='complete'||provider.receipt?.sourceDigest!==read.sourceDigest||!variable||read.initializer!==(origin??null))throw Error('Imported initialization read lacks exact provider declaration authority');
          const source=read.source;
          if(!extent(source)||source.path!==owner.path||source.fileDigest!==owner.fileDigest||source.startOffset<owner.startOffset||source.endOffset>owner.endOffset||source.startLine<owner.startLine||source.endLine>owner.endLine||source.startLine!==source.endLine||source.endOffset-source.startOffset!==Buffer.byteLength(variable.name)||prior&&source.startOffset<prior.endOffset)throw Error('Imported initialization read lacks an ordered identifier occurrence');
          prior=source;
        }
        const occurrences=[...owner.evaluation.reads,...imported].map(read=>read.source).sort((a,b)=>a.startOffset-b.startOffset);
        if(occurrences.some((source,index)=>index>0&&source.startOffset<occurrences[index-1].endOffset))throw Error('Own and imported initialization read occurrences overlap');
      }
    }
    if(!refsAvailable(pkg,registry))throw Error('Initializer call lacks an existing verified effect certificate');
    if(pkg.localStatus==='verified'&&(pkg.inventoryStatus!=='complete'||pkg.unknowns.length||pkg.initializers.some(owner=>owner.evaluation.status!=='verified')||pkg.receipt.files.some(file=>file.kind!=='go')))throw Error('Initialization local verification exceeds its source premises');
    if(native.omittedPackages.includes(pkg.package))throw Error('Initialization package is both present and omitted');
  }
  if(initializers>limits.maxInitializers||variables>limits.maxVariables||files>limits.maxSourceFiles)throw Error('Initialization manifest exceeds its structural budget');
  if(dependency.buildIdentityScope!=='complete-original-source-build-v2'&&(native.packages.length||!native.unknowns.includes('initialization-build-identity-unavailable')))throw Error('Incomplete build cannot authorize initialization manifests');
  readGoInitializationCallees(native,{facts,dependency,repositoryNative,initializationDemand});
  if(startupFlow!==undefined){
    validateGoStartupFlow(startupFlow,native.packages,{sourceDigests:facts.sourceDigests,repositoryPackages:repositoryNative.repositoryPackages??[],compilerPackages:facts.directState.packages,dependencyPackages:dependency.packages});
    if(startupFlow.policyDigest!==startupPolicyDigest)throw Error('Startup flow differs from the selected acquisition policy');
  }
  return {...native,inventoryDigest:digest(raw)};
}

/** Admit whole package manifests while following their import prerequisites.
 * An absent, oversized, or unproved manifest becomes an explicit frontier
 * leaf. Its unseen descendants are neither enumerated nor declared absent. */
export function projectGoDependencyInitialization(native,{directState,dependencyEffects,repositoryEffects,maxBytes=maxProjectionBytes,baselineBytes}){
  assertGoCoordinateParity(native,dependencyEffects,repositoryEffects);
  // The invocation overlay is allocated only after this baseline and existing
  // argument-copy evidence. Its absence preserves native uncertainty.
  if(native.version===4){const {calleeEffects,startupFlow,...baseline}=native;native=baseline;}
  const shared=baselineBytes!==undefined;
  if(shared&&(!Number.isSafeInteger(baselineBytes)||baselineBytes<0||baselineBytes>maxCompilerProjectionBytes))throw Error('Invalid compiler baseline byte count');
  const ceiling=shared?Math.max(0,maxCompilerProjectionBytes-baselineBytes-initializationPropertyBytes):maxProjectionBytes;
  if(!Number.isSafeInteger(maxBytes)||maxBytes<0||maxBytes>ceiling)throw Error('Invalid initialization projection allowance');
  // Recompute the exact legacy selection before spending any shared capacity.
  // A larger greedy pass alone could admit a new parent whose children crowd
  // out old proofs. A caller cannot supply or replace this preservation seed.
  const legacy=shared?projectGoDependencyInitialization(native,{directState,dependencyEffects,repositoryEffects,maxBytes:Math.min(maxProjectionBytes,maxBytes)}):undefined;
  if(shared&&!legacy)return undefined;
  const local=new Set((directState?.packages??[]).map(pkg=>pkg.package));
  const requestedPackages=sorted((directState?.packages??[]).flatMap(pkg=>pkg.imports).filter(name=>!local.has(name)));
  const available=new Map(native.packages.map(pkg=>[pkg.package,pkg])),registry=createGoEffectRegistry(dependencyEffects,repositoryEffects);
  const admitted=new Map((legacy?.inventory.packages??[]).map(pkg=>[pkg.package,pkg]));
  const omitted=new Set(legacy?.selection.omittedPackages??requestedPackages),seen=new Set(admitted.keys()),queued=new Set([...admitted.keys(),...omitted]),pending=[...omitted];
  const {inventoryDigest,...header}=native;
  const make=()=>({kind:'GoDependencyInitializationProjection',version:shared?2:1,inventoryDigest,inventory:{...header,packages:sorted(admitted.keys()).map(name=>admitted.get(name))},selection:{requestedPackages,admittedPackages:sorted(admitted.keys()),omittedPackages:sorted(omitted),truncated:omitted.size>0},...(shared?{allocation:{kind:'remaining-compiler-envelope-v1',baselineBytes}}:{})});
  const sizes=new WeakMap();
  const projectedBytes=()=>{
    const value=make(),records=value.inventory.packages;
    return bytes({...value,inventory:{...value.inventory,packages:[]}})+Math.max(0,records.length-1)+records.reduce((sum,record)=>{
      let size=sizes.get(record);if(size===undefined){size=bytes(record);sizes.set(record,size);}return sum+size;
    },0);
  };
  // If even the honest omission frontier cannot fit, preserve the legacy
  // projection and its unmodeled-initialization obligations without evicting
  // binding evidence merely to add this optional source capability.
  if(projectedBytes()>maxBytes)return legacy;
  while(pending.length){
    // Use the same proof-first admission principle as function effects: large
    // unmodeled startup bodies must not crowd out independent local proofs.
    // Missing parents still terminate at an explicit prerequisite frontier.
    pending.sort((left,right)=>Number(available.get(right)?.localStatus==='verified')-Number(available.get(left)?.localStatus==='verified')||compare(left,right));
    const name=pending.shift();if(seen.has(name)||local.has(name))continue;seen.add(name);
    const pkg=available.get(name);
    if(!pkg||!refsAvailable(pkg,registry)){omitted.add(name);continue;}
    admitted.set(name,pkg);
    // Reserve omission names for every immediate prerequisite before checking
    // the bound, so replacing a record by frontier metadata never grows later.
    const newNames=pkg.imports.filter(value=>!local.has(value)&&!admitted.has(value)&&!omitted.has(value));
    for(const value of newNames)omitted.add(value);
    omitted.delete(name);
    if(projectedBytes()>maxBytes){
      admitted.delete(name);for(const value of newNames)omitted.delete(value);omitted.add(name);continue;
    }
    for(const imported of pkg.imports)if(!local.has(imported)&&!queued.has(imported)){queued.add(imported);pending.push(imported);}
  }
  // Shared children may have been admitted before a later parent was visited.
  for(const name of admitted.keys())omitted.delete(name);
  const result=make();if(bytes(result)>maxBytes)throw Error('Initialization prerequisite frontier exceeds its allowance');
  return result;
}
