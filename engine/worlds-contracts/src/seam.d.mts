export interface SeamBinding {
    parameter: string;
    index: number;
    origin: "import" | "global";
    source: string;
    imported: string;
    operations: string[];
    operationCounts: Record<string, number>;
    operationRefs: Record<string, string[]>;
    derived: Array<{
        producer: string;
        name: string;
        operations: string[];
        operationCounts: Record<string, number>;
        operationRefs: Record<string, string[]>;
    }>;
}
export interface SeamPlan {
    schemaVersion: 1;
    entryPath: string;
    exportName: string;
    sourceDigest: string;
    outputDigest: string;
    bindings: SeamBinding[];
}
export interface SeamedSource {
    content: string;
    parameters: string;
    plan: SeamPlan | null;
    callableParameters: Array<{
        index: number;
        name: string;
        operations: string[];
        operationCounts?: Record<string, number>;
        operationRefs?: Record<string, string[]>;
        derived?: Array<{
            producer: string;
            name: string;
            operations: string[];
            operationCounts: Record<string, number>;
            operationRefs: Record<string, string[]>;
        }>;
    }>;
}
/**
 * Turns module imports and ambient runtime authority used by one exported function into
 * explicit function parameters. The same deterministic transformation is repeated against
 * the immutable revision immediately before the product function is loaded.
 */
export declare function seamSource(entryPath: string, content: string, exportName: string): SeamedSource;
/** Recomputes and verifies the reviewed seam manifest before executing transformed source. */
export declare function applySeam(entryPath: string, content: string, exportName: string, expected: SeamPlan): string;
