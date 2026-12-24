import type {GoInstantiatedEffectsContext} from './go-instantiated-effects.mjs';
import type {GoCallableInstanceDescriptor} from './go-call-instantiation.mjs';
export interface GoEvaluationDemandInstance {instanceId:string;instanceDigest:string;declarationAuthorityDigest:string;}
export interface GoEvaluationDemandActual {owner:string;path:string;fileDigest:string;target:string|null;startOffset:number;endOffset:number;actualIndex:number;instanceContext?:{caller:GoEvaluationDemandInstance|null;callee:GoEvaluationDemandInstance|null};}
export interface GoEvaluationDemandScope {revision:string;compiler:string;target:string;buildDigest:string;sourceInventoryDigest:string;policyDigest:string;}
export interface GoEvaluationDemandSummary {ref:{domain:'dependency'|'repository';authority:'dependency-effects'|'repository-effects';function:string};path:string;fileDigest:string;bodyDigest:string;startOffset:number;endOffset:number;instance?:GoEvaluationDemandInstance|null;}
export type GoEvaluationDemandRequest = GoEvaluationDemandScope & ({kind:'GoEvaluationDemand';version:1;actuals:GoEvaluationDemandActual[];}|{kind:'GoEvaluationDemand';version:2;actuals:GoEvaluationDemandActual[];summaries:GoEvaluationDemandSummary[];}|{kind:'GoEvaluationDemand';version:3;actuals:Array<GoEvaluationDemandActual & {instanceContext:{caller:GoEvaluationDemandInstance|null;callee:GoEvaluationDemandInstance|null}}> ;summaries:Array<GoEvaluationDemandSummary & {instance:GoEvaluationDemandInstance|null}>;});
export interface NormalizedGoEvaluationDemand {request:GoEvaluationDemandRequest;raw:string;digest:string;}
export function goEvaluationDemandActualKey(actual:Pick<GoEvaluationDemandActual,'owner'|'path'|'target'|'startOffset'|'endOffset'|'actualIndex'|'instanceContext'>):string;
export function normalizeGoEvaluationDemand(value:unknown):Readonly<NormalizedGoEvaluationDemand>;

export function goEvaluationDemandSummaryKey(summary:Pick<GoEvaluationDemandSummary,'ref'|'instance'>):string;
export function validateGoEvaluationDemandSummary(value:unknown,version?:1|2|3):GoEvaluationDemandSummary;
export function validateGoEvaluationDemandReceipts(normalized:NormalizedGoEvaluationDemand,value:{receipt:unknown;summaryReceipts?:unknown}):Readonly<NormalizedGoEvaluationDemand>;

export function validateGoEvaluationDemandDescriptors(value:unknown): {version?:3;actuals:GoEvaluationDemandActual[];summaries?:GoEvaluationDemandSummary[]};

export function validateGoEvaluationDemandInstance(selector:GoEvaluationDemandInstance,ref:GoEvaluationDemandSummary["ref"],context:GoInstantiatedEffectsContext):{id:string;instance:GoCallableInstanceDescriptor};
