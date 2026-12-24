import { type ControlPlan } from './control.mjs';
import type { SeamPlan } from './seam.mjs';
export interface WorldStage {
    id: string;
    component: string;
    entryPath: string;
    exportName: string;
    governedPaths: string[];
    dependsOn: string[];
    arguments: unknown[];
    seam?: SeamPlan;
    /** Bounded framework-owned replay of the same committed closure after failure. */
    retry?: {
        maximumAttempts: number;
        sourceRefs: string[];
    };
}
export type WorldInterventionCase = {
    name: string;
    operation: "pass";
    expected: unknown;
} | {
    name: string;
    operation: "replace";
    value: unknown;
    expected: unknown;
} | {
    name: string;
    operation: "delete";
    expected: unknown;
};
export interface WorldIntervention {
    id: string;
    stageId: string;
    argumentIndex: number;
    path: Array<string | number>;
    selectedCase: string;
    cases: WorldInterventionCase[];
}
export interface WorldProgram {
    schemaVersion: 1;
    stages: WorldStage[];
    controls: ControlPlan | null;
    interventions?: WorldIntervention[];
    schedule?: {
        mode: "concurrent";
    } | {
        mode: "serial";
        order: string[];
    };
    history?: WorldHistoryAssertion[];
    result: {
        stageId: string;
        path: Array<string | number>;
    };
}
export type WorldTraceSpan = {
    source: "stage";
    stageId: string;
} | {
    source: "control";
    stageId: string;
    controlId: string;
    operation: string;
    attempt: number;
};
export type WorldTracePoint = WorldTraceSpan & {
    point: "call" | "completion";
};
export type WorldHistoryAssertion = {
    id: string;
    /** count measures calls; effect-count measures only events attested committed. */
    kind: "count" | "effect-count";
    stageId: string;
    controlId: string;
    operation: string;
    exactly: number;
} | {
    id: string;
    kind: "outcome";
    stageId: string;
    controlId: string;
    operation: string;
    attempt: number;
    outcome: "return" | "throw" | "state" | "queue";
    committed: boolean;
} | {
    id: string;
    kind: "before";
    first: WorldTracePoint;
    then: WorldTracePoint;
} | {
    id: string;
    kind: "overlap";
    left: WorldTraceSpan;
    right: WorldTraceSpan;
};
export declare function validateWorldProgram(value: unknown, allowReplay?: boolean): WorldProgram;
export declare function validateWorldHistory(value: unknown, worldStages: Array<Pick<WorldStage, "id" | "arguments">>, controls: ControlPlan | null): WorldHistoryAssertion[];
export declare function validId(value: string): boolean;
export declare function record(value: unknown): value is Record<string, unknown>;
export declare function exact(value: Record<string, unknown>, keys: string[]): boolean;
export declare function validPath(value: unknown): value is Array<string | number>;
export declare function validateInterventions(value: unknown, stages: Map<string, WorldStage>): WorldIntervention[];
export declare function stepReferences(value: unknown): string[];
export declare function reachableControlReferences(value: unknown, controls: ControlPlan | null): string[];
export declare function controlReferences(value: unknown): string[];
export declare function references(value: unknown, key: "$step" | "$control"): string[];
export declare function orderStages(stages: Map<string, WorldStage>): WorldStage[];
export declare function worldSchedule(value: unknown, stages: WorldStage[]): NonNullable<WorldProgram["schedule"]>;
export declare function dependsOn(stageId: string, possibleDependency: string, stages: Map<string, WorldStage>, seen?: any): boolean;
export declare function groundedOperation(controlId: unknown, operationName: unknown, ports: Map<string, ControlPlan["ports"][number]>): ControlPlan["ports"][number]["operations"][string];
export declare function groundedStageOperation(stageId: unknown, controlId: unknown, operationName: unknown, stages: Map<string, Set<string>>, ports: Map<string, ControlPlan["ports"][number]>): ControlPlan["ports"][number]["operations"][string];
export declare function traceSpan(value: unknown, stages: Map<string, Set<string>>, ports: Map<string, ControlPlan["ports"][number]>): WorldTraceSpan;
export declare function tracePoint(value: unknown, stages: Map<string, Set<string>>, ports: Map<string, ControlPlan["ports"][number]>): WorldTracePoint;
export declare function traceSpanKey(value: WorldTraceSpan): string;
export declare function tracePointKey(value: WorldTracePoint): string;
