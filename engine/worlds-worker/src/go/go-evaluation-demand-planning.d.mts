import type {GoEvaluationDemandActual,GoEvaluationDemandSummary,GoEvaluationDemandScope} from '../../../worlds-contracts/src/go-evaluation-demand.mjs';
export function planGoNativeEvaluationDemand(options:{evidence:unknown;batches?:unknown[];closureGroups?:unknown[];attemptCounts?:Map<string,number>;delivered?:Set<string>}):{
 version?:3;schedulingBasis:GoEvaluationDemandScope;actuals:GoEvaluationDemandActual[];summaries:GoEvaluationDemandSummary[];remainingActuals:number;remainingSummaries:number;previouslyAttemptedPending:number;traversedOwners:number;omittedConeEdges:number;unavailableSummaryBindings:number;summaryTraversalBounded:boolean;pendingClosureCount:number;complete:false;
};
