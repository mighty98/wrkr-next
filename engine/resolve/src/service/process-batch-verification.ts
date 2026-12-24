import {admitProcessBatch, processBatchInputs, processBatchWorldDigest, validateProcessBatchEvidence, processBatchModuleUnavailable, pairProcessBatchReceipts, type VerifiedProcessBatchEvidence, type ProcessBatchPairV1} from '@thewrkr/worlds/process-batch';
import {admitProcessWorldPlan, validateProcessWorldEvidence} from '@thewrkr/worlds/process-world';
import {admitModuleTierPlan, sealModuleTierReceipt, validateModuleTierEvidence} from '@thewrkr/worlds/module-tier';
import {trustedModuleAdapters} from './module-tier-verification.js';
import type {WorldPlanV1} from '@thewrkr/worlds/world-plan';
import {processBatchComparisonWorldDigest} from '@thewrkr/worlds/process-batch';

export interface ResolveVerifiedProcessBatch {kind: 'ResolveVerifiedProcessBatch'; version: 1; revision: string; worldDigest: string; comparisonWorldDigest?: string; comparisonInventories?: {process: unknown; module?: unknown}; evidence: VerifiedProcessBatchEvidence}

export function admitProcessBatchIntent(input: {world?: unknown; batch?: unknown; moduleTier?: unknown}): void {
  if (input.batch === undefined) return;
  const batch = admitProcessBatch(input.batch);
  for (const item of batch.cases) processBatchInputs(input.world as WorldPlanV1, item.request);
}

/** Called only beside a source-bound verified main process world. Re-admit
 * each generated input on that same inventory and cut set before retaining it. */
export function verifyProcessBatchExecution(input: {input: {world?: unknown; batch?: unknown; moduleTier?: unknown}; evidence: unknown; revision: string}): ResolveVerifiedProcessBatch | undefined {
  const execution = input.evidence as {processBatch?: unknown; moduleTier?: unknown; processWorld?: {inventory: Parameters<typeof admitProcessWorldPlan>[1]; mechanisms: Parameters<typeof admitProcessWorldPlan>[2]}; source?: {revision?: unknown}} | null;
  if ((input.input.batch === undefined) !== (execution?.processBatch === undefined)) throw new Error('A process batch must be both asked for and run.');
  if (input.input.batch === undefined) return undefined;
  if (execution?.source?.revision !== input.revision || !execution.processWorld) throw new Error('Process batch evidence is for another revision or lacks its world.');
  admitProcessBatchIntent(input.input);
  const world = validateProcessWorldEvidence(execution.processWorld);
  if (execution.processWorld.inventory.source.revision !== input.revision
    || admitProcessWorldPlan(input.input.world, execution.processWorld.inventory, execution.processWorld.mechanisms).planDigest !== world.admission.planDigest)
    throw new Error('Process batch differs from the requested source or main world.');
  const batch = admitProcessBatch(input.input.batch);
  for (const item of batch.cases) admitProcessWorldPlan({...input.input.world as WorldPlanV1, inputs: processBatchInputs(input.input.world as WorldPlanV1, item.request)}, execution.processWorld.inventory, execution.processWorld.mechanisms);
  const evidence = validateProcessBatchEvidence(execution.processBatch, input.input.batch);
  if ((input.input.moduleTier === undefined) !== (execution.moduleTier === undefined)) throw new Error('A module batch must carry exactly the requested module tier.');
  const registry = trustedModuleAdapters();
  const module = input.input.moduleTier === undefined ? null : validateModuleTierEvidence(execution.moduleTier, registry);
  if (module && (module.inventory.source.revision !== input.revision
    || module.inventory.source.repository !== execution.processWorld.inventory.source.repository
    || module.inventory.entry.path !== execution.processWorld.inventory.entry.path
    || admitModuleTierPlan(input.input.moduleTier, module.inventory, registry).planDigest !== module.admission.planDigest))
    throw new Error('Generated inputs ran a different module plan, source or entry.');
  for (const item of evidence.cases) for (const outcome of item.outcomes) {
    if (!module) {
      if (outcome.moduleDigest !== null || outcome.moduleAudit !== undefined) throw new Error('An unrequested module tier appeared in a generated case.');
      continue;
    }
    if (!outcome.moduleAudit) {
      if (outcome.kind !== 'not-run') throw new Error('A generated module case lacks its execution audit.');
      continue;
    }
    const receipt = sealModuleTierReceipt({admission: module.admission, inventory: module.inventory, guestAudit: outcome.moduleAudit});
    const verified = validateModuleTierEvidence({kind: 'WorldsModuleTierEvidence', version: 1, inventory: module.inventory,
      plan: module.admission.plan, receipt, guestAudit: outcome.moduleAudit}, registry);
    if (receipt.digest !== outcome.moduleDigest) throw new Error('Generated module receipt does not match its guest audit.');
    if (processBatchModuleUnavailable(verified) && outcome.kind !== 'not-run')
      throw new Error('An unavailable module control was reported as an application outcome.');
  }
  const comparisonInventories = {process: execution.processWorld.inventory, ...(module ? {module: module.inventory} : {})};
  return {kind: 'ResolveVerifiedProcessBatch', version: 1, revision: input.revision, worldDigest: processBatchWorldDigest(input.input),
    comparisonWorldDigest: processBatchComparisonWorldDigest(input.input, comparisonInventories), comparisonInventories, evidence};
}

export function pairProcessBatches(bases: ReadonlyArray<ResolveVerifiedProcessBatch | undefined>, head: ResolveVerifiedProcessBatch | undefined): ProcessBatchPairV1 {
  if (!head || !bases.length || bases.some(base => !base)) throw new Error('Every proof must have run a verified process batch.');
  const comparable = Boolean(head.comparisonWorldDigest && bases.every(base => base!.comparisonWorldDigest));
  return pairProcessBatchReceipts(bases.map(base => ({revision: base!.revision, worldDigest: comparable ? base!.comparisonWorldDigest! : base!.worldDigest, batch: base!.evidence})), {revision: head.revision, worldDigest: comparable ? head.comparisonWorldDigest! : head.worldDigest, batch: head.evidence});
}
