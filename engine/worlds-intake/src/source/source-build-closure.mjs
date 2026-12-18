import { createHash } from 'node:crypto';

const digest = value => `sha256:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`;
const sha256 = /^sha256:[a-f0-9]{64}$/;

/** Admit a source-build receipt for any discovered target, never a named application. */
export function admitSourceBuildClosure({ receipt } = {}) {
  const { digest: receiptDigest, ...body } = receipt ?? {};
  if (
    !receipt || receipt.kind !== 'WorldsSourceBuildReceipt' || receipt.version !== 1 ||
    !sha256.test(receiptDigest ?? '') || digest(body) !== receiptDigest ||
    typeof receipt.source?.commit !== 'string' || !/^[a-f0-9]{40,64}$/i.test(receipt.source.commit) ||
    typeof receipt.source?.tree !== 'string' || !/^[a-f0-9]{40,64}$/i.test(receipt.source.tree) ||
    receipt.network !== 'none' || !sha256.test(receipt.output?.treeDigest ?? '') ||
    !Array.isArray(receipt.attempts) || receipt.attempts.length === 0 ||
    !receipt.attempts.every(attempt => sha256.test(attempt?.digest ?? '') && typeof attempt.lineage === 'string') ||
    receipt.cleanup?.verified !== true
  ) throw Error('Source build receipt is incomplete or tampered');

  const closure = {
    kind: 'TargetBuildClosureEvidence', version: 1,
    status: receipt.deployment?.status === 'stalled' ? 'build-closed-deployment-stalled' : 'build-closed',
    source: receipt.source, outputTreeDigest: receipt.output.treeDigest,
    attemptDigests: receipt.attempts.map(attempt => attempt.digest), cleanup: receipt.cleanup,
    execution: 'runtime-not-executed'
  };
  return Object.freeze({ ...closure, digest: digest(closure) });
}
