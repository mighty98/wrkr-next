import {createHash} from 'node:crypto';
import {assuranceDigest,canonicalAssuranceJson} from './assurance-json.mjs';
const fail=reason=>{throw Error(`Invalid owned Go application build premise${reason?`: ${reason}`:''}`);};
const hash=x=>typeof x==='string'&&/^sha256:[a-f0-9]{64}$/u.test(x);
const exact=(x,keys)=>x&&typeof x==='object'&&!Array.isArray(x)&&Object.keys(x).length===keys.length&&keys.every(k=>Object.hasOwn(x,k));
const same=(a,b)=>canonicalAssuranceJson(a)===canonicalAssuranceJson(b);
const text=x=>typeof x==='string'&&x.length>0&&Buffer.byteLength(x)<=2048&&!/[\0\r\n]/u.test(x);
export const goApplicationBuildLimitations=Object.freeze(['external-linker-semantics-unmodeled','native-startup-effects-unmodeled','original-source-and-instrumented-application-distinct','process-memory-and-external-state-unobserved']);
/** This is the existing immutable OCI source receipt identity, deliberately
 * retaining its historical insertion-ordered frame. It is not authentication. */
export function sourceBuildReceiptIdentity(receipt){
 if(receipt?.kind!=='SourceBuildReceipt'||!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(receipt.revision??'')||!['sourceDigest','patchDigest','dockerfileDigest','effectiveSourceDigest','image'].every(k=>hash(receipt[k]))||receipt.baseImagesPinned!==true||!Array.isArray(receipt.baseImages)||!receipt.baseImages.length||receipt.baseImages.length>128||receipt.baseImages.some(x=>!text(x)||x!=='scratch'&&!/@sha256:[a-f0-9]{64}$/u.test(x)))fail();
 const body={kind:receipt.kind,revision:receipt.revision,sourceDigest:receipt.sourceDigest,patchDigest:receipt.patchDigest,dockerfileDigest:receipt.dockerfileDigest,baseImages:[...receipt.baseImages].sort(),baseImagesPinned:true,effectiveSourceDigest:receipt.effectiveSourceDigest,image:receipt.image};
 return 'sha256:'+createHash('sha256').update(JSON.stringify(body)).digest('hex');
}
export function deriveGoApplicationOriginalBuild(compilerCalls,sourceTrace){
 const d=compilerCalls?.dependencyInventory,b=d?.build;
 const buildIdentityScope=d?.buildIdentityScope===undefined?'unavailable-original-build-identity-v1':d.buildIdentityScope;
 if(!d||!b||!hash(compilerCalls.inventoryDigest)||d.effects?.compilerFactsDigest!==compilerCalls.inventoryDigest||!['inventoryDigest','buildDigest'].every(k=>hash(d[k])))fail('compiler inventory join');
 if(!['configurationDigest','goFlagsDigest'].every(k=>hash(b[k]))||!exact(b.toolchain,['go','compile','link'])||!Object.values(b.toolchain).every(hash))fail('compiler build recipe');
 if(!text(d.compiler)||d.compiler!==compilerCalls.compiler||sourceTrace?.compiler!==`go version ${d.compiler} ${b.goos}/${b.goarch}`)fail('compiler coordinate join');
 if(!text(d.target))fail('compiler target');
 if(!text(buildIdentityScope))fail('compiler build identity scope');
 if(!hash(sourceTrace?.sourceInventoryDigest))fail('source inventory digest');
 if(!Array.isArray(b.recipeFlags)||b.recipeFlags.length>64||b.recipeFlags.some(x=>!text(x)))fail('compiler recipe flags');
 return {compiler:d.compiler,target:d.target,compilerFactsDigest:compilerCalls.inventoryDigest,dependencyInventoryDigest:d.inventoryDigest,buildDigest:d.buildDigest,buildIdentityScope,sourceInventoryDigest:sourceTrace.sourceInventoryDigest,configurationDigest:b.configurationDigest,goFlagsDigest:b.goFlagsDigest,recipeFlagsDigest:assuranceDigest(b.recipeFlags),toolchain:{...b.toolchain}};
}
function verifyCoverageJoin(execution,value,sourceTrace){
 if(!execution||execution.kind!=='GoSourceExecutionWindow'||execution.version!==1||execution.scope!=='request-window-not-exclusive-causality'||execution.nativeParity!=='requires-independent-native-observation'||execution.instrumentationDigest!==value.instrumentation.coverage||execution.sessionId!==value.sessionId||execution.image!==value.image||execution.revision!==value.revision||!hash(execution.requestDigest)||sourceTrace&&(execution.requestDigest!==sourceTrace.requestDigest||execution.compiler!==sourceTrace.compiler))fail();
}
/** Strict shape and joins only. Caller must authenticate the adapter artifact
 * and the live runtime/materialization observation that produced this row. */
