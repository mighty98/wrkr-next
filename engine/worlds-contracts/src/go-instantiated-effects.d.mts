import type {GoCallInstantiationIndex} from './go-call-instantiation.mjs';
export interface GoInstantiatedEffectsContext {compiler:string;sourceDigests:Record<string,string>;callInstantiationIndex:GoCallInstantiationIndex;dependencyInventory:any;repositoryEffects?:any}
export interface GoInstantiatedEffects {kind:'GoInstantiatedEffects';version:1;compiler:string;target:string;buildDigest:string;sourceInventoryDigest:string;instanceIndexDigest:string;records:Array<{ref:{domain:'repository'|'dependency';authority:'repository-effects'|'dependency-effects';function:string};instanceId:string;instanceDigest:string;declarationAuthorityDigest:string;typeEnvironmentDigest:string;effect:Record<string,unknown>;evaluation:Record<string,unknown>|null}>;omittedInstances:string[];unknowns:string[]}
export function goInstantiatedDeclarationRecords(context:GoInstantiatedEffectsContext):Map<string,Record<string,unknown>>;
export function mergeGoInstantiationSidecar<T extends {callInstantiationIndex?:GoCallInstantiationIndex}>(facts:T,sidecar:unknown):T & {callInstantiationIndex:GoCallInstantiationIndex;instantiatedEffects:unknown;literalCallables?:unknown;instantiatedEvaluationSummaryDemandReceipts?:unknown[]};
export function normalizeGoInstantiatedEffects(raw:unknown,context:GoInstantiatedEffectsContext):GoInstantiatedEffects;
export function validateGoInstantiatedEffects(value:unknown,context:GoInstantiatedEffectsContext):GoInstantiatedEffects;

export function goInstantiatedProjectionRoots(index:GoCallInstantiationIndex,raw:unknown,sourceDigests:Record<string,string>,owners:Iterable<string>,callerExpressions?:unknown[],extraInstanceIds?:string[],literalCallables?:unknown):{instanceIds:string[];typeIds:string[]};

export function goInstantiatedDeclarationPriorityRoots(index:GoCallInstantiationIndex,instanceIds:Iterable<string>,repository:unknown):Set<string>;
