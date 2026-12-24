import {validateGoSourceBytes,validateGoCompilerSourceFile,goCompilerSourceFileIdentityKey} from '../../../worlds-contracts/src/go-compiler-source-file.mjs';
import {prepareAdapterEvidence,preparedAdapterEvidenceReference} from '../../../worlds-contracts/src/adapter-evidence.mjs';
import {goCallInstantiationMembershipKey} from '../../../worlds-contracts/src/go-call-instantiation.mjs';
import {goBindingActualInputs} from "../../../worlds-contracts/src/go-variadic-pack.mjs";
import {validateGoNativeCompilerAuthority} from '@thewrkr/worlds-contracts/go-native-evaluation-observation';
import {validateCompilerClosurePage,compilerClosurePageMembershipDigest,compilerClosureHeadersDigest} from '@thewrkr/worlds-contracts/compiler-evidence-closure';
import {normalizeGoEvaluationDemand,validateGoEvaluationDemandReceipts,goEvaluationDemandSummaryKey} from '@thewrkr/worlds-contracts/go-evaluation-demand';
import {assertGoEvaluationDemandPublishedInstances,goEvaluationDemandPublishedActuals} from '@thewrkr/worlds-worker/go/go-evaluation-demand';
import {readGoArgumentCopies} from '@thewrkr/worlds-worker/go/go-argument-copies';
import {deriveGoCompilerOwnerDirectory} from '@thewrkr/worlds-contracts/compiler-owner-directory';
import {indexGoWriterAuthority} from '@thewrkr/worlds-worker/go/go-writer-authority';
import {walkGoCarrierFlowValues} from '@thewrkr/worlds-contracts/go-carrier-flow';
import {createHash} from 'node:crypto';
import {assuranceDigest,canonicalAssuranceJson} from '@thewrkr/worlds-contracts/assurance-json';
import {compilerSupplementLimits as limits,compilerEvidenceUnitKey,validateCompilerEvidenceIdentity,validateCompilerEvidenceUnit,validateCompilerEvidenceSourceHeader,validateCompilerSupplementManifest} from '@thewrkr/worlds-contracts/compiler-evidence-supplement';
import {readGoEvaluationProvenance,normalizeGoCallerEvaluationInstances} from '@thewrkr/worlds-worker/go/go-evaluation-provenance';
import {readGoCarrierFlow,createGoCarrierFlowSelection} from '@thewrkr/worlds-worker/go/go-carrier-flow';
import {createGoEffectRegistry,goEffectRefKey} from '@thewrkr/worlds-worker/go/go-repository-effects';
import {goSourceInventoryDigest} from '@thewrkr/worlds-worker/go/go-source-coordinates';
const indexes=new WeakMap(),plans=new WeakMap(),size=x=>Buffer.byteLength(canonicalAssuranceJson(x)),hash=x=>'sha256:'+createHash('sha256').update(x).digest('hex'),copy=x=>JSON.parse(canonicalAssuranceJson(x));
const key=compilerEvidenceUnitKey;
const callKey=c=>JSON.stringify([c.owner,c.path,c.target,c.startOffset,c.endOffset]);
const fail=()=>{throw Error('Compiler supplement lacks exact current native authority');};

/** Called after baseline admission and image/capability authentication. Raw
 * artifacts are bound to that baseline here; the existing native readers and
 * carrier closure resolver supply all typed authority. No analyzer is added. */
