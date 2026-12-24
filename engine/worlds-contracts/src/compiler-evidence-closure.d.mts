import type {CompilerSupplementBinding,CompilerSupplementManifest,CompilerSupplementUnitDescriptor,CompilerSupplementHeaderDescriptor,CompilerEvidenceUnit,CompilerEvidenceSourceHeader} from './compiler-evidence-supplement.mjs';
export const compilerClosureLimits:Readonly<{maxPages:32;maxUnits:8192;maxBytes:33554432}>;
export interface CompilerClosureGroup {kind:'GoCompilerEvidenceClosureGroup';version:1;bindingDigest:string;rootUnitKeys:string[];unitCount:number;unitPayloadBytes:number;headersDigest:string;pages:{index:number;unitCount:number;unitPayloadBytes:number;membershipDigest:string}[]}
export interface CompilerClosurePage {kind:'GoCompilerEvidenceClosurePage';version:1;complete:false;binding:CompilerSupplementBinding;group:CompilerClosureGroup;groupDigest:string;pageIndex:number;headers:CompilerSupplementHeaderDescriptor[];units:CompilerSupplementUnitDescriptor[]}
export type CompilerSupplementOrClosureManifest=CompilerSupplementManifest|CompilerClosurePage;
export interface CompilerClosureBatch {manifest:CompilerClosurePage;headers:readonly CompilerEvidenceSourceHeader[];units:readonly CompilerEvidenceUnit[]}
export interface CompilerEvidenceBatch {manifest:CompilerSupplementOrClosureManifest;headers:readonly CompilerEvidenceSourceHeader[];units:readonly CompilerEvidenceUnit[]}
export interface PendingCompilerClosure {readonly status:'pending';readonly groupDigest:string;readonly missingPages:readonly number[];readonly bindingDigest:string;readonly rootUnitKeys:readonly string[]}
declare const completeBrand:unique symbol;
export interface CompletedCompilerClosure {readonly status:'complete';readonly groupDigest:string;readonly [completeBrand]:true}
export function compilerClosurePageMembershipDigest(units:readonly CompilerSupplementUnitDescriptor[]):string;
export function compilerClosureHeadersDigest(headers:readonly CompilerSupplementHeaderDescriptor[]):string;
export function validateCompilerClosureGroup(group:unknown,binding:CompilerSupplementBinding):CompilerClosureGroup;
export function validateCompilerClosurePage(page:unknown):CompilerClosurePage;
export function validateCompilerSupplementOrClosureManifest(value:unknown):CompilerSupplementOrClosureManifest;
export function assembleCompilerClosurePages(batches:readonly CompilerClosureBatch[]):PendingCompilerClosure|CompletedCompilerClosure;
export function completedCompilerClosure(handle:CompletedCompilerClosure):{binding:CompilerSupplementBinding;group:CompilerClosureGroup;headers:CompilerEvidenceSourceHeader[];units:CompilerEvidenceUnit[];rootUnitKeys:string[];verifiedObjectDigests:string[];batches:CompilerClosureBatch[]};
export function assertCompleteCompilerClosureBatches<T extends readonly CompilerEvidenceBatch[]>(batches:T):T;
export function partitionCompilerClosureBatches(batches:readonly CompilerEvidenceBatch[]):{batches:CompilerEvidenceBatch[];closureGroups:CompletedCompilerClosure[];pendingClosures:PendingCompilerClosure[]};
