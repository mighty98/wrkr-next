import {verifyGoEvaluationControlFlow} from '../../../worlds-contracts/src/go-evaluation-control-flow.mjs';
import {validateGoNativeCompilerAuthority} from '@thewrkr/worlds-contracts/go-native-evaluation-observation';
import {completedCompilerClosure} from '@thewrkr/worlds-contracts/compiler-evidence-closure';
import {createHash} from 'node:crypto';
import {assuranceDigest,canonicalAssuranceJson} from '@thewrkr/worlds-contracts/assurance-json';
import {createCompilerSupplementBaselineValidator,validateCompilerSupplementManifest,validateCompilerEvidenceUnit,validateCompilerEvidenceSourceHeader} from '@thewrkr/worlds-contracts/compiler-evidence-supplement';
import {createGoEffectRegistry,goEffectRefKey} from '@thewrkr/worlds-worker/go/go-repository-effects';
import {verifyGoEvaluationForest,createGoEvaluationInstanceCallValidator,verifiedGoInstantiatedEvaluationDelivery} from '@thewrkr/worlds-worker/go/go-evaluation-provenance';
const fail=()=>{throw Error('Evaluation nominations lack exact retained compiler authority');};
const same=(a,b)=>canonicalAssuranceJson(a)===canonicalAssuranceJson(b);
const physicalSiteKey=c=>JSON.stringify([c.owner,c.path,c.target,c.startOffset,c.endOffset]);
const siteKey=c=>JSON.stringify([physicalSiteKey(c),c.callerInstanceDigest??null,c.instanceDigest??null]);
const summaryKey=ref=>JSON.stringify([goEffectRefKey(ref),ref.instanceDigest??null]);
const put=(map,key,value)=>{if(map.has(key)&&!same(map.get(key),value))fail();map.set(key,value);};
/** Internal scheduling view only. The executor must first authenticate every
 * batch as a member of the same sealed baseline node. No proof is installed or
 * baseline object changed; later native acquisition rechecks every nomination. */