export function indexGoCompilerSupplementUnits({compilerRaw,dependencyRaw,repositoryRaw,baseline,baselineWire,sites,capabilities,policyDigests,writerAuthority,authenticatedAcquisition=false,instantiatedEvaluationSummaryDemandReceipts,sourceFiles,sourceFilesOnly=false}){
 let phase='BASELINE';
 try{
 const projection=baselineWire??baseline;
 if(baseline.kind==='GoNativeCompilerAuthority'){if(canonicalAssuranceJson(validateGoNativeCompilerAuthority(projection))!==canonicalAssuranceJson(baseline))fail();}
 else if(baselineWire!==undefined)fail();
 if(typeof compilerRaw!=='string'||Buffer.byteLength(compilerRaw)>16*1024*1024||[dependencyRaw,repositoryRaw].some(raw=>typeof raw!=='string'||Buffer.byteLength(raw)>8388608))fail();
 if(hash(compilerRaw)!==baseline.inventoryDigest||hash(dependencyRaw)!==baseline.dependencyInventory?.inventoryDigest||hash(repositoryRaw)!==baseline.repositoryEffects?.inventoryDigest||baseline.dependencyInventory.buildIdentityScope!=='complete-original-source-build-v2')fail();
 const facts=JSON.parse(compilerRaw),dependency=JSON.parse(dependencyRaw),repository=JSON.parse(repositoryRaw);
 if(facts.compiler!==baseline.compiler||facts.target!==baseline.dependencyInventory.target||facts.sourceCoordinates?.scope!=='physical-file-utf8-v1')fail();
 if(sourceFilesOnly)return indexSourceFileSupplementUnits({facts,dependency,repository,baseline,sourceFiles,authenticatedAcquisition});
 phase='EVALUATION_READ';
 const evaluation=readGoEvaluationProvenance(facts,{capability:capabilities.evaluation,policyDigest:policyDigests.evaluation,dependency,repository});
 phase='CARRIER_READ';
 const carrier=readGoCarrierFlow(facts,{capability:capabilities.carrier,policyDigest:policyDigests.carrier,dependency,repository});
 if(typeof authenticatedAcquisition!=='boolean')fail();
 const acquired=authenticatedAcquisition||!!writerAuthority;
 const argumentCopies=acquired&&capabilities.argumentCopies!==undefined?readGoArgumentCopies(facts,capabilities.argumentCopies):undefined;
 const acquisition=acquired?{kind:'GoNativeAcquisitionReceipt',version:1,image:baseline.image,compilerFactsDigest:baseline.inventoryDigest,dependencyInventoryDigest:baseline.dependencyInventory.inventoryDigest,repositoryInventoryDigest:baseline.repositoryEffects.inventoryDigest,capabilities:{evaluation:evaluation?{version:evaluation.caller.version,policyDigest:evaluation.caller.policyDigest}:null,carrier:carrier?{version:carrier.version,policyDigest:carrier.policyDigest}:null},dependencyPolicy:{version:dependency.effects.version,policy:dependency.effects.policy,policyDigest:dependency.effects.policyDigest},repositoryPolicy:{version:repository.version,policy:repository.policy,policyDigest:repository.policyDigest,adapterDigest:repository.adapterDigest}}:undefined;
 phase='IDENTITY';
 const identity=validateCompilerEvidenceIdentity({kind:'GoCompilerEvidenceIdentity',version:acquired?2:1,...(acquisition?{acquisition}:{}),revision:baseline.revision,compiler:facts.compiler,target:facts.target,buildIdentityScope:'complete-original-source-build-v2',buildDigest:baseline.dependencyInventory.buildDigest,sourceInventoryDigest:goSourceInventoryDigest(facts.sourceDigests),sourceCoordinates:facts.sourceCoordinates,compilerFactsDigest:baseline.inventoryDigest,dependencyInventoryDigest:baseline.dependencyInventory.inventoryDigest,repositoryInventoryDigest:baseline.repositoryEffects.inventoryDigest,policies:{evaluation:evaluation?{version:evaluation.caller.version,policyDigest:evaluation.caller.policyDigest}:null,carrier:carrier?{version:carrier.version,policyDigest:carrier.policyDigest}:null}});
 // Sites are scheduling input, not a second source of binding authority.
 const admittedSites=new Map();for(const shard of baseline.callBindingShards?.loaded??[]){if(hash(shard.json)!==shard.digest)fail();for(const site of JSON.parse(shard.json).sites??[])admittedSites.set(callKey(site),canonicalAssuranceJson(site));}
 if(!Array.isArray(sites)||new Set(sites.map(callKey)).size!==sites.length||sites.some(site=>admittedSites.get(callKey(site))!==canonicalAssuranceJson(site)))fail();
 phase='WRITER_AUTHORITY';
 const authority=writerAuthority?indexGoWriterAuthority({facts,dependency,repository,shards:writerAuthority.shards}):undefined;
 const authorityBaseline=authority?{...baseline,symbols:facts.symbols,sourceDigests:facts.sourceDigests,dependencyInventory:{...baseline.dependencyInventory,effects:dependency.effects},repositoryEffects:repository}:baseline;
 const allSites=authority?[...new Map([...sites,...writerAuthority.shards.flatMap(s=>JSON.parse(s.json).sites)].map(s=>[callKey(s),s])).values()]:sites;
 const registry=createGoEffectRegistry(authorityBaseline.dependencyInventory.effects,authorityBaseline.repositoryEffects),baselineRegistry=createGoEffectRegistry(baseline.dependencyInventory.effects,baseline.repositoryEffects),units=new Map(),unavailable=new Set(),nativeAccounting=[],headers=new Map();
 // A baseline source-bound authority remains sufficient after native inventory
 // expansion. New authority must travel as the existing whole writer closure.
 const baselineSymbols=new Map(baseline.symbols.map(symbol=>[symbol.id,symbol])),nativeSymbols=new Map(facts.symbols.map(symbol=>[symbol.id,symbol]));
 const ownerInBaseline=owner=>{const symbol=baselineSymbols.get(owner),native=nativeSymbols.get(owner);return !!symbol&&!!native&&canonicalAssuranceJson(symbol)===canonicalAssuranceJson(native)&&baseline.sourceDigests[symbol.path]===facts.sourceDigests[symbol.path];};
 const effectInBaseline=ref=>{const prior=baselineRegistry.resolve(ref),current=registry.resolve(ref);return !!prior&&!!current&&canonicalAssuranceJson(prior)===canonicalAssuranceJson(current);};
 const effectRequirements=ref=>authority&&!effectInBaseline(ref)?[authority.effects.get(goEffectRefKey(ref))]:[];
 const targetRequirements=ref=>{if(!authority)return [];const current=registry.target(ref.function),prior=baselineRegistry.target(ref.function);if(!current||goEffectRefKey(current.ref)!==goEffectRefKey(ref)||prior&&goEffectRefKey(prior.ref)===goEffectRefKey(ref)&&effectInBaseline(ref))return [];return [authority.roots.get(ref.function)];};
 const addHeader=(family,source,header,nativeUnitCount)=>{const object=copy({kind:'GoCompilerEvidenceSourceHeader',version:1,nativeIdentityDigest:assuranceDigest(identity),family,source,capabilityVersion:['writer-authority','writer-directory','argument-copy','source-file'].includes(family)?1:family==='evaluation'&&identity.policies.evaluation.version>=4&&source!=='compiler'?3:identity.policies[family].version,nativeUnitCount,header});validateCompilerEvidenceSourceHeader(object,identity);headers.set(JSON.stringify([family,source]),object);};
 const add=(family,source,unitKey,value,requires)=>{if(requires.some(required=>!required)){unavailable.add(unitKey);return;}const object=copy({kind:'GoCompilerEvidenceUnit',version:1,nativeIdentityDigest:assuranceDigest(identity),family,source,capabilityVersion:['writer-authority','writer-directory','argument-copy','source-file'].includes(family)?1:family==='evaluation'&&identity.policies.evaluation.version>=4&&source!=='compiler'?3:identity.policies[family].version,unitKey,requires:[...new Set(requires)].filter(k=>k!==unitKey).sort(),value});validateCompilerEvidenceUnit(object,identity);if(units.has(unitKey))fail();units.set(unitKey,object);};
 if(authority){for(const {source,value,requires}of authority.units.values()){const unitKey=key('writer-authority',source,value);if(size(value)>limits.maxUnitBytes-2048||requires.length>limits.maxUnits){unavailable.add(unitKey);continue;}add('writer-authority',source,unitKey,value,requires);}for(const h of authority.headers)addHeader('writer-authority',h.source,h.header,h.nativeUnitCount);}
 if(authority&&writerAuthority.directory===true){
  const directory=deriveGoCompilerOwnerDirectory(facts,authority.headers.find(h=>h.source==='compiler').header,baseline.inventoryDigest);
  addHeader('writer-directory','compiler',directory.header,directory.pages.length);
  for(const page of directory.pages)add('writer-directory','compiler',key('writer-directory','compiler',page),page,[]);
  nativeAccounting.push({family:'writer-directory',source:'compiler',availableUnits:directory.pages.length,totalOwners:directory.header.totalOwners,directoryDigest:directory.header.directoryDigest});
 }

 phase='ARGUMENT_COPIES';
 if(argumentCopies){
  const bySite=new Map(allSites.map(site=>[callKey(site),site])),baselineOwners=new Map(baseline.symbols.map(symbol=>[symbol.id,symbol.path]));
  const {witnesses,...nativeHeader}=argumentCopies;
  addHeader('argument-copy','compiler',{kind:'GoArgumentCopySourceHeader',version:1,imageCapability:capabilities.argumentCopies,native:nativeHeader},witnesses.length);
  for(const witness of witnesses){
   const unitKey=key('argument-copy','compiler',witness),site=bySite.get(callKey(witness));
   if(!site){unavailable.add(unitKey);continue;}
   const actual=site.actuals[witness.actualIndex],inputs=goBindingActualInputs(site).filter(input=>input.actualIndex===witness.actualIndex),input=inputs[0];
   if(site.unknowns.length||!actual||actual.type!==witness.type||inputs.length!==1||input.passing!=='value'||input.storage!=='value-only'||!input.unknowns.length||input.unknowns.some(reason=>!['expression-root-unresolved','local-reference-root-unresolved','formal-reference-root-unresolved'].includes(reason))||input.packageRoots.length)fail();
   // Baseline membership is already authenticated. Only absent sites need the
   // existing whole owner/shard group; never require unrelated callee purity.
   const baselineOwner=baselineOwners.get(witness.owner)===witness.path&&baseline.sourceDigests[witness.path]===facts.sourceDigests[witness.path];
   const requires=baselineOwner&&admittedSites.has(callKey(witness))?[]:[authority?.owners.get(witness.owner)];
   if(requires.some(k=>!k)){unavailable.add(unitKey);continue;}
   add('argument-copy','compiler',unitKey,witness,requires);
  }
  nativeAccounting.push({family:'argument-copy',source:'compiler',availableUnits:witnesses.length,nativeOmittedUnits:argumentCopies.omittedWitnessCount});
 }

 phase='EVALUATION_UNITS';
 const admittedEvaluationExpressions=[];
 if(evaluation){
  const summaries=new Map();
  for(const [native,source]of [[evaluation.dependency,'dependency-effects'],[evaluation.repository,'repository-effects']])for(const s of native.summaries){const r=registry.resolve(s.ref);if(r&&r.bodyDigest===s.bodyDigest&&!s.unknowns.includes('evaluation-structural-type-unavailable'))summaries.set(goEffectRefKey(s.ref),{s,source,key:key('evaluation',source,s)});else unavailable.add(key('evaluation',source,s));}
  const requirements=targets=>[...new Set(targets.flatMap(target=>{const view=registry.target(target);const item=view&&summaries.get(goEffectRefKey(view.ref));return item?[item.key,...targetRequirements(view.ref)]:[];}))];
  for(const {s,source,key:unitKey}of summaries.values())add('evaluation',source,unitKey,s,[...effectRequirements(s.ref),...targetRequirements(s.ref),...requirements(s.nodes.filter(n=>n.kind==='call-result'&&n.dispatch==='direct').map(n=>n.call.target))]);
  const selected=new Map(allSites.map(site=>[callKey(site),site]));
  const instanceMemberships=new Map((baseline.callInstantiationIndex?.memberships??[]).map(m=>[goCallInstantiationMembershipKey(m),m]));
  const instanceEntries=new Set((baseline.callInstantiationIndex?.instances??[]).map(e=>e.id));
  for(const raw of evaluation.caller.expressions){
   const actual=selected.get(callKey(raw.call))?.actuals[raw.actualIndex];
   // A raw instanceId is not a public unit identity. Do not manufacture a
   // canonical unavailable key by stripping or substituting that authority.
   const unavailableRaw=()=>{if(raw.call.instanceId===undefined)unavailable.add(key('evaluation','compiler',raw));};
   if(!actual){unavailableRaw();continue;}
   if(actual.type!==raw.type||actual.startOffset!==raw.nodes[raw.rootNode]?.source.startOffset||actual.endOffset!==raw.nodes[raw.rootNode]?.source.endOffset)fail();
   const calls=[raw.call,...raw.nodes.filter(n=>n.kind==='call-result').map(n=>n.call)];
   // A whole writer shard can add a site, but cannot add unpublished generic
   // instance memberships. Missing authority stays unavailable; conflicting
   // published identities still reach the strict normalizer and fail closed.
   if(!admittedSites.has(callKey(raw.call))&&calls.some(call=>call.instanceId!==undefined&&(!instanceEntries.has(call.instanceId)||!instanceMemberships.has(goCallInstantiationMembershipKey(call))))){unavailableRaw();continue;}
   const normalized=normalizeGoCallerEvaluationInstances({...evaluation,caller:{...evaluation.caller,expressions:[raw]}},baseline);
   const e=normalized.caller.expressions[0],unitKey=key('evaluation','compiler',e);
   admittedEvaluationExpressions.push(e);
   add('evaluation','compiler',unitKey,e,[...(authority&&!(ownerInBaseline(e.call.owner)&&admittedSites.has(callKey(e.call)))?[authority.owners.get(e.call.owner)]:[]),...requirements([e.call.target,...e.nodes.filter(n=>n.kind==='call-result'&&n.dispatch==='direct').map(n=>n.call.target)])]);
  }
  for(const [native,source]of [[evaluation.caller,'compiler'],[evaluation.dependency,'dependency-effects'],[evaluation.repository,'repository-effects']]){const{expressions,summaries,...header}=native;addHeader('evaluation',source,header,(expressions??summaries).length);nativeAccounting.push({family:'evaluation',source,availableUnits:(native.expressions??native.summaries).length,nativeOmittedUnits:native.omittedExpressionCount??native.omittedSummaryCount,work:copy(native.work)});}
 }
 phase='CARRIER_UNITS';
 const carrierOwnerKeys=new Map();
 if(carrier){const selection=createGoCarrierFlowSelection(carrier,authorityBaseline);for(const source of carrier.sources)for(const unit of source.units)if(!selection.available.has(selection.keyFor(unit)))unavailable.add(key('carrier',source.source,unit));for(const {index,unit}of selection.available.values()){const source=carrier.sources[index].source,unitKey=key('carrier',source,unit),closure=selection.closure(unit);if(!closure){unavailable.add(unitKey);continue;}const authorityRefs=[];if(authority){authorityRefs.push(...(unit.ref?effectRequirements(unit.ref):ownerInBaseline(unit.owner)?[]:[authority.owners.get(unit.owner)]));const values=[...unit.flow.uses.map(v=>v.value),...unit.flow.stores.flatMap(v=>[v.value,v.location.address]),...unit.flow.returns.flatMap(v=>v.values),...unit.callInputs.flatMap(v=>v.inputs.map(i=>i.value))];for(const value of values)for(const part of walkGoCarrierFlowValues(value))for(const origin of part.origins)if(origin.call?.kind==='qualified-transfer')authorityRefs.push(...effectRequirements(origin.call.transfer));}if(authorityRefs.some(v=>!v)){unavailable.add(unitKey);continue;}add('carrier',source,unitKey,unit,[...authorityRefs,...closure.map(item=>key('carrier',carrier.sources[item.index].source,item.unit))]);const ownerIdentity=assuranceDigest({source,owner:unit.owner,path:unit.path,fileDigest:unit.fileDigest,entryId:unit.entryId}),prior=carrierOwnerKeys.get(ownerIdentity);if(prior&&prior!==unitKey)fail();carrierOwnerKeys.set(ownerIdentity,unitKey);}for(const source of carrier.sources){if(source.native)addHeader('carrier',source.source,source.native,source.units.length);nativeAccounting.push({family:'carrier',source:source.source,availableUnits:source.units.length,nativeOmittedUnits:source.native?.omittedUnitCount??null,work:copy(source.native?.work??null)});}}
 phase='SOURCE_FILE_UNITS';
 const sourceObjects=new Map(),requestedSourceFileKeys=[];let sourceFileOmissions=0;
 const sourceKey=v=>JSON.stringify([v.package,v.packageSourceDigest,v.path,v.fileDigest]);
 const availableSourceFiles=new Map((sourceFiles?.files??[]).map(row=>[sourceKey(row),row]));if(availableSourceFiles.size!==(sourceFiles?.files??[]).length)fail();
 const requiredSourceFiles=new Map(requiredGoCompilerSourceFiles(baseline).map(row=>[sourceKey(row),row]));
 for(const [identity,required]of requiredSourceFiles){const row=availableSourceFiles.get(identity);if(!row){sourceFileOmissions++;const missingKey=goCompilerSourceFileIdentityKey(required);requestedSourceFileKeys.push(missingKey);unavailable.add(missingKey);continue;}const raw=validateGoSourceBytes(row.source),prepared=prepareAdapterEvidence(row.source),value=validateGoCompilerSourceFile({kind:'GoCompilerSourceFile',version:1,package:required.package,packageSourceDigest:required.packageSourceDigest,path:required.path,fileDigest:required.fileDigest,bytes:raw.length,payloadBytes:prepared.bytes,sourceReference:preparedAdapterEvidenceReference(prepared)},baseline.dependencyInventory);validateGoSourceBytes(row.source,value);const unitKey=key('source-file','dependency-effects',value);add('source-file','dependency-effects',unitKey,value,[]);sourceObjects.set(prepared.digest,row.source);requestedSourceFileKeys.push(unitKey);}
 if(requiredSourceFiles.size)addHeader('source-file','dependency-effects',{kind:'GoCompilerSourceFiles',version:1},requiredSourceFiles.size);
 // Requested forest roots are scheduling metadata from the exact acquired
 // C/D/R receipts. Native admission does not imply supplement delivery.
 let requestedEvaluationSummaryKeys,requestedEvaluationActualKeys;
 phase='DEMAND_RECEIPTS';
 const summaryReceipts=instantiatedEvaluationSummaryDemandReceipts??[dependency.effects?.evaluationSummaryDemand,repository.evaluationSummaryDemand];
 if(summaryReceipts.some(receipt=>receipt!==undefined)){
  const callerReceipt=facts.evaluationDemand;
  phase='DEMAND_NORMALIZE';
  // Native v3 instance selectors may be present even when this static writer
  // read did not request additional summary receipts. Preserve their version;
  // exact receipt digests and membership are verified immediately below.
  const instanceBound=instantiatedEvaluationSummaryDemandReceipts!==undefined||callerReceipt?.outcomes?.some(outcome=>Object.hasOwn(outcome.actual??{},'instanceContext'))||summaryReceipts.some(receipt=>receipt?.outcomes?.some(outcome=>Object.hasOwn(outcome.summary??{},'instance')));
  const normalized=normalizeGoEvaluationDemand({...callerReceipt?.scope,...(instanceBound?{version:3}:{}),actuals:callerReceipt?.outcomes?.map(outcome=>outcome.actual),summaries:summaryReceipts.flatMap(receipt=>receipt?.outcomes?.map(outcome=>outcome.summary)??[])});
  phase='DEMAND_VALIDATE';
  validateGoEvaluationDemandReceipts(normalized,{receipt:callerReceipt,summaryReceipts});
  const request=normalized.request;
  if(![2,3].includes(request.version)||request.revision!==identity.revision||request.compiler!==identity.compiler||request.target!==identity.target||request.buildDigest!==identity.buildDigest||request.sourceInventoryDigest!==identity.sourceInventoryDigest||request.policyDigest!==identity.policies.evaluation?.policyDigest)fail();
  requestedEvaluationSummaryKeys=[];
  if(request.version===3){phase='DEMAND_PUBLISHED_INSTANCES';assertGoEvaluationDemandPublishedInstances(normalized,baseline,summaryReceipts);phase='DEMAND_PUBLISHED_ACTUALS';requestedEvaluationActualKeys=Object.freeze(goEvaluationDemandPublishedActuals(normalized,baseline,callerReceipt,admittedEvaluationExpressions).map(row=>{const unitKey=key('evaluation','compiler',row);if(!row.expression||!units.has(unitKey))unavailable.add(unitKey);return unitKey;}).sort());}
  phase='DEMAND_SUMMARY_OUTCOMES';
  for(const [i,source]of (request.version===3?[]:['dependency-effects','repository-effects']).entries()){
   const native=i===0?evaluation.dependency:evaluation.repository;
   const byRef=new Map(native.summaries.map(summary=>[goEvaluationDemandSummaryKey(summary),summary]));
   for(const outcome of summaryReceipts[i].outcomes){const summary=byRef.get(goEvaluationDemandSummaryKey(outcome.summary));
    if(outcome.status!=='admitted'){if(summary)fail();continue;}
    if(!summary||['path','fileDigest','bodyDigest','startOffset','endOffset'].some(field=>summary[field]!==outcome.summary[field]))fail();
    requestedEvaluationSummaryKeys.push(key('evaluation',source,summary));
   }
  }
  requestedEvaluationSummaryKeys=Object.freeze([...new Set(requestedEvaluationSummaryKeys)].sort());
 }
 phase='CATALOG';
 const handle=Object.freeze({identity:copy(identity),requestedSourceFileKeys:Object.freeze(requestedSourceFileKeys.sort()),sourceFileOmissions,...(requestedEvaluationActualKeys?{requestedEvaluationActualKeys}:{}),...(requestedEvaluationSummaryKeys?{requestedEvaluationSummaryKeys}:{}),catalog:Object.freeze([...units].map(([unitKey,unit])=>Object.freeze({unitKey,family:unit.family,source:unit.source,payloadDigest:assuranceDigest(unit),payloadBytes:size(unit)})).sort((a,b)=>a.unitKey<b.unitKey?-1:1)),nativeAccounting:copy(nativeAccounting)});
 indexes.set(handle,{identity:copy(identity),units,headers,unavailable,sourceObjects,carrierOwnerKeys,baselineDigest:assuranceDigest(projection)});return handle;
 }catch(error){
  throw Object.assign(new Error('Compiler supplement indexing phase failed',{cause:error}),{code:`GO_STATIC_WRITER_SUPPLEMENT_${phase}_FAILED`});
 }
}

