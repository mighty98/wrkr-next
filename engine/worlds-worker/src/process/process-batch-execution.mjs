import {admitProcessBatch, processBatchCaseEvidence, processBatchOutcome, processBatchStopped} from '@thewrkr/worlds-contracts/process-batch';

/** The materialized image is shared, but each CLI case gets two fresh process
 * instances and the existing beforeRun storage reset. A failed infrastructure
 * operation is a named missing observation, never a program crash. */
export async function runProcessBatch({batch: input, execute, storage = false, module = false, signal}) {
  const batch = admitProcessBatch(input), cases = [];
  let available = true;
  for (const [caseIndex,item] of batch.cases.entries()) {
    const outcomes = [];
    for (let replica = 0; replica < 2; replica++) {
      signal?.throwIfAborted();
      if (!available) { outcomes.push(processBatchStopped('not-run', 'prior-execution-unavailable')); continue; }
      try { outcomes.push(processBatchOutcome(await execute(item.request, replica, caseIndex))); }
      catch (error) {
        signal?.throwIfAborted();
        if (error?.code === 'CLEANUP_UNCONFIRMED') throw error;
        const kind = module ? 'not-run' : error?.code === 'PROCESS_WORLD_DEADLINE' ? 'timeout' : error?.code === 'PROCESS_WORLD_MEMORY' ? 'resource-limit' : 'not-run';
        const reason = kind !== 'not-run' ? undefined : error?.code === 'PROCESS_BATCH_MODULE_AUDIT_LIMIT' ? 'module-audit-limit' : module ? 'module-audit-unavailable' : 'execution-unavailable';
        outcomes.push(processBatchStopped(kind, reason));
        if (kind === 'not-run') available = false;
      }
    }
    cases.push(processBatchCaseEvidence(item.digest, outcomes));
  }
  return {kind: 'WorldsProcessBatchEvidence', version: 1, batchDigest: batch.digest, generator: batch.generator, storageReset: storage ? 'engine' : 'none', cases};
}
