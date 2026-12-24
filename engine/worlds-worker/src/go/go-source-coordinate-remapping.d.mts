export type GoSourceCatalogEvidence = {kind:'GoTraceSourceCatalogEvidence';version:1;catalogDigest:string;sourceInventoryDigest:string;catalogJson:string};
export type GoValidatedSourceCatalogEvidence = GoSourceCatalogEvidence & {catalog:unknown};
export type GoCoordinateEndpointIdentity = {evidenceDigest:string;traceId:string;image:string;revision:string;catalogDigest:string;sourceInventoryDigest:string};
export type GoHistoricalCoordinateResolutions = {kind:'GoHistoricalCoordinateResolutions';version:1;historical:GoCoordinateEndpointIdentity;current:GoCoordinateEndpointIdentity;complete:false;resolutions:Array<{gapIndex:number;gapDigest:string;status:'resolved'|'unresolved';frame:{function:string;path:string;line:number;scope:'repository'|'unresolved'|'external';raw:{function:string;path:string;line:number};mapping?:{status:string;sourceDigest?:string}}}>};
export const MAX_GO_SOURCE_CATALOG_BYTES:number;
export function createGoSourceCatalogEvidence(catalog:unknown,trace:unknown):GoSourceCatalogEvidence;
export function validateGoSourceCatalogEvidence(value:unknown,trace:unknown):GoValidatedSourceCatalogEvidence;
/** Caller authenticates retained evidence membership before passing endpoints. */
export function deriveGoHistoricalCoordinateResolutions(input:{historical:{evidenceDigest:string;trace:unknown;catalog:unknown};current:{evidenceDigest:string;trace:unknown;catalog:unknown}}):GoHistoricalCoordinateResolutions;
