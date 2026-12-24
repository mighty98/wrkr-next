export interface RustDefinitionSurvival {
 kind:'RustDefinitionSurvival';version:1;
 compiler:{version:string;commit:string;host:string;image:string;developmentDigest:string;collectorDigest:string};
 source:{revision:string;tree:string;archiveDigest:string};
 target:{manifestPath:string;packageName:string;crateName:string;profile:string};
 context:{argumentsDigest:string;environmentDigest:string;cfg:Array<{name:string;value:string|null}>;externs:Array<{name:string;digest:string}>;procMacros:Array<{name:string;digest:string}>;buildScriptsDigest:string;compilerFilesDigest:string};
 contextDigest:string;sourceCoordinates:'original-file-bytes';
 files:Array<{path:string;byteLength:number;digest:string}>;
 definitions:Array<{id:string;definition:string;kind:string;visibility:'public'|'restricted';source:{path:string;start:number;end:number};expanded:boolean;expansion:{kind:string;macroDefinition:string|null}}>;
 exports:Array<{name:string;definitionId:string}>;omittedExports:Array<{name:string;reason:string}>;
 codeAuthority:'declaration-survival';effectClosure:false;unknowns:string[];packetDigest:string;
}
export function validateRustDefinitionSurvival(value:unknown):RustDefinitionSurvival;

export interface RustDefinitionSurvivalInput {manifestPath:string;packageName:string;crateName:string;profile:'dev'|'release';features:string[];defaultFeatures:boolean}
export function validateRustDefinitionSurvivalInput(value:unknown):RustDefinitionSurvivalInput;
