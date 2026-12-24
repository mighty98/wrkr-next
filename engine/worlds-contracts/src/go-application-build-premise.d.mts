export interface GoApplicationBuildPremise {
 kind:'GoApplicationBuildPremise';version:1;scope:'owned-go-application-build-v1';
 sessionId:string;containerId:string;image:string;revision:string;capsuleDigest:string;
 sourceBuild:{sourceReceiptDigest:string;sourceDigest:string;effectiveSourceDigest:string;patchDigest:string;recipeScope:'emitted-source-build-recipe';recipeDigest:string;baseImages:string[]};
 application:{path:'/worlds-app';bytes:number;digest:string};
 originalBuild:{compiler:string;target:string;compilerFactsDigest:string;dependencyInventoryDigest:string;buildDigest:string;buildIdentityScope:string;sourceInventoryDigest:string;configurationDigest:string;goFlagsDigest:string;recipeFlagsDigest:string;toolchain:{go:string;compile:string;link:string}};
 instrumentation:{trace:string;coverage:string};observationArtifactsDigest:string;
 nativeEffectsComplete:false;limitations:readonly string[];digest:string;
}
export const goApplicationBuildLimitations:readonly string[];
export function sourceBuildReceiptIdentity(receipt:unknown):string;
export function deriveGoApplicationOriginalBuild(compilerCalls:unknown,sourceTrace:unknown):GoApplicationBuildPremise['originalBuild'];
export function verifyGoApplicationBuildPremise(value:unknown,expected?:Partial<Pick<GoApplicationBuildPremise,'sessionId'|'containerId'|'image'|'revision'|'capsuleDigest'>>&{compilerCalls?:unknown;sourceTrace?:unknown;sourceExecution?:unknown}):Readonly<GoApplicationBuildPremise>;
