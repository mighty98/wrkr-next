import type {GoSourceBytes,GoCompilerSourceFile} from './go-compiler-source-file.mjs';
import type {CompilerClosurePage} from './compiler-evidence-closure.mjs';
import type {AdapterEvidenceReference} from './adapter-evidence.mjs';
import type {CompilerSupplementPlan,CompilerSupplementBinding,CompilerSupplementManifest,CompilerEvidenceSourceHeader,CompilerEvidenceUnit} from './compiler-evidence-supplement.mjs';

/** Publishes verified membership objects before their manifest. Typed/source
 * proof admission remains the responsibility of the existing family readers. */
export function publishCompilerEvidenceSupplement(plan:(CompilerSupplementPlan|{manifest:CompilerClosurePage;objects:(CompilerEvidenceSourceHeader|CompilerEvidenceUnit)[]})&{sourceObjects?:GoSourceBytes[]},options:{
  seal:(value:unknown)=>string|Promise<string>;
  signal?:AbortSignal;
}):Promise<AdapterEvidenceReference>;

/** The reader must enforce the signed job/node object's membership scope. */
export function readCompilerEvidenceSupplement(reference:AdapterEvidenceReference,options:{
  read:(digest:string,signal:AbortSignal,maxBytes:number)=>Promise<unknown>;
  signal?:AbortSignal;
  expectedBinding:CompilerSupplementBinding;
  timeoutMs?:number;
}):Promise<{
  manifest:CompilerSupplementManifest|CompilerClosurePage;
  headers:CompilerEvidenceSourceHeader[];
  units:CompilerEvidenceUnit[];
  sourceFiles?:Array<{unitKey:string;value:GoCompilerSourceFile;source:GoSourceBytes}>;
}>;
