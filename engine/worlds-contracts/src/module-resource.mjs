import { createHash } from "node:crypto";
/** PW owns discovery, SDK admission and provisioning; these are transport declarations only. */
                                                                                                                                             
                                                                                                                                                                                                                                            
                                           
                                                                                                                         
                                                                                                   
 
export function moduleResourceDeclaration(value                         )                            { return { id: value.id, capability: value.capability, environment: value.environment, source: { ...value.source } }; }
export function validateModuleResourceCandidates(value         , expected                                                                    )                           {
  if (!value || typeof value !== "object") throw new Error("Missing module resource discovery evidence.");
  const record = value                            ;
  if (record.kind !== "WorldsModuleResourceCandidates" || record.version !== 1 || record.repositoryId !== expected.repositoryId || record.revision !== expected.revision || record.entrypointPath !== expected.entrypointPath || record.discoveryVersion !== "1" || !Array.isArray(record.candidates) || record.candidates.length > 64 || !Array.isArray(record.gaps) || record.gaps.length > 128 || JSON.stringify(record).length > 128 * 1024) throw new Error("Module resource discovery does not match immutable source or bounds.");
  const ids = new Set        ();
  for (const item of record.candidates) {
    if (!item || !/^[a-z][a-z0-9-]{0,39}$/u.test(item.id) || ids.has(item.id) || typeof item.capability !== "string" || !item.capability || item.capability.length > 100 || !/^[A-Z][A-Z0-9_]{0,99}$/u.test(item.environment) || item.fidelity !== "emulator" || !item.source || typeof item.source.path !== "string" || !item.source.path || item.source.path.startsWith("/") || item.source.path.split(/[\\/]/u).includes("..") || item.source.path.includes("\0") || !/^sha256:[a-f0-9]{64}$/u.test(item.source.digest) || item.reason !== undefined && (typeof item.reason !== "string" || item.reason.length > 2000) || item.sourceRefs !== undefined && (!Array.isArray(item.sourceRefs) || item.sourceRefs.length > 32 || item.sourceRefs.some(ref => typeof ref !== "string" || ref.length > 1000))) throw new Error("Invalid source-grounded module resource candidate.");
    if (item.provisional !== undefined && item.provisional !== true || item.scope !== undefined && item.scope !== "entry-package" || item.protocolSource !== undefined && (!item.protocolSource || typeof item.protocolSource.path !== "string" || !item.protocolSource.path || item.protocolSource.path.startsWith("/") || item.protocolSource.path.split(/[\\/]/u).includes("..") || item.protocolSource.path.includes("\0") || !/^sha256:[a-f0-9]{64}$/u.test(item.protocolSource.digest))) throw new Error("Invalid provisional module resource source evidence.");
    ids.add(item.id);
  }
  const { digest, ...body } = record;
  if (digest !== resourceDigest(body)) throw new Error("Module resource discovery digest differs.");
  return structuredClone(record);
}
export function resourceDigest(value         )         { return `sha256:${createHash("sha256").update(JSON.stringify(stable(value))).digest("hex")}`; }
function stable(value         )          { if (Array.isArray(value)) return value.map(stable); if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map(key => [key, stable((value                           )[key])])); return value; }
