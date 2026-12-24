import {validateGoCompilerSourceFile,type GoSourceBytes} from '@thewrkr/worlds/go-compiler-source-file';
import {verifyGoCompilerEvidence,compilerEvidenceAuthorityPayload} from "../evidence/go-native-compiler-authority.js";
import {materializeGoCompilerProjectionPages} from "../evidence/go-compiler-projection-pages.js";
import {validateCompilerSupplementOrClosureManifest,partitionCompilerClosureBatches,completedCompilerClosure,type CompilerClosureBatch,type PendingCompilerClosure} from '@thewrkr/worlds/compiler-evidence-closure';
import {randomUUID} from "node:crypto";
import {mkdir,readFile,readdir,open,link,unlink,stat} from "node:fs/promises";
import {join} from "node:path";
import {assuranceDigest,canonicalAssuranceJson} from "@thewrkr/worlds";
import {readAdapterEvidence,type AdapterEvidenceReference} from "@thewrkr/worlds/adapter-evidence";
import {readCompilerEvidenceSupplement} from "@thewrkr/worlds/compiler-supplement-transport";
import {validateCompilerEvidenceUnit,validateCompilerSupplementManifest,createCompilerSupplementBaselineValidator} from "@thewrkr/worlds/compiler-evidence-supplement";
import {type GoCompilerSemanticFacts} from "../evidence/go-compiler-calls.js";
import type {NerveEvaluationSupplementInput} from "../runtime/nerve-graph.js";
import {compilerKnowledgeIdentity} from "./compiler-evidence-store.js";
import type {AssuranceEvidenceStore,RetainedEvidenceObject} from "./assurance-evidence-store.js";
import {syncDirectory} from '../host-platform.js';

type Scope={tenantId:string;repositoryId:string;revision:string};
export interface RetainedCompilerSupplements {
 baselineReference:AdapterEvidenceReference;
 references:AdapterEvidenceReference[];
 objects:RetainedEvidenceObject[];
 traceIds:string[];
}
type RecordValue=RetainedCompilerSupplements & {version:1|2;scope:Scope};
type Batch=Awaited<ReturnType<typeof readCompilerEvidenceSupplement>>;
type Decoded<T>={value:T;members:Map<string,RetainedEvidenceObject>};
type ReadWindow={sources:Map<string,GoSourceBytes>;facts:Map<string,GoCompilerSemanticFacts>;baselines:Map<string,Decoded<unknown>>;batches:Map<string,Decoded<Batch>>;units:Map<string,Batch["units"][number]>;headers:Map<string,Batch["headers"][number]>};
const newReadWindow=():ReadWindow=>({sources:new Map(),facts:new Map(),baselines:new Map(),batches:new Map(),units:new Map(),headers:new Map()});
const digestPattern=/^sha256:[a-f0-9]{64}$/u;
const id=(value:unknown)=>assuranceDigest(value).slice(7);
const same=(a:unknown,b:unknown)=>canonicalAssuranceJson(a)===canonicalAssuranceJson(b);

/** Optional derived-index I/O failed after the evidence passed admission.
 * This never represents an integrity, scope, or cancellation failure. */
export class CompilerSupplementIndexWriteError extends Error {
 constructor(cause:Error){super("Verified compiler supplements could not be indexed.",{cause});this.name="CompilerSupplementIndexWriteError";}
}

/** A small immutable index into the existing sealed job objects. Baseline and
 * native unit bytes are never copied into another per-observation JSON file.
 * Stored membership is transport authority only; graph construction repeats
 * the existing typed and physical-source admission before using any unit. */