export function goEvaluationNominationView(evidence,batches=[],closureGroups=[]){
 if(!Array.isArray(batches)||batches.length>32||!Array.isArray(closureGroups)||closureGroups.length>32)fail();
 const c=(evidence.compilerAuthority?validateGoNativeCompilerAuthority(evidence.compilerAuthority):evidence.compilerCalls),validateBinding=createCompilerSupplementBaselineValidator(evidence),objects=new Map(),headers=new Map(),outcomes=new Map();let bytes=0;
 for(const batch of batches){
  const manifest=validateCompilerSupplementManifest(batch.manifest);validateBinding(manifest.binding);
  for(const outcome of manifest.outcomes)if(outcomes.get(outcome.unitKey)?.status!=='admitted')outcomes.set(outcome.unitKey,{...outcome,manifestDigest:assuranceDigest(manifest),nativeIdentityDigest:assuranceDigest(manifest.binding.nativeIdentity),image:manifest.binding.image});
  if(!Array.isArray(batch.units)||!Array.isArray(batch.headers)||batch.units.length!==manifest.units.length||batch.headers.length!==manifest.headers.length)fail();
  for(const [members,rows,header]of [[batch.units,manifest.units,false],[batch.headers,manifest.headers,true]])for(let i=0;i<members.length;i++){
   const object=members[i],row=rows[i],raw=canonicalAssuranceJson(object);if((bytes+=Buffer.byteLength(raw))>16777216||assuranceDigest(object)!==row.payloadDigest||Buffer.byteLength(raw)!==row.payloadBytes||object.family!==row.family||object.source!==row.source)fail();
   if(header){validateCompilerEvidenceSourceHeader(object,manifest.binding.nativeIdentity);if(object.nativeUnitCount!==row.nativeUnitCount)fail();put(headers,JSON.stringify([object.family,object.source]),object);}
   else {validateCompilerEvidenceUnit(object,manifest.binding.nativeIdentity);if(object.unitKey!==row.unitKey||!same(object.requires,row.requires))fail();put(objects,object.unitKey,object);}
  }
 }
 // Only the shared private completed-group handle crosses this boundary.
 // Page arrays or caller asserted completeness never supply nomination inputs.
 for(const handle of closureGroups){const group=completedCompilerClosure(handle);validateBinding(group.binding);
  for(const object of [...group.headers,...group.units]){if((bytes+=Buffer.byteLength(canonicalAssuranceJson(object)))>16777216)fail();if(object.kind==='GoCompilerEvidenceSourceHeader'){validateCompilerEvidenceSourceHeader(object,group.binding.nativeIdentity);put(headers,JSON.stringify([object.family,object.source]),object);}else{validateCompilerEvidenceUnit(object,group.binding.nativeIdentity);put(objects,object.unitKey,object);}}
  for(const unitKey of group.rootUnitKeys)outcomes.set(unitKey,{unitKey,status:'admitted',groupDigest:handle.groupDigest,nativeIdentityDigest:assuranceDigest(group.binding.nativeIdentity),image:group.binding.image});
 }
 const symbols=new Map(c.symbols.map(s=>[s.id,s])),sites=new Map(),dependency=new Map((c.dependencyInventory.effects?.functions??[]).map(r=>[r.id,r])),repository=new Map([...c.repositoryEffects.functions,...c.repositoryEffects.dependencyExtensions].map(r=>[goEffectRefKey({domain:r.domain,authority:'repository-effects',function:r.id}),r]));
 const roots=new Map(c.repositoryEffects.rootRefs.map(r=>[r.function,r])),packages=new Map();
 for(const p of c.dependencyInventory.packages??[])put(packages,JSON.stringify(['dependency',p.importPath]),p);
 for(const p of c.repositoryEffects.repositoryPackages??[])put(packages,JSON.stringify(['repository',p.importPath]),p);
 const shards=[];for(const s of c.callBindingShards?.loaded??[])shards.push(s);
 for(const object of objects.values())if(object.family==='writer-authority'){
  const v=object.value;
  if(v.kind==='GoCompilerOwnerAuthority'){if(c.sourceDigests[v.symbol.path]!==v.fileDigest)fail();put(symbols,v.symbol.id,v.symbol);}
  if(v.kind==='GoBindingShardAuthority')shards.push({digest:v.digest,json:v.json});
  if(v.kind==='GoEffectPackageAuthority')put(packages,JSON.stringify([v.domain,v.package.importPath]),v.package);
  if(v.kind==='GoEffectRecordAuthority')put(v.ref.authority==='dependency-effects'?dependency:repository,v.ref.authority==='dependency-effects'?v.ref.function:goEffectRefKey(v.ref),v.record);
  if(v.kind==='GoEffectRootAuthority')put(roots,v.target,v.ref);
 }
 for(const s of shards){if('sha256:'+createHash('sha256').update(s.json).digest('hex')!==s.digest)fail();const shard=JSON.parse(s.json),owner=symbols.get(shard.owner);if(!owner||owner.path!==shard.path||c.sourceDigests[shard.path]!==shard.sourceDigest)fail();for(const site of shard.sites)put(sites,physicalSiteKey(site),site);}
 const registry=createGoEffectRegistry({...c.dependencyInventory.effects,functions:[...dependency.values()]},{...c.repositoryEffects,functions:[...repository.values()].filter(r=>r.domain==='repository'),dependencyExtensions:[...repository.values()].filter(r=>r.domain==='dependency'),rootRefs:[...roots.values()]});
 const sourceRecord=ref=>{const declaration={domain:ref.domain,authority:ref.authority,function:ref.function};const r=registry.resolve(declaration);if(!r)return;const p=packages.get(JSON.stringify([ref.domain,r.package]));if(!p||r.packageSourceDigest!==p.sourceDigest||!p.files.some(f=>f.path===r.path&&f.digest===r.fileDigest)||ref.domain==='repository'&&c.sourceDigests[r.path]!==r.fileDigest)return;return r;};
 const expressions=new Map((c.evaluationProvenance?.expressions??[]).map(e=>[JSON.stringify([siteKey(e.call),e.actualIndex]),{value:e,version:c.evaluationProvenance.version,policyDigest:c.evaluationProvenance.policyDigest}]));
 const summaries=new Map((c.evaluationProvenance?.summaries??[]).map(s=>[summaryKey(s.ref),{value:s,version:c.evaluationProvenance.version,policyDigest:c.evaluationProvenance.policyDigest}]));
 for(const summary of verifiedGoInstantiatedEvaluationDelivery(c))put(summaries,summaryKey(summary.ref),{value:summary,version:summary.evaluationVersion??4,policyDigest:c.evaluationProvenance?.policyDigest??evidence.evaluationAcquisition?.request?.policyDigest});
 for(const object of objects.values())if(object.family==='evaluation'){
  if(!headers.has(JSON.stringify(['evaluation',object.source])))fail();const v=object.value;
  put(object.source==='compiler'?expressions:summaries,object.source==='compiler'?JSON.stringify([siteKey(v.call),v.actualIndex]):summaryKey(v.ref),{value:v,version:object.capabilityVersion,policyDigest:headers.get(JSON.stringify(['evaluation',object.source])).header.policyDigest});
 }
 const forests=[],validateInstanceCall=createGoEvaluationInstanceCallValidator(c);let unavailableInstanceSummaries=0;
 for(const {value:e,version}of expressions.values()){
  validateInstanceCall(e.call);for(const node of e.nodes)if(node.kind==='call-result')validateInstanceCall(node.call);
  const owner=symbols.get(e.call.owner),site=sites.get(physicalSiteKey(e.call)),actual=site?.actuals[e.actualIndex];if(!owner||owner.path!==e.call.path||c.sourceDigests[e.call.path]!==e.sourceDigest||!actual||actual.type!==e.type||actual.startOffset!==e.nodes[e.rootNode]?.source.startOffset||actual.endOffset!==e.nodes[e.rootNode]?.source.endOffset)fail();
  verifyGoEvaluationForest(e.nodes,[e.rootNode],e.call.owner,undefined,version);forests.push(e.nodes);
 }
 for(const [summaryIdentity,{value:s,version}]of summaries){
  if(s.ref.instanceDigest){const overlay=c.instantiatedEffects?.records.find(row=>row.instanceDigest===s.ref.instanceDigest&&row.ref.domain===s.ref.domain&&row.ref.authority===s.ref.authority&&row.ref.function===s.ref.function);if(!overlay?.evaluation){summaries.delete(summaryIdentity);unavailableInstanceSummaries++;continue;}if(!same(overlay.evaluation,s))fail();}

  const r=sourceRecord(s.ref);if(!r||['path','fileDigest','bodyDigest','startOffset','endOffset','receiver'].some(k=>s[k]!==r[k]))fail();
  const forestRoots=s.evaluationVersion===5?[...s.roots.map(r=>r.node),...verifyGoEvaluationControlFlow(s,c.callInstantiationIndex.types),...s.controlFlow.returns.flatMap(r=>r.results)]:s.roots.flatMap(r=>r.guard===null?[r.node]:[r.node,r.guard]);
  verifyGoEvaluationForest(s.nodes,forestRoots,s.ref.function,s,version);forests.push(s.nodes);
 }
 return {forests,outcomes,unavailableInstanceSummaries,deliveredExpressions:[...expressions.values()],deliveredSummaries:[...summaries.values()],registry:{target:id=>{const b=registry.target(id);return b&&sourceRecord(b.ref)?b:undefined;},resolve:sourceRecord},bytes};
}