export function verifyGoApplicationBuildPremise(value,expected={}){
 if(!exact(value,['kind','version','scope','sessionId','containerId','image','revision','capsuleDigest','sourceBuild','application','originalBuild','instrumentation','observationArtifactsDigest','nativeEffectsComplete','limitations','digest'])||value.kind!=='GoApplicationBuildPremise'||value.version!==1||value.scope!=='owned-go-application-build-v1'||!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u.test(value.sessionId??'')||!/^[a-f0-9]{64}$/u.test(value.containerId??'')||!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(value.revision??'')||!['image','capsuleDigest','observationArtifactsDigest','digest'].every(k=>hash(value[k]))||value.nativeEffectsComplete!==false||!same(value.limitations,goApplicationBuildLimitations)||Buffer.byteLength(JSON.stringify(value))>16384)fail();
 const s=value.sourceBuild;if(!exact(s,['sourceReceiptDigest','sourceDigest','effectiveSourceDigest','patchDigest','recipeScope','recipeDigest','baseImages'])||s.recipeScope!=='emitted-source-build-recipe'||!['sourceReceiptDigest','sourceDigest','effectiveSourceDigest','patchDigest','recipeDigest'].every(k=>hash(s[k]))||!Array.isArray(s.baseImages)||new Set(s.baseImages).size!==s.baseImages.length||!same([...s.baseImages].sort(),s.baseImages))fail();
 if(sourceBuildReceiptIdentity({kind:'SourceBuildReceipt',revision:value.revision,sourceDigest:s.sourceDigest,patchDigest:s.patchDigest,dockerfileDigest:s.recipeDigest,baseImages:s.baseImages,baseImagesPinned:true,effectiveSourceDigest:s.effectiveSourceDigest,image:value.image})!==s.sourceReceiptDigest)fail();
 const a=value.application;if(!exact(a,['path','bytes','digest'])||a.path!=='/worlds-app'||!Number.isSafeInteger(a.bytes)||a.bytes<1||a.bytes>2147483648||!hash(a.digest))fail();
 const b=value.originalBuild;if(!exact(b,['compiler','target','compilerFactsDigest','dependencyInventoryDigest','buildDigest','buildIdentityScope','sourceInventoryDigest','configurationDigest','goFlagsDigest','recipeFlagsDigest','toolchain'])||!['compiler','target','buildIdentityScope'].every(k=>text(b[k]))||!['compilerFactsDigest','dependencyInventoryDigest','buildDigest','sourceInventoryDigest','configurationDigest','goFlagsDigest','recipeFlagsDigest'].every(k=>hash(b[k]))||!exact(b.toolchain,['go','compile','link'])||!Object.values(b.toolchain).every(hash))fail();
 if(!exact(value.instrumentation,['trace','coverage'])||!Object.values(value.instrumentation).every(hash))fail();
 const {digest,...body}=value;if(assuranceDigest(body)!==digest)fail();
 for(const key of ['sessionId','containerId','image','revision','capsuleDigest'])if(expected[key]!==undefined&&value[key]!==expected[key])fail();
 if(expected.compilerCalls||expected.sourceTrace){if(!same(b,deriveGoApplicationOriginalBuild(expected.compilerCalls,expected.sourceTrace))||value.instrumentation.trace!==expected.sourceTrace.instrumentationDigest)fail();}
 if(expected.sourceExecution!==undefined)verifyCoverageJoin(expected.sourceExecution,value,expected.sourceTrace);
 return Object.freeze(structuredClone(value));
}
