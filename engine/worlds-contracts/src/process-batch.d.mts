import type { ModuleGuestAuditV1 } from './module-tier.mjs';
import type { WorldExecutionReceiptV1 } from './world-receipt.mjs';
import type { WorldPlanV1, WorldInputsV1 } from './world-plan.mjs';
export interface ProcessBatchRequestV1 { argv: string[]; stdin: string | null; env: Record<string, string>; files: Array<{ path: string; content: string }> }
export interface ProcessBatchV1 { kind: 'WorldsProcessBatch'; version: 1; generator: { id: string; version: number }; cases: Array<{ digest: string; request: ProcessBatchRequestV1; setup?: ProcessBatchRequestV1[] }> }
export type ProcessBatchUnavailableReason = 'module-control-unavailable' | 'module-audit-unavailable' | 'module-audit-limit' | 'execution-unavailable' | 'prior-execution-unavailable';
export interface ProcessBatchOutcomeV1 {
  unavailableReason?: ProcessBatchUnavailableReason;
  kind: 'exit' | 'timeout' | 'resource-limit' | 'not-run'; exitCode: number | null;
  stdout: { body: unknown; bodyDigest: string; truncated: boolean }; stderr: { body: unknown; bodyDigest: string; truncated: boolean };
  writes: Array<{ path: string; change: 'added' | 'modified' | 'deleted'; digest: string | null }>;
  moduleAudit?: ModuleGuestAuditV1;
  calls: string[]; escapes: string[]; storageDigest: string | null; networkDigest: string | null; moduleDigest: string | null;
}
export interface ProcessBatchCaseEvidenceV1 {
  digest: string; agreed: boolean; outcome: ProcessBatchOutcomeV1 | null; outcomeDigest: string | null;
  differences: string[]; outcomes: [ProcessBatchOutcomeV1, ProcessBatchOutcomeV1];
}
export interface VerifiedProcessBatchEvidence {
  kind: 'WorldsProcessBatchEvidence'; version: 1; batchDigest: string; generator: { id: string; version: number };
  storageReset: 'engine' | 'unsupported' | 'none'; cases: ProcessBatchCaseEvidenceV1[]; digest: string;
}
export interface ProcessBatchPairV1 {
  kind: 'WorldsProcessBatchPair'; version: 1; baseRevision: string; headRevision: string; worldDigest: string; headBatchDigest: string; baseBatchDigests: string[];
  pairs: Array<{ digest: string; base: ProcessBatchOutcomeV1; head: ProcessBatchOutcomeV1 }>;
  dropped: Array<{ digest: string; side: 'base' | 'head' | 'both'; differences: string[] }>;
}
export const PROCESS_BATCH_LIMITS: Readonly<{ cases: number; requestBytes: number; batchBytes: number; differences: number; writes: number; calls: number; moduleAuditBytes: number; setup: number }>;
export function validateProcessBatchRequest(input: unknown): ProcessBatchRequestV1;
export function processBatchInputs(world: WorldPlanV1, request: unknown): WorldInputsV1;
export function validateProcessBatchOutcome(input: unknown): ProcessBatchOutcomeV1;
export function processBatchCaseDigest(request: unknown, setup?: unknown): string;
export function admitProcessBatch(input: unknown): ProcessBatchV1 & { digest: string };
export function processBatchIntent(input: unknown): { kind: 'WorldsProcessBatchIntent'; version: 1; generator: { id: string; version: number }; cases: string[]; batchDigest: string };
export function processBatchCaseEvidence(digest: string, outcomes: unknown[]): ProcessBatchCaseEvidenceV1;
export function validateProcessBatchEvidence(input: unknown, batch: unknown): VerifiedProcessBatchEvidence;
export function processBatchWorldDigest(input: unknown): string;
export function processBatchComparisonWorldDigest(input: unknown, inventories: {process: unknown; module?: unknown}): string;
export function processBatchOutcome(world: unknown): ProcessBatchOutcomeV1;
export function processBatchStopped(kind: 'timeout' | 'resource-limit' | 'not-run', unavailableReason?: ProcessBatchUnavailableReason): ProcessBatchOutcomeV1;
export function pairProcessBatchReceipts(bases: Array<{ revision: string; worldDigest: string; batch: VerifiedProcessBatchEvidence }>, head: { revision: string; worldDigest: string; batch: VerifiedProcessBatchEvidence }): ProcessBatchPairV1;

export function processBatchModuleUnavailable(input: {receipt: WorldExecutionReceiptV1; guestAudit: ModuleGuestAuditV1}): boolean;
