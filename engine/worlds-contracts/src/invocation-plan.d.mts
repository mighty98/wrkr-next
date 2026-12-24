type Json = null | boolean | number | string | Json[] | { [key:string]:Json };
export type InvocationExpectation =
  | { outcome: "returned"; value?: Json }
  | { outcome: "threw"; name?: string; message?: string; code?: string | null };

type InvocationCall =
  | { op: "call-export"; exportName: string; arguments: Json[]; saveAs?: string }
  | { op: "call-trpc"; contractId: string; arguments: Json[] }
  | { op: "call-method"; receiver: string; methodName: string; arguments: Json[]; sourceMethod?: string }
  | { op: "call-path"; receiver: string; path: Array<string | number>; arguments: Json[] }
  | { op: "call-captured"; slot: string; arguments: Json[] };

export type InvocationParallelLane = InvocationCall & { id: string; expect: InvocationExpectation; abortSignalArgument?: number };

export type InvocationScheduleAction =
  | { op: "release"; gate: string }
  | { op: "advance-time"; milliseconds: number }
  | { op: "abort"; lane: string; reason?: string };

export type InvocationPlanStep = (
  | { id: string; op: "construct"; exportName: string; arguments: Json[]; saveAs: string }
  | ({ id: string } & InvocationCall)
  | { id: string; op: "dispose"; receiver: string; methodName: string }
  | { id: string; op: "discard"; receiver: string }
  | { id: string; op: "release-captured"; slot: string }
  | { id: string; op: "advance-time"; milliseconds: number }
  | { id: string; op: "parallel"; lanes: InvocationParallelLane[]; schedule: InvocationScheduleAction[] }
) & { expect?: InvocationExpectation };

export interface InvocationPlan {
  schemaVersion: 1 | 2;
  clock?: { startMs: number };
  steps: InvocationPlanStep[];
}

export function parseInvocationPlan(value:unknown, options?:{parseArguments?:(value:unknown)=>{value:Json[];canonicalJson:string;hasMocks:boolean}}): {plan:InvocationPlan;canonicalJson:string;hasMocks:boolean};
