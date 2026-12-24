import {assuranceDigest} from '@thewrkr/worlds';
import {validateRustObservedWorkspaceTargets,validateRustBuiltWorkspaceObservation} from '@thewrkr/worlds/rust-workspace-targets';
import {readObservedRustWorkspaceTargets,type ObservedRustWorkspaceTargets} from '../evidence/rust-workspace-targets.js';
import {AssuranceEvidenceStore} from './assurance-evidence-store.js';
import {RetainedBuildMembershipStore} from './retained-build-membership-store.js';
export class RustWorkspaceTargetStore extends RetainedBuildMembershipStore<ObservedRustWorkspaceTargets>{
 constructor(directory:string,evidence:AssuranceEvidenceStore){super(directory,evidence,{
 describe(value){
  const raw=value as {kind?:string;rustNativeSelection?:{workspaceTargets?:unknown};rustWorkspaceObservation?:unknown};
  if(raw?.kind!=='WorldsRepositoryExecutionEvidence')return null;
  if(raw.rustWorkspaceObservation!==undefined&&raw.rustNativeSelection!==undefined)throw Error('Ambiguous Rust workspace observation.');
  const packet=raw.rustWorkspaceObservation!==undefined?validateRustBuiltWorkspaceObservation(raw.rustWorkspaceObservation).workspaceTargets:raw.rustNativeSelection?.workspaceTargets!==undefined?validateRustObservedWorkspaceTargets(raw.rustNativeSelection.workspaceTargets):null;
  return packet?{revision:packet.revision,modelDigest:assuranceDigest(packet)}:null;
 },
 read:readObservedRustWorkspaceTargets,modelDigest:value=>value.modelDigest,
 });}
}
