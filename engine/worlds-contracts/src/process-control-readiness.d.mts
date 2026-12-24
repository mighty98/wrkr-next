export type ProcessControlGuestName = 'shim'|'jvm'|'dotnet'|'dotnetGuid';
export interface ProcessControlGuests {version:1;engineId:string;architecture:'amd64'|'arm64'|null;guests:Record<ProcessControlGuestName,{digest:string;sourceDigest:string;buildKey:string}|null>}
export function validProcessControlGuests(value:unknown):value is ProcessControlGuests;
export function requireProcessControlGuests(value:unknown,required:readonly ProcessControlGuestName[]):void;
export function graphRequiresProcessControl(graph:unknown):boolean;