/** Resolve a source-bound carrier owner against the authenticated native
 * artifact, never against a guessed content digest or a prior projection. */
export function selectGoCarrierUnitKeys(index,descriptors){
 const state=indexes.get(index);if(!state||!Array.isArray(descriptors)||!descriptors.length||descriptors.length>32)fail();
 const selected=[],outcomes=[];for(const descriptor of descriptors){
  if(!descriptor||Object.keys(descriptor).sort().join(',')!=='entryId,fileDigest,owner,path,source'||!['compiler','dependency-effects','repository-effects'].includes(descriptor.source)||typeof descriptor.owner!=='string'||!descriptor.owner||typeof descriptor.path!=='string'||!descriptor.path||!/^sha256:[a-f0-9]{64}$/.test(descriptor.fileDigest)||descriptor.entryId!==null&&!/^[a-f0-9]{64}$/.test(descriptor.entryId))fail();
  const unitKey=state.carrierOwnerKeys?.get(assuranceDigest(descriptor));if(unitKey&&state.units.get(unitKey)?.family==='carrier')selected.push(unitKey);
  outcomes.push({unit:copy(descriptor),available:!!unitKey,...(unitKey?{unitKey}:{})});
 }
 if(new Set(descriptors.map(assuranceDigest)).size!==descriptors.length||new Set(selected).size!==selected.length)fail();return Object.freeze({unitKeys:Object.freeze(selected.sort()),outcomes:Object.freeze(outcomes)});
}

