import {mkdir,readFile,readdir,link,unlink,stat,open,opendir} from "node:fs/promises";
import {join,dirname} from "node:path";
import {randomUUID} from "node:crypto";
import {assuranceDigest,canonicalAssuranceJson} from "@thewrkr/worlds";
import {readAdapterEvidence} from "@thewrkr/worlds/adapter-evidence";
import {verifyGoNativeCompilerEvidence,verifyGoNativeCompilerOutput} from "../evidence/go-native-compiler-authority.js";
import type {AssuranceEvidenceStore,RetainedEvidenceObject} from "./assurance-evidence-store.js";
import {readStaticCompilerBaseline} from "./go-static-compiler-baseline.js";
import {verifyGoCompilerEvidence} from "../evidence/go-native-compiler-authority.js";
import type {CompilerBaselineMetadata} from "./compiler-evidence-store.js";
import {syncDirectory,replaceFile} from '../host-platform.js';
export type NativeCompilerHistoryProgress={status:"complete"|"partial";reason?:"time-budget"|"metadata-budget"|"payload-budget";examinedRecords:number};
type Scope={tenantId:string;repositoryId:string;revision:string};
type Locator={version:1;scope:Scope;evidenceDigest:string;nodeReceiptDigest:string;nodeReceipt:unknown;objects:RetainedEvidenceObject[]};
const same=(a:unknown,b:unknown)=>canonicalAssuranceJson(a)===canonicalAssuranceJson(b);
const fail=():never=>{throw Error("Retained static compiler acquisition lacks exact signed membership.");};

