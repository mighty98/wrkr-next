import {validateGoDeclarationIdentities} from './go-declaration-identities.mjs';
import {validateGoSliceValues} from './go-slice-values.mjs';
import {validateGoCallableReturns} from './go-callable-return.mjs';
import {assuranceDigest,canonicalAssuranceJson} from './assurance-json.mjs';
import {validateGoClosureCaptures} from './go-closure-captures.mjs';
import {goCallableDeclarationAuthority,goCallableInstanceKey} from './go-call-instantiation.mjs';
import {goInstantiatedDeclarationRecords,validateGoInstantiatedEffects} from './go-instantiated-effects.mjs';
const fail=()=>{throw Error('Invalid source-bound Go literal callable authority');};
const exact=(v,keys)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const hash=v=>typeof v==='string'&&/^sha256:[a-f0-9]{64}$/.test(v);
const same=(a,b)=>canonicalAssuranceJson(a)===canonicalAssuranceJson(b);
const text=v=>typeof v==='string'&&v.length>0&&Buffer.byteLength(v)<=4096&&!/[\0\r\n]/.test(v);
const relative=v=>text(v)&&!v.startsWith('/')&&!v.includes('\\')&&v.split('/').every(p=>p&&p!=='.'&&p!=='..');
const range=v=>exact(v,['startOffset','endOffset','digest'])&&Number.isSafeInteger(v.startOffset)&&v.startOffset>=0&&Number.isSafeInteger(v.endOffset)&&v.endOffset>v.startOffset&&hash(v.digest);
const identityKeys=['parentInstanceId','package','packageSourceDigest','path','fileDigest','literal','body','signatureTypeKey','signatureTypeKeys','captureDigest'];
const rawKeys=['literalId',...identityKeys,'captures','evaluation'];
export function goLiteralCallableId(record){return assuranceDigest(Object.fromEntries(identityKeys.map(key=>[key,record[key]])));}
function authority(context){
 const overlay=validateGoInstantiatedEffects(context.instantiatedEffects,context),ordinaryParents=new Set(context.callInstantiationIndex.instances.filter(row=>!row.instance.symbolic&&!row.instance.bindings.length&&!row.instance.functionTypeArguments.length&&!row.instance.receiverTypeArguments.length).map(row=>row.id)),parents=new Map(overlay.records.map(row=>[row.instanceId,row])),identities=new Map(overlay.records.map(row=>[row.instanceId,row]));
 const originalDeclarations=goInstantiatedDeclarationRecords(context);if(context.declarationIdentities)for(const {ref,record}of validateGoDeclarationIdentities(context.declarationIdentities,context).records){const k=canonicalAssuranceJson([ref.domain,ref.authority,ref.function]),prior=originalDeclarations.get(k);if(prior&&!same(prior,record))fail();originalDeclarations.set(k,record);}
 const declarations=new Map();for(const [key,record]of originalDeclarations){const [domain,authority,functionId]=JSON.parse(key),rows=declarations.get(functionId)??[];rows.push({ref:{domain,authority,function:functionId},record});declarations.set(functionId,rows);}
 const scope={compiler:context.compiler,target:context.dependencyInventory.target,buildDigest:overlay.buildDigest,sourceInventoryDigest:overlay.sourceInventoryDigest,sourceDigests:context.sourceDigests};
 for(const entry of context.callInstantiationIndex.instances){if(identities.has(entry.id)||entry.instance.symbolic)continue;const matches=declarations.get(entry.instance.origin)??[];if(matches.length!==1)continue;const {ref,record}=matches[0],instanceDigest=goCallableInstanceKey(entry,scope,{...ref,authority:goCallableDeclarationAuthority(ref,record)}),identity={instanceId:entry.id,instanceDigest,ref,effect:record,evaluation:null};identities.set(entry.id,identity);if(ordinaryParents.has(entry.id))parents.set(entry.id,identity);}
 return {overlay,bodyIdentities:new Set(overlay.records.map(row=>row.instanceDigest)),ordinaryParents,parents,identities,descriptors:new Map(context.callInstantiationIndex.instances.map(row=>[row.id,row.instance])),expressions:context.evaluationProvenance?.expressions??[],types:new Map(context.callInstantiationIndex.types.map(row=>[row.id,row.type]))};
}
/** Exact declaration-bound identity only. These rows do not grant callable
 * effects or body availability; consumers must resolve those independently. */
