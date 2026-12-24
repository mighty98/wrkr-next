export interface NativeGoSelection { modulePath: string; packagePath: string; }
export interface NativeGoInvocation { nativeGoTarget: NativeGoSelection; args: string[]; stdin: string; }
export interface NativeObservedFunction {
  symbol: string; path: string; sourceDigest: string; startLine: number; endLine: number;
  byteStart: number; byteEnd: number; entryPC: string; fileOffset: string; count: number;
}
export interface NativeEntryWitness {
  kind: 'WorldsNativeEntryWitness'; version: 1; digest: string;
  source: {repositoryId: string; revision: string}; invocation: NativeGoInvocation;
  scope: 'process-invocation-function-entry'; causalCompleteness: false;
  buildReceipt: Record<string, unknown>; sourceMap: Record<string, unknown>;
  observation: Record<string, unknown>; integrity: Record<string, unknown>;
  cleanup: {targetRemoved: true; observerRemoved: true}; outputDigest: string;
}
export function validateNativeGoSelection(value: unknown): NativeGoSelection;
export function validateNativeGoInvocation(value: unknown): NativeGoInvocation;
/** Requires an independently authenticated source-bound worker envelope. */
export function validateNativeEntryWitness(value: unknown, expected?: {
  repositoryId?: string; revision?: string; input?: unknown; output?: unknown;
}): {witness: NativeEntryWitness; observedFunctions: NativeObservedFunction[]};
