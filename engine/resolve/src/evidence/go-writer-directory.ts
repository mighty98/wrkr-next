import {assuranceDigest,canonicalAssuranceJson} from '@thewrkr/worlds';
import {createCompilerSupplementBaselineValidator,validateCompilerSupplementManifest,validateCompilerEvidenceSourceHeader,validateCompilerEvidenceUnit,validateGoCompilerOwnerDirectoryHeader,validateGoCompilerOwnerDirectoryPage,type GoCompilerOwnerDirectoryHeader,type GoCompilerOwnerDirectoryPage} from '@thewrkr/worlds/compiler-evidence-supplement';
import {verifyGoCompilerCallEvidence,hasGoPhysicalCoordinates} from './go-compiler-calls.js';
import type {WriterAuthorityBatch} from './go-writer-authority-supplement.js';

const same=(a:unknown,b:unknown)=>canonicalAssuranceJson(a)===canonicalAssuranceJson(b);
const order=(a:string,b:string)=>Buffer.compare(Buffer.from(a),Buffer.from(b));
const size=(value:unknown)=>Buffer.byteLength(canonicalAssuranceJson(value));
const fail=(reason:string):never=>{throw Error(`Compiler owner directory: ${reason}`);};
export interface AdmittedGoWriterDirectory {
 baselineEvidenceDigest:string;directoryDigest:string;totalOwners:number;owners:readonly string[];
 complete:boolean;nextOffset:number;pageCount:number;admittedOffsets:readonly number[];cacheIdentity:string;
}
/** An authenticated name inventory is scheduling evidence only. Its completion
 * never establishes exhaustive effects, missing writers, or safe independence. */
export function admitGoWriterDirectory(input:{baselineEvidence:unknown;revision:string;traceIds:readonly string[];batches:readonly WriterAuthorityBatch[]}):AdmittedGoWriterDirectory|undefined {
 if(!input.batches.length)return undefined;
 if(input.batches.length>128)fail('batch window exceeded');
 const facts=verifyGoCompilerCallEvidence(input.baselineEvidence,input.revision,input.traceIds);
 if(!facts||!hasGoPhysicalCoordinates(facts))throw Error('Compiler owner directory: physical compiler baseline required');
 const verifyBinding=createCompilerSupplementBaselineValidator(input.baselineEvidence),pages=new Map<number,GoCompilerOwnerDirectoryPage>(),objects=new Set<string>();
 let header:GoCompilerOwnerDirectoryHeader|undefined,bytes=0;
 for(const batch of input.batches){
  const manifest=validateCompilerSupplementManifest(batch.manifest);verifyBinding(manifest.binding);
  const members=new Map<string,unknown>();
  for(const value of [...batch.headers,...batch.units]){const hash=assuranceDigest(value);if(members.has(hash))fail('duplicate batch object');members.set(hash,value);}
  let batchHeader:GoCompilerOwnerDirectoryHeader|undefined;
  for(const row of manifest.headers){
   const raw=members.get(row.payloadDigest);if(!raw||size(raw)!==row.payloadBytes)fail('header membership differs');
   const value=validateCompilerEvidenceSourceHeader(raw,manifest.binding.nativeIdentity);
   if(value.family!=='writer-directory'||value.source!=='compiler'||value.nativeUnitCount!==row.nativeUnitCount||value.family!==row.family||value.source!==row.source)fail('header family differs');
   const next=validateGoCompilerOwnerDirectoryHeader(value.header,manifest.binding.nativeIdentity);
   if(value.nativeUnitCount!==next.pageCount||header&&!same(header,next))fail('inconsistent directory header');
   const native=next.compilerHeader as {nativeHeader:Record<string,unknown>};
   if(next.compilerFactsDigest!==facts.inventoryDigest||native.nativeHeader.causalCompleteness!==false||native.nativeHeader.executionModes!==facts.executionModes||!same(native.nativeHeader.gaps,facts.gaps))fail('baseline authority differs');
   header=next;batchHeader=next;objects.add(row.payloadDigest);
  }
  if(manifest.units.length&&!batchHeader)fail('page lacks its directory header');
  for(const row of manifest.units){
   const raw=members.get(row.payloadDigest);if(!raw||size(raw)!==row.payloadBytes)fail('page membership differs');
   const unit=validateCompilerEvidenceUnit(raw,manifest.binding.nativeIdentity);
   if(unit.family!=='writer-directory'||unit.source!=='compiler'||unit.unitKey!==row.unitKey||unit.family!==row.family||unit.source!==row.source||unit.capabilityVersion!==row.capabilityVersion||unit.requires.length||row.requires.length)fail('page descriptor differs');
   const page=validateGoCompilerOwnerDirectoryPage(unit.value,batchHeader);
   const old=pages.get(page.offset);if(old&&!same(old,page))fail('conflicting page');
   if(!old){bytes+=size(page);if(bytes>32*1024*1024||pages.size>=8192)fail('directory read window exceeded');pages.set(page.offset,page);}
   objects.add(row.payloadDigest);
  }
  if(members.size!==manifest.headers.length+manifest.units.length)fail('unlisted directory object');
  objects.add(assuranceDigest(manifest));
 }
 if(!header)return undefined;
 const offsets=[...pages.keys()].sort((a,b)=>a-b),owners=offsets.flatMap(offset=>pages.get(offset)!.owners);
 if(owners.some((owner,i)=>i>0&&order(owners[i-1]!,owner)>=0))fail('page ordering or ownership overlaps');
 let nextOffset=0;while(pages.has(nextOffset))nextOffset+=pages.get(nextOffset)!.owners.length;
 const complete=owners.length===header.totalOwners&&pages.size===header.pageCount&&nextOffset===header.totalOwners;
 if(complete&&assuranceDigest(owners)!==header.directoryDigest)fail('complete directory digest differs');
 return {baselineEvidenceDigest:assuranceDigest(input.baselineEvidence),directoryDigest:header.directoryDigest,totalOwners:header.totalOwners,owners,complete,nextOffset,pageCount:header.pageCount,admittedOffsets:offsets,cacheIdentity:assuranceDigest([...objects].sort())};
}
