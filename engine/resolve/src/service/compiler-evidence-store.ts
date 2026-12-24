import {GoNativeCompilerStore} from "./go-native-compiler-store.js";
import {isGoNativeCompilerEvidence} from "../evidence/go-native-compiler-authority.js";
import {readStaticCompilerBaseline} from './go-static-compiler-baseline.js';
import {attachGoCoordinateCatalog,copyGoCoordinateCatalog,hasGoCoordinateCatalog,goCoordinateEvidenceDigest,verifyStaticCoordinateCatalog} from '../evidence/go-historical-coordinates.js';
import { iterateGoObservedCalls } from "@thewrkr/worlds/go-observed-calls";
import {readAdapterEvidence} from "@thewrkr/worlds/adapter-evidence";
import type {AssuranceEvidenceStore,RetainedEvidenceObject} from "./assurance-evidence-store.js";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, writeFile, link, unlink, stat } from "node:fs/promises";
import { join } from "node:path";
import { verifyGoCompilerCallEvidence, type GoCompilerCallProjection, type GoCompilerSemanticFacts } from "../evidence/go-compiler-calls.js";
import { materializeGoCompilerProjectionPages } from "../evidence/go-compiler-projection-pages.js";

/** A paged primary evidence payload has two deliberate identities: its signed
 * transport envelope and the reconstructed compiler payload.  The latter is
 * reusable knowledge; the former remains what the proof node sealed. */
export interface CompilerBaselineMetadata { nodeReceiptDigest: string; nodeReceipt: unknown; objects?:RetainedEvidenceObject[]; sealedTransportDigest?: string }
export interface RetainedCompilerBaseline { evidence: unknown; evidenceDigest: string; adapterEvidenceDigest: string; traceIds: string[]; facts: GoCompilerCallProjection; nodeReceiptDigest: string; knowledge: string }
type Scope = { tenantId: string; repositoryId: string; revision: string };
function canonical(value: unknown): string { return JSON.stringify(stable(value)); }
function stable(value: unknown): unknown { return Array.isArray(value) ? value.map(stable) : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0).map(([key,item]) => [key,stable(item)])) : value; }
function digest(value: unknown): string { return createHash("sha256").update(canonical(value)).digest("hex"); }
function exactRetentionScope(value: unknown, scope: Scope, sourceAccessRef: string, grantGeneration?: number): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const observed = value as Record<string, unknown>;
  const generation = observed.grantGeneration;
  if (generation !== undefined && (!Number.isSafeInteger(generation) || Number(generation) < 1)) return false;
  if (grantGeneration !== undefined && generation !== grantGeneration) return false;
  return canonical(value) === canonical({ tenantId: scope.tenantId, repositoryId: scope.repositoryId,
    sourceAccessRef, ...(generation === undefined ? {} : { grantGeneration: generation }) });
}

/** Reusable knowledge excludes the incidental numbering/timing of its witness.
 * The complete first sealed payload is still retained and revalidated below. */
export function compilerKnowledgeIdentity(facts: GoCompilerSemanticFacts): string {
  const { traceId, sessionId, requestDigest, observedCalls, observedCallGroups, spawnedRoots, spawnedWork, ...staticFacts } = facts;
  const set = (values: unknown[]) => [...new Set(values.map(canonical))].sort();
  let observedSites: unknown[] | undefined;
  if (observedCallGroups !== undefined) {
    // Validate every witness without retaining expanded rows. Knowledge ignores
    // witness ordinals, so each shared site header needs serialization only once.
    for (const _ of iterateGoObservedCalls({ observedCalls, observedCallGroups })) { /* Validate the complete wire. */ }
    observedSites = observedCallGroups.groups.map(({ externalFrames, witnesses, ...site }) => site);
  } else if (observedCalls !== undefined) {
    observedSites = Array.from(iterateGoObservedCalls({ observedCalls }), ({ stackIndex, calleeFrame, callerFrame, externalFrames, ...site }) => site);
  }
  return digest({ ...staticFacts,
    ...(facts.kind==="GoCompilerCallProjection"&&hasGoCoordinateCatalog(facts as GoCompilerCallProjection)?{retainedCoordinateCatalog:facts.coordinateCatalogDigest}:{}),
    ...(observedSites !== undefined ? { observedCalls: set(observedSites) } : {}),
    ...(spawnedRoots ? { spawnedRoots: set(spawnedRoots.map(({ root, parentSource }) => ({ root, parentSource }))) } : {}),
    ...(spawnedWork ? { spawnedWork: {
      kind: spawnedWork.kind, version: spawnedWork.version, scope: spawnedWork.scope,
      attribution: spawnedWork.attribution, snapshot: spawnedWork.snapshot, exhaustive: false,
      tasks: set(spawnedWork.tasks.map(task => ({
        createdStack: task.created.stack, entryStack: task.created.entryStack, status: task.status,
        executed: set(task.executed.map(({ request, count, ...entry }) => entry)),
        observedStacks: set(task.observedStacks.map(({ request, count, ...stack }) => stack)),
      }))),
    } } : {}),
  });
}

