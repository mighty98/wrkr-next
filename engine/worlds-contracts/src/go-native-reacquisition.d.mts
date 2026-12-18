import type {CompilerEvidenceIdentity} from './compiler-evidence-supplement.mjs';
export interface GoNativeMandatoryAuthority {
 rule:'go-cdr-carrier-reacquisition-v1';compilerDigest:string;dependencyDigest:string;repositoryDigest:string;
}
export interface GoNativeDerivedAuthority {
 mandatoryAuthority:GoNativeMandatoryAuthority;
 rawDigests:{compilerFactsDigest:string;dependencyInventoryDigest:string;repositoryInventoryDigest:string};
 demandDigests:{compiler:string|null;dependency:string|null;repository:string|null};
}
export interface GoProtectedApplicationObservation {
 path:string;bytes:number;digest:string;executionConfigDigest:string;observationArtifactsDigest:string;
 binding:'exact-protected-image-artifact-v1';image:string;
}
export interface GoNativeReacquisitionReceipt {
 kind:'GoNativeReacquisitionReceipt';version:1;observationKind:'static-native-reacquisition';
 baseline:{evidenceDigest:string;compilerProjectionDigest:string;nativeIdentityDigest:string};
 acquisition:{nativeIdentity:CompilerEvidenceIdentity;carrierDemandDigest:string};
 application:Omit<GoProtectedApplicationObservation,'image'>&{previousImage:string;currentImage:string};
 mandatoryAuthority:GoNativeMandatoryAuthority;
}
export const goNativeReacquisitionLimits:Readonly<{maxReceiptBytes:16384;maxRawArtifactBytes:8388608}>;
/** Shape only; does not authenticate membership or image observations. */
export function validateGoNativeReacquisitionReceipt(value:unknown):GoNativeReacquisitionReceipt;
/** Inputs must already have native artifact admission. No input bytes are modified. */
export function deriveGoNativeMandatoryAuthority(raw:{compilerRaw:string|Buffer;dependencyRaw:string|Buffer;repositoryRaw:string|Buffer}):GoNativeDerivedAuthority;
/** Context identities/membership and image observations must be independently
 * authenticated by the caller. Does not authorize fetches or runtime claims. */
export function validateGoNativeReacquisitionJoin(receipt:GoNativeReacquisitionReceipt,context:{
 baseline:{evidenceDigest:string;compilerProjectionDigest:string;nativeIdentity:CompilerEvidenceIdentity};
 currentIdentity:CompilerEvidenceIdentity;carrierDemandDigest:string;
 previousAuthority:GoNativeDerivedAuthority;currentAuthority:GoNativeDerivedAuthority;
 previousApplication:GoProtectedApplicationObservation;currentApplication:GoProtectedApplicationObservation;
}):GoNativeReacquisitionReceipt;