/** Source bytes are independent of optional carrier/evaluation families. An
 * exact source-file request must not be blocked by an unrelated native family
 * that cannot be re-admitted. No carrier or evaluation units are issued here. */
function indexSourceFileSupplementUnits({facts,dependency,repository,baseline,sourceFiles,authenticatedAcquisition}){
 if(!authenticatedAcquisition||dependency.effects?.policyDigest!==baseline.dependencyInventory.effects?.policyDigest||repository.adapterDigest!==baseline.repositoryEffects?.adapterDigest||repository.policyDigest!==baseline.repositoryEffects?.policyDigest)fail();
 const policies={evaluation:baseline.evaluationProvenance?{version:baseline.evaluationProvenance.version,policyDigest:baseline.evaluationProvenance.policyDigest}:null,carrier:baseline.carrierFlow?{version:baseline.carrierFlow.version,policyDigest:baseline.carrierFlow.policyDigest}:null};
 const acquisition={kind:'GoNativeAcquisitionReceipt',version:1,image:baseline.image,compilerFactsDigest:baseline.inventoryDigest,dependencyInventoryDigest:baseline.dependencyInventory.inventoryDigest,repositoryInventoryDigest:baseline.repositoryEffects.inventoryDigest,capabilities:policies,dependencyPolicy:{version:dependency.effects.version,policy:dependency.effects.policy,policyDigest:dependency.effects.policyDigest},repositoryPolicy:{version:repository.version,policy:repository.policy,policyDigest:repository.policyDigest,adapterDigest:repository.adapterDigest}};
 const identity=validateCompilerEvidenceIdentity({kind:'GoCompilerEvidenceIdentity',version:2,acquisition,revision:baseline.revision,compiler:facts.compiler,target:facts.target,buildIdentityScope:'complete-original-source-build-v2',buildDigest:baseline.dependencyInventory.buildDigest,sourceInventoryDigest:goSourceInventoryDigest(facts.sourceDigests),sourceCoordinates:facts.sourceCoordinates,compilerFactsDigest:baseline.inventoryDigest,dependencyInventoryDigest:baseline.dependencyInventory.inventoryDigest,repositoryInventoryDigest:baseline.repositoryEffects.inventoryDigest,policies});
 const required=new Map(requiredGoCompilerSourceFiles(baseline).map(row=>[JSON.stringify([row.package,row.packageSourceDigest,row.path,row.fileDigest]),row]));
 const available=new Map((sourceFiles?.files??[]).map(row=>[JSON.stringify([row.package,row.packageSourceDigest,row.path,row.fileDigest]),row]));
 if(available.size!==(sourceFiles?.files??[]).length||[...available.keys()].some(key=>!required.has(key)))fail();
 const units=new Map(),headers=new Map(),unavailable=new Set(),sourceObjects=new Map(),requestedSourceFileKeys=[];
 for(const [name,row] of required){
  const unitKey=goCompilerSourceFileIdentityKey(row),captured=available.get(name);requestedSourceFileKeys.push(unitKey);
  if(!captured){unavailable.add(unitKey);continue;}
  const raw=validateGoSourceBytes(captured.source),prepared=prepareAdapterEvidence(captured.source);
  const value=validateGoCompilerSourceFile({kind:'GoCompilerSourceFile',version:1,package:row.package,packageSourceDigest:row.packageSourceDigest,path:row.path,fileDigest:row.fileDigest,bytes:raw.length,payloadBytes:prepared.bytes,sourceReference:preparedAdapterEvidenceReference(prepared)},baseline.dependencyInventory);
  validateGoSourceBytes(captured.source,value);
  const object={kind:'GoCompilerEvidenceUnit',version:1,nativeIdentityDigest:assuranceDigest(identity),family:'source-file',source:'dependency-effects',capabilityVersion:1,unitKey,requires:[],value};
  validateCompilerEvidenceUnit(object,identity);units.set(unitKey,object);sourceObjects.set(prepared.digest,captured.source);
 }
 if(required.size){const header={kind:'GoCompilerEvidenceSourceHeader',version:1,nativeIdentityDigest:assuranceDigest(identity),family:'source-file',source:'dependency-effects',capabilityVersion:1,nativeUnitCount:required.size,header:{kind:'GoCompilerSourceFiles',version:1}};validateCompilerEvidenceSourceHeader(header,identity);headers.set(JSON.stringify(['source-file','dependency-effects']),header);}
 const handle=Object.freeze({identity:copy(identity),requestedSourceFileKeys:Object.freeze(requestedSourceFileKeys.sort()),sourceFileOmissions:unavailable.size,catalog:Object.freeze([...units].map(([unitKey,unit])=>Object.freeze({unitKey,family:unit.family,source:unit.source,payloadDigest:assuranceDigest(unit),payloadBytes:size(unit)})).sort((a,b)=>a.unitKey<b.unitKey?-1:1)),nativeAccounting:[{family:'source-file',source:'dependency-effects',availableUnits:required.size,nativeOmittedUnits:unavailable.size}]});
 indexes.set(handle,{identity:copy(identity),units,headers,unavailable,sourceObjects,baselineDigest:assuranceDigest(baseline)});return handle;
}