export function goLiteralCallableIdentityParents(context){return authority(context).parents;}

function header(value,kind){
 if(value?.kind!==kind||value.version!==1||!Array.isArray(value.records)||value.records.length>2048||!Array.isArray(value.omitted)||value.omitted.length>4096||value.omitted.some(id=>!hash(id))||new Set(value.omitted).size!==value.omitted.length||!Array.isArray(value.unknowns)||value.unknowns.length>256||value.unknowns.some(v=>!text(v))||Buffer.byteLength(canonicalAssuranceJson(value))>8*1024*1024)fail();
}
function recordIdentity(row,state){
 if(!hash(row.literalId)||row.literalId!==goLiteralCallableId(row)||!hash(row.parentInstanceId)||!text(row.package)||!hash(row.packageSourceDigest)||!relative(row.path)||!hash(row.fileDigest)||!range(row.literal)||!range(row.body)||row.body.startOffset<=row.literal.startOffset||row.body.endOffset!==row.literal.endOffset||!hash(row.signatureTypeKey)||!hash(row.captureDigest)||assuranceDigest(row.captures)!==row.captureDigest)fail();
 const parent=state.parents.get(row.parentInstanceId);if(!parent)return null;
 const effect=parent.effect;
 if(effect.package!==row.package||effect.packageSourceDigest!==row.packageSourceDigest||effect.path!==row.path||effect.fileDigest!==row.fileDigest||row.literal.startOffset<effect.startOffset||row.literal.endOffset>effect.endOffset)fail();
 const ordinary=state.ordinaryParents.has(row.parentInstanceId)?state.expressions.filter(e=>e.call.callerInstanceDigest===undefined&&e.call.owner===parent.ref.function&&e.call.path===row.path&&e.sourceDigest===row.fileDigest):[];
 const containers=[...(parent.evaluation?[parent.evaluation]:[]),...ordinary,...(state.literalRecords??[]).filter(other=>other.parentInstanceId===row.parentInstanceId&&other.literalId!==row.literalId&&range(other.body)&&other.body.startOffset<row.literal.startOffset&&other.body.endOffset>=row.literal.endOffset).map(other=>other.evaluation).filter(e=>Array.isArray(e?.nodes))];
 const nodes=containers.flatMap(e=>e.nodes).filter(n=>n.kind==='stored-function'&&n.source.startOffset===row.literal.startOffset&&n.source.endOffset===row.literal.endOffset);
 if(!nodes.length)return null;
 if(nodes.some(node=>node.typeKey!==row.signatureTypeKey||node.closure?.literalId!==row.literalId||!same(node.closure,nodes[0].closure)))fail();
 const {literalId:_,...captures}=nodes[0].closure;if(!same(captures,row.captures))fail();
 validateGoClosureCaptures(row.captures,{owner:parent.ref.function,source:nodes[0].source,types:[...state.types].map(([id,type])=>({id,type}))});
 const signature=state.types.get(row.signatureTypeKey);
 if(signature?.kind!=='signature'||!same(row.signatureTypeKeys,{receiver:null,parameters:signature.parameters,results:signature.results,variadic:signature.variadic}))fail();
 return parent;
}
/** Literal authority is separate from declaration effects. Missing parent or
 * nested specialization is an explicit omission, never declaration fallback. */
