import {createHash} from 'node:crypto';
import {assuranceDigest} from '@thewrkr/worlds';
import {validateRustBuiltWorkspaceObservation,validateRustObservedWorkspaceTargets,type RustObservedWorkspaceTargets} from '@thewrkr/worlds/rust-workspace-targets';
import {readRetainedBuildObservation} from './retained-build-observation.js';
import type {BuildMembershipDescriptor,BuildMembershipReadContext} from '../service/retained-build-membership-store.js';
export interface ObservedRustWorkspaceTargets {kind:'ObservedRustWorkspaceTargets';revision:string;modelDigest:string;nodeReceiptDigest:string;adapterEvidenceDigest:string;packet:RustObservedWorkspaceTargets}
const admitted=new WeakSet<ObservedRustWorkspaceTargets>();
const fail=():never=>{throw Error('Rust workspace targets differ from retained selection or pinned source.');};
/** Byte corroboration alone grants no signed build or causal authority. */
export async function verifyRustWorkspaceTargetSources(value:unknown,context:{revision:string;source:(path:string,maxBytes:number)=>Promise<Buffer>;signal?:AbortSignal}):Promise<RustObservedWorkspaceTargets>{
 const packet=validateRustObservedWorkspaceTargets(value);if(packet.revision!==context.revision)fail();
 await verifyRustWorkspaceTargetRows(packet.packages,context);return packet;
}
/** Verify real collector rows without manufacturing a runtime packet. */
export async function verifyRustWorkspaceTargetRows(packages:RustObservedWorkspaceTargets['packages'],context:{source:(path:string,maxBytes:number)=>Promise<Buffer>;signal?:AbortSignal}):Promise<void>{
 const files=new Map<string,string>();
 for(const pkg of packages)for(const row of [{path:pkg.manifestPath,digest:pkg.manifestDigest},...pkg.targets.map(t=>({path:t.sourcePath,digest:t.sourceDigest}))]){const prior=files.get(row.path);if(prior&&prior!==row.digest)fail();files.set(row.path,row.digest);}
 let total=0;for(const [path,digest]of files){context.signal?.throwIfAborted();const limit=Math.min(16*1024*1024,64*1024*1024-total);const body=await context.source(path,limit);if(body.length>limit||'sha256:'+createHash('sha256').update(body).digest('hex')!==digest)fail();total+=body.length;}
}
export async function readObservedRustWorkspaceTargets(descriptor:BuildMembershipDescriptor,context:BuildMembershipReadContext):Promise<ObservedRustWorkspaceTargets>{
 const raw=await readRetainedBuildObservation(descriptor,context),source=raw.source as {repositoryId?:string;revision?:string},selection=raw.rustNativeSelection as Record<string,unknown>|undefined;
 if(raw.kind!=='WorldsRepositoryExecutionEvidence'||raw.version!==1||source?.repositoryId!==context.repositoryId||source.revision!==context.revision)fail();
 let packet:RustObservedWorkspaceTargets;
 if(raw.rustWorkspaceObservation!==undefined){
  if(selection!==undefined)fail();
  const observation=validateRustBuiltWorkspaceObservation(raw.rustWorkspaceObservation),built=observation.selection;
  if(built.revision!==context.revision||built.tree!==context.tree||raw.runtimeId!=='rust:'+built.manifestPath||raw.image!==built.executionImage||raw.capsuleDigest!==built.capsuleDigest)fail();
  packet=await verifyRustWorkspaceTargetSources(observation.workspaceTargets,context);
 }else{
 if(!selection||selection.kind!=='RustWorkspaceNativeSelection'||selection.version!==1||selection.executionAuthority!=='none'||selection.effectClosure!==false)fail();
 packet=await verifyRustWorkspaceTargetSources(selection!.workspaceTargets,context);
 const declared=raw.rustBuildSelection as Record<string,unknown>|undefined;if(!declared||declared.kind!=='RustWorkspaceBuildSelection'||declared.version!==1||declared.revision!==packet.revision)fail();
 const {digest:selectionDigest,...selectionBody}=declared!;if(selectionDigest!==packet.selectionDigest||assuranceDigest(selectionBody)!==selectionDigest||declared!.sourcePath!==selection!.sourcePath||declared!.binary!==selection!.binary||declared!.profile!==selection!.profile||declared!.toolchain!==selection!.toolchain)fail();
 if(selection!.sourceRevision!==packet.revision||selection!.sourceArchiveDigest!==packet.sourceArchiveDigest||selection!.selectionDigest!==packet.selectionDigest||selection!.metadataDigest!==packet.metadataDigest||selection!.compilerImage!==packet.compilerImage)fail();
 }
 const freeze=(value:unknown):void=>{if(value&&typeof value==='object'){for(const child of Object.values(value))freeze(child);Object.freeze(value);}};freeze(packet);
 const handle:ObservedRustWorkspaceTargets=Object.freeze({kind:'ObservedRustWorkspaceTargets',revision:context.revision,modelDigest:assuranceDigest(packet),nodeReceiptDigest:descriptor.nodeReceiptDigest,adapterEvidenceDigest:descriptor.adapterReference.adapterEvidenceDigest,packet});admitted.add(handle);return handle;
}
export function requireObservedRustWorkspaceTargets(value:ObservedRustWorkspaceTargets,revision:string):RustObservedWorkspaceTargets{if(!admitted.has(value)||value.revision!==revision)fail();return value.packet;}
