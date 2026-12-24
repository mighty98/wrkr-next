export interface WorkerResourceFailure {
  status: number;
  error: string;
  code: string;
  details: { category: string; retryable: boolean; nextAction: string };
}
export function workerResourceFailure(code: unknown): WorkerResourceFailure | null;
