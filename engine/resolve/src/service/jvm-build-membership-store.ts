import {validateJvmObservedBuildMembership} from '@thewrkr/worlds/jvm-build-membership';
import {readObservedJvmSourceMembership,type ObservedJvmSourceMembership} from '../evidence/jvm-build-membership.js';
import {AssuranceEvidenceStore} from './assurance-evidence-store.js';
import {RetainedBuildMembershipStore} from './retained-build-membership-store.js';
export class JvmBuildMembershipStore extends RetainedBuildMembershipStore<ObservedJvmSourceMembership> {
 constructor(directory:string,evidence:AssuranceEvidenceStore){super(directory,evidence,{
  describe(value){const observation=value as {kind?:string;buildMembership?:unknown};if(observation?.kind!=='JvmOperationObservation'||observation.buildMembership===undefined)return null;const packet=validateJvmObservedBuildMembership(observation.buildMembership);return {revision:packet.selection.revision,modelDigest:packet.modelReceipt.digest};},
  read:readObservedJvmSourceMembership,
  modelDigest:value=>value.modelReceiptDigest,
 });}
}
