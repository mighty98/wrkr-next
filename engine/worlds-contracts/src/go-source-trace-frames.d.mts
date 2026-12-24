/** Lossless source-trace wire factoring; does not grant source or runtime authority. */
export function encodeGoSourceTraceFrames(value:unknown):unknown;
/** Legacy traces pass through; V3 returns a V2 view sharing exact frame objects. */
export function decodeGoSourceTraceFrames(value:unknown):unknown;
