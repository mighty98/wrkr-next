export interface GoCompilerEvidenceImage {
 kind:'GoCompilerEvidenceImage';version:1;scope:'service-build-evidence-image-v1';
 revision:string;applicationImage:string;image:string;capsuleDigest:string;sourceReceiptDigest:string;recipeDigest:string;
 demands:{evaluation:string|null;carrier:string|null;initialization:string|null};
 buildInputsDigest:string;buildDigest:string;compilerFactsDigest:string;
 application:{path:'/worlds-app';bytes:number;digest:string};
 instrumentationLabelsDigest:string;
}
export const goCompilerEvidenceImageKeys:readonly string[];
export function validateGoCompilerEvidenceImage(record:unknown,context?:{compilerCalls?:unknown;applicationBuildPremise?:unknown;evaluationAcquisition?:unknown;carrierAcquisition?:unknown}):GoCompilerEvidenceImage;
export function goCompilerEvidenceReadImage(evidence:unknown):string|undefined;
