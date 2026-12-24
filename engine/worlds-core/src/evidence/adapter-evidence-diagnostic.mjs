import {createHash} from 'node:crypto';
const diagnostics=new WeakMap();
// Every bounded evidence object crosses the same public diagnostic boundary.
// Keep page/artifact preparation explicit so a failure is retained as a
// classified transport fault instead of being collapsed to EXECUTION_FAILED.
const conditions=new Set(['evidence-preparation','artifact-evidence-preparation','startup-attempt-index','evaluation-attempt-index']);
const fields=['kind','version','compilerAuthority','compilerCalls','evaluationAcquisition','sourceTrace','session','nativeIdentity'];
const own=(value,key)=>{try{if(!value||typeof value!=='object')return undefined;const d=Object.getOwnPropertyDescriptor(value,key);return d&&Object.hasOwn(d,'value')?d.value:undefined;}catch{return undefined;}};
const version=value=>Number.isSafeInteger(value)&&value>=0&&value<=255?value:null;
const digest=value=>typeof value==='string'&&/^sha256:[a-f0-9]{64}$/u.test(value)?value:null;
/** Shape hints are unvalidated and cannot supply evidence or scheduling authority. */
function candidateShape(candidate,evidenceDigest){
 const acquisition=own(candidate,'evaluationAcquisition'),request=own(acquisition,'request'),identity=own(candidate,'nativeIdentity');
 const kind=own(candidate,'kind');
 return Object.freeze({kind:'AdapterEvidenceCandidateShape',version:1,authority:'none',candidateKind:kind==='GoNativeEvaluationObservation'?kind:'other',candidateVersion:version(own(candidate,'version')),acquisitionVersion:version(own(acquisition,'version')),requestVersion:version(own(request,'version')),present:fields.filter(k=>{try{return Boolean(candidate&&typeof candidate==='object'&&Object.getOwnPropertyDescriptor(candidate,k));}catch{return false;}}),references:{evidenceDigest:digest(evidenceDigest),buildDigest:digest(own(identity,'buildDigest')),sourceInventoryDigest:digest(own(identity,'sourceInventoryDigest')),requestDigest:digest(own(acquisition,'digest'))}});
}
/** Preserve the existing refusal boundary; retain finite metadata, never exception content. */
export function adapterEvidenceStep(condition,operation,candidate,evidenceDigest){
 if(!conditions.has(condition))throw new TypeError('Unknown adapter evidence condition');
 try{return operation();}catch(cause){
  const error=Object.assign(new Error('Invalid adapter evidence'),{code:'ADAPTER_EVIDENCE_INVALID'});
  const prototype=cause&&typeof cause==='object'?Object.getPrototypeOf(cause):null;
  const errorClass=prototype===SyntaxError.prototype?'syntax':prototype===TypeError.prototype?'type':prototype===RangeError.prototype?'range':'other';
  const fingerprint=createHash('sha256').update(`AdapterEvidenceDiagnostic:1:${condition}:${errorClass}`).digest('hex').slice(0,16);
  diagnostics.set(error,Object.freeze({kind:'AdapterEvidenceDiagnostic',version:1,condition,errorClass,fingerprint,...(candidate===undefined?{}:{candidate:candidateShape(candidate,evidenceDigest)})}));
  throw error;
 }
}
export function adapterEvidenceDiagnostic(error){const value=error&&typeof error==='object'?diagnostics.get(error):undefined;return value?{adapterEvidenceDiagnostic:value}:{};}
