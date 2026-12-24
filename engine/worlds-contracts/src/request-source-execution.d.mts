export interface RequestSourceObservation {
  kind: "request-source-observation";
  version: 1;
  scope: "http-request-goroutine-entries";
  causalCompleteness: false;
  revision: string;
  traceId: string;
  sessionId: string;
  requestOrdinal: number;
  actionIndex?: number;
  processOrdinal?: number;
  precedingCheckpointDigest?: string;
  followingCheckpointDigest?: string;
  requestDigest: string;
  evidenceDigest: string;
  image: string;
  codePaths: string[];
  eventCount: number;
}
export function sourceExecutionEvidenceDigest(value: unknown): string;
export function serviceObservationRequestDigest(input: {workflow?: unknown; method?: unknown; path?: unknown; headers?: unknown; body?: unknown; captureResponseHeaders?: unknown; rawBody?: unknown; auth?: unknown; postResponseObservationMs?: unknown; carrierDemand?: unknown; evaluationDemand?: unknown}): string;
export function verifyGoRequestSourceTrace(value: unknown, expected: {revision: string; traceId: string; sessionId: string; image: string; requestDigest: string; requestCount: number}): RequestSourceObservation[];
export function verifyGoServiceObservationSegments(value: unknown, expected: {workflow: unknown[]; session: unknown; output: unknown; revision: string; traceId: string; requestDigest: string; finalTrace: unknown; finalExecution: unknown}): RequestSourceObservation[];
export interface GoSpawnedWorkFrame { function: string; path: string; line: number; scope: 'repository' | 'external' | 'unresolved'; raw?: {function:string;path:string;line:number}; mapping?: {status:'unique'|'entry-token'|'ambiguous'|'unmapped';sourceDigest?:string} }
export interface GoSpawnedWorkEntry { path: string; symbol: string; line: number; request: number; count: number; entryId?: string; sourceDigest?: string }
export interface GoSpawnedWorkStack { request: number; source: {path: string; symbol: string; line: number; entryId?:string; sourceDigest?:string}; frames: GoSpawnedWorkFrame[]; count: number }
export interface GoSpawnedWork {
  kind: 'GoRequestSpawnedWork'; version: 1 | 2; sourceCoordinates?: {kind:'GoSourceCoordinates';version:1;scope:'physical-file-utf8-v1'}; scope: 'observed-request-descendants'; exhaustive: false;
  causalCompleteness: false; requestAssociation: 'creator-request-not-exclusive-causality'; executionScope: 'goroutine-lifetime-after-observed-birth';
  attribution: 'native-goroutine-creation'; snapshot: 'trace-end';
  tasks: { request: number; goroutine: string; parentGoroutine: string;
    created: {eventOrder: number; timeNs: string; stack: GoSpawnedWorkFrame[]; entryStack: GoSpawnedWorkFrame[]};
    completed: {eventOrder: number; timeNs: string} | null; status: 'completed' | 'pending-at-snapshot';
    executed: GoSpawnedWorkEntry[]; observedStacks: GoSpawnedWorkStack[];
  }[];
  pending: string[];
}
export function verifyGoSpawnedWork(value: unknown, expected: {requests: {ordinal: number; goroutine: string}[]}): GoSpawnedWork;
