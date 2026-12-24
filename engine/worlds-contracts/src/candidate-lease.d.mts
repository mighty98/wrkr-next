export interface CandidateOperation {
  operationId: string; tenantId: string; repositoryId: string; sourceAccessRef: string;
  grantGeneration: number; baseRevision: string; patchDigest: string; expectedTree: string;
  quotaBytes: number; quotaEntries: number; retainedBytes: number; expiresAt: string;
}
export interface CandidateLease {
  kind: 'WorldsCandidateLease'; version: 1 | 2 | 3; operation: CandidateOperation;
  monetaryLeaseId: string; quoteDigest: string; maximumProviderCostMicros?: number;
  providerAllocationMicros?: number;
  projectionDigest?: string;
  authorization: string;
}
export function candidateOperation(value: unknown): Readonly<CandidateOperation>;
export function candidateOperationDigest(value: unknown): string;
export function signCandidateLease(value: Omit<CandidateLease, 'authorization'>, privateKeyPem: string): Readonly<CandidateLease>;
export function verifyCandidateLease(value: unknown, publicKeyPem: string, now?: number): Readonly<CandidateLease>;
export function requireCandidateLeaseRequest(lease: unknown, request: unknown, publicKeyPem: string, now?: number): Readonly<CandidateLease>;
