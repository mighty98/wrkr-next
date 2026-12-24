export interface GoCompilerSourceRepairRequest {package:string;packageSourceDigest:string;path:string;fileDigest:string}
export function goCompilerSourceRepairContext(evidence:unknown):any;
export function planGoCompilerSourceRepair(context:any,requests:readonly GoCompilerSourceRepairRequest[]):{kind:'GoCompilerSourceRepairPlan';version:1;staticUnitKeys:string[];evaluationDemand:ReturnType<typeof import('./go-evaluation-demand.mjs').validateGoEvaluationDemandDescriptors>|null;outcomes:Array<{request:GoCompilerSourceRepairRequest;unitKey:string;status:'unavailable'|'nominated';reason?:string;summaryKey?:string}>};

export interface GoSourceRepairBasis {kind:'retained-native-prerequisite';version:1;baselineNodeDigest:string;baselineEvidenceDigest:string;sourceRepairDigest:string;sourceFiles:GoCompilerSourceRepairRequest[]}
export function validateGoSourceRepairBasis(value:unknown):GoSourceRepairBasis;