export class CompilerSupplementStore {
 constructor(readonly directory:string,readonly evidence:AssuranceEvidenceStore){}
 private bucket(scope:Scope){return join(this.directory,id(scope));}
 private async load(record:RecordValue,scope:Scope,parentSignal?:AbortSignal,window:ReadWindow=newReadWindow()){
  if(!record||![1,2].includes(record.version)||!same(record.scope,scope)||Object.keys(record).some(k=>!["version","scope","baselineReference","references","objects","traceIds"].includes(k))||!Array.isArray(record.references)||record.references.length<1||record.references.length>32||!Array.isArray(record.objects)||record.objects.length>4096||!Array.isArray(record.traceIds)||record.traceIds.length>64||record.traceIds.some(t=>typeof t!=="string"||!(/^[a-f0-9]{32}$/u).test(t)))throw Error("Invalid retained compiler supplement index.");
  const members=new Map<string,RetainedEvidenceObject>();
  for(const member of record.objects){if(!member||!digestPattern.test(member.digest)||!digestPattern.test(member.objectDigest)||Object.keys(member).some(k=>!["digest","objectDigest"].includes(k)))throw Error("Invalid retained compiler supplement member.");const old=members.get(member.digest);if(old&&!same(old,member))throw Error("Conflicting retained compiler supplement membership.");members.set(member.digest,member);}
  const read=async(digest:string,signal:AbortSignal)=>{signal.throwIfAborted();const member=members.get(digest);if(!member)throw Error("Compiler supplement object is outside retained membership.");return this.evidence.read(member,1024*1024);};
  const timeout=AbortSignal.timeout(120000),signal=parentSignal?AbortSignal.any([parentSignal,timeout]):timeout;
  // Cache decoded payloads only within this get/put. Reusing a digest never
  // supplies missing record authority: every transport object must still have
  // the exact authenticated locator in the current record.
  const decoded=async<T>(cache:Map<string,Decoded<T>>,key:string,build:(reader:typeof read)=>Promise<T>):Promise<T>=>{
   signal.throwIfAborted();const previous=cache.get(key);
   if(previous){for(const [digest,member] of previous.members)if(!same(members.get(digest),member))throw Error("Cached compiler supplement object is outside retained membership.");return previous.value;}
   const used=new Map<string,RetainedEvidenceObject>();
   const value=await build(async(digest,active)=>{const result=await read(digest,active);used.set(digest,members.get(digest)!);return result;});
   signal.throwIfAborted();cache.set(key,{value,members:used});return value;
  };
  const sealedBaseline=await decoded(window.baselines,canonicalAssuranceJson(record.baselineReference),reader=>readAdapterEvidence(record.baselineReference,{read:reader,signal}));
  const baselineEvidence=await materializeGoCompilerProjectionPages(sealedBaseline,(digest,active)=>read(digest,active??signal),signal);
  const factsKey=canonicalAssuranceJson({baseline:record.baselineReference,revision:scope.revision,traceIds:record.traceIds});
  let facts=window.facts.get(factsKey);if(!facts){facts=verifyGoCompilerEvidence(baselineEvidence,scope.revision,record.traceIds)??undefined;if(!facts)throw Error("Compiler supplements require compiler baseline evidence.");window.facts.set(factsKey,facts);}
  const verifyBinding=createCompilerSupplementBaselineValidator(baselineEvidence);
  const supplements:NerveEvaluationSupplementInput["supplements"][number][]=[],writerSupplements:NonNullable<NerveEvaluationSupplementInput["writerSupplements"]>[number][]=[],directorySupplements:NonNullable<NerveEvaluationSupplementInput["directorySupplements"]>[number][]=[];
  const argumentCopySupplements:NonNullable<NerveEvaluationSupplementInput["argumentCopySupplements"]>[number][]=[];
  const carrierSupplements:NonNullable<NerveEvaluationSupplementInput["carrierSupplements"]>[number][]=[];
  const sourceSupplements:NonNullable<NerveEvaluationSupplementInput["sourceSupplements"]>[number][]=[];
  const sourceDigests=new Set<string>();let sourceBytes=0;
  const closurePages:CompilerClosureBatch[]=[];
  const coverage=new Set<string>();const seen=new Set<string>();
  const charged=new Set<string>();let evaluationBytes=0,writerBytes=0,carrierBytes=0,argumentCopyBytes=0;
  for(const reference of record.references){
   if(reference.adapterEvidenceTransport||seen.has(reference.adapterEvidenceDigest))throw Error("Invalid or duplicate compiler supplement manifest reference.");seen.add(reference.adapterEvidenceDigest);
   const manifest=validateCompilerSupplementOrClosureManifest(await read(reference.adapterEvidenceDigest,signal));
   verifyBinding(manifest.binding);
   const batch=await decoded(window.batches,canonicalAssuranceJson(reference),reader=>readCompilerEvidenceSupplement(reference,{read:reader,signal,expectedBinding:manifest.binding}));
   const families=new Set<string>([...batch.units,...batch.headers].map(unit=>unit.family));
   const carrier=families.has("carrier"),argumentCopy=families.has("argument-copy"),evaluation=families.has("evaluation"),sourceFile=families.has("source-file")||families.size===0&&manifest.version===4;
   if(sourceFile?[...families].some(family=>family!=="source-file"):argumentCopy?[...families].some(family=>family!=="argument-copy"&&family!=="writer-authority"):carrier?[...families].some(family=>family!=="carrier"&&family!=="writer-authority"):evaluation?[...families].some(family=>family!=="evaluation"&&family!=="writer-authority"):[...families].some(family=>family!=="evaluation"&&family!=="writer-authority"&&family!=="writer-directory")||families.size>1)throw Error("Compiler supplement family has no atomic graph admission path.");
   // An empty outcome manifest contains no positive authority. Preserve its
   // request/result identity on the v2 path so unchanged failures are reusable.
   const writer=families.has("writer-authority")||families.size===0&&manifest.version>=2;
   for(const row of [...manifest.headers,...manifest.units])coverage.add(row.payloadDigest);
   batch.units=batch.units.map(unit=>{
    const digest=assuranceDigest(unit),previous=window.units.get(digest);if(charged.has(digest))return previous??unit;charged.add(digest);
    const size=Buffer.byteLength(canonicalAssuranceJson(unit.value));if(unit.family==="evaluation")evaluationBytes+=size;else if(unit.family==="carrier")carrierBytes+=size;else if(unit.family==="argument-copy")argumentCopyBytes+=size;else writerBytes+=size;
    if(evaluationBytes>2097152||carrierBytes>2097152||argumentCopyBytes>2097152||writerBytes>32*1024*1024)throw Error("Compiler supplement values exceed the admitted family bound.");
    if(previous)return previous;window.units.set(digest,unit);return unit;
   });
   if(sourceFile){
    if(!facts!.dependencyInventory)throw Error("Compiler dependency sources require an exact package inventory.");
    if((batch.sourceFiles?.length??0)!==batch.units.length)throw Error("Compiler source evidence lacks verified payloads.");
    batch.sourceFiles=(batch.sourceFiles??[]).map(item=>{
     validateGoCompilerSourceFile(item.value,facts!.dependencyInventory);
     const digest=item.value.fileDigest;if(!sourceDigests.has(digest)){sourceDigests.add(digest);sourceBytes+=item.value.bytes;if(sourceBytes>32*1024*1024)throw Error("Compiler dependency source exceeds admitted byte window.");}
     const key=item.value.sourceReference.adapterEvidenceDigest,prior=window.sources.get(key);if(prior){if(!same(prior,item.source))throw Error("Compiler source payload differs at identical digest.");return {...item,source:prior};}
     window.sources.set(key,item.source);return item;
    });
   }
   batch.headers=batch.headers.map(header=>{const digest=assuranceDigest(header),previous=window.headers.get(digest);if(previous)return previous;window.headers.set(digest,header);return header;});
   if(batch.manifest.kind==='GoCompilerEvidenceClosurePage'){closurePages.push({...batch,manifest:batch.manifest});continue;}
   (sourceFile?sourceSupplements:argumentCopy?argumentCopySupplements:carrier?carrierSupplements:evaluation?supplements:families.has("writer-directory")?directorySupplements:writer?writerSupplements:supplements).push(batch);
  }
  const keys=[...coverage].sort(),progressKeys=[...seen].sort();
  return {facts,closurePages,input:{baselineEvidence,traceIds:record.traceIds,supplements,writerSupplements,directorySupplements,carrierSupplements,argumentCopySupplements,sourceSupplements} satisfies NerveEvaluationSupplementInput,keys,progressKeys,name:`${compilerKnowledgeIdentity(facts)}-${id(record.version===1?keys:{coverage:keys,progress:progressKeys})}.json`};
 }
 async put(scope:Scope,input:RetainedCompilerSupplements,signal?:AbortSignal):Promise<void>{
  const unique=new Map<string,RetainedEvidenceObject>();for(const object of input.objects){const previous=unique.get(object.digest);if(previous&&!same(previous,object))throw Error("Conflicting compiler supplement storage locator.");unique.set(object.digest,object);}
  const record:RecordValue={version:2,scope,baselineReference:input.baselineReference,references:input.references,objects:[...unique.values()].sort((a,b)=>a.digest<b.digest?-1:1),traceIds:input.traceIds};
  const bytes=canonicalAssuranceJson(record);if(Buffer.byteLength(bytes)>1024*1024)throw Error("Compiler supplement index exceeds its metadata bound.");
  const validated=await this.load(record,scope,signal),bucket=this.bucket(scope);
  const target=join(bucket,validated.name),temporary=`${target}.${randomUUID()}.tmp`;
  let existed=false,created=false;
  // Only filesystem commit errors are optional. Evidence admission above and
  // any existing-record verification below remain fatal integrity checks.
  try{
   try{
    signal?.throwIfAborted();await mkdir(bucket,{recursive:true,mode:0o700});
    const file=await open(temporary,"wx",0o600);created=true;
    try{await file.writeFile(bytes);await file.sync();}finally{await file.close();}
    signal?.throwIfAborted();
    try{await link(temporary,target);}catch(error){if((error as NodeJS.ErrnoException).code!=="EEXIST")throw error;existed=true;}
    await syncDirectory(bucket);
    signal?.throwIfAborted();
   }finally{
    if(created)try{await unlink(temporary);}catch(error){if((error as NodeJS.ErrnoException).code!=="ENOENT")throw error;}
   }
  }catch(error){
   signal?.throwIfAborted();
   if(error instanceof Error&&typeof (error as NodeJS.ErrnoException).code==="string")throw new CompilerSupplementIndexWriteError(error);
   throw error;
  }
  if(existed){
   signal?.throwIfAborted();
   if((await stat(target)).size>1024*1024)throw Error("Retained compiler supplement index exceeds its metadata bound.");
   const prior=JSON.parse(await readFile(target,{encoding:"utf8",signal})) as RecordValue;
   const accepted=await this.load(prior,scope,signal);
   if(accepted.name!==validated.name)throw Error("Existing compiler supplement index has another knowledge identity.");
  }
 }
 async get(scope:Scope,parentSignal?:AbortSignal,selection?:{excludedBaselineTransportDigests:ReadonlySet<string>}):Promise<{facts:GoCompilerSemanticFacts[];inputs:NerveEvaluationSupplementInput[];pendingClosures?:PendingCompilerClosure[]}>{
  const timeout=AbortSignal.timeout(120000),signal=parentSignal?AbortSignal.any([parentSignal,timeout]):timeout;
  signal.throwIfAborted();
  const bucket=this.bucket(scope);let names:string[];try{names=await readdir(bucket);}catch(error){if((error as NodeJS.ErrnoException).code==="ENOENT")return {facts:[],inputs:[]};throw error;}
  const metadata:Array<{name:string;knowledge:string;record:RecordValue;keys:string[];progressKeys:string[];payloads:Map<string,number>}>=[];let metadataBytes=0;
  // Select by verified small manifests before reading any full baseline. The
  // chosen baseline still has to prove the claimed knowledge identity below.
  for(const name of names.filter(n=>/^[a-f0-9]{64}-[a-f0-9]{64}\.json$/u.test(n)).sort()){
   signal.throwIfAborted();const path=join(bucket,name),bytes=(await stat(path)).size;metadataBytes+=bytes;
   if(bytes>1024*1024||metadataBytes>16*1024*1024)throw Error("Compiler supplement metadata requires a bounded acquisition window.");
   const record=JSON.parse(await readFile(path,{encoding:"utf8",signal})) as RecordValue;
   if(![1,2].includes(record.version)||!same(record.scope,scope)||!Array.isArray(record.references)||record.references.length<1||record.references.length>32||!Array.isArray(record.objects)||record.objects.length>4096)throw Error("Invalid compiler supplement metadata.");
   // A completed proof never needs sidecars from a different retained runtime
   // observation. Keep static-native sidecars, which have separate authority.
   if(selection?.excludedBaselineTransportDigests.has(record.baselineReference?.adapterEvidenceDigest))continue;
   const members=new Map(record.objects.map(o=>[o.digest,o])),keys=new Set<string>(),progressKeys=new Set<string>(),payloads=new Map<string,number>();
   const read=async(digest:string)=>{signal.throwIfAborted();const member=members.get(digest);if(!member)throw Error("Compiler supplement metadata lacks an object member.");return this.evidence.read(member,1024*1024);};
   for(const ref of record.references){
    if(!ref||ref.adapterEvidenceStored!==true||ref.adapterEvidenceTransport)throw Error("Invalid compiler supplement manifest reference.");
    const manifest=validateCompilerSupplementOrClosureManifest(await read(ref.adapterEvidenceDigest));progressKeys.add(ref.adapterEvidenceDigest);
    // The sealed transport digest can differ from the verified, assembled
    // compiler projection. load() below binds the latter to this exact record.
    if(manifest.binding.nativeIdentity.revision!==scope.revision)throw Error("Compiler supplement metadata has another baseline scope.");
    for(const row of [...manifest.headers,...manifest.units]){keys.add(row.payloadDigest);const prior=payloads.get(row.payloadDigest);if(prior!==undefined&&prior!==row.payloadBytes)throw Error("Conflicting compiler supplement declared length.");payloads.set(row.payloadDigest,row.payloadBytes);}
    for(const row of manifest.units.filter(unit=>unit.family==='source-file')){
     const raw=await readAdapterEvidence(row.reference,{read,signal});
     if(assuranceDigest(raw)!==row.payloadDigest||Buffer.byteLength(canonicalAssuranceJson(raw))!==row.payloadBytes)throw Error("Compiler source unit differs from manifest.");
     const unit=validateCompilerEvidenceUnit(raw,manifest.binding.nativeIdentity),source=validateGoCompilerSourceFile(unit.value);
     const digest=source.sourceReference.adapterEvidenceDigest,prior=payloads.get(digest);if(prior!==undefined&&prior!==source.payloadBytes)throw Error("Conflicting dependency source declared length.");payloads.set(digest,source.payloadBytes);
    }
   }
   const ordered=[...keys].sort(),progress=[...progressKeys].sort(),knowledge=name.slice(0,64);if(name!==`${knowledge}-${id(record.version===1?ordered:{coverage:ordered,progress})}.json`)throw Error("Compiler supplement metadata coverage identity mismatch.");
   const ref=record.baselineReference;
   const header=await read(ref.adapterEvidenceTransport?.manifestDigest??ref.adapterEvidenceDigest) as {payloadBytes?:unknown;payloadDigest?:unknown};
   const baselineBytes=ref.adapterEvidenceTransport?header.payloadBytes:Buffer.byteLength(canonicalAssuranceJson(header));
   if(typeof baselineBytes!=="number"||!Number.isSafeInteger(baselineBytes)||baselineBytes<1||baselineBytes>16*1024*1024||ref.adapterEvidenceTransport&&header.payloadDigest!==ref.adapterEvidenceDigest)throw Error("Invalid compiler baseline declared length.");
   const priorBaselineBytes=payloads.get(ref.adapterEvidenceDigest);if(priorBaselineBytes!==undefined&&priorBaselineBytes!==baselineBytes)throw Error("Conflicting compiler baseline declared length.");
   payloads.set(ref.adapterEvidenceDigest,baselineBytes);metadata.push({name,knowledge,record,keys:ordered,progressKeys:progress,payloads});
  }
  const candidates=metadata.filter((entry,i)=>!metadata.some((other,j)=>j!==i&&other.knowledge===entry.knowledge&&entry.keys.every(k=>other.keys.includes(k))&&entry.progressKeys.every(k=>other.progressKeys.includes(k))&&(other.keys.length>entry.keys.length||other.progressKeys.length>entry.progressKeys.length||j<i)));
  // Never silently drop incomparable knowledge to fit memory. The caller must
  // obtain a smaller explicit work scope before claiming a complete analysis.
  const uniquePayloads=new Map<string,number>();let uniqueBytes=0;
  for(const entry of candidates)for(const [digest,bytes] of entry.payloads){const previous=uniquePayloads.get(digest);if(previous!==undefined&&previous!==bytes)throw Error("Conflicting compiler supplement declared length.");if(previous===undefined){uniquePayloads.set(digest,bytes);uniqueBytes+=bytes;}}
  if(uniqueBytes>64*1024*1024)throw Error("Compiler supplement knowledge requires a bounded acquisition window.");
  const window=newReadWindow();
  const selected:Awaited<ReturnType<CompilerSupplementStore["load"]>>[]=[];
  for(const entry of candidates){signal.throwIfAborted();const loaded=await this.load(entry.record,scope,signal,window);if(loaded.name!==entry.name)throw Error("Retained compiler supplement knowledge identity mismatch.");selected.push(loaded);}

  // Group by what admission keys on: the verified facts and the compiler
  // authority they came from. A rerun of the same proof seals an identical
  // native compile in a new envelope; grouping by envelope would hand graph
  // admission the same baseline twice, which it refuses on every retry.
  const groups=new Map<string,typeof selected>();for(const entry of selected){const key=assuranceDigest({facts:assuranceDigest(entry.facts),authority:assuranceDigest(compilerEvidenceAuthorityPayload(entry.input.baselineEvidence))}),group=groups.get(key)??[];group.push(entry);groups.set(key,group);}
  const facts:GoCompilerSemanticFacts[]=[],inputs:NerveEvaluationSupplementInput[]=[],pendingClosures:PendingCompilerClosure[]=[];
  for(const group of groups.values()){
   const first=group[0]!,batches=new Map(group.flatMap(e=>e.input.supplements).map(b=>[assuranceDigest(b.manifest),b]));
   const writerBatches=new Map(group.flatMap(e=>e.input.writerSupplements??[]).map(b=>[assuranceDigest(b.manifest),b]));
   const directoryBatches=new Map(group.flatMap(e=>e.input.directorySupplements??[]).map(b=>[assuranceDigest(b.manifest),b]));
   const carrierBatches=new Map(group.flatMap(e=>e.input.carrierSupplements??[]).map(b=>[assuranceDigest(b.manifest),b]));
   const argumentCopyBatches=new Map(group.flatMap(e=>e.input.argumentCopySupplements??[]).map(b=>[assuranceDigest(b.manifest),b]));
   const sourceBatches=new Map(group.flatMap(e=>e.input.sourceSupplements??[]).map(b=>[assuranceDigest(b.manifest),b]));
   const sourceMembers=new Map<string,number>();for(const batch of sourceBatches.values())for(const file of batch.sourceFiles??[])sourceMembers.set(file.value.fileDigest,file.value.bytes);
   if([...sourceMembers.values()].reduce((sum,size)=>sum+size,0)>32*1024*1024)throw Error("Compiler dependency source union exceeds admitted byte window.");
   const partition=partitionCompilerClosureBatches(group.flatMap(entry=>entry.closurePages));
   pendingClosures.push(...partition.pendingClosures);
   for(const handle of partition.closureGroups){const closure=completedCompilerClosure(handle),target=closure.units.some(unit=>unit.family==='carrier')?carrierBatches:closure.units.some(unit=>unit.family==='evaluation')?batches:writerBatches;for(const batch of closure.batches)target.set(assuranceDigest(batch.manifest),batch);}
   if(sourceBatches.size>32||argumentCopyBatches.size>32||carrierBatches.size>32||batches.size>32||writerBatches.size>128||directoryBatches.size>128)throw Error("Retained compiler supplement union exceeds the admission batch bound.");
   if(!batches.size&&!writerBatches.size&&!directoryBatches.size&&!carrierBatches.size&&!argumentCopyBatches.size&&!sourceBatches.size)continue;
   facts.push(first.facts);inputs.push({...first.input,supplements:[...batches.values()],writerSupplements:[...writerBatches.values()],directorySupplements:[...directoryBatches.values()],carrierSupplements:[...carrierBatches.values()],argumentCopySupplements:[...argumentCopyBatches.values()],sourceSupplements:[...sourceBatches.values()]});
  }
  return {facts,inputs,pendingClosures};
 }
}
