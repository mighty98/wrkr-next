import {assuranceDigest,canonicalAssuranceJson} from '@thewrkr/worlds';
import {validateGoCompilerSourceFile,validateGoSourceBytes,type GoCompilerSourceFile,type GoSourceBytes} from '@thewrkr/worlds/go-compiler-source-file';
import {createCompilerSupplementBaselineValidator,validateCompilerEvidenceUnit,validateCompilerEvidenceSourceHeader,type CompilerEvidenceUnit,type CompilerEvidenceSourceHeader} from '@thewrkr/worlds/compiler-evidence-supplement';
import {validateCompilerSupplementOrClosureManifest,assertCompleteCompilerClosureBatches,type CompilerSupplementOrClosureManifest} from '@thewrkr/worlds/compiler-evidence-closure';
import type {GoCompilerSemanticFacts} from './go-compiler-calls.js';
import type {SourceBytes} from './go-evaluation-provenance.js';
export interface GoDependencySourceBatch {manifest:CompilerSupplementOrClosureManifest;headers:readonly CompilerEvidenceSourceHeader[];units:readonly CompilerEvidenceUnit[];sourceFiles?:readonly {unitKey:string;value:GoCompilerSourceFile;source:GoSourceBytes}[]}
export interface GoDependencySourceRequest {package:string;packageSourceDigest:string;path:string;fileDigest:string}
const fail=():never=>{throw Error('Dependency source bytes lack their exact compiler supplement authority.');};
const key=(packageName:string,path:string,digest:string)=>JSON.stringify([packageName,path,digest]);
/** Source manifests may be admitted against the structural baseline before any
 * positive body proof. No host cache or repository-relative fallback is used. */
export function createGoDependencySourceResolver(baselineEvidence:unknown,facts:GoCompilerSemanticFacts,batches:readonly GoDependencySourceBatch[]){
 const inventory=facts.dependencyInventory;if(!inventory)fail();const validateBinding=createCompilerSupplementBaselineValidator(baselineEvidence),sources=new Map<string,{value:GoCompilerSourceFile;bytes:SourceBytes}>(),charged=new Map<string,SourceBytes>();let total=0,count=0;
 for(const batch of assertCompleteCompilerClosureBatches([...batches])){
  if(++count>32)fail();const manifest=validateCompilerSupplementOrClosureManifest(batch.manifest);validateBinding(manifest.binding);
  const objects=new Map([...batch.headers,...batch.units].map(object=>[assuranceDigest(object),object]));if(objects.size!==batch.headers.length+batch.units.length||batch.headers.length!==manifest.headers.length||batch.units.length!==manifest.units.length)fail();
  for(const row of manifest.headers){const object=objects.get(row.payloadDigest);if(!object||object.kind!=='GoCompilerEvidenceSourceHeader'||Buffer.byteLength(canonicalAssuranceJson(object))!==row.payloadBytes)fail();const header=validateCompilerEvidenceSourceHeader(object,manifest.binding.nativeIdentity);if(header.family!==row.family||header.source!==row.source||header.nativeUnitCount!==row.nativeUnitCount)fail();}
  const files=new Map((batch.sourceFiles??[]).map(row=>[row.unitKey,row]));if(files.size!==(batch.sourceFiles?.length??0))fail();
  for(const row of manifest.units){const object=objects.get(row.payloadDigest);if(!object||object.kind!=='GoCompilerEvidenceUnit'||Buffer.byteLength(canonicalAssuranceJson(object))!==row.payloadBytes)fail();const unit=validateCompilerEvidenceUnit(object,manifest.binding.nativeIdentity);if(unit.unitKey!==row.unitKey||unit.family!==row.family||unit.source!==row.source||unit.capabilityVersion!==row.capabilityVersion||canonicalAssuranceJson(unit.requires)!==canonicalAssuranceJson(row.requires))fail();if(unit.family!=='source-file')continue;
   const file=files.get(unit.unitKey);if(!file||canonicalAssuranceJson(file.value)!==canonicalAssuranceJson(unit.value))fail();files.delete(unit.unitKey);const value=validateGoCompilerSourceFile(unit.value,inventory),content=validateGoSourceBytes(file!.source,value),sourceKey=key(value.package,value.path,value.fileDigest),old=sources.get(sourceKey);if(old&&canonicalAssuranceJson(old.value)!==canonicalAssuranceJson(value))fail();
   if(!old&&sources.size>=8192)fail();let bytes=charged.get(value.fileDigest);if(!bytes){total+=content.length;if(total>32*1024*1024)fail();const starts=[0];for(let i=0;i<content.length;i++)if(content[i]===10)starts.push(i+1);bytes={content,starts,bytes:content.length};charged.set(value.fileDigest,bytes);}sources.set(sourceKey,{value,bytes});
  }if(files.size)fail();
 }
 return {sourceForDependency:(packageName:string,path:string,digest:string)=>sources.get(key(packageName,path,digest))?.bytes,dependencySource:(request:GoDependencySourceRequest)=>{const row=sources.get(key(request.package,request.path,request.fileDigest));if(row&&row.value.packageSourceDigest!==request.packageSourceDigest)fail();return row?.bytes.content;},bytes:total};
}
