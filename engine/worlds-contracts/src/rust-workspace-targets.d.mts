export interface RustObservedWorkspaceTargets {
 kind:'RustObservedWorkspaceTargets';version:1;revision:string;sourceArchiveDigest:string;selectionDigest:string;metadataDigest:string;compilerImage:string;
 packages:Array<{id:string;name:string;manifestPath:string;manifestDigest:string;dependencies:Array<{name:string;rename:string|null;path:string|null;kind:'normal'|'dev'|'build'|null;target:string|null;optional:boolean;usesDefaultFeatures:boolean;features:string[]}>;targets:Array<{name:string;kinds:string[];sourcePath:string;sourceDigest:string;requiredFeatures:string[]}>}>;
 codeAuthority:'none';effectClosure:false;unknowns:string[];
}
export function validateRustObservedWorkspaceTargets(value:unknown):RustObservedWorkspaceTargets;

export function validateRustWorkspaceTargetPackages(value:unknown):RustObservedWorkspaceTargets['packages'];
export interface RustBuiltWorkspaceSelection {kind:'RustBuiltWorkspaceSelection';version:1;revision:string;tree:string;manifestPath:string;compilerImage:string;executionImage:string;capsuleDigest:string;sourceReceiptDigest:string}
export interface RustBuiltWorkspaceObservation {kind:'RustBuiltWorkspaceObservation';version:1;selection:RustBuiltWorkspaceSelection;workspaceTargets:RustObservedWorkspaceTargets}
export function validateRustBuiltWorkspaceSelection(value:unknown):RustBuiltWorkspaceSelection;
export function validateRustBuiltWorkspaceObservation(value:unknown):RustBuiltWorkspaceObservation;
