import type {AdapterEvidenceReference} from './adapter-evidence.mjs';
export type CompilerSupplementFamily = 'evaluation' | 'carrier' | 'writer-authority' | 'writer-directory' | 'argument-copy' | 'source-file';
export type CompilerSupplementSource = 'compiler' | 'dependency-effects' | 'repository-effects';
export interface CompilerEvidenceIdentity {
 kind:'GoCompilerEvidenceIdentity'; version:1|2; revision:string; compiler:string; target:string;
 buildIdentityScope:'complete-original-source-build-v2'; buildDigest:string; sourceInventoryDigest:string;
 sourceCoordinates:{kind:'GoSourceCoordinates';version:1;scope:'physical-file-utf8-v1'};
 compilerFactsDigest:string; dependencyInventoryDigest:string; repositoryInventoryDigest:string;
 acquisition?:GoNativeAcquisitionReceipt;
 policies:{evaluation:null|{version:1|2|3|4|5;policyDigest:string};carrier:null|{version:1|2|3|4|5|6|7|8;policyDigest:string}};
}
export interface CompilerEvidenceUnit {
 kind:'GoCompilerEvidenceUnit';version:1;nativeIdentityDigest:string;family:CompilerSupplementFamily;
 source:CompilerSupplementSource;capabilityVersion:number;unitKey:string;requires:string[];
 /** Requires the existing family-specific typed and source verifier. */
 value:Record<string,unknown>;
}
export interface CompilerEvidenceSourceHeader {
 kind:'GoCompilerEvidenceSourceHeader';version:1;nativeIdentityDigest:string;family:CompilerSupplementFamily;
 source:CompilerSupplementSource;capabilityVersion:number;nativeUnitCount:number;
 /** Original validated native header, excluding its unit array. */
 header:Record<string,unknown>;
}
export interface RuntimeCompilerSupplementBinding {
 observationKind?:never;
 nativeIdentity:CompilerEvidenceIdentity;baselineEvidenceDigest:string;baselineCompilerProjectionDigest:string;
 image:string;requestDigest:string;traceId:string;sessionId:string;
}
export interface StaticNativeCompilerSupplementBinding {
 observationKind:'static-native-acquisition';nativeIdentity:CompilerEvidenceIdentity;baselineEvidenceDigest:string;baselineCompilerProjectionDigest:string;image:string;requestDigest:string;traceId?:never;sessionId?:never;
}
export type CompilerSupplementBinding = RuntimeCompilerSupplementBinding | StaticNativeCompilerSupplementBinding;
export interface CompilerSupplementUnitDescriptor {
 unitKey:string;family:CompilerSupplementFamily;source:CompilerSupplementSource;capabilityVersion:number;
 payloadDigest:string;payloadBytes:number;requires:string[];reference:AdapterEvidenceReference;
}
export interface CompilerSupplementHeaderDescriptor {
 family:CompilerSupplementFamily;source:CompilerSupplementSource;payloadDigest:string;payloadBytes:number;
 nativeUnitCount:number;eligibleUnitCount:number;admittedUnitCount:number;omittedEligibleUnitCount:number;
 reference:AdapterEvidenceReference;
}
export type CompilerSupplementOutcome = 'admitted'|'native-unavailable'|'authority-unavailable'|'byte-budget'|'closure-bound';
export const compilerSupplementLimits:Readonly<{maxRoots:32;maxUnits:256;maxManifestBytes:65536;maxUnitBytes:2097152;maxBatchBytes:8388608}>;
export interface CompilerSupplementManifest {
 kind:'GoCompilerEvidenceSupplement';version:1|2|3|4;complete:false;binding:CompilerSupplementBinding;
 limits:typeof compilerSupplementLimits;
 request:{kind:'GoCompilerSupplementDemand';version:1;nativeIdentityDigest:string;unitKeys:string[];digest:string};
 headers:CompilerSupplementHeaderDescriptor[];units:CompilerSupplementUnitDescriptor[];
 outcomes:{unitKey:string;status:CompilerSupplementOutcome}[];
}
export interface CompilerSupplementPlan {manifest:CompilerSupplementManifest;objects:ReadonlyArray<CompilerEvidenceUnit|CompilerEvidenceSourceHeader>}
export function validateCompilerEvidenceIdentity(value:unknown):CompilerEvidenceIdentity;
export function validateCompilerEvidenceUnit(value:unknown,identity:CompilerEvidenceIdentity):CompilerEvidenceUnit;
export function validateCompilerEvidenceSourceHeader(value:unknown,identity:CompilerEvidenceIdentity):CompilerEvidenceSourceHeader;
export function validateCompilerSupplementManifest(value:unknown):CompilerSupplementManifest;

