import type { ServiceRequestAuth } from "./service-request-auth.mjs";

export const SERVICE_BATCH_LIMITS: Readonly<{ cases: number; requestBytes: number; batchBytes: number; headers: number; headerValue: number; outcomeBody: number; calls: number; writes: number; differences: number; setup: number }>;
export const SERVICE_BATCH_METHODS: readonly ["GET", "POST", "PUT", "PATCH", "DELETE"];
export const SERVICE_BATCH_OUTCOME_HEADERS: readonly string[];
export const SERVICE_BATCH_OUTCOME_KINDS: readonly ["response", "crash", "timeout", "not-run"];

export interface ServiceBatchRequestV1 {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  headers: Record<string, string>;
  body?: unknown;
  rawBody?: { contentType: string; dataBase64: string };
  auth?: ServiceRequestAuth;
}
export interface ServiceBatchCaseV1 { digest: string; request: ServiceBatchRequestV1;
  /** Prior requests run in this case's own world after the per-case storage reset and before its request, so the state
   * its request reads exists when it runs. Part of the case's identity (folded into its digest). One to eight. */
  setup?: ServiceBatchRequestV1[] }
export interface ServiceBatchV1 { kind: "WorldsServiceBatch"; version: 1; generator: { id: string; version: number }; cases: ServiceBatchCaseV1[] }
export interface AdmittedServiceBatch extends ServiceBatchV1 { digest: string }
export interface ServiceBatchIntentV1 { kind: "WorldsServiceBatchIntent"; version: 1; generator: { id: string; version: number }; cases: string[]; batchDigest: string }

export interface ServiceBatchOutcomeV1 {
  kind: "response" | "crash" | "timeout" | "not-run";
  status: number | null;
  headers: Record<string, string>;
  body: unknown;
  bodyDigest: string | null;
  truncated: boolean;
  writes: Array<{ path: string; change: "added" | "modified" | "deleted"; digest: string | null }>;
  storage: Array<{ name: string; added: number; removed: number; digest: string; sample: string[] }> | null;
  reset: boolean | null;
  calls: string[];
  escapes: string[];
}
export interface ServiceBatchCaseEvidenceV1 {
  digest: string;
  agreed: boolean;
  outcome: ServiceBatchOutcomeV1 | null;
  outcomeDigest: string | null;
  differences: string[];
  outcomes: [ServiceBatchOutcomeV1, ServiceBatchOutcomeV1];
}
export interface ServiceBatchEvidenceV1 {
  kind: "WorldsServiceBatchEvidence"; version: 1; batchDigest: string; generator: { id: string; version: number };
  storageReset: "engine" | "unsupported" | "none"; cases: ServiceBatchCaseEvidenceV1[];
}
export interface VerifiedServiceBatchEvidence extends ServiceBatchEvidenceV1 { digest: string }
export interface ServiceBatchPairV1 {
  kind: "WorldsServiceBatchPair"; version: 1; baseRevision: string; headRevision: string; worldDigest: string; headBatchDigest: string; baseBatchDigests: string[];
  pairs: Array<{ digest: string; base: ServiceBatchOutcomeV1; head: ServiceBatchOutcomeV1 }>;
  dropped: Array<{ digest: string; side: "base" | "head" | "both"; differences: string[] }>;
}

export function validateServiceBatchRequest(value: unknown): ServiceBatchRequestV1;
export function serviceBatchCaseDigest(request: unknown, setup?: unknown): string;
export function admitServiceBatch(value: unknown): AdmittedServiceBatch;
export function serviceBatchIntent(batch: unknown): ServiceBatchIntentV1;
export function serviceBatchHeaders(headers: Headers | Record<string, string | null | undefined>): Record<string, string>;
export function serviceBatchBody(text: string): { body: unknown; bodyDigest: string; truncated: boolean };
export function validateServiceBatchOutcome(value: unknown): ServiceBatchOutcomeV1;
export function serviceBatchOutcomeDigest(outcome: unknown): string;
export function serviceBatchCaseEvidence(digest: string, outcomes: unknown[]): ServiceBatchCaseEvidenceV1;
export function validateServiceBatchEvidence(value: unknown, batch: unknown): VerifiedServiceBatchEvidence;
export function serviceBatchWorldDigest(input: unknown): string;
export function pairServiceBatchReceipts(
  bases: { revision: string; worldDigest: string; batch: VerifiedServiceBatchEvidence } | Array<{ revision: string; worldDigest: string; batch: VerifiedServiceBatchEvidence }>,
  head: { revision: string; worldDigest: string; batch: VerifiedServiceBatchEvidence },
): ServiceBatchPairV1;
