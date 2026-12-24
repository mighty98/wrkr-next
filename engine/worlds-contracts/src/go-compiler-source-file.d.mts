import type {AdapterEvidenceReference} from './adapter-evidence.mjs';
export interface GoSourceBytes {kind:'GoSourceBytes';version:1;fileDigest:string;encoding:'base64';data:string}
export interface GoCompilerSourceFile {kind:'GoCompilerSourceFile';version:1;package:string;packageSourceDigest:string;path:string;fileDigest:string;bytes:number;payloadBytes:number;sourceReference:AdapterEvidenceReference}
export interface GoCompilerSourceInventory {packages:readonly {importPath:string;sourceDigest:string;files:readonly {kind:string;path:string;digest:string}[]}[]}
export const goCompilerSourceFileLimits:Readonly<{maxSourceBytes:4194304}>;
export function createGoSourceBytes(bytes:Uint8Array):GoSourceBytes;
export function validateGoSourceBytes(value:unknown,expected?:GoCompilerSourceFile):Buffer;
export function validateGoCompilerSourceFile(value:unknown,inventory?:GoCompilerSourceInventory):GoCompilerSourceFile;
export function goCompilerSourceFileKey(value:unknown):string;
export function goCompilerSourceFileIdentityKey(value:Pick<GoCompilerSourceFile,'package'|'packageSourceDigest'|'path'|'fileDigest'>):string;
