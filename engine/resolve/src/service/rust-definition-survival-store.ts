import {assuranceDigest} from '@thewrkr/worlds';
import {validateRustDefinitionSurvival} from '@thewrkr/worlds/rust-definition-survival';
import {readObservedRustDefinitionSurvival,type ObservedRustDefinitionSurvival} from '../evidence/rust-definition-survival.js';
import {AssuranceEvidenceStore} from './assurance-evidence-store.js';
import {RetainedBuildMembershipStore} from './retained-build-membership-store.js';
/** Opt-in retained compiler observation. No default service or graph wiring. */
export class RustDefinitionSurvivalStore extends RetainedBuildMembershipStore<ObservedRustDefinitionSurvival>{
 constructor(directory:string,evidence:AssuranceEvidenceStore){super(directory,evidence,{
 adapterId:'rust-definition-survival',
 describe(value){if(!value||typeof value!=='object'||(value as {kind?:string}).kind!=='RustDefinitionSurvival')return null;const packet=validateRustDefinitionSurvival(value);return {revision:packet.source.revision,modelDigest:assuranceDigest(packet)};},
 read:readObservedRustDefinitionSurvival,modelDigest:value=>value.modelDigest,
 });}
}
