export interface GoCompilerProjectionPageManifest { kind:'GoCompilerProjectionPages'; version:1; payloadDigest:string; payloadBytes:number; pageBytes:number; pages:Array<{index:number;bytes:number;digest:string;objectDigest:string}>; digest:string; }
export interface GoCompilerProjectionPage { kind:'GoCompilerProjectionPage'; version:1; index:number; bytes:number; digest:string; dataBase64:string; }
export const goCompilerProjectionPageLimits: Readonly<{maxPageBytes:number;maxPages:number;maxPayloadBytes:number}>;
export function createGoCompilerProjectionPages(value:unknown): {manifest:GoCompilerProjectionPageManifest;pages:GoCompilerProjectionPage[]};
export function validateGoCompilerProjectionPages(value:unknown): GoCompilerProjectionPageManifest;
export function assembleGoCompilerProjectionPages(manifest:unknown,pages:unknown): unknown;
