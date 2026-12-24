import {lstat,readFile,readdir,realpath} from "node:fs/promises";
import {join} from "node:path";
import {assuranceDigest} from "@thewrkr/worlds";
import {compareBuildInputRecord,requireBuildInputSources,validateBuildInputRecord,type BuildInputTreeReader} from "@thewrkr/worlds/build-input-record";
import {grantGoSourceWorld,inheritedGoSourceWorld} from "../evidence/go-source-world.js";
import {isGoNativeCompilerEvidence,verifyGoCompilerEvidence} from "../evidence/go-native-compiler-authority.js";
import type {GoCompilerCallProjection,GoCompilerSemanticFacts} from "../evidence/go-compiler-calls.js";
import {compilerKnowledgeIdentity} from "./compiler-evidence-store.js";
import type {NerveEvaluationSupplementInput} from "../runtime/nerve-graph.js";
import type {CompilerEvidenceStore} from "./compiler-evidence-store.js";
import type {CompilerSupplementStore} from "./compiler-supplement-store.js";
import type {NativeEvaluationBaseline} from "./go-native-evaluation-acquisition.js";

type Scope={tenantId:string;repositoryId:string;revision:string};
/** Signed with the analysis: which base evidence this candidate reused and the
 * exact build-input record that made each admissible, or why it was refused. */
export interface InheritedStaticEvidence {
 kind:"InheritedStaticEvidence";version:1;scope:"go-native-static-evidence";baseRevision:string;revision:string;
 admitted:Array<{evidenceDigest:string;nodeReceiptDigest:string;buildDigest:string;buildInputRecordDigest:string}>;
 refused:Array<{evidenceDigest:string;reasons:string[]}>;
 supplementBaselines:string[];baseHistory:"complete"|"partial";
 /** Pre-execution proof only: base executions of the identical program used to
  * plan obligations. Never present on an analysis that can certify. */
 planning?:{scope:"pre-execution-proof-plan";runtimeKnowledge:string[];supplementBaselines:string[]};
}

/** Bytes and listings of one pinned checkout. Links and special files are
 * never followed; they read as changed inputs. */
export async function checkoutBuildInputTree(root:string):Promise<BuildInputTreeReader>{
 const base=await realpath(root);
 return {
  read:async path=>{try{const file=join(base,path),info=await lstat(file);if(!info.isFile())throw Error("Build input is not a regular file.");if(info.size>64*1024*1024)throw Error("Build input exceeds its read bound.");return await readFile(file);}catch(error){if((error as NodeJS.ErrnoException).code==="ENOENT")return null;throw error;}},
  list:async directory=>{try{return (await readdir(join(base,directory),{withFileTypes:true})).map(entry=>({name:entry.name,kind:entry.isSymbolicLink()?"other" as const:entry.isFile()?"file" as const:entry.isDirectory()?"directory" as const:"other" as const}));}catch(error){if((error as NodeJS.ErrnoException).code==="ENOENT")return null;throw error;}},
 };
}

/** Static native evidence settled for the base can stand for a candidate only
 * when the base build recorded its complete input set and the candidate tree
 * presents every one of those inputs byte for byte, with no new file that the
 * build's selectors would see. Evidence without a record, with unresolved
 * inputs, or with any difference is refused: the candidate acquires its own.
 * Admitted evidence keeps its sealed base provenance; only the grant lets it
 * speak for the candidate's identical build. */
