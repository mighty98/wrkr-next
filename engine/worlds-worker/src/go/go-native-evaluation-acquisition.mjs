import {createGoNominatedInstanceRoots} from '../../../worlds-contracts/src/go-nominated-instance-roots.mjs';
import {projectGoDeclarationIdentities} from '../../../worlds-contracts/src/go-declaration-identities.mjs';
import {normalizeGoLiteralCallables} from '../../../worlds-contracts/src/go-literal-callables.mjs';
import {readGoCompilerSourceFiles} from '@thewrkr/worlds-worker/go/go-compiler-source-files';
import {mergeGoInstantiationSidecar,normalizeGoInstantiatedEffects,goInstantiatedDeclarationPriorityRoots,goInstantiatedProjectionRoots} from '../../../worlds-contracts/src/go-instantiated-effects.mjs';
import {goBindingActualInputs} from "../../../worlds-contracts/src/go-variadic-pack.mjs";
import {createHash} from 'node:crypto';
import {assuranceDigest} from '@thewrkr/worlds-contracts/assurance-json';
import {goNativeCompilerAuthorityFits,validateGoNativeCompilerAuthority,encodeGoNativeCompilerAuthority} from '@thewrkr/worlds-contracts/go-native-evaluation-observation';
import {assertGoObservationArtifactsUnchanged,projectGoDependencyInventory,deriveGoInputCallWrites,goEffectsPolicyDigest,goRepositoryAdapterDigest,goEvaluationPolicyDigest,goCarrierPolicyDigest} from '@thewrkr/worlds-worker/go/go-source-trace';
import {readGoRepositoryEffects,projectGoRepositoryEffects,repositoryDependencyAuditCalls,combineGoEffects,goEffectRefKey} from '@thewrkr/worlds-worker/go/go-repository-effects';
import {projectGoDependencyEffects} from '@thewrkr/worlds-worker/go/go-dependency-effects';
import {verifiedGoLiteralEvaluationDelivery,readGoEvaluationProvenance,projectGoEvaluationProvenance} from '@thewrkr/worlds-worker/go/go-evaluation-provenance';
import {assertGoEvaluationDemandBinding,assertGoEvaluationDemandPublishedInstances,goEvaluationSummaryDemandReceipts} from '@thewrkr/worlds-worker/go/go-evaluation-demand';
import {createGoBindingShardReader,selectGoBindingShards} from '@thewrkr/worlds-worker/go/go-call-binding-shards';
import {indexGoCompilerSupplementUnits,goEvaluationPrerequisiteOwners} from '@thewrkr/worlds-worker/go/go-compiler-evidence-supplement';
import {goSourceInventoryDigest} from '@thewrkr/worlds-worker/go/go-source-coordinates';
import {createGoBuildInputRecord,requireBuildInputSources} from '@thewrkr/worlds-contracts/build-input-record';
const hash=raw=>'sha256:'+createHash('sha256').update(raw).digest('hex');
const fail=()=>{throw Error('Native evaluation acquisition differs from its source/build demand');};
/** Same native readers and bounded selector as service acquisition, with source
 * nominations instead of observed roots. No trace is constructed or consumed. */
