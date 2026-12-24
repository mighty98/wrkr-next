import {assuranceDigest} from '@thewrkr/worlds';
import {validatePythonAttributeResolution} from '@thewrkr/worlds/python-attribute-resolution';
import {readObservedPythonAttributeResolution,type ObservedPythonAttributeResolution} from '../evidence/python-attribute-resolution.js';
import {AssuranceEvidenceStore} from './assurance-evidence-store.js';
import {RetainedBuildMembershipStore} from './retained-build-membership-store.js';

export class PythonAttributeObservationStore extends RetainedBuildMembershipStore<ObservedPythonAttributeResolution>{
 constructor(directory:string,evidence:AssuranceEvidenceStore){super(directory,evidence,{
  describe(value){const raw=value as {kind?:unknown;version?:unknown;source?:{revision?:unknown};entrypointDigest?:unknown;attributeResolution?:unknown};if(raw.kind!=='WorldsRepositoryExecutionEvidence'||raw.version!==1||typeof raw.source?.revision!=='string'||typeof raw.entrypointDigest!=='string'||raw.attributeResolution===undefined)return null;const observation=validatePythonAttributeResolution(raw.attributeResolution,raw.entrypointDigest);return {revision:raw.source.revision,modelDigest:assuranceDigest(observation)};},
  read:readObservedPythonAttributeResolution,modelDigest:value=>value.modelDigest,
 });}
}
