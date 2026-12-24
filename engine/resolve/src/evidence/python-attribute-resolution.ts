import {assuranceDigest} from '@thewrkr/worlds';
import {validatePythonAttributeResolution} from '@thewrkr/worlds/python-attribute-resolution';
import {readRetainedBuildObservation} from './retained-build-observation.js';
import type {BuildMembershipDescriptor,BuildMembershipReadContext} from '../service/retained-build-membership-store.js';

export interface ObservedPythonAttributeResolution { revision:string; nodeReceiptDigest:string; adapterEvidenceDigest:string; runtimeId:string; network:"none"; observation:unknown; modelDigest:string; }

/** Admit only a sealed, source-granted Python attribute observation. */
export async function readObservedPythonAttributeResolution(descriptor:BuildMembershipDescriptor,context:BuildMembershipReadContext):Promise<ObservedPythonAttributeResolution>{
 const raw=await readRetainedBuildObservation(descriptor,context),source=raw.source as {repositoryId?:unknown;revision?:unknown}|undefined;
 if(raw.kind!=='WorldsRepositoryExecutionEvidence'||raw.version!==1||source?.repositoryId!==context.repositoryId||source.revision!==context.revision||typeof raw.entrypointDigest!=='string'||typeof raw.runtimeId!=='string'||!raw.runtimeId.startsWith('python:')||raw.network!=="none"||raw.attributeResolution===undefined)throw Error('Python attribute observation differs from retained source execution.');
 const observation=validatePythonAttributeResolution(raw.attributeResolution,raw.entrypointDigest);
 return Object.freeze({revision:context.revision,nodeReceiptDigest:descriptor.nodeReceiptDigest,adapterEvidenceDigest:descriptor.adapterReference.adapterEvidenceDigest,runtimeId:raw.runtimeId,network:"none" as const,observation:structuredClone(observation),modelDigest:assuranceDigest(observation)});
}