async function boundedLocatorJson(path:string,signal:AbortSignal,limit=1048576):Promise<unknown>{
 const file=await open(path,'r');try{signal.throwIfAborted();const before=await file.stat();if(!before.isFile()||before.size>limit)fail();const bytes=Buffer.alloc(before.size+1);let length=0;while(length<bytes.length){signal.throwIfAborted();const read=await file.read(bytes,length,bytes.length-length,length);if(!read.bytesRead)break;length+=read.bytesRead;}const after=await file.stat();if(length!==before.size||after.size!==before.size||after.mtimeMs!==before.mtimeMs)fail();return JSON.parse(bytes.subarray(0,length).toString('utf8'));}finally{await file.close();}
}
async function publishLookup(path:string,value:unknown,signal:AbortSignal){
 const body=canonicalAssuranceJson(value);if(Buffer.byteLength(body)>4096)fail();await mkdir(dirname(path),{recursive:true,mode:0o700});const temporary=path+'.'+randomUUID()+'.tmp';let file;
 try{file=await open(temporary,'wx',0o600);await file.writeFile(body,{signal});await file.sync();await file.close();file=undefined;await replaceFile(temporary,path);await syncDirectory(dirname(path));}
 finally{await file?.close().catch(()=>{});await unlink(temporary).catch(error=>{if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;});}
}
export class GoNativeCompilerStore {
 constructor(readonly directory:string,readonly evidenceStore:AssuranceEvidenceStore){}
 private bucket(scope:Scope){return join(this.directory,assuranceDigest(scope).slice(7),"native");}
 private async read(locator:Locator,scope:Scope,signal:AbortSignal){
  const node=locator.nodeReceipt as {source?:{repositoryId?:string;revision?:string};status?:string;traceIds?:unknown[];adapterEvidenceDigest?:string;adapterEvidenceStored?:boolean;adapterEvidenceTransport?:{kind:"chunked-json-v1";manifestDigest:string};outputDigest?:string;adapterRetention?:{adapterId?:string;scope?:{tenantId?:string;repositoryId?:string;sourceAccessRef?:string;grantGeneration?:unknown}}};
  const access=node.adapterRetention?.scope?.sourceAccessRef;
  const grantGeneration=node.adapterRetention?.scope?.grantGeneration;
  if(grantGeneration!==undefined&&(!Number.isSafeInteger(grantGeneration)||Number(grantGeneration)<0))fail();
  const expectedRetention={adapterId:"go-native-evaluation",scope:{tenantId:scope.tenantId,repositoryId:scope.repositoryId,sourceAccessRef:access,...(grantGeneration===undefined?{}:{grantGeneration})}};
  if(locator.version!==1||!same(locator.scope,scope)||assuranceDigest(node)!==locator.nodeReceiptDigest||node.status!=="passed"||node.source?.repositoryId!==scope.repositoryId||node.source.revision!==scope.revision||!Array.isArray(node.traceIds??[])||(node.traceIds??[]).length||node.adapterEvidenceStored!==true||node.adapterEvidenceDigest!==locator.evidenceDigest||typeof access!=="string"||!access||!same(node.adapterRetention,expectedRetention)||!Array.isArray(locator.objects)||!locator.objects.length||locator.objects.length>4096)fail();
  const members=new Map<string,RetainedEvidenceObject>();for(const object of locator.objects){const previous=members.get(object.digest);if(previous&&!same(previous,object))fail();members.set(object.digest,object);}
  const read=async(digest:string,active:AbortSignal)=>{active.throwIfAborted();const object=members.get(digest);if(!object)return fail();return this.evidenceStore.read(object,1024*1024);};
  const evidence=await readAdapterEvidence({adapterEvidenceDigest:locator.evidenceDigest,adapterEvidenceStored:true,...(node.adapterEvidenceTransport?{adapterEvidenceTransport:node.adapterEvidenceTransport}:{})},{read,signal});
  if(assuranceDigest(evidence)!==locator.evidenceDigest||!node.outputDigest)fail();
  const output=await read(node.outputDigest!,signal);verifyGoNativeCompilerOutput(evidence,output);
  const checked=verifyGoNativeCompilerEvidence(evidence,{revision:scope.revision,traceIds:[]});
  const nomination=checked.evidence.nomination;
  const previous=await read(nomination.nodeReceiptDigest,signal) as {adapterRetention?:{adapterId:string;scope:{tenantId:string;repositoryId:string;sourceAccessRef:string}};adapterEvidenceDigest?:string;adapterEvidenceTransport?:{kind:"chunked-json-v1";manifestDigest:string};traceIds?:string[]};
  if(!previous.adapterRetention||!["http-service","go-native-evaluation"].includes(previous.adapterRetention.adapterId)||!same(previous.adapterRetention.scope,node.adapterRetention!.scope)||previous.adapterEvidenceDigest!==nomination.adapterEvidenceDigest)fail();
  const prior=await readStaticCompilerBaseline({version:1,observationKind:"retained-static",scope:previous.adapterRetention!.scope,adapterId:previous.adapterRetention!.adapterId,nodeReceiptDigest:nomination.nodeReceiptDigest,adapterReference:{adapterEvidenceDigest:nomination.adapterEvidenceDigest,adapterEvidenceStored:true,...(previous.adapterEvidenceTransport?{adapterEvidenceTransport:previous.adapterEvidenceTransport}:{})},traceIds:previous.traceIds??[]},{...scope,sourceAccessRef:access!,...(grantGeneration===undefined?{}:{sourceAuthority:{grantGeneration:Number(grantGeneration),sourceAccessRef:access!}})},read,signal);
  const priorFacts=verifyGoCompilerEvidence(prior.evidence,scope.revision,prior.traceIds);
  if(!priorFacts||priorFacts.compiler!==checked.facts.compiler||priorFacts.dependencyInventory?.buildDigest!==checked.facts.dependencyInventory.buildDigest||priorFacts.dependencyInventory?.target!==checked.facts.dependencyInventory.target||!same(priorFacts.sourceDigests,checked.facts.sourceDigests))fail();
  // The sealed build-input record, already bound to this evidence by the
  // observation validator; absent for builds that did not record one.
  return {...checked,evidenceDigest:locator.evidenceDigest,nodeReceiptDigest:locator.nodeReceiptDigest,sourceAccessRef:access!,objects:locator.objects,nodeReceipt:node,buildInputs:checked.evidence.buildInputs};
 }
 async put(scope:Scope,evidence:unknown,evidenceDigest:string,traceIds:readonly string[],baseline:CompilerBaselineMetadata,signal=AbortSignal.timeout(30000)):Promise<void>{
  if(traceIds.length||assuranceDigest(evidence)!==evidenceDigest||!baseline.objects?.length)fail();
  const locator:Locator={version:1,scope,evidenceDigest,nodeReceiptDigest:baseline.nodeReceiptDigest,nodeReceipt:baseline.nodeReceipt,objects:baseline.objects!};await this.read(locator,scope,signal);
  const bytes=canonicalAssuranceJson(locator);if(Buffer.byteLength(bytes)>1024*1024)fail();const directory=this.bucket(scope);await mkdir(directory,{recursive:true,mode:0o700});
  const file=join(directory,assuranceDigest(locator.nodeReceiptDigest).slice(7)+".json"),temp=file+"."+randomUUID()+".tmp";let handle;try{handle=await open(temp,"wx",0o600);await handle.writeFile(bytes,{signal});await handle.sync();await handle.close();handle=undefined;try{await link(temp,file);}catch(error){if((error as NodeJS.ErrnoException).code!=="EEXIST")throw error;}await syncDirectory(directory);}finally{await handle?.close().catch(()=>{});await unlink(temp).catch(error=>{if((error as NodeJS.ErrnoException).code!=="ENOENT")throw error;});}
  await this.index(scope,locator,signal);
 }
 private pointer(scope:Scope,evidenceDigest:string,sourceAccessRef?:string){return join(this.bucket(scope),'by-evidence',assuranceDigest({evidenceDigest,sourceAccessRef:sourceAccessRef??null}).slice(7)+'.json');}
 private async index(scope:Scope,locator:Locator,signal:AbortSignal){
  const sourceAccessRef=(locator.nodeReceipt as {adapterRetention:{scope:{sourceAccessRef:string}}}).adapterRetention.scope.sourceAccessRef;
  const value={version:1,scope,evidenceDigest:locator.evidenceDigest,nodeReceiptDigest:locator.nodeReceiptDigest,sourceAccessRef};
  await publishLookup(this.pointer(scope,locator.evidenceDigest,sourceAccessRef),value,signal);await publishLookup(this.pointer(scope,locator.evidenceDigest),value,signal);
 }
 private async *selectedEntries(scope:Scope,sourceAccessRef:string|undefined,selection:ReadonlySet<string>,signal:AbortSignal,onProgress?:((progress:NativeCompilerHistoryProgress)=>void)){
  let examinedRecords=0,metadata=0,payload=0;const remaining=new Set(selection),directory=this.bucket(scope);
  const admit=async(locator:Locator,name:string,publish=true)=>{if(name!==assuranceDigest(locator.nodeReceiptDigest).slice(7)+'.json')fail();const grant=(locator.nodeReceipt as {adapterRetention?:{scope?:{sourceAccessRef?:string}}}).adapterRetention?.scope?.sourceAccessRef;if(sourceAccessRef!==undefined&&grant!==sourceAccessRef)return undefined;const row=await this.read(locator,scope,signal);const size=Buffer.byteLength(canonicalAssuranceJson(row.evidence));if(payload+size>64*1024*1024)return null;payload+=size;if(publish)await this.index(scope,locator,signal);remaining.delete(locator.evidenceDigest);return row;};
  for(const digest of selection){signal.throwIfAborted();let pointer:{version:number;scope:Scope;evidenceDigest:string;nodeReceiptDigest:string;sourceAccessRef:string};try{pointer=await boundedLocatorJson(this.pointer(scope,digest,sourceAccessRef),signal,4096) as typeof pointer;}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')continue;throw error;}
   if(pointer.version!==1||!same(pointer.scope,scope)||pointer.evidenceDigest!==digest||!/^sha256:[a-f0-9]{64}$/.test(pointer.nodeReceiptDigest)||sourceAccessRef!==undefined&&pointer.sourceAccessRef!==sourceAccessRef)fail();
   const name=assuranceDigest(pointer.nodeReceiptDigest).slice(7)+'.json',file=join(directory,name),size=(await stat(file)).size;metadata+=Buffer.byteLength(canonicalAssuranceJson(pointer));if(size>1048576)fail();if(metadata+size>16*1024*1024){onProgress?.({status:'partial',reason:'metadata-budget',examinedRecords});return;}metadata+=size;const locator=await boundedLocatorJson(file,signal) as Locator;examinedRecords++;if(locator.evidenceDigest!==digest||locator.nodeReceiptDigest!==pointer.nodeReceiptDigest||(locator.nodeReceipt as {adapterRetention?:{scope?:{sourceAccessRef?:string}}}).adapterRetention?.scope?.sourceAccessRef!==pointer.sourceAccessRef)fail();const row=await admit(locator,name,false);if(row===null){onProgress?.({status:'partial',reason:'payload-budget',examinedRecords});return;}if(!row)fail();yield row!;
  }
  if(!remaining.size){onProgress?.({status:'complete',examinedRecords});return;}
  // Scheduling-only migration of old locators. A bounded keyset page prevents
  // old metadata from hiding a late selected node on every retry.
  const key=assuranceDigest({selection:[...selection].sort(),sourceAccessRef:sourceAccessRef??null}),cursorPath=join(directory,'by-evidence','scan-'+key.slice(7)+'.json');let after='';
  try{const cursor=await boundedLocatorJson(cursorPath,signal,4096) as {key:string;after:string};if(cursor.key!==key||typeof cursor.after!=='string'||cursor.after!==''&&!/^[a-f0-9]{64}\.json$/.test(cursor.after))fail();after=cursor.after;}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
  const names:string[]=[];let more=false;try{for await(const entry of await opendir(directory)){signal.throwIfAborted();if(!entry.isFile()||!/^[a-f0-9]{64}\.json$/.test(entry.name)||entry.name<=after)continue;if(names.length===512&&entry.name>=names[names.length-1]!){more=true;continue;}let low=0,high=names.length;while(low<high){const middle=(low+high)>>>1;if(names[middle]!<entry.name)low=middle+1;else high=middle;}names.splice(low,0,entry.name);if(names.length>512){names.pop();more=true;}}}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT'){onProgress?.({status:'complete',examinedRecords});return;}throw error;}
  const save=()=>publishLookup(cursorPath,{key,after},signal);
  for(const name of names){signal.throwIfAborted();const file=join(directory,name),size=(await stat(file)).size;if(size>1048576)fail();if(metadata+size>16*1024*1024){await save();onProgress?.({status:'partial',reason:'metadata-budget',examinedRecords});return;}metadata+=size;const locator=await boundedLocatorJson(file,signal) as Locator;examinedRecords++;if(name!==assuranceDigest(locator.nodeReceiptDigest).slice(7)+'.json')fail();if(remaining.has(locator.evidenceDigest)){const row=await admit(locator,name);if(row===null){await save();onProgress?.({status:'partial',reason:'payload-budget',examinedRecords});return;}if(row)yield row;}after=name;await save();if(!remaining.size){onProgress?.({status:'complete',examinedRecords});return;}}
  if(!more){after='';await save();}onProgress?.({status:more?'partial':'complete',...(more?{reason:'metadata-budget' as const}:{}),examinedRecords});
 }
 async *entries(scope:Scope,sourceAccessRef?:string,parentSignal?:AbortSignal,onProgress?:(progress:NativeCompilerHistoryProgress)=>void,selection?:{evidenceDigests:ReadonlySet<string>}){
  if(selection&&(selection.evidenceDigests.size>8192||[...selection.evidenceDigests].some(digest=>!/^sha256:[a-f0-9]{64}$/u.test(digest))))throw Error('Native source lookup selection differs.');
  const deadline=AbortSignal.timeout(30000),signal=parentSignal?AbortSignal.any([parentSignal,deadline]):deadline;
  if(selection){try{yield* this.selectedEntries(scope,sourceAccessRef,selection.evidenceDigests,signal,onProgress);}catch(error){parentSignal?.throwIfAborted();if(deadline.aborted&&(error===deadline.reason||error instanceof Error&&['AbortError','TimeoutError'].includes(error.name))){onProgress?.({status:'partial',reason:'time-budget',examinedRecords:0});return;}throw error;}return;}
  let examinedRecords=0,metadata=0,payload=0;
  const partial=(reason:NonNullable<NativeCompilerHistoryProgress["reason"]>)=>onProgress?.({status:"partial",reason,examinedRecords});
  try{
   let names:string[];
   try{names=await readdir(this.bucket(scope));}catch(error){if((error as NodeJS.ErrnoException).code==="ENOENT"){signal.throwIfAborted();onProgress?.({status:"complete",examinedRecords});return;}throw error;}
   for(const name of names.filter(n=>/^[a-f0-9]{64}\.json$/u.test(n)).sort()){
    signal.throwIfAborted();const file=join(this.bucket(scope),name),size=(await stat(file)).size;metadata+=size;if(size>1024*1024)fail();if(metadata>16*1024*1024){partial("metadata-budget");return;}
    const locator=JSON.parse(await readFile(file,{encoding:"utf8",signal})) as Locator;examinedRecords++;
    if(name!==assuranceDigest(locator.nodeReceiptDigest).slice(7)+".json")fail();
    const grant=(locator.nodeReceipt as {adapterRetention?:{scope?:{sourceAccessRef?:string}}}).adapterRetention?.scope?.sourceAccessRef;if(sourceAccessRef!==undefined&&grant!==sourceAccessRef)continue;
    const row=await this.read(locator,scope,signal);payload+=Buffer.byteLength(canonicalAssuranceJson(row.evidence));if(payload>64*1024*1024){partial("payload-budget");return;}yield row;
   }
   signal.throwIfAborted();onProgress?.({status:"complete",examinedRecords});
  }catch(error){
   parentSignal?.throwIfAborted();
   if(deadline.aborted&&(error===deadline.reason||error instanceof Error&&["AbortError","TimeoutError"].includes(error.name))){partial("time-budget");return;}
   throw error;
  }
 }
}