export function normalizeGoLiteralCallables(raw,context){
 if(!exact(raw,['kind','version','records','omitted','unknowns']))fail();header(raw,'GoNativeLiteralCallables');
 const state=authority(context);state.literalRecords=raw.records;
 // Only final selected, source-bound caller forests may anchor ordinary literals.
 // Native omitted forests are deliberately absent from this context.
 for(const row of raw.records){const parent=state.parents.get(row.parentInstanceId);if(!parent||!state.ordinaryParents.has(row.parentInstanceId))continue;for(const e of state.expressions){if(e.call.callerInstanceDigest!==undefined||e.call.owner!==parent.ref.function||e.call.path!==row.path||e.sourceDigest!==row.fileDigest)continue;for(const n of e.nodes??[]){if(n.kind!=='stored-function'||n.source.startOffset!==row.literal?.startOffset||n.source.endOffset!==row.literal?.endOffset||n.typeKey!==row.signatureTypeKey||!n.closure)continue;const {literalId,...captures}=n.closure;if(!same(captures,row.captures))continue;if(literalId!==undefined&&literalId!==row.literalId)fail();n.closure={...captures,literalId:row.literalId};}}}
 const seen=new Set(),prepared=[],omitted=new Set(raw.omitted),perParent=new Map();
 for(const row of raw.records){if(!exact(row,rawKeys)||seen.has(row.literalId))fail();seen.add(row.literalId);const parent=recordIdentity(row,state);if(!parent){omitted.add(row.literalId);continue;}
  const count=(perParent.get(row.parentInstanceId)??0)+1;if(count>64)fail();perParent.set(row.parentInstanceId,count);
  const parentInstanceDigest=parent.instanceDigest,literalDigest=assuranceDigest({literalId:row.literalId,parentInstanceDigest,buildDigest:state.overlay.buildDigest,sourceInventoryDigest:state.overlay.sourceInventoryDigest});
  prepared.push({...row,parentInstanceDigest,literalDigest});
 }
 const instances=new Map([...state.identities].map(([id,row])=>[id,row.instanceDigest])),literals=new Map(prepared.map(row=>[row.literalId,row.literalDigest])),missing=Symbol('missing literal target');
 const remap=(v,depth=0)=>{if(depth>64)fail();if(Array.isArray(v))return v.map(x=>remap(x,depth+1));if(!v||typeof v!=='object')return v;const result={};for(const [key,value]of Object.entries(v)){if(key==='instanceId'||key==='callerLiteralId'){const digest=(key==='instanceId'?instances:literals).get(value);if(!digest)throw missing;result[key==='instanceId'?'instanceDigest':'callerLiteralDigest']=digest;}else if(key==='callerInstanceId'||key==='callerInstanceDigest')fail();else result[key]=remap(value,depth+1);}return result;};
 const records=[];for(const row of prepared){try{const evaluation=remap(row.evaluation);for(const node of evaluation.nodes??[])if(node.kind==='call-result'&&node.call?.instanceDigest&&!state.bodyIdentities.has(node.call.instanceDigest))node.unknowns=[...new Set([...node.unknowns,'evaluation-callee-instance-association-unverified'])];records.push({...row,evaluation});}catch(error){if(error!==missing)throw error;omitted.add(row.literalId);}}
 state.literalRecords=records;let changed=true;while(changed){changed=false;for(let i=records.length-1;i>=0;i--)if(!recordIdentity(records[i],state)){omitted.add(records[i].literalId);records.splice(i,1);changed=true;}}
 return validateGoLiteralCallables({kind:'GoLiteralCallables',version:1,buildDigest:state.overlay.buildDigest,sourceInventoryDigest:state.overlay.sourceInventoryDigest,records,omitted:[...omitted].sort(),unknowns:[...raw.unknowns,...(omitted.size?['literal-callable-authority-omitted']:[])]},context);
}
/** Identity/transport validation. Physical source, captured storage versions and
 * invocation effect transfer must still be independently admitted by Resolve. */