/** Exact requested summary closure nominates stored owner shards only. Missing
 * authority stays missing; this never selects a runtime/observed callable. */
export function goEvaluationPrerequisiteOwners(index){
 const state=indexes.get(index);if(!state)fail();const pending=[...(index.requestedEvaluationSummaryKeys??[])],seen=new Set(),owners=new Map();let bytes=0;
 while(pending.length){const key=pending.pop();if(seen.has(key))continue;if(seen.size>=8192)return {owners:[...owners.values()],truncated:true};seen.add(key);const unit=state.units.get(key);if(!unit)continue;bytes+=size(unit);if(bytes>33554432)return {owners:[...owners.values()],truncated:true};
  if(unit.family==='writer-authority'&&unit.value.kind==='GoCompilerOwnerAuthority'){const {symbol,fileDigest}=unit.value;owners.set(symbol.id,{owner:symbol.id,path:symbol.path,fileDigest});}
  pending.push(...unit.requires);
 }
 return {owners:[...owners.values()].sort((a,b)=>Buffer.compare(Buffer.from(a.owner),Buffer.from(b.owner))),truncated:false};
}

/** Advisory request keys select current verified whole units only. Covered keys
 * change priority, never omit a dependency or install a retained proof. */
export function prepareGoCompilerSupplement(index,{binding,unitKeys,coveredUnitKeys=[]}){
 const state=indexes.get(index);if(!state||!Array.isArray(unitKeys)||!unitKeys.length||unitKeys.length>limits.maxRoots||new Set(unitKeys).size!==unitKeys.length||!Array.isArray(coveredUnitKeys)||coveredUnitKeys.length>13056||new Set(coveredUnitKeys).size!==coveredUnitKeys.length||[...unitKeys,...coveredUnitKeys].some(k=>typeof k!=='string'||!/^sha256:[a-f0-9]{64}$/.test(k)))fail();
 if(binding.baselineCompilerProjectionDigest!==state.baselineDigest||assuranceDigest(binding.nativeIdentity)!==assuranceDigest(state.identity))fail();
 const keys=[...unitKeys].sort(),requestBody={kind:'GoCompilerSupplementDemand',version:1,nativeIdentityDigest:assuranceDigest(state.identity),unitKeys:keys},request={...requestBody,digest:assuranceDigest(requestBody)},selected=new Map(),outcomes=new Map(keys.map(k=>[k,'native-unavailable']));
 const ref=(digest,bytes)=>({adapterEvidenceDigest:digest,adapterEvidenceStored:true,...(bytes>1048576?{adapterEvidenceTransport:{kind:'chunked-json-v1',manifestDigest:'sha256:'+'0'.repeat(64)}}:{})});
 const selectedHeaders=()=>[...state.headers].filter(([name,header])=>[...selected.values()].some(u=>JSON.stringify([u.family,u.source])===name)||header.family==='evaluation'&&header.source==='compiler'&&header.nativeUnitCount===0&&[...selected.values()].some(u=>u.family==='evaluation'&&u.source!=='compiler')).sort(([a],[b])=>a<b?-1:1).map(([,object])=>{const eligible=[...state.units.values()].filter(u=>u.family===object.family&&u.source===object.source).length,admitted=[...selected.values()].filter(u=>u.family===object.family&&u.source===object.source).length;return{family:object.family,source:object.source,payloadDigest:assuranceDigest(object),payloadBytes:size(object),nativeUnitCount:object.nativeUnitCount,eligibleUnitCount:eligible,admittedUnitCount:admitted,omittedEligibleUnitCount:eligible-admitted,reference:ref(assuranceDigest(object),size(object))};});
 const selectedSourceObjects=()=>[...new Set([...selected.values()].filter(u=>u.family==='source-file').map(u=>u.value.sourceReference.adapterEvidenceDigest))].map(digest=>{const object=state.sourceObjects.get(digest);if(!object)fail();return object;});
 const make=()=>({kind:'GoCompilerEvidenceSupplement',version:keys.some(key=>(index.requestedSourceFileKeys??[]).includes(key))?4:[...selected.values()].some(u=>u.family==='argument-copy')?3:state.identity.version,complete:false,binding:copy(binding),limits,request,headers:selectedHeaders(),units:[...selected].sort(([a],[b])=>a<b?-1:1).map(([unitKey,object])=>({unitKey,family:object.family,source:object.source,capabilityVersion:object.capabilityVersion,payloadDigest:assuranceDigest(object),payloadBytes:size(object),requires:object.requires,reference:ref(assuranceDigest(object),size(object))})),outcomes:keys.map(unitKey=>({unitKey,status:outcomes.get(unitKey)}))});
 const covered=new Set(coveredUnitKeys),priority=[...keys].sort((a,b)=>Number(covered.has(a))-Number(covered.has(b))||(a<b?-1:1));
 for(const root of priority){if(!state.units.has(root)){outcomes.set(root,state.unavailable.has(root)?'authority-unavailable':'native-unavailable');continue;}const needed=new Map(),pending=[root];let invalid=null;while(pending.length){const k=pending.pop();if(selected.has(k)||needed.has(k))continue;const object=state.units.get(k);if(!object){invalid='authority-unavailable';break;}needed.set(k,object);if(selected.size+needed.size>limits.maxUnits){invalid='closure-bound';break;}pending.push(...object.requires);}if(invalid){outcomes.set(root,invalid);continue;}for(const [k,v]of needed)selected.set(k,v);outcomes.set(root,'admitted');const trial=make();if(size(trial)>limits.maxManifestBytes||[...trial.units,...trial.headers].reduce((n,u)=>n+u.payloadBytes,0)+size(trial)+selectedSourceObjects().reduce((n,o)=>n+size(o),0)>limits.maxBatchBytes){for(const k of needed.keys())selected.delete(k);outcomes.set(root,'byte-budget');}}
 const manifest=validateCompilerSupplementManifest(make()),plan=Object.freeze({manifest:copy(manifest),sourceObjects:Object.freeze(selectedSourceObjects().map(copy)),objects:Object.freeze([...selectedHeaders().map(h=>state.headers.get(JSON.stringify([h.family,h.source]))),...selected.values()].map(copy))});plans.set(plan,manifest);return plan;
}
export function finalizeGoCompilerSupplement(plan,references){
 const original=plans.get(plan);if(!original||!Array.isArray(references)||references.length!==original.units.length+original.headers.length)fail();const byDigest=new Map(references.map(ref=>[ref.adapterEvidenceDigest,ref]));if(byDigest.size!==references.length)fail();
 const manifest=copy(original);for(const unit of [...manifest.headers,...manifest.units]){const reference=byDigest.get(unit.payloadDigest);if(!reference)fail();unit.reference=copy(reference);}return validateCompilerSupplementManifest(manifest);
}


