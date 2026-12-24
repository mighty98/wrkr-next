import {createHash} from 'node:crypto';
import {assuranceDigest} from '@thewrkr/worlds';
import {validateRustDefinitionSurvival,type RustDefinitionSurvival} from '@thewrkr/worlds/rust-definition-survival';
import {readRetainedBuildObservation} from './retained-build-observation.js';
import type {BuildMembershipDescriptor,BuildMembershipReadContext} from '../service/retained-build-membership-store.js';
export interface ObservedRustDefinitionSurvival {readonly kind:'ObservedRustDefinitionSurvival';readonly sourceVerification:'exact-bytes-and-utf8-spans';readonly originalDeclarationIdentity:'not-independently-parsed';readonly revision:string;readonly tree:string;readonly modelDigest:string;readonly nodeReceiptDigest:string;readonly adapterEvidenceDigest:string;readonly packet:RustDefinitionSurvival}
const admitted=new WeakSet<ObservedRustDefinitionSurvival>();
const fail=():never=>{throw Error('Rust definition survival differs from retained source authority.');};
/** Pure byte corroboration grants no retained runtime authority. Compiler identity,
 * cfg/extern/build context and packet digest are checked by the shared contract. */
export async function verifyRustDefinitionSurvivalSources(value:unknown,context:{revision:string;tree:string;source:(path:string,maxBytes:number)=>Promise<Buffer>;signal?:AbortSignal}):Promise<RustDefinitionSurvival>{
 const packet=structuredClone(validateRustDefinitionSurvival(value));if(packet.source.revision!==context.revision||packet.source.tree!==context.tree)fail();
 let total=0;const byPath=new Map<string,RustDefinitionSurvival['definitions']>();for(const definition of packet.definitions){const rows=byPath.get(definition.source.path)??[];rows.push(definition);byPath.set(definition.source.path,rows);}
 for(const row of packet.files){context.signal?.throwIfAborted();const limit=Math.min(16777216,67108864-total);if(row.byteLength>limit)fail();const bytes=await context.source(row.path,limit);if(!Buffer.isBuffer(bytes)||bytes.length!==row.byteLength||bytes.length>limit||'sha256:'+createHash('sha256').update(bytes).digest('hex')!==row.digest)fail();total+=bytes.length;
  // Original Rust source coordinates are UTF-8 byte offsets, never generated
  // source guesses. Refuse offsets splitting a multibyte source character.
  try{new TextDecoder('utf-8',{fatal:true}).decode(bytes);}catch{fail();}
  for(const definition of byPath.get(row.path)??[]){const {start,end}=definition.source;if(start<0||end<=start||end>bytes.length||(start<bytes.length&&(bytes[start]!&0xc0)===0x80)||(end<bytes.length&&(bytes[end]!&0xc0)===0x80))fail();}
 }
 return packet;
}
export async function readObservedRustDefinitionSurvival(descriptor:BuildMembershipDescriptor,context:BuildMembershipReadContext):Promise<ObservedRustDefinitionSurvival>{
 const raw=await readRetainedBuildObservation(descriptor,context,'rust-definition-survival');
 const packet=await verifyRustDefinitionSurvivalSources(raw,context);
 const freeze=(v:unknown):void=>{if(v&&typeof v==='object'){for(const c of Object.values(v))freeze(c);Object.freeze(v);}};freeze(packet);
 const handle:ObservedRustDefinitionSurvival=Object.freeze({kind:'ObservedRustDefinitionSurvival',sourceVerification:'exact-bytes-and-utf8-spans',originalDeclarationIdentity:'not-independently-parsed',revision:context.revision,tree:context.tree,modelDigest:assuranceDigest(packet),nodeReceiptDigest:descriptor.nodeReceiptDigest,adapterEvidenceDigest:descriptor.adapterReference.adapterEvidenceDigest,packet});admitted.add(handle);return handle;
}
export function requireObservedRustDefinitionSurvival(value:ObservedRustDefinitionSurvival,revision:string,tree:string):RustDefinitionSurvival{if(!admitted.has(value)||value.revision!==revision||value.tree!==tree)fail();return value.packet;}