/** Repository-scoped reuse of already verified worker facts. Request history
 * remains in proof jobs; equivalent compiler inventories are stored only once.
 * A read revalidates the sealed payload and scope, never trusting filenames. */
export class CompilerEvidenceStore {
  constructor(readonly directory: string,readonly evidenceStore?:AssuranceEvidenceStore) {}
  private bucket(scope: Scope): string { return join(this.directory, digest(scope)); }
  async put(scope: Scope, evidence: unknown, evidenceDigest: string, traceIds: readonly string[], baseline?: CompilerBaselineMetadata, grantGeneration?: number, signal?:AbortSignal): Promise<void> {
    if (`sha256:${digest(evidence)}` !== evidenceDigest) throw new Error("Compiler evidence digest mismatch.");
    if(isGoNativeCompilerEvidence(evidence)){if(!this.evidenceStore||!baseline)throw Error("Static compiler evidence requires retained signed node membership.");await new GoNativeCompilerStore(this.directory,this.evidenceStore).put(scope,evidence,evidenceDigest,traceIds,baseline,signal);return;}
    const facts = verifyGoCompilerCallEvidence(evidence, scope.revision, traceIds);
    if (!facts) {
      if((evidence as {sourceCatalog?:unknown})?.sourceCatalog!==undefined)await this.putCatalog(scope,evidence,evidenceDigest,traceIds,baseline);
      return;
    }
    const bucket = this.bucket(scope);
    await mkdir(bucket, { recursive: true, mode: 0o700 });
    // Exclude invocation identity from reuse identity, but retain it in the
    // first sealed payload so future reads can revalidate its provenance.
    const path = join(bucket, `${compilerKnowledgeIdentity(facts)}.json`);
    const record = { version: 1, scope, evidence, evidenceDigest, traceIds };
    const temporary = `${path}.${randomUUID()}.tmp`;
    await writeFile(temporary, canonical(record), { flag: "wx", mode: 0o600 });
    try { await link(temporary, path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    finally { await unlink(temporary); }
    if (baseline) {
      const node = baseline.nodeReceipt as {adapterRetention?: {adapterId?: string;scope?:{sourceAccessRef?:string}};status?: string};
      if (node?.adapterRetention?.adapterId !== "http-service" || node.status !== "passed") return;
      const access=node.adapterRetention.scope?.sourceAccessRef;
      validateBaselineNode(scope,record,baseline,access,grantGeneration);
      const backed=this.evidenceStore&&baseline.objects?.length;
      if(!backed){
        const retained=JSON.parse(await readFile(path,"utf8"));
        if(retained.evidenceDigest!==evidenceDigest)return;
      }
      const directory=backed?join(bucket,"baselines",digest(access)):join(bucket,"baselines");await mkdir(directory,{recursive:true,mode:0o700});
      const target=join(directory,`${compilerKnowledgeIdentity(facts)}${backed?'-'+digest(evidenceDigest):''}.json`),temp=`${target}.${randomUUID()}.tmp`;
      const version=backed?(baseline.sealedTransportDigest===undefined?2:3):1;
      const locatorBytes=canonical({version,scope,evidenceDigest,traceIds,...baseline});if(Buffer.byteLength(locatorBytes)>1024*1024)throw Error("Compiler baseline locator exceeds its metadata bound.");
      await writeFile(temp,locatorBytes,{flag:"wx",mode:0o600});
      try{await link(temp,target);}catch(error){if((error as NodeJS.ErrnoException).code!=="EEXIST")throw error;}finally{await unlink(temp);}
    }
  }
  /** Sealed transports of retained runtime baselines with the native compiler
   * inventory each execution reported, from locator metadata only.
   * Unverified: a caller may use them only to choose what to read. */
  async retainedRuntimeTransports(scope:Scope,sourceAccessRef:string,signal?:AbortSignal):Promise<Map<string,string|undefined>> {
    const base=join(this.bucket(scope),"baselines"),found=new Map<string,string|undefined>();let bytes=0;
    for(const directory of [join(base,digest(sourceAccessRef)),base]){
     let names:string[];try{names=await readdir(directory);}catch(error){if((error as NodeJS.ErrnoException).code==="ENOENT")continue;throw error;}
     for(const name of names.filter(n=>/^[a-f0-9]{64}(?:-[a-f0-9]{64})?\.json$/u.test(n))){
      signal?.throwIfAborted();const file=join(directory,name),size=(await stat(file)).size;bytes+=size;
      if(size>1024*1024||bytes>16*1024*1024)throw Error("Compiler baseline locator metadata exceeds its read window.");
      const locator=JSON.parse(await readFile(file,{encoding:"utf8",signal}));
      if(locator?.nodeReceipt?.adapterRetention?.scope?.sourceAccessRef!==sourceAccessRef)continue;
      const transport=locator.sealedTransportDigest??locator.evidenceDigest;
      const inventory=locator.nodeReceipt.evaluationAttempts?.nativeInventories?.compiler;
      if(typeof transport==="string"&&/^sha256:[a-f0-9]{64}$/u.test(transport))found.set(transport,typeof inventory==="string"&&/^sha256:[a-f0-9]{64}$/u.test(inventory)?inventory:undefined);
     }
    }
    return found;
  }
  /** `selection` reads and verifies only the baselines whose sealed transport
   * it names; every other locator in scope is reported by that unverified
   * transport digest, which a caller may use only to exclude evidence. */
  async *baselines(scope: Scope, sourceAccessRef:string, signal?:AbortSignal,admittedFacts?:readonly GoCompilerCallProjection[],selection?:{adapterEvidenceDigests:ReadonlySet<string>;skipped:(adapterEvidenceDigest:string)=>void}):AsyncGenerator<RetainedCompilerBaseline> {
    const bucket=this.bucket(scope),base=join(bucket,"baselines");let bytes=0;
    for(const directory of [join(base,digest(sourceAccessRef)),base]){
     let names:string[];try{names=await readdir(directory);}catch(error){if((error as NodeJS.ErrnoException).code==="ENOENT")continue;throw error;}
     for(const name of names.filter(n=>/^[a-f0-9]{64}(?:-[a-f0-9]{64})?\.json$/u.test(n)).sort()){
      signal?.throwIfAborted();const file=join(directory,name),size=(await stat(file)).size;bytes+=size;
      if(size>1024*1024||bytes>16*1024*1024)throw Error("Compiler baseline locator metadata exceeds its read window.");
      const locator=JSON.parse(await readFile(file,{encoding:"utf8",signal}));
      if(![1,2,3].includes(locator.version)||canonical(locator.scope)!==canonical(scope))throw Error("Compiler baseline locator scope differs.");
      const node=locator.nodeReceipt;
      if(node?.adapterRetention?.scope?.sourceAccessRef!==sourceAccessRef)continue;
      if(selection){const transport=locator.sealedTransportDigest??locator.evidenceDigest;if(typeof transport!=="string"||!/^sha256:[a-f0-9]{64}$/u.test(transport))throw Error("Compiler baseline locator transport differs.");if(!selection.adapterEvidenceDigests.has(transport)){selection.skipped(transport);continue;}}
      let record:{version:number;scope:Scope;evidence:unknown;evidenceDigest:string;traceIds:string[]};
      if(locator.version===2||locator.version===3){
        if(!this.evidenceStore||!Array.isArray(locator.objects)||locator.objects.length<1||locator.objects.length>4096)throw Error("Compiler baseline locator lacks retained adapter members.");
        const members=new Map<string,RetainedEvidenceObject>();for(const member of locator.objects){const previous=members.get(member.digest);if(previous&&canonical(previous)!==canonical(member))throw Error("Conflicting compiler baseline member.");members.set(member.digest,member);}
        const read=async(digest:string,active?:AbortSignal)=>{active?.throwIfAborted();const member=members.get(digest);if(!member)throw Error("Compiler baseline is outside retained node membership.");return this.evidenceStore!.read(member,1024*1024);};
        let evidence=await readAdapterEvidence({adapterEvidenceDigest:node.adapterEvidenceDigest,adapterEvidenceStored:true,...(node.adapterEvidenceTransport?{adapterEvidenceTransport:node.adapterEvidenceTransport}:{})},{...(signal?{signal}:{}),read});
        if(locator.version===3)evidence=await materializeGoCompilerProjectionPages(evidence,read,signal);
        record={version:1,scope,evidence,evidenceDigest:locator.evidenceDigest,traceIds:locator.traceIds};
      }else{
        const recordPath=join(bucket,name);if((await stat(recordPath)).size>20*1024*1024)throw Error("Compiler baseline envelope exceeds its read bound.");
        record=JSON.parse(await readFile(recordPath,{encoding:"utf8",signal}));
      }
      if(record.version!==1||canonical(record.scope)!==canonical(scope)||record.evidenceDigest!==`sha256:${digest(record.evidence)}`||locator.evidenceDigest!==record.evidenceDigest)throw Error("Compiler baseline locator envelope differs.");
      validateBaselineNode(scope,record,locator,sourceAccessRef);
      const facts=verifyGoCompilerCallEvidence(record.evidence,scope.revision,record.traceIds);
      if(!facts||compilerKnowledgeIdentity(facts)!==name.slice(0,64)||locator.version===2&&name!==`${compilerKnowledgeIdentity(facts)}-${digest(record.evidenceDigest)}.json`)throw Error("Compiler baseline locator knowledge differs.");
      if(admittedFacts){const cached=admittedFacts.find(item=>goCoordinateEvidenceDigest(item)===record.evidenceDigest);if(cached)copyGoCoordinateCatalog(cached,facts);}
      else await this.attachCatalogs(scope,[facts],sourceAccessRef,signal);
      yield {evidence:record.evidence,evidenceDigest:record.evidenceDigest,adapterEvidenceDigest:locator.sealedTransportDigest??record.evidenceDigest,traceIds:record.traceIds,facts,nodeReceiptDigest:locator.nodeReceiptDigest,knowledge:name.slice(0,64)};
     }
    }
  }
  async *nativeEvidence(scope:Scope,sourceAccessRef?:string,signal?:AbortSignal,onProgress?:(progress:import("./go-native-compiler-store.js").NativeCompilerHistoryProgress)=>void,selection?:{evidenceDigests:ReadonlySet<string>}){
    if(!this.evidenceStore)return;
    yield* new GoNativeCompilerStore(this.directory,this.evidenceStore).entries(scope,sourceAccessRef,signal,onProgress,selection);
  }
  async get(scope: Scope, supersededKnowledge: ReadonlySet<string> = new Set()): Promise<GoCompilerCallProjection[]> {
    const bucket = this.bucket(scope);
    let names: string[];
    try { names = await readdir(bucket); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
    const facts: GoCompilerCallProjection[] = [];
    const known = new Set<string>();
    for (const name of names.filter(name => /^[a-f0-9]{64}\.json$/u.test(name) && !supersededKnowledge.has(name.slice(0,-5))).sort()) {
      const record = JSON.parse(await readFile(join(bucket,name), "utf8")) as {version:number;scope:Scope;evidence:unknown;evidenceDigest:string;traceIds:string[]};
      if (record.version !== 1 || canonical(record.scope) !== canonical(scope) || record.evidenceDigest !== `sha256:${digest(record.evidence)}`) throw new Error("Retained compiler evidence failed integrity validation.");
      const observation = verifyGoCompilerCallEvidence(record.evidence, scope.revision, record.traceIds);
      if (!observation) throw new Error("Retained compiler evidence is missing its facts.");
      const { traceId, sessionId, requestDigest, ...reusable } = observation;
      const identity = compilerKnowledgeIdentity(observation);
      // Existing version-1 files used the full projection as their identity.
      // Accept and deduplicate those after the same evidence verification.
      if (name !== `${identity}.json` && name !== `${digest(reusable)}.json`) throw new Error("Retained compiler evidence has a different reuse identity.");
      if (!known.has(identity)) { facts.push(observation); known.add(identity); }
    }
    await this.attachCatalogs(scope,facts);
    return facts;
  }
  private async readCatalog(scope:Scope,locator:CompilerBaselineMetadata & {version:number;scope:Scope;evidenceDigest:string},signal:AbortSignal){
    if(!this.evidenceStore||locator.version!==1||canonical(locator.scope)!==canonical(scope)||!locator.objects?.length||locator.objects.length>4096)throw Error('Catalog locator lacks retained membership.');
    const node=locator.nodeReceipt as {adapterEvidenceDigest?:string;adapterEvidenceTransport?:unknown;adapterEvidenceStored?:boolean;source?:{repositoryId?:string;revision?:string};traceIds?:unknown[];status?:string;adapterRetention?:{adapterId?:string;scope?:{tenantId?:string;repositoryId?:string;sourceAccessRef?:string}};compilerSupplementBaseline?:unknown};
    const descriptor=node.compilerSupplementBaseline as {adapterId?:string;scope?:{tenantId?:string;repositoryId?:string;sourceAccessRef?:string}};
    const access=descriptor?.scope?.sourceAccessRef;
    if(locator.nodeReceiptDigest!==`sha256:${digest(node)}`||node.status!=='passed'||node.source?.repositoryId!==scope.repositoryId||node.source.revision!==scope.revision||node.adapterEvidenceStored!==true||node.adapterEvidenceDigest!==locator.evidenceDigest||(node.traceIds??[]).length||typeof access!=='string'||!access||descriptor.adapterId!=='http-service'||!exactRetentionScope(descriptor.scope,scope,access))throw Error('Catalog locator node scope differs.');
    const members=new Map(locator.objects.map(object=>[object.digest,object]));
    const read=async(digest:string,active:AbortSignal)=>{active.throwIfAborted();const member=members.get(digest);if(!member)throw Error('Catalog object is outside sealed membership.');return this.evidenceStore!.read(member,1024*1024);};
    const evidence=await readAdapterEvidence({adapterEvidenceDigest:node.adapterEvidenceDigest,adapterEvidenceStored:true,...(node.adapterEvidenceTransport?{adapterEvidenceTransport:node.adapterEvidenceTransport as {kind:'chunked-json-v1';manifestDigest:string}}:{})},{read,signal});
    const prior=await readStaticCompilerBaseline(node.compilerSupplementBaseline,scope,read,signal);
    if(descriptor.scope?.sourceAccessRef!==access)throw Error('Catalog acquisition changed source grant.');
    const catalog=verifyStaticCoordinateCatalog(evidence,prior.evidence,node.compilerSupplementBaseline);
    return {catalog,evidenceDigest:locator.evidenceDigest,baselineEvidenceDigest:prior.reference.adapterEvidenceDigest,sourceAccessRef:access};
  }
  private async putCatalog(scope:Scope,evidence:unknown,evidenceDigest:string,traceIds:readonly string[],baseline?:CompilerBaselineMetadata):Promise<void>{
    if(!baseline||traceIds.length||!this.evidenceStore)throw Error('Static catalog retention requires exact signed node membership.');
    const locator={version:1,scope,evidenceDigest,...baseline};await this.readCatalog(scope,locator,AbortSignal.timeout(30000));
    const directory=join(this.bucket(scope),'catalogs');await mkdir(directory,{recursive:true,mode:0o700});
    const file=join(directory,`${digest(locator.nodeReceiptDigest)}.json`),temporary=`${file}.${randomUUID()}.tmp`,bytes=canonical(locator);
    if(Buffer.byteLength(bytes)>1024*1024)throw Error('Catalog locator exceeds its metadata bound.');
    await writeFile(temporary,bytes,{flag:'wx',mode:0o600});try{await link(temporary,file);}catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;}finally{await unlink(temporary);}
  }
  async attachCatalogs(scope:Scope,facts:GoCompilerCallProjection[],sourceAccessRef?:string,parentSignal?:AbortSignal):Promise<void>{
    const wanted=new Map(facts.filter(fact=>!hasGoCoordinateCatalog(fact)&&fact.coordinateCatalogDigest).map(fact=>[goCoordinateEvidenceDigest(fact),fact]));if(!wanted.size)return;
    const directory=join(this.bucket(scope),'catalogs');let names:string[];try{names=await readdir(directory);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return;throw error;}
    const deadline=AbortSignal.timeout(30000),signal=parentSignal?AbortSignal.any([parentSignal,deadline]):deadline;let metadata=0,payloads=0;
    try {
    for(const name of names.filter(name=>/^[a-f0-9]{64}\.json$/u.test(name)).sort()){
      signal.throwIfAborted();const file=join(directory,name),size=(await stat(file)).size;metadata+=size;if(size>1024*1024)throw Error('Catalog metadata record exceeds its bound.');if(metadata>16*1024*1024)return;
      const locator=JSON.parse(await readFile(file,{encoding:'utf8',signal}));
      const node=locator.nodeReceipt,access=node?.compilerSupplementBaseline?.scope?.sourceAccessRef,baselineDigest=node?.compilerSupplementBaseline?.adapterReference?.adapterEvidenceDigest;
      if(sourceAccessRef!==undefined&&access!==sourceAccessRef||!wanted.has(baselineDigest))continue;
      if(name!==`${digest(locator.nodeReceiptDigest)}.json`)throw Error('Catalog locator identity differs.');if(++payloads>8)return;
      const admitted=await this.readCatalog(scope,locator,signal),fact=wanted.get(admitted.baselineEvidenceDigest);if(!fact)throw Error('Catalog baseline identity changed during read.');
      attachGoCoordinateCatalog(fact,admitted.catalog,admitted.evidenceDigest);wanted.delete(admitted.baselineEvidenceDigest);if(!wanted.size)return;
    }
    } catch(error) {
      parentSignal?.throwIfAborted();
      // Only our own cancellation ends this bounded page; malformed authority remains fatal.
      if(deadline.aborted&&(error===deadline.reason||(error as {name?:unknown;cause?:unknown})?.name==='AbortError'&&(error as {cause?:unknown}).cause===deadline.reason))return;
      throw error;
    }
  }
}

function validateBaselineNode(scope:Scope,record:{evidenceDigest:string;traceIds:readonly string[]},baseline:CompilerBaselineMetadata,sourceAccessRef:unknown,grantGeneration?:number):void {
 const node=baseline.nodeReceipt as {source?:{repositoryId?:string;revision?:string};status?:string;adapterEvidenceDigest?:string;adapterEvidenceStored?:boolean;adapterEvidenceTransport?:{kind?:string;manifestDigest?:string};traceIds?:string[];adapterRetention?:unknown};
 if(node?.adapterEvidenceTransport&&(Object.keys(node.adapterEvidenceTransport).sort().join(",")!=="kind,manifestDigest"||node.adapterEvidenceTransport.kind!=="chunked-json-v1"||typeof node.adapterEvidenceTransport.manifestDigest!=="string"||!/^sha256:[a-f0-9]{64}$/u.test(node.adapterEvidenceTransport.manifestDigest)))throw Error("Compiler baseline locator transport differs.");
 const sealedTransportDigest=baseline.sealedTransportDigest??record.evidenceDigest;
 if(baseline.sealedTransportDigest!==undefined&&!/^sha256:[a-f0-9]{64}$/u.test(baseline.sealedTransportDigest))throw Error("Compiler baseline transport identity differs.");
 const retention=node.adapterRetention as {adapterId?:unknown;scope?:unknown}|undefined;
 if(typeof sourceAccessRef!=="string"||!sourceAccessRef||sourceAccessRef.length>512||baseline.nodeReceiptDigest!==`sha256:${digest(node)}`||node.source?.repositoryId!==scope.repositoryId||node.source.revision!==scope.revision||node.status!=="passed"||node.adapterEvidenceStored!==true||node.adapterEvidenceDigest!==sealedTransportDigest||canonical(node.traceIds??[])!==canonical(record.traceIds)||!retention||Object.keys(retention).sort().join(",")!=="adapterId,scope"||retention.adapterId!=="http-service"||!exactRetentionScope(retention.scope,scope,sourceAccessRef,grantGeneration))throw Error("Compiler baseline locator lacks exact sealed source membership.");
}
