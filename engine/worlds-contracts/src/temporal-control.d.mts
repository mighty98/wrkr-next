import type {InvocationPlan} from './invocation-plan.mjs';
export type TemporalPlanAction = {op:'start-step'|'finish-step';stepId:string}|{op:'complete'}|{op:'release';stepId:string;gate:string}|{op:'advance-time';stepId:string;milliseconds:number}|{op:'abort';stepId:string;lane:string;reason?:string};
export function deriveInvocationPlanActions(plan:InvocationPlan): TemporalPlanAction[];
export function deriveInvocationPlanParticipants(plan:InvocationPlan):string[];
export function temporalControlDigest(value:unknown):string;
export function createTemporalControlRuntime(input:Record<string,any>):Readonly<{action:(action:TemporalPlanAction)=>Promise<any>;wait:(gate:string)=>Promise<void>;timer:(portId:string,callback:()=>unknown,delay:number)=>string;clearTimer:(portId:string,timerId:string)=>void;snapshot:()=>any}>;
export function validateTemporalControls(controls:unknown):unknown;
