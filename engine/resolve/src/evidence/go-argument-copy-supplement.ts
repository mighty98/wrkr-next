import {createHash} from 'node:crypto';
import {assuranceDigest,canonicalAssuranceJson} from '@thewrkr/worlds';
import {createCompilerSupplementBaselineValidator,validateCompilerSupplementManifest,validateCompilerEvidenceUnit,validateCompilerEvidenceSourceHeader,validateGoArgumentCopyWitness,validateGoArgumentCopySourceHeader,type CompilerEvidenceUnit,type CompilerEvidenceSourceHeader} from '@thewrkr/worlds/compiler-evidence-supplement';
import {verifyGoCompilerCallEvidence,getGoCallBindings,getGoArgumentCopies,goArgumentCopyKey,verifyGoArgumentCopyWitnessBinding,type GoArgumentCopyWitness} from './go-compiler-calls.js';
import {admitGoWriterAuthoritySupplements,getAdmittedGoWriterAuthority,type WriterAuthorityBatch,type AdmittedGoWriterAuthority} from './go-writer-authority-supplement.js';

function fail():never{throw Error('Argument-copy supplement lacks exact native, source or typed binding authority');}
const same=(a:unknown,b:unknown)=>canonicalAssuranceJson(a)===canonicalAssuranceJson(b);
const size=(x:unknown)=>Buffer.byteLength(canonicalAssuranceJson(x));
const hash=(x:Buffer)=>'sha256:'+createHash('sha256').update(x).digest('hex');
export interface AdmittedGoArgumentCopies {
 readonly kind:'AdmittedGoArgumentCopies';readonly baselineCompilerProjectionDigest:string;
 readonly cacheIdentity:string;readonly verifiedUnitKeys:readonly string[];
 readonly writer?:AdmittedGoWriterAuthority;
}
const admitted=new WeakMap<AdmittedGoArgumentCopies,readonly GoArgumentCopyWitness[]>();

/** Parent-node/object membership is authenticated by the existing retained
 * transport. This layer rechecks baseline, native header, source and typed site;
 * absent inline delivery is not evidence of absence or a purity certificate. */
