import {assuranceDigest} from '@thewrkr/worlds';
import {validatePythonFiniteRegistryObservation} from '@thewrkr/worlds/python-registry-observation';
import {readRetainedBuildObservation} from './retained-build-observation.js';
import type {BuildMembershipDescriptor,BuildMembershipReadContext} from '../service/retained-build-membership-store.js';

/** A sealed record of what a selected Python execution observed about finite
 * registries. This is evidence for later independent analysis only; it grants
 * no completeness or dynamic-frontier-closing authority. */
export interface ObservedPythonRegistryObservation {
  revision:string;
  nodeReceiptDigest:string;
  adapterEvidenceDigest:string;
  runtimeId:string;
  network:"none";
  observation:unknown;
  modelDigest:string;
}

export async function readObservedPythonRegistryObservation(descriptor:BuildMembershipDescriptor,context:BuildMembershipReadContext):Promise<ObservedPythonRegistryObservation>{
  const raw=await readRetainedBuildObservation(descriptor,context),source=raw.source as {repositoryId?:unknown;revision?:unknown}|undefined;
  if(raw.kind!=="WorldsRepositoryExecutionEvidence"||raw.version!==1||source?.repositoryId!==context.repositoryId||source.revision!==context.revision||typeof raw.entrypointDigest!=="string"||typeof raw.runtimeId!=="string"||!raw.runtimeId.startsWith('python:')||raw.network!=="none"||raw.registryResolution===undefined)throw Error('Python registry observation differs from retained source execution.');
  const observation=validatePythonFiniteRegistryObservation(raw.registryResolution,raw.entrypointDigest);
  return Object.freeze({revision:context.revision,nodeReceiptDigest:descriptor.nodeReceiptDigest,adapterEvidenceDigest:descriptor.adapterReference.adapterEvidenceDigest,runtimeId:raw.runtimeId,network:"none" as const,observation:structuredClone(observation),modelDigest:assuranceDigest(observation)});
}
