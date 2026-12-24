import {assuranceDigest} from '@thewrkr/worlds-contracts/assurance-json';
import {validateRustDefinitionSurvival} from '@thewrkr/worlds-contracts/rust-definition-survival';
import {createHash} from 'node:crypto';
/** Normalize only compiler observations checked against the immutable source
 * archive. The executor signs the complete returned packet, not this helper. */
export async function normalizeRustDefinitionSurvival({rows,compiler,source,target,context,readSource,signal}){
 if(!Array.isArray(rows)||rows.length>65536||typeof readSource!=='function')throw Error('Rust compiler record bound differs');
 const files=new Map(),definitions=[],exports=[],omittedExports=[],ids=new Set();let totalBytes=0;
 for(const row of rows){
  signal?.throwIfAborted();if(row.row!=='definition')continue;
  if(!Number.isSafeInteger(row.lo)||!Number.isSafeInteger(row.hi)||row.lo<0||row.hi<row.lo)throw Error('Rust compiler span differs');
  if(row.hi===row.lo)continue;
  const relative=typeof row.file==='string'?(row.file.startsWith('/src/')?row.file.slice(5):row.file):'';
  if(!relative||relative.startsWith('/')||relative.includes('\\')||relative.split('/').some(p=>!p||p==='.'||p==='..'))continue;
  if(!files.has(relative)){
   const bytes=await readSource(relative,16*1024*1024,signal);if(!Buffer.isBuffer(bytes)||bytes.length>16777216||totalBytes+bytes.length>64*1024*1024)throw Error('Rust compiler source admission exceeds bounds');
   totalBytes+=bytes.length;const digest='sha256:'+createHash('sha256').update(bytes).digest('hex');if(row.fileHash!=='sha256='+digest.slice(7))throw Error('Rust compiler-read source differs from pinned source');
   files.set(relative,{path:relative,byteLength:bytes.length,digest});
  }else if(row.fileHash!=='sha256='+files.get(relative).digest.slice(7))throw Error('Rust source hash changed between definitions');
  if(ids.has(row.id))throw Error('Rust compiler definition identity repeats');ids.add(row.id);
  definitions.push({id:row.id,definition:row.definition,kind:row.kind,visibility:row.public?'public':'restricted',source:{path:relative,start:row.lo,end:row.hi},expanded:row.fromExpansion,expansion:{kind:row.expansionKind,macroDefinition:row.macroDefinition}});
 }
 const byId=new Map(definitions.map(d=>[d.id,d]));
 for(const row of rows){if(row.row!=='export')continue;const d=byId.get(row.definitionId);if(d?.visibility==='public')exports.push({name:row.name,definitionId:d.id});else omittedExports.push({name:row.name,reason:'source-bound-public-definition-unavailable'});}
 const payload={kind:'RustDefinitionSurvival',version:1,compiler,source,target,context,contextDigest:assuranceDigest(context),sourceCoordinates:'original-file-bytes',files:[...files.values()],definitions,exports,omittedExports,codeAuthority:'declaration-survival',effectClosure:false,unknowns:['macro-effects','other-cfg-configurations','unrecorded-proc-macro-io']};
 return validateRustDefinitionSurvival({...payload,packetDigest:assuranceDigest(payload)});
}

export function rustDefinitionContext(rows,cargoEvents,procMacros,target){
 const contexts=rows.filter(r=>r.row==='context');if(contexts.length!==1)throw Error('Rust selected compiler context absent or repeated');
 if(!target||contexts[0].packageName!==target.packageName||contexts[0].crateName!==target.crateName)throw Error('Rust compiler package or crate differs from selected Cargo target');
 const fromHash=h=>{if(typeof h!=='string'||!/^sha256=[a-f0-9]{64}$/u.test(h))throw Error('Rust context hash is not SHA256');return 'sha256:'+h.slice(7);};
 const externs=rows.filter(r=>r.row==='extern').map(r=>({name:r.name,digest:fromHash(r.digest)}));
 const cfg=rows.filter(r=>r.row==='cfg').map(({name,value})=>({name,value}));
 const files=rows.filter(r=>r.row==='file');if(!files.length||files.length>16384||!Array.isArray(cargoEvents)||cargoEvents.length>32768||!Array.isArray(procMacros)||procMacros.length>4096)throw Error('Rust compiler context exceeds bounded inventory');
 return {argumentsDigest:fromHash(contexts[0].argumentsHash),environmentDigest:fromHash(contexts[0].environmentHash),cfg,externs,procMacros,buildScriptsDigest:assuranceDigest(cargoEvents.filter(e=>e.reason==='build-script-executed')),compilerFilesDigest:assuranceDigest(files)};
}
