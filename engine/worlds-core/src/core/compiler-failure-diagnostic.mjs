import {createHash} from 'node:crypto';
const diagnostics=new WeakMap();
const phases=new Set(['header-01','header-02','header-03','header-04','header-05','header-06','header-07','header-08','header-09','header-10','header-11','header-12','header-13','header-14','header-15','header-16','header-17','header-18','header-19','header-20','header-21','header-22','header-23','header-24','header-25','header-26','header-27','header-28','header-29','header-30','record-01','record-02','record-03','record-04','record-05','record-06','record-07','record-08','record-09','record-10','record-11','record-12','record-13','record-14','record-15','record-16','record-17','record-18','record-19','record-20','record-21','record-22','record-23','record-24','record-25','record-26','record-27','record-28','record-29','record-30','declaration-shape','record-package-missing','record-package-digest','record-file-membership','entry','artifact-integrity','facts-read','facts-parse','source-files','instantiation-sidecar','source-parity','dependency-read','repository-effects','evaluation-provenance','carrier-flow','initialization','bindings','projection','supplement','binding-coordinate-index','binding-observed-calls','binding-reader','binding-selection','binding-repository-projection','binding-dependency-projection','binding-instance-validation','binding-write-parity','binding-instance-roots','binding-instance-projection','binding-declaration-projection','binding-instance-effects','binding-literal-callables','binding-observed-groups','binding-initialization','binding-argument-copies','binding-initialization-callees','binding-evaluation','binding-carrier','binding-startup','binding-demand-publication','binding-final-integrity','binding-supplement-index','binding-supplement-prerequisites','binding-byte-budget','selection-entry','selection-caller-aborted','selection-byte-allowance','selection-carrier-authority','selection-carrier-owner','selection-initial-owner','selection-expand','selection-shard-read','selection-result-link-parity','selection-writer-buckets','selection-final-budget','selection-carrier-frontier','selection-final-effects']);
export function markCompilerFailure(error,phase){
 if(!error||typeof error!=='object'||!phases.has(phase)||diagnostics.has(error))return;
 const prototype=Object.getPrototypeOf(error);
 const errorClass=prototype===SyntaxError.prototype?'syntax':prototype===TypeError.prototype?'type':prototype===RangeError.prototype?'range':'other';
 const fingerprint=createHash('sha256').update(`GoCompilerFailure:1:${phase}:${errorClass}`).digest('hex').slice(0,16);
 diagnostics.set(error,Object.freeze({kind:'GoCompilerFailureDiagnostic',version:1,phase,errorClass,fingerprint}));
 // Evidence keeps only the class and phase. An operator may opt in to the
 // bounded first line on this daemon's own stderr to name the failing check.
 if(process.env.WORLDS_COMPILER_FAILURE_STDERR==='1'){const line=String(error.message??'').split('\n',1)[0].slice(0,300);process.stderr.write(`worlds compiler failure ${fingerprint} phase=${phase} class=${errorClass}: ${line}\n`);}
}
/** The same opt-in operator log for an adapter stage failure: the stage's
 * fixed code and the bounded first line of what it threw. Evidence still keeps
 * only the code; the line reaches only this daemon's own stderr. Each error is
 * logged once, at the innermost stage that saw it. */
const loggedStageFailures=new WeakSet();
export function logStageFailure(code,error,wrapped){
 if(process.env.WORLDS_COMPILER_FAILURE_STDERR!=='1'||!/^[A-Z][A-Z0-9_]{0,63}$/.test(String(code)))return;
 if(wrapped&&typeof wrapped==='object')loggedStageFailures.add(wrapped);
 if(error&&typeof error==='object'){if(loggedStageFailures.has(error))return;loggedStageFailures.add(error);}
 const line=String(error?.message??error??'').split('\n',1)[0].slice(0,300);process.stderr.write(`worlds stage failure code=${code}: ${line}\n`);
}
export function transferCompilerFailure(from,to){const value=from&&typeof from==='object'?diagnostics.get(from):undefined;if(value&&to&&typeof to==='object')diagnostics.set(to,value);}
export function compilerFailureDiagnostic(error){const value=error&&typeof error==='object'?diagnostics.get(error):undefined;return value?{compilerDiagnostic:value}:{};}
