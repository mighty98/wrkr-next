export interface JvmObservedBuildMembership {
 kind:'JvmObservedBuildMembership';version:1;
 selection:{kind:'JvmGradleBuildSelection';version:1;digest:string;revision:string;tree:string;buildFile:string;projectPath:string;sourceSet:'main';[key:string]:unknown};
 modelReceipt:{kind:'JvmGradleModelReceipt';version:1;digest:string;image:string;source:{revision:string;tree:string;archiveDigest:string};sourceBuildReceiptDigest:string;corroboration:{sources:Array<{path:string;digest:string;origin:'committed'|'generated-or-unmapped'}>};unknowns:string[];[key:string]:unknown};
 sourceBuildReceipt:Record<string,unknown>;
}
export function validateJvmObservedBuildMembership(value:unknown):JvmObservedBuildMembership;
export function createJvmObservedBuildMembership(value:{selection:unknown;modelReceipt:unknown;sourceBuildReceipt:unknown}):JvmObservedBuildMembership;
