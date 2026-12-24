/** A provider operation of a compiled plan: one HTTP route and the response it answers with. */
export interface ProviderOperationV1 {
  id: string;
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  requires: string[];
  guards: unknown[];
  effects: unknown[];
  response: { status: number; headers?: Record<string, string>; body?: unknown };
  [key: string]: unknown;
}
/** A compiled provider plan; its digest names its exact semantics. */
export interface ProviderPlanV1 {
  readonly apiVersion: "worlds.dev/v1alpha1";
  readonly kind: "ProviderPlan";
  readonly name: string;
  readonly fidelity: "contract-mock" | "stateful-simulator";
  readonly entities: ReadonlyArray<{ id: string; references: unknown[] }>;
  readonly providers: ReadonlyArray<{ id: string; operations: readonly ProviderOperationV1[] }>;
  readonly claims: ReadonlyArray<{ id: string; requiresOperations: string[] }>;
  readonly selectedOperations: readonly string[];
  readonly seed: Readonly<Record<string, unknown>>;
  readonly maxEntities: number;
  readonly maxStateBytes: number;
  readonly maxBodyBytes: number;
  readonly maxObservations: number;
  readonly digest: string;
}
/** Compiles a ProviderContract to the plan of the operations its claims need. */
export declare function compileProviderContract(input: unknown): ProviderPlanV1;
/** Recompiles a plan and refuses it unless it is exactly what its contract compiles to. */
export declare function verifyProviderPlan(plan: unknown): ProviderPlanV1;
/** Request paths no route of the plan matches; `/*` is always answered. */
export declare function providerPlanUnansweredOperations(plan: ProviderPlanV1, operations: readonly string[]): string[];
export declare const providerContractRuntime: Readonly<Record<string, (...args: never[]) => unknown>>;
