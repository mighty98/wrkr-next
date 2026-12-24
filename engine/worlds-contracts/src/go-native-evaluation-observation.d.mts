import type {GoLiteralCallables} from './go-literal-callables.mjs';
import type {GoCallInstantiationIndex} from './go-call-instantiation.mjs';
import type {GoInstantiatedEffects} from './go-instantiated-effects.mjs';
import type {CompilerEvidenceIdentity} from './compiler-evidence-supplement.mjs';
import type {GoEvaluationDemandActual,GoEvaluationDemandSummary} from './go-evaluation-demand.mjs';
export type GoNativeCompilerAuthority = {
 nominatedInstanceRoots?:import('./go-nominated-instance-roots.mjs').GoNominatedInstanceRoots;declarationIdentities?:import('./go-declaration-identities.mjs').GoDeclarationIdentities;callInstantiationIndex?:GoCallInstantiationIndex;instantiatedEffects?:GoInstantiatedEffects;literalCallables?:GoLiteralCallables;evaluationProvenance?:Record<string,unknown>;
 kind:'GoNativeCompilerAuthority'; version:1; scope:'typed-source-facts-only'; causalCompleteness:false;
 revision:string; image:string; compiler:string; target:string; sourceCoordinates:Record<string,unknown>;
 sourceDigests:Record<string,string>; inventoryDigest:string; executionModes:unknown;selectedOwners:string[];
 symbols:Record<string,unknown>[]; calls:Record<string,unknown>[]; gaps:Record<string,unknown>[];
 directState:Record<string,unknown>; callBindingShards:{index:Record<string,unknown>;loaded:{digest:string;json:string}[];required:string[];unread:{digest:string;reason:string}[];unreadWriterCandidates:Record<string,unknown>[];complete:false};
 inputCallWrites:Record<string,unknown>[];resultCallWrites:Record<string,unknown>[];unresolvedCallIndices:number[];
 dependencyInventory:Record<string,unknown>; repositoryEffects:Record<string,unknown>;
};
export type GoNativeCompilerAuthorityWire = GoNativeCompilerAuthority | {kind:'GoNativeCompilerAuthority';version:2;encoding:'canonical-json-gzip-base64-v1';decodedBytes:number;decodedDigest:string;data:string};
export function goNativeCompilerAuthorityFits(value:GoNativeCompilerAuthority):boolean;
export function encodeGoNativeCompilerAuthority(value:GoNativeCompilerAuthority):GoNativeCompilerAuthorityWire;
export type GoNativeEvaluationObservation = {
 kind:'GoNativeEvaluationObservation';version:1;observationKind:'static-native-acquisition';source:string;sourcePath:string;entrypoint:{path:string;digest:string}|null;
 nomination:{nodeReceiptDigest:string;adapterEvidenceDigest:string};image:string;
 executionCapsule:Record<string,unknown>;executionCapsuleJson:string;sourceBuildReceipt:Record<string,unknown>;compilerAuthority:GoNativeCompilerAuthorityWire;nativeIdentity:CompilerEvidenceIdentity;
 materialization:{purpose:'go-native-evaluation';applicationBuilt:false;applicationExecuted:false;evaluationDemandDigest:string;recipeDigest:string};
 evaluationAcquisition:{version:2|3;request:Record<string,unknown>;digest:string;receipt:Record<string,unknown>;summaryReceipts:Record<string,unknown>[];nativeInventories:{compiler:string;dependency:string;repository:string}};
 session:Record<string,unknown>;cleanup:Record<string,unknown>;runtimeExecutionObserved:false;causalCompleteness:false;
 buildInputs?:import('./build-input-record.mjs').BuildInputRecord;
};
export function validateGoNativeCompilerAuthority(value:unknown):GoNativeCompilerAuthority;
export function validateGoNativeEvaluationObservation(value:unknown):GoNativeEvaluationObservation;
export function createGoNativeEvaluationBinding(evidence:unknown,nativeIdentity:unknown):{observationKind:'static-native-acquisition';nativeIdentity:unknown;baselineEvidenceDigest:string;baselineCompilerProjectionDigest:string;image:string;requestDigest:string};

export interface GoNativeEvaluationInput {staticAcquisitionGeneration?:{version:1;implementationDigest:string};revision:string;baselineNodeDigest:string;evaluationDemand:{version?:3;actuals:GoEvaluationDemandActual[];summaries:GoEvaluationDemandSummary[]};}
export function validateGoNativeEvaluationInput(value:unknown):GoNativeEvaluationInput;