export async function collectGoNativeEvaluationAuthority({backend,session,demand,signal}){
 signal=AbortSignal.any([AbortSignal.timeout(45000),...(signal?[signal]:[])]);
 const before=await assertGoObservationArtifactsUnchanged({backend,session,signal}),labels=before.Config.Labels;
 if(labels['dev.worlds.native-only']!=='go-evaluation-v1'||labels['dev.worlds.go-source-coordinates']!=='1'||labels['dev.worlds.go-repository-effects']!=='1')fail();
 const raw=[];for(const [index,file] of ['/pw-go-compiler-facts.json','/pw-go-dependency-facts.json','/pw-go-repository-effects.json'].entries()){signal?.throwIfAborted();raw.push(await backend.run(['exec',session.receipt.name,'cat',file],{signal,timeout:15000,maxBuffer:index===0?16*1024*1024:8*1024*1024}));}
 if(raw.some((r,index)=>typeof r!=='string'||Buffer.byteLength(r)>(index===0?16*1024*1024:8*1024*1024)))fail();
 let facts=JSON.parse(raw[0]);
 if(labels['dev.worlds.go-instantiated-effects']!==undefined){if(labels['dev.worlds.go-instantiated-effects']!=='1')fail();const sidecar=await backend.run(['exec',session.receipt.name,'cat','/pw-go-instantiated-effects.json'],{signal,timeout:15000,maxBuffer:12582912});facts=mergeGoInstantiationSidecar(facts,JSON.parse(sidecar));}
 const sourceFiles=await readGoCompilerSourceFiles({backend,session,capability:labels['dev.worlds.go-compiler-source-files'],signal});
 const dependency=JSON.parse(raw[1]),inventoryDigest=hash(raw[0]);
 if(facts.kind!=='GoCompilerSourceFacts'||facts.version!==4||facts.causalCompleteness!==false||facts.sourceCoordinates?.scope!=='physical-file-utf8-v1'||facts.compiler!==demand.request.compiler||facts.target!==demand.request.target||session.receipt.revision!==demand.request.revision||dependency.buildIdentityScope!=='complete-original-source-build-v2'||dependency.buildDigest!==demand.request.buildDigest||goSourceInventoryDigest(facts.sourceDigests)!==demand.request.sourceInventoryDigest)fail();
 const repository=readGoRepositoryEffects(raw[2],{facts,compilerFactsDigest:inventoryDigest,dependencyRaw:raw[1],policyDigest:goEffectsPolicyDigest,adapterDigest:goRepositoryAdapterDigest});
 const evaluationNative=readGoEvaluationProvenance(facts,{capability:labels['dev.worlds.go-evaluation-provenance'],policyDigest:goEvaluationPolicyDigest,dependency,repository});
 assertGoEvaluationDemandBinding(demand,{facts,dependency,repository,imageLabel:labels['dev.worlds.go-evaluation-demand']});
 const dependencyEffects=projectGoDependencyEffects(dependency,[...facts.calls,...repositoryDependencyAuditCalls(repository)],inventoryDigest);
 const admittedIds=new Set(dependencyEffects.functions.map(f=>f.id));
 const requestedInstanceOwners=[...demand.request.actuals.map(a=>a.owner),...(demand.request.summaries??[]).map(s=>s.ref.function)];
 const reachableInstances=new Set(facts.callInstantiationIndex?goInstantiatedProjectionRoots(facts.callInstantiationIndex,facts.instantiatedEffects,facts.sourceDigests,requestedInstanceOwners,facts.evaluationProvenance?.expressions??[],[...(demand.request.summaries??[]).flatMap(s=>s.instance?[s.instance.instanceId]:[]),...demand.request.actuals.flatMap(a=>[a.instanceContext?.caller?.instanceId,a.instanceContext?.callee?.instanceId].filter(Boolean))],facts.literalCallables).instanceIds:[]);
 const instancePriorityRoots=goInstantiatedDeclarationPriorityRoots(facts.callInstantiationIndex,reachableInstances,repository);
 const repositoryEffects=projectGoRepositoryEffects(repository,dependencyEffects,facts.calls.filter(c=>c.kind==='direct').map(c=>c.target),undefined,undefined,instancePriorityRoots);
 const symbols=new Set(facts.symbols.map(s=>s.id)),unresolvedCalls=facts.calls.filter(c=>c.kind!=='builtin'&&(c.kind!=='direct'||!symbols.has(c.target)));
 const projectDependencies=(sites=[])=>projectGoDependencyInventory(raw[1],{compiler:facts.compiler,target:facts.target,compilerFactsDigest:inventoryDigest,admittedFunctionIds:admittedIds,unresolvedCalls:[...unresolvedCalls,...sites.filter(site=>!symbols.has(site.target)).map(site=>({kind:'direct',target:site.target})),...repositoryDependencyAuditCalls(repositoryEffects),...repositoryEffects.functions.map(f=>({kind:'direct',target:f.id}))]});
 let dependencyInventory=projectDependencies();
 const effects=combineGoEffects(dependencyInventory.effects,repositoryEffects);
 const owners=new Set([...demand.request.actuals.map(a=>a.owner),...(demand.request.summaries??[]).map(s=>s.ref.function)].filter(o=>symbols.has(o)));
 const reader=createGoBindingShardReader({facts,signal,read:(descriptors,{signal:active})=>backend.run(['exec',session.receipt.name,'cat',...descriptors.map(d=>'/pw-go-binding-shards/'+d.digest.slice(7)+'.json')],{signal:active,timeout:15000,maxBuffer:descriptors.reduce((n,d)=>n+d.bytes,0)+256})});
 const select=()=>selectGoBindingShards({facts,initialOwners:[...owners],observedCalls:[],effects,deriveWrites:deriveGoInputCallWrites,reader,signal,nativeCompilerDigest:inventoryDigest});
 let selection=await select();
 const fullBundle=()=>{
  const loaded=new Set(selection.bundle.loaded.map(row=>row.digest)),unread=new Map(selection.bundle.unread.map(row=>[row.digest,row.reason]));
  const required=[...reader.descriptors.keys()].sort();
  for(const digest of required)if(!loaded.has(digest)&&!unread.has(digest))unread.set(digest,'budget');
  const active=new Set(facts.directState.accesses.filter(a=>a.mode!=='write').map(a=>a.variable));
  for(const site of selection.allLoadedSites)for(const input of goBindingActualInputs(site))for(const variable of input.packageRoots)active.add(variable);
  const aliases=new Map();for(const alias of facts.directState.aliases??[])for(const [from,to] of [[alias.from,alias.to],[alias.to,alias.from]]){const values=aliases.get(from)??[];values.push(to);aliases.set(from,values);}
  const pending=[...active];for(let i=0;i<pending.length;i++)for(const id of aliases.get(pending[i])??[])if(!active.has(id)){active.add(id);pending.push(id);}
  const unreadWriterCandidates=selection.bundle.index.packageRootWriters.filter(b=>active.has(b.variable)&&b.shards.some(id=>unread.has(id))).map(({owner,variable,shards})=>({owner,variable,shards})).sort((a,b)=>Buffer.compare(Buffer.from(JSON.stringify([a.owner,a.variable])),Buffer.from(JSON.stringify([b.owner,b.variable]))));
  return {...selection.bundle,unreadWriterCandidates,required,unread:[...unread].sort(([a],[b])=>a<b?-1:1).map(([digest,reason])=>({digest,reason}))};
 };
 const makeAuthority=()=>{dependencyInventory=projectDependencies(selection.allLoadedSites);const value={kind:'GoNativeCompilerAuthority',version:1,scope:'typed-source-facts-only',causalCompleteness:false,...(facts.callInstantiationIndex?{callInstantiationIndex:facts.callInstantiationIndex}:{}),revision:demand.request.revision,image:session.receipt.image,compiler:facts.compiler,target:facts.target,sourceCoordinates:facts.sourceCoordinates,sourceDigests:facts.sourceDigests,inventoryDigest,executionModes:facts.executionModes,selectedOwners:[...selection.selected].sort(),symbols:facts.symbols,calls:facts.calls,gaps:facts.gaps,directState:facts.directState,callBindingShards:fullBundle(),inputCallWrites:selection.inputCallWrites,resultCallWrites:selection.resultCallWrites,unresolvedCallIndices:facts.calls.flatMap((c,i)=>c.kind!=='builtin'&&(c.kind!=='direct'||!symbols.has(c.target))?[i]:[]),dependencyInventory,repositoryEffects};value.declarationIdentities=projectGoDeclarationIdentities(repository,instancePriorityRoots,value);if(facts.instantiatedEffects)value.instantiatedEffects=normalizeGoInstantiatedEffects(facts.instantiatedEffects,value);if(facts.literalCallables){value.literalCallables=normalizeGoLiteralCallables(facts.literalCallables,value);verifiedGoLiteralEvaluationDelivery(value);}if(facts.literalCallables&&evaluationNative){const requested=evaluationNative.caller.expressions.filter(e=>demand.request.actuals.some(a=>a.fileDigest===e.sourceDigest&&a.owner===e.call.owner&&a.path===e.call.path&&a.target===e.call.target&&a.startOffset===e.call.startOffset&&a.endOffset===e.call.endOffset&&a.actualIndex===e.actualIndex));const selected=projectGoEvaluationProvenance({...evaluationNative,caller:{...evaluationNative.caller,expressions:requested}},{...value,version:8},selection.allLoadedSites,facts.literalCallables,p=>goNativeCompilerAuthorityFits({...value,evaluationProvenance:p.evaluationProvenance,literalCallables:p.literalCallables}));if(selected.evaluationProvenance){value.evaluationProvenance=selected.evaluationProvenance;value.literalCallables=selected.literalCallables;}}if(value.callInstantiationIndex)value.nominatedInstanceRoots=createGoNominatedInstanceRoots(value,demand.request);return validateGoNativeCompilerAuthority(encodeGoNativeCompilerAuthority(value));};
 const indexFor=(authority,authorityWire)=>indexGoCompilerSupplementUnits({sourceFiles,instantiatedEvaluationSummaryDemandReceipts:facts.instantiatedEvaluationSummaryDemandReceipts,authenticatedAcquisition:true,compilerRaw:raw[0],dependencyRaw:raw[1],repositoryRaw:raw[2],baseline:authority,baselineWire:authorityWire,sites:selection.allLoadedSites,capabilities:{evaluation:labels['dev.worlds.go-evaluation-provenance'],carrier:labels['dev.worlds.go-carrier-flow'],argumentCopies:labels['dev.worlds.go-argument-copies']},policyDigests:{evaluation:goEvaluationPolicyDigest,carrier:goCarrierPolicyDigest},writerAuthority:{shards:selection.bundle.loaded}});
 let authority=makeAuthority(),authorityWire=encodeGoNativeCompilerAuthority(authority),index=indexFor(authority,authorityWire);
 const prerequisites=goEvaluationPrerequisiteOwners(index);for(const row of prerequisites.owners)owners.add(row.owner);
 if([...owners].some(o=>!selection.selected.has(o))){selection=await select();authority=makeAuthority();authorityWire=encodeGoNativeCompilerAuthority(authority);index=indexFor(authority,authorityWire);}
 const after=await assertGoObservationArtifactsUnchanged({backend,session,signal});if(after.Id!==before.Id||after.Image!==before.Image||assuranceDigest(after.Config.Labels)!==assuranceDigest(labels))fail();
 assertGoEvaluationDemandPublishedInstances(demand,authority,goEvaluationSummaryDemandReceipts(demand,{facts,dependency,repository}));
 const evaluationAcquisition={version:demand.request.version,request:demand.request,digest:demand.digest,receipt:facts.evaluationDemand,summaryReceipts:goEvaluationSummaryDemandReceipts(demand,{facts,dependency,repository}),nativeInventories:{compiler:inventoryDigest,dependency:hash(raw[1]),repository:hash(raw[2])}};
 // Read inside the same unchanged session as the facts it describes. An image
 // without the collector simply carries no record and is never inherited.
 let buildInputs;
 if(labels['dev.worlds.go-build-inputs']!==undefined){
  if(labels['dev.worlds.go-build-inputs']!=='1')fail();
  const rawInputs=await backend.run(['exec',session.receipt.name,'cat','/pw-go-build-inputs.json'],{signal,timeout:15000,maxBuffer:16*1024*1024});
  // A malformed or incomplete record only forgoes later reuse of this build.
  try{buildInputs=createGoBuildInputRecord(JSON.parse(rawInputs),{revision:demand.request.revision,buildDigest:dependency.buildDigest});requireBuildInputSources(buildInputs,facts.sourceDigests);}catch{buildInputs=undefined;}
  const final=await assertGoObservationArtifactsUnchanged({backend,session,signal});if(final.Id!==before.Id||final.Image!==before.Image)fail();
 }
 return {authority,authorityWire,index,evaluationAcquisition,...(buildInputs?{buildInputs}:{})};
}