export function validateGoLiteralCallables(value,context){
 if(!exact(value,['kind','version','buildDigest','sourceInventoryDigest','records','omitted','unknowns']))fail();header(value,'GoLiteralCallables');
 const state=authority(context);state.literalRecords=value.records;if(value.buildDigest!==state.overlay.buildDigest||value.sourceInventoryDigest!==state.overlay.sourceInventoryDigest)fail();
 const seen=new Set(),counts=new Map(),instances=new Map([...state.identities.values()].map(row=>[row.instanceDigest,row]));
 for(const row of value.records){if(!exact(row,[...rawKeys,'parentInstanceDigest','literalDigest'])||seen.has(row.literalId)||value.omitted.includes(row.literalId))fail();seen.add(row.literalId);const parent=recordIdentity(row,state);if(!parent||row.parentInstanceDigest!==parent.instanceDigest||row.literalDigest!==assuranceDigest({literalId:row.literalId,parentInstanceDigest:row.parentInstanceDigest,buildDigest:value.buildDigest,sourceInventoryDigest:value.sourceInventoryDigest}))fail();const count=(counts.get(row.parentInstanceId)??0)+1;if(count>64)fail();counts.set(row.parentInstanceId,count);
  const e=row.evaluation;if(!exact(e,['evaluationVersion','controlFlow','storageAssignments','parameterTypes','resultTypes','signatureTypeKeys','roots','nodes','syntaxCoverage','unknowns',...(e.callableReturns===undefined?[]:['callableReturns']),...(e.sliceValues===undefined?[]:['sliceValues'])])||e.evaluationVersion!==5||!same(e.signatureTypeKeys,row.signatureTypeKeys)||!Array.isArray(e.nodes)||e.nodes.length>256||!Array.isArray(e.roots)||e.roots.length>256||!Array.isArray(e.parameterTypes)||!Array.isArray(e.resultTypes)||e.parameterTypes.length!==row.signatureTypeKeys.parameters.length||e.resultTypes.length!==row.signatureTypeKeys.results.length||[...e.parameterTypes,...e.resultTypes].some(t=>!text(t))||!['complete','partial'].includes(e.syntaxCoverage)||!Array.isArray(e.unknowns)||e.unknowns.length>256||e.unknowns.some(x=>!text(x))||e.syntaxCoverage==='partial'&&!e.unknowns.length)fail();
  if(e.callableReturns!==undefined)validateGoCallableReturns(e.callableReturns,e,context.callInstantiationIndex.types,context.dependencyInventory,context);
  if(e.sliceValues!==undefined)validateGoSliceValues(e.sliceValues,e,context.callInstantiationIndex.types,parent.ref.function);
  for(const node of e.nodes){if(node.kind==='call-result'){const call=node.call;if(!call||call.callerLiteralDigest!==row.literalDigest||call.callerInstanceDigest!==undefined||call.callerLiteralId!==undefined||call.instanceId!==undefined||call.owner!==parent.ref.function)fail();if(call.instanceDigest!==undefined){const target=instances.get(call.instanceDigest);if(target?.ref.function!==call.target)fail();if(!state.bodyIdentities.has(call.instanceDigest)&&!node.unknowns?.includes('evaluation-callee-instance-association-unverified'))fail();const signature=state.descriptors.get(target.instanceId)?.signature;if(!signature)fail();if(node.resultTypeKeys!==undefined){if(!same(node.resultTypeKeys,signature.results))fail();}else if(node.resultIndex===0&&(signature.results.length!==1||node.typeKey!==signature.results[0]))fail();if(node.receiverAdjustment&&node.receiverAdjustment.receiverTypeKey!==signature.receiver)fail();}}
   if(node.kind==='capture-read'){const capture=row.captures.captures.find(c=>c.object.id===node.captureObjectId);if(!capture||capture.typeKey!==node.typeKey||!same(capture.declaration,node.declaration)||!capture.uses.some(use=>same(use,node.source)))fail();}}
 }
 return value;
}
