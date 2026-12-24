import {partitionCompilerClosureBatches} from '@thewrkr/worlds-contracts/compiler-evidence-closure';
import {goEvaluationSummaryInventory,selectGoEvaluationDemandUnits,goEvaluationSchedulingBasis} from '@thewrkr/worlds-worker/go/go-evaluation-demand-scheduling';
import {goEvaluationDemandActualKey,goEvaluationDemandSummaryKey} from '@thewrkr/worlds-contracts/go-evaluation-demand';
/** Same-node nomination facade. Callers authenticate parent membership and any
 * additional same-source/build progress. Planning never admits proof. */
export function planGoNativeEvaluationDemand({evidence,batches=[],closureGroups=[],attemptCounts=new Map(),delivered=new Set()}){
 if(typeof evidence?.sourcePath!=='string'||!evidence.sourcePath||!(attemptCounts instanceof Map)||!(delivered instanceof Set))throw Error('Native evaluation planning requires an authenticated source baseline');
 const partition=partitionCompilerClosureBatches(batches);
 const inventory=goEvaluationSummaryInventory(evidence,partition.batches,[...closureGroups,...partition.closureGroups]),covered=new Set(delivered);
 for(const key of inventory.deliveredActualKeys)covered.add(key);
 for(const s of inventory.deliveredSummaries)covered.add('summary:'+goEvaluationDemandSummaryKey(s));
 const selection=selectGoEvaluationDemandUnits({evidence,input:{sourcePath:evidence.sourcePath},summaryInventory:inventory,delivered:covered,attemptCounts});
 return {...selection,schedulingBasis:goEvaluationSchedulingBasis(evidence),pendingClosureCount:partition.pendingClosures.length};
}
