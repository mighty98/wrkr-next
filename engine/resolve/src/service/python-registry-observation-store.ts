import {assuranceDigest} from '@thewrkr/worlds';
import {validatePythonFiniteRegistryObservation} from '@thewrkr/worlds/python-registry-observation';
import {readObservedPythonRegistryObservation,type ObservedPythonRegistryObservation} from '../evidence/python-registry-observation.js';
import {AssuranceEvidenceStore} from './assurance-evidence-store.js';
import {RetainedBuildMembershipStore} from './retained-build-membership-store.js';

/** Durable, source-granted storage for bounded Python registry observations.
 * The stored observation is intentionally non-authoritative: consumers must
 * independently establish lifecycle and loader completeness before using it. */
export class PythonRegistryObservationStore extends RetainedBuildMembershipStore<ObservedPythonRegistryObservation>{
 constructor(directory:string,evidence:AssuranceEvidenceStore){super(directory,evidence,{
  describe(value){const raw=value as {kind?:unknown;version?:unknown;source?:{revision?:unknown};entrypointDigest?:unknown;registryResolution?:unknown};if(raw.kind!=="WorldsRepositoryExecutionEvidence"||raw.version!==1||typeof raw.source?.revision!=="string"||typeof raw.entrypointDigest!=="string"||raw.registryResolution===undefined)return null;const observation=validatePythonFiniteRegistryObservation(raw.registryResolution,raw.entrypointDigest);return {revision:raw.source.revision,modelDigest:assuranceDigest(observation)};},
  read:readObservedPythonRegistryObservation,modelDigest:value=>value.modelDigest,
 });}
}