export async function inheritBaseStaticEvidence(input:{compilerEvidence:CompilerEvidenceStore;compilerSupplements?:CompilerSupplementStore|undefined;scope:Scope;baseRevision:string;sourceAccessRef:string;root:string;planning:boolean;signal?:AbortSignal|undefined}):Promise<{record:InheritedStaticEvidence;natives:NativeEvaluationBaseline[];supplements:{facts:GoCompilerSemanticFacts[];inputs:NerveEvaluationSupplementInput[]};runtimeFacts:GoCompilerCallProjection[];baseScope:Scope}>{
 const {scope,baseRevision,signal}=input,baseScope={...scope,revision:baseRevision};
 const record:InheritedStaticEvidence={kind:"InheritedStaticEvidence",version:1,scope:"go-native-static-evidence",baseRevision,revision:scope.revision,admitted:[],refused:[],supplementBaselines:[],baseHistory:"complete"};
 const natives:NativeEvaluationBaseline[]=[],tree=await checkoutBuildInputTree(input.root),compared=new Map<string,Awaited<ReturnType<typeof compareBuildInputRecord>>>();
 let history:{status:string}|undefined;
 for await(const row of input.compilerEvidence.nativeEvidence(baseScope,input.sourceAccessRef,signal,progress=>{history=progress;})){
  const buildDigest=row.facts.dependencyInventory.buildDigest;
  if(row.buildInputs===undefined||row.evidence.source!==baseRevision){record.refused.push({evidenceDigest:row.evidenceDigest,reasons:["build-inputs-unrecorded"]});continue;}
  const inputs=validateBuildInputRecord(row.buildInputs);requireBuildInputSources(inputs,row.facts.sourceDigests);
  let result=compared.get(inputs.digest);if(!result){signal?.throwIfAborted();result=await compareBuildInputRecord(inputs,tree);compared.set(inputs.digest,result);}
  if(!result.equivalent||inputs.buildDigest!==buildDigest||inputs.revision!==baseRevision){record.refused.push({evidenceDigest:row.evidenceDigest,reasons:result.equivalent?["build-identity-differs"]:result.reasons});continue;}
  grantGoSourceWorld({from:baseRevision,to:scope.revision,buildDigest,buildInputRecordDigest:inputs.digest});
  record.admitted.push({evidenceDigest:row.evidenceDigest,nodeReceiptDigest:row.nodeReceiptDigest,buildDigest,buildInputRecordDigest:inputs.digest});
  natives.push({evidence:row.evidence,evidenceDigest:row.evidenceDigest,nodeReceiptDigest:row.nodeReceiptDigest});
 }
 // A partial history read could hide base evidence; what was read is still
 // individually proven, so it is reused and the remainder simply is not.
 if(history?.status==="partial")record.baseHistory="partial";
 const supplements:{facts:GoCompilerSemanticFacts[];inputs:NerveEvaluationSupplementInput[]}={facts:[],inputs:[]},runtimeFacts:GoCompilerCallProjection[]=[];
 const granted=(facts:GoCompilerSemanticFacts)=>Boolean(facts.dependencyInventory?.buildIdentityScope==="complete-original-source-build-v2"&&inheritedGoSourceWorld(baseRevision,scope.revision,facts.dependencyInventory.buildDigest));
 // Planning only: a pre-execution proof snapshot never certifies, and its
 // obligations are what the candidate's own execution must then cover. The
 // base's executions of the identical program plan that work; the
 // candidate's post-execution analysis admits only its own executions.
 const planning=input.planning&&natives.length>0;
 if(planning){
  record.planning={scope:"pre-execution-proof-plan",runtimeKnowledge:[],supplementBaselines:[]};
  for(const facts of await input.compilerEvidence.get(baseScope))if(granted(facts)){runtimeFacts.push(facts);record.planning.runtimeKnowledge.push(`sha256:${compilerKnowledgeIdentity(facts)}`);}
  record.planning.runtimeKnowledge.sort();
 }
 if(natives.length&&input.compilerSupplements){
  const admitted=new Set(natives.map(native=>native.evidenceDigest)),retained=await input.compilerSupplements.get(baseScope,signal);
  for(const supplement of retained.inputs){
   const baseline=assuranceDigest(supplement.baselineEvidence),native=admitted.has(baseline);
   if(!native&&(!planning||isGoNativeCompilerEvidence(supplement.baselineEvidence)))continue;
   // Verified again for the candidate, now under the proven grant.
   const facts=verifyGoCompilerEvidence(supplement.baselineEvidence,scope.revision,supplement.traceIds);
   if(!facts)throw Error("Inherited compiler supplement lacks its baseline facts.");
   if(!native&&!granted(facts))continue;
   supplements.inputs.push(supplement);supplements.facts.push(facts);(native?record.supplementBaselines:record.planning!.supplementBaselines).push(baseline);
  }
  record.supplementBaselines=[...new Set(record.supplementBaselines)].sort();
  if(record.planning)record.planning.supplementBaselines=[...new Set(record.planning.supplementBaselines)].sort();
 }
 record.refused.sort((a,b)=>a.evidenceDigest<b.evidenceDigest?-1:1);record.admitted.sort((a,b)=>a.evidenceDigest<b.evidenceDigest?-1:1);
 return {record,natives,supplements,runtimeFacts,baseScope};
}
