import {goStartupPolicyDigest} from '@thewrkr/worlds-worker/go/go-source-trace';
import {visitInitializationRetainedEvidence,visitInitializationStartupAttempts} from '@thewrkr/worlds-worker/go/go-initialization-selection-store';
import {createGoInitializationDemandPlanner} from '@thewrkr/worlds-worker/go/go-initialization-demand-planner';

/** Retained facts choose acquisition work, never establish current proof. The
 * native collector must bind every selected body to the current source again. */
export async function scheduleGoInitializationDemand({source,input,retainedEvidence,signal}) {
  signal?.throwIfAborted();
  signal=AbortSignal.any([AbortSignal.timeout(120000),...(signal?[signal]:[])]);
  const planner=createGoInitializationDemandPlanner({revision:source.revision,expectedStartupPolicyDigest:goStartupPolicyDigest});
  const history=await visitInitializationRetainedEvidence({source,input,retainedEvidence,signal,visit:record=>planner.observe(record)});
  signal?.throwIfAborted();
  const startupHistory=await visitInitializationStartupAttempts({source,input,retainedEvidence,signal,visit:record=>planner.observeStartupAttempts(record)});
  signal?.throwIfAborted();
  return planner.finish({...history,startupHistory});
}
