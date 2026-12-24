export interface BuildInputFile {path:string;digest:string}
export interface BuildInputSelection {directory:string;selector:'go-build-v1'|'container-recipe-v1';recursive:boolean;entries:string[]}
export interface BuildInputTree {directory:string;entries:BuildInputFile[]}
export interface BuildInputRecord {
 kind:'BuildInputRecord';version:1;stack:'go';scope:'go-selected-build-inputs-v1';revision:string;buildDigest:string;
 files:BuildInputFile[];selections:BuildInputSelection[];trees:BuildInputTree[];unresolved:string[];digest:string;
}
export interface BuildInputTreeReader {
 read(path:string):Promise<Uint8Array|null>|Uint8Array|null;
 list(directory:string):Promise<Array<{name:string;kind:'file'|'directory'|'other'}>|null>|Array<{name:string;kind:'file'|'directory'|'other'}>|null;
}
export const buildInputSelectors:Readonly<Record<BuildInputSelection['selector'],(name:string)=>boolean>>;
export function buildInputReservedName(name:string):boolean;
export function validateBuildInputRecord(value:unknown):BuildInputRecord;
export function createGoBuildInputRecord(collection:unknown,binding:{revision:string;buildDigest:string}):BuildInputRecord;
export function requireBuildInputSources(record:BuildInputRecord,sourceDigests:Readonly<Record<string,string>>):void;
export function compareBuildInputRecord(record:unknown,tree:BuildInputTreeReader):Promise<{equivalent:boolean;reasons:string[]}>;