export function admitGoArgumentCopySupplements(input:{baselineEvidence:unknown;revision:string;traceIds:readonly string[];supplements:readonly WriterAuthorityBatch[];writerSupplements?:readonly WriterAuthorityBatch[]|undefined;source:(path:string)=>Buffer|undefined}):AdmittedGoArgumentCopies {
 const facts=verifyGoCompilerCallEvidence(input.baselineEvidence,input.revision,input.traceIds);
 if(!facts||facts.version<3||facts.dependencyInventory?.buildIdentityScope!=='complete-original-source-build-v2'||!input.supplements.length||input.supplements.length>32)fail();
 const baselineCompilerProjectionDigest=assuranceDigest((input.baselineEvidence as {compilerCalls:unknown}).compilerCalls),binding=createCompilerSupplementBaselineValidator(input.baselineEvidence);
 const membership=new Map<string,CompilerEvidenceUnit>(),objectDigests=new Set<string>();let header:CompilerEvidenceSourceHeader|undefined,totalBytes=0;
 const writerBatches=[...(input.writerSupplements??[]),...input.supplements.filter(batch=>batch.units.some(unit=>unit.family==='writer-authority'))];
 const writer=writerBatches.length?admitGoWriterAuthoritySupplements({...input,supplements:writerBatches,argumentCopyPrerequisites:true,carrierPrerequisites:true}):undefined;
 for(const batch of input.supplements){
  const manifest=validateCompilerSupplementManifest(batch.manifest);binding(manifest.binding);
  if(manifest.version!==3||batch.headers.length!==manifest.headers.length||batch.units.length!==manifest.units.length||manifest.headers.some(row=>!['argument-copy','writer-authority'].includes(row.family))||manifest.units.some(row=>!['argument-copy','writer-authority'].includes(row.family)))fail();
  const objects=new Map<string,CompilerEvidenceUnit|CompilerEvidenceSourceHeader>();for(const object of [...batch.headers,...batch.units]){const digest=assuranceDigest(object);if(objects.has(digest))fail();objects.set(digest,object);}
  for(const row of manifest.headers){
   const object=objects.get(row.payloadDigest);if(!object||object.kind!=='GoCompilerEvidenceSourceHeader'||size(object)!==row.payloadBytes)fail();
   const next=validateCompilerEvidenceSourceHeader(object,manifest.binding.nativeIdentity);if(next.family!==row.family||next.source!==row.source||next.nativeUnitCount!==row.nativeUnitCount)fail();
   if(next.family==='argument-copy'){if(next.source!=='compiler'||header&&!same(header,next))fail();validateGoArgumentCopySourceHeader(next.header,next.nativeUnitCount);if(!header)totalBytes+=size(next);header=next;}
   objectDigests.add(row.payloadDigest);
  }
  for(const row of manifest.units){
   const object=objects.get(row.payloadDigest);if(!object||object.kind!=='GoCompilerEvidenceUnit'||size(object)!==row.payloadBytes)fail();
   const next=validateCompilerEvidenceUnit(object,manifest.binding.nativeIdentity);if(next.unitKey!==row.unitKey||next.family!==row.family||next.source!==row.source||!same(next.requires,row.requires))fail();
   if(next.family==='argument-copy'){const old=membership.get(next.unitKey);if(old&&!same(old,next))fail();if(!old){membership.set(next.unitKey,next);totalBytes+=size(next);}}
   objectDigests.add(row.payloadDigest);
  }
  objectDigests.add(assuranceDigest(manifest));if(totalBytes>2097152||membership.size>8192)fail();
 }
 if(!header||membership.size>header.nativeUnitCount)fail();
 const native=validateGoArgumentCopySourceHeader(header.header,header.nativeUnitCount).native;
 if('argumentCopies' in facts&&facts.argumentCopies){const inline=facts.argumentCopies;if(inline.nativeWitnessCount!==header.nativeUnitCount||inline.nativeOmittedWitnessCount!==native.omittedWitnessCount||inline.nativeTruncated!==native.truncated)fail();}
 const extra=writer?getAdmittedGoWriterAuthority(writer,baselineCompilerProjectionDigest):undefined;
 const sites=new Map(getGoCallBindings(facts,true).sites.map(site=>[goArgumentCopyKey(site,-1),site]));
 for(const site of extra?.sites??[]){const key=goArgumentCopyKey(site,-1),old=sites.get(key);if(old&&!same(old,site))fail();sites.set(key,site);}
 const sourceDigests=new Map(Object.entries(facts.sourceDigests));for(const owner of extra?.owners??[]){const old=sourceDigests.get(owner.symbol.path);if(old&&old!==owner.fileDigest)fail();sourceDigests.set(owner.symbol.path,owner.fileDigest);}
 const copies=new Map(getGoArgumentCopies(facts).map(w=>[goArgumentCopyKey(w,w.actualIndex),w]));
 const checked=new Map<string,Buffer>();
 for(const unit of membership.values()){
  const witness=validateGoArgumentCopyWitness(unit.value),site=sites.get(goArgumentCopyKey(witness,-1));verifyGoArgumentCopyWitnessBinding(witness,site);
  if(!site)fail();let bytes=checked.get(witness.path);if(!bytes){bytes=input.source(witness.path);if(!bytes||hash(bytes)!==sourceDigests.get(witness.path))fail();checked.set(witness.path,bytes);}
  const actual=site.actuals[witness.actualIndex];if(!actual||site.endOffset>bytes.length||actual.startOffset<site.startOffset||actual.endOffset>site.endOffset||actual.startOffset>=actual.endOffset)fail();
  const key=goArgumentCopyKey(witness,witness.actualIndex),old=copies.get(key);if(old&&!same(old,witness))fail();copies.set(key,structuredClone(witness));
 }
 const witnesses=[...copies.values()];if(witnesses.length>header.nativeUnitCount||size(witnesses)+size(header)>2097152)fail();
 const handle:AdmittedGoArgumentCopies=Object.freeze({kind:'AdmittedGoArgumentCopies',baselineCompilerProjectionDigest,cacheIdentity:assuranceDigest([baselineCompilerProjectionDigest,[...objectDigests].sort()]),verifiedUnitKeys:Object.freeze([...membership.keys()].sort()),...(writer?{writer}:{})});
 admitted.set(handle,witnesses);return handle;
}
export function getAdmittedGoArgumentCopies(handle:AdmittedGoArgumentCopies,baselineCompilerProjectionDigest:string):GoArgumentCopyWitness[]{
 const witnesses=admitted.get(handle);if(!witnesses||handle.baselineCompilerProjectionDigest!==baselineCompilerProjectionDigest)fail();return structuredClone(witnesses) as GoArgumentCopyWitness[];
}