/** Whole dependency membership from the same opaque native index. Pages carry
 * no semantic authority individually; all cycles remain in one committed group.
 * Covered/advisory keys never remove prerequisites from this closure. */
export function prepareGoCompilerClosure(index,{binding,unitKeys}){
 const state=indexes.get(index);if(!state||!Array.isArray(unitKeys)||!unitKeys.length||unitKeys.length>32||new Set(unitKeys).size!==unitKeys.length||unitKeys.some(k=>typeof k!=='string'||!/^sha256:[a-f0-9]{64}$/.test(k)))fail();
 if(binding.baselineCompilerProjectionDigest!==state.baselineDigest||assuranceDigest(binding.nativeIdentity)!==assuranceDigest(state.identity))fail();
 const roots=[...unitKeys].sort(),selected=new Map(),pending=[...roots];let work=0,unitPayloadBytes=0;
 const rootFamilies=new Set(roots.map(key=>state.units.get(key)?.family).filter(Boolean));
 if(rootFamilies.has('carrier')&&rootFamilies.has('evaluation'))return Object.freeze({status:'unavailable',reason:'closure-family-unavailable',unitKeys:Object.freeze(roots)});
 const permitted=rootFamilies.has('carrier')?new Set(['carrier','writer-authority']):new Set(['evaluation','writer-authority']);
 const unavailable=reason=>Object.freeze({status:'unavailable',reason,unitKeys:Object.freeze(roots)});
 while(pending.length){if(++work>65536)return unavailable('closure-work-bound');const key=pending.pop();if(selected.has(key))continue;const object=state.units.get(key);if(!object)return unavailable(state.unavailable.has(key)?'authority-unavailable':'native-unavailable');
  if(!permitted.has(object.family))return unavailable('closure-family-unavailable');selected.set(key,object);if(selected.size>8192)return unavailable('closure-unit-bound');unitPayloadBytes+=size(object);if(unitPayloadBytes>33554432)return unavailable('closure-byte-bound');pending.push(...object.requires);
 }
 const ref=(digest,bytes)=>({adapterEvidenceDigest:digest,adapterEvidenceStored:true,...(bytes>1048576?{adapterEvidenceTransport:{kind:'chunked-json-v1',manifestDigest:'sha256:'+'0'.repeat(64)}}:{})});
 const families=new Set([...selected.values()].map(u=>JSON.stringify([u.family,u.source]))),hasSummary=[...selected.values()].some(u=>u.family==='evaluation'&&u.source!=='compiler');
 const headerObjects=[...state.headers].filter(([name,h])=>families.has(name)||h.family==='evaluation'&&h.source==='compiler'&&h.nativeUnitCount===0&&hasSummary).sort(([a],[b])=>a<b?-1:1).map(([,object])=>object);
 const headers=headerObjects.map(object=>{const eligible=[...state.units.values()].filter(u=>u.family===object.family&&u.source===object.source).length,admitted=[...selected.values()].filter(u=>u.family===object.family&&u.source===object.source).length,payloadDigest=assuranceDigest(object),payloadBytes=size(object);return {family:object.family,source:object.source,payloadDigest,payloadBytes,nativeUnitCount:object.nativeUnitCount,eligibleUnitCount:eligible,admittedUnitCount:admitted,omittedEligibleUnitCount:eligible-admitted,reference:ref(payloadDigest,payloadBytes)};});
 const headerBytes=headers.reduce((n,h)=>n+h.payloadBytes,0);if(unitPayloadBytes+headerBytes>33554432)return unavailable('closure-byte-bound');
 const rows=[...selected].sort(([a],[b])=>a<b?-1:1).map(([unitKey,object])=>{const payloadDigest=assuranceDigest(object),payloadBytes=size(object);return {unitKey,family:object.family,source:object.source,capabilityVersion:object.capabilityVersion,payloadDigest,payloadBytes,requires:object.requires,reference:ref(payloadDigest,payloadBytes)};});
 const body={kind:'GoCompilerEvidenceClosureGroup',version:1,bindingDigest:assuranceDigest(binding),rootUnitKeys:roots,unitCount:rows.length,unitPayloadBytes,headersDigest:compilerClosureHeadersDigest(headers)};
 // Reserve exact worst-case32 page descriptors before packing. The final group
 // can only shrink; no payload is cut or metadata silently truncated to fit.
 const reservedPages=Array.from({length:32},(_,index)=>({index,unitCount:256,unitPayloadBytes:8388608,membershipDigest:'sha256:'+'0'.repeat(64)}));
 const drafts=[];let page=[];
 const fits=trial=>{const metadata=size({kind:'GoCompilerEvidenceClosurePage',version:1,complete:false,binding,group:{...body,pages:reservedPages},groupDigest:'sha256:'+'0'.repeat(64),pageIndex:31,headers,units:trial});return trial.length<=256&&metadata<=65536&&metadata+headerBytes+trial.reduce((n,r)=>n+r.payloadBytes,0)<=8388608;};
 for(const row of rows){if(!fits([...page,row])){if(!page.length)return unavailable('closure-page-byte-bound');drafts.push(page);page=[];if(drafts.length>=32)return unavailable('closure-page-count-bound');if(!fits([row]))return unavailable('closure-page-byte-bound');}page.push(row);}
 if(page.length)drafts.push(page);if(!drafts.length||drafts.length>32)return unavailable('closure-page-count-bound');
 const group={...body,pages:drafts.map((units,index)=>({index,unitCount:units.length,unitPayloadBytes:units.reduce((n,u)=>n+u.payloadBytes,0),membershipDigest:compilerClosurePageMembershipDigest(units)}))},groupDigest=assuranceDigest(group);
 const pages=drafts.map((units,pageIndex)=>{const manifest=validateCompilerClosurePage({kind:'GoCompilerEvidenceClosurePage',version:1,complete:false,binding:copy(binding),group:copy(group),groupDigest,pageIndex,headers:copy(headers),units:copy(units)});return Object.freeze({manifest,objects:Object.freeze([...headerObjects,...units.map(u=>selected.get(u.unitKey))].map(copy))});});
 return Object.freeze({status:'ready',groupDigest,pages:Object.freeze(pages)});
}

/** Required bytes only: identity rows do not contribute effect certificates. */
export function requiredGoCompilerSourceFiles(baseline){
 const key=row=>JSON.stringify([row.package,row.packageSourceDigest,row.path,row.fileDigest]);
 return [...new Map([...(baseline.instantiatedEffects?.records??[]).filter(row=>row.ref.domain==='dependency'&&row.evaluation!==null).map(row=>row.effect),...(baseline.declarationIdentities?.records??[]).filter(row=>row.ref.domain==='dependency').map(row=>row.record)].map(row=>[key(row),row])).values()];
}