export function compilerEvidenceUnitKey(family:CompilerSupplementFamily,source:CompilerSupplementSource,value:Record<string,unknown>):string;
export function validateCompilerSupplementBaselineBinding(binding:CompilerSupplementBinding,baselineEvidence:unknown):CompilerSupplementBinding;

export function createCompilerSupplementBaselineValidator(baselineEvidence:unknown):(binding:CompilerSupplementBinding)=>CompilerSupplementBinding;

export interface GoNativeAcquisitionReceipt {
 kind:'GoNativeAcquisitionReceipt';version:1;image:string;
 compilerFactsDigest:string;dependencyInventoryDigest:string;repositoryInventoryDigest:string;
 capabilities:CompilerEvidenceIdentity['policies'];
 dependencyPolicy:{version:3;policy:'go-input-effects-v3';policyDigest:string};
 repositoryPolicy:{version:1;policy:'go-repository-effects-v1';policyDigest:string;adapterDigest:string};
}
export type GoWriterAuthorityValue =
 | {kind:'GoCompilerOwnerAuthority';version:1;symbol:Record<string,unknown>;fileDigest:string;calls:unknown[];directAccesses:unknown[];directAliases:unknown[];directGaps:unknown[];gaps:unknown[]}
 | {kind:'GoBindingShardAuthority';version:1;owner:string;digest:string;json:string}
 | {kind:'GoEffectRecordAuthority';version:1;ref:Record<string,unknown>;record:Record<string,unknown>}
 | {kind:'GoEffectPackageAuthority';version:1;domain:'repository'|'dependency';package:Record<string,unknown>;archive:Record<string,unknown>|null}
 | {kind:'GoEffectRootAuthority';version:1;target:string;ref:Record<string,unknown>};
export function compilerWriterAuthorityKey(source:CompilerSupplementSource,value:Record<string,unknown>):string;

export interface GoCompilerOwnerDirectoryPage {kind:'GoCompilerOwnerDirectoryPage';version:1;directoryDigest:string;totalOwners:number;offset:number;owners:string[]}
export interface GoCompilerOwnerDirectoryHeader {kind:'GoCompilerOwnerDirectory';version:1;compilerFactsDigest:string;totalOwners:number;pageSize:32;pageCount:number;directoryDigest:string;compilerHeader:Record<string,unknown>}
export const compilerOwnerDirectoryLimits:Readonly<{pageSize:32;maxPagesPerAcquisition:256;maxAcquisitionBytes:2097152}>;
export function compilerOwnerDirectoryKey(value:unknown):string;
export function validateGoCompilerOwnerDirectoryPage(value:unknown,header?:GoCompilerOwnerDirectoryHeader):GoCompilerOwnerDirectoryPage;
export function validateGoCompilerOwnerDirectoryHeader(value:unknown,identity?:CompilerEvidenceIdentity):GoCompilerOwnerDirectoryHeader;

export interface GoArgumentCopyWitness {owner:string;path:string;target:string;startOffset:number;endOffset:number;actualIndex:number;type:string;basicKind:'bool'|'int'|'int8'|'int16'|'int32'|'int64'|'uint'|'uint8'|'uint16'|'uint32'|'uint64'|'uintptr'|'float32'|'float64'|'complex64'|'complex128'|'string';evaluation:'constant'|'runtime'}
export function validateGoArgumentCopyWitness(value:unknown):GoArgumentCopyWitness;
export function validateGoArgumentCopySourceHeader(value:unknown,nativeUnitCount:number):{kind:'GoArgumentCopySourceHeader';version:1;imageCapability:'1';native:{kind:'GoArgumentCopies';version:1;scope:'typed-basic-parameter-value-copy-v1';complete:false;limits:{maxWitnesses:8192;maxBytes:2097152};omittedWitnessCount:number;truncated:boolean}};

/** Scheduling identity only; missing delivery remains unknown. */
export function goArgumentCopyUnitKey(site:{owner:string;path:string;target:string;startOffset:number;endOffset:number},actualIndex:number):string;

/** Pure reconstruction after authenticated header/unit admission. */
export function createGoEvaluationSupplementView(input:{base?:unknown;identity:CompilerEvidenceIdentity;sources:readonly {object:CompilerEvidenceSourceHeader;eligibleUnitCount:number}[];expressions:readonly unknown[];summaries:readonly unknown[];additionalEligibleUnitKeys?:readonly string[]}):unknown;
