export const adapterEvidenceLimits: Readonly<{objectBytes:number;payloadBytes:number;chunkBytes:number;maxChunks:number}>;
export type AdapterEvidenceReference = {
  adapterEvidenceDigest:string;
  adapterEvidenceStored:true;
  adapterEvidenceTransport?:{kind:'chunked-json-v1';manifestDigest:string};
};
export type PreparedAdapterEvidence = Readonly<{digest:string;bytes:number;canonical:string}>;
export function prepareAdapterEvidence(value:unknown,expectedDigest?:string):PreparedAdapterEvidence;
/** Planned reference only; not proof of storage. */
export function preparedAdapterEvidenceReference(prepared:PreparedAdapterEvidence):AdapterEvidenceReference;
export function sealPreparedAdapterEvidence(prepared:PreparedAdapterEvidence,seal:(value:unknown)=>string|Promise<string>,signal?:AbortSignal):Promise<AdapterEvidenceReference>;
export function readAdapterEvidence(reference:AdapterEvidenceReference,options:{read:(digest:string,signal:AbortSignal)=>Promise<unknown>;signal?:AbortSignal;timeoutMs?:number}):Promise<unknown>;
