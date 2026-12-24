import {createHash} from 'node:crypto';
/** Public recovery information contains no exception text, paths or credentials. */
export interface AnalysisWorkFailure {
  code:'source-checkout-mismatch'|'analysis-quantum-failed';
  attempt:number;
  observedAt:number;
  recovery:'automatic-retry';
  diagnostic?:AnalysisPreparationDiagnostic;
}
const phases=['receipt-header','receipt-retained-read','receipt-root-binding','receipt-node-shape','receipt-node-read','receipt-adapter-read','receipt-native-validation','receipt-native-demand','receipt-native-predecessor','receipt-native-baseline','receipt-native-build','receipt-supplement','receipt-output','receipt-native-retention','delivery-prepared-work','delivery-descriptor','delivery-retry-authority','delivery-original-analysis','delivery-closure','delivery-remote-state','delivery-receipt','delivery-result-purpose','delivery-retention','reconcile-read-identity','reconcile-read-file','reconcile-read-envelope','reconcile-read-acquisition','reconcile-read-idle','reconcile-read-analysis-reference','reconcile-quantum-read','reconcile-recovery-scope','reconcile-delivery','reconcile-pending-ownership','reconcile-result','frontier-reconcile','frontier-prepare','frontier-checkpoint','frontier-execute','frontier-result-validation','frontier-read','declaration-source-metadata','declaration-source-unavailable','declaration-source-digest','declaration-source-extent','declaration-source-header','declaration-source-body','physical-condition-01','physical-condition-02','physical-condition-03','physical-condition-04','physical-condition-05','physical-condition-06','physical-condition-07','physical-condition-08','physical-condition-09','physical-condition-10','physical-condition-11','physical-condition-12','physical-condition-13','physical-condition-14','physical-condition-15','physical-condition-16','physical-condition-17','physical-condition-18','physical-condition-19','physical-condition-20','physical-condition-21','physical-condition-22','physical-condition-23','physical-condition-24','physical-condition-25','physical-declaration-identities','physical-instantiated-effects','physical-evaluation-sources','physical-literal-sources','physical-receiver-adjustment','physical-instance-membership','source-supplement-baseline','source-supplement-verification','source-supplement-uniqueness','source-observation-scope','source-dependency-projection','source-call-bindings','source-byte-validation','source-dependency-bytes','source-physical-verification','source-evaluation-verification','source-writer-directory','source-writer-authority','source-carrier-supplement','source-copy-supplement','source-combined-writer','source-carrier-physical','source-supplement-consumption','graph-source-inventory','graph-compiler-source-admission','graph-coordinate-join','graph-context','graph-cache-read','graph-index','graph-authority-bindings','graph-causal-projection','graph-final-validation','graph-cache-write','preparation','source-resolution','supplement-admission','baseline-admission','catalog-admission','native-source-admission','acquisition-planning','graph-construction','controlled-projection','graph-certification','analysis-retention','native-acquisition','pending-retention','retained-reanalysis-handoff'] as const;
type Phase=typeof phases[number];
interface AnalysisPreparationDiagnostic {version:1;phase:Phase;errorClass:'syntax'|'type'|'range'|'other';fingerprint:string}
const diagnostics=new WeakMap<object,AnalysisPreparationDiagnostic>();
/** A sealed observation that fails an original-source physical check cannot
 * become authority on retry. Callers may quarantine it and report a gap. */
export function isPhysicalEvidenceFailure(error:unknown):boolean {
 const diagnostic=error&&typeof error==='object'?diagnostics.get(error):undefined;
 return diagnostic?.phase.startsWith('physical-')??false;
}
export function markAnalysisPreparationFailure(error:unknown,phase:string):void {
 if(!error||typeof error!=='object'||diagnostics.has(error)||!phases.includes(phase as Phase))return;
 const errorClass=SyntaxError.prototype.isPrototypeOf(error)?'syntax':TypeError.prototype.isPrototypeOf(error)?'type':RangeError.prototype.isPrototypeOf(error)?'range':'other';
 diagnostics.set(error,{version:1,phase:phase as Phase,errorClass,fingerprint:createHash('sha256').update(`AnalysisPreparation:1:${phase}:${errorClass}`).digest('hex').slice(0,16)});
}
function validDiagnostic(v:AnalysisPreparationDiagnostic):boolean{return !!v&&Object.keys(v).sort().join(',')==='errorClass,fingerprint,phase,version'&&v.version===1&&phases.includes(v.phase)&&['syntax','type','range','other'].includes(v.errorClass)&&v.fingerprint===createHash('sha256').update(`AnalysisPreparation:1:${v.phase}:${v.errorClass}`).digest('hex').slice(0,16);}
export class SourceCheckoutMismatch extends Error {
  constructor(){super('Source capability checkout no longer matches its operator-pinned revision.');this.name='SourceCheckoutMismatch';}
}
export function analysisWorkFailure(error:unknown,attempt:number):AnalysisWorkFailure {
  const diagnostic=error&&typeof error==='object'?diagnostics.get(error):undefined;
  return {...(diagnostic?{diagnostic}:{}),code:error instanceof SourceCheckoutMismatch?'source-checkout-mismatch':'analysis-quantum-failed',attempt,observedAt:Date.now(),recovery:'automatic-retry'};
}
export function validAnalysisWorkFailure(value:AnalysisWorkFailure):boolean {
  return !!value&&Object.keys(value).length===(value.diagnostic?5:4)&&Object.keys(value).every(k=>['code','attempt','observedAt','recovery','diagnostic'].includes(k))&&(value.diagnostic===undefined||validDiagnostic(value.diagnostic))&&['source-checkout-mismatch','analysis-quantum-failed'].includes(value.code)&&Number.isSafeInteger(value.attempt)&&value.attempt>0&&Number.isSafeInteger(value.observedAt)&&value.observedAt>=0&&value.recovery==='automatic-retry';
}
