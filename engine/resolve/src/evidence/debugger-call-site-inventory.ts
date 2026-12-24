import type { NodeDebuggerObservation } from "../runtime/node-debugger-observer.js";

/** A caller must authenticate the owned debugger transcript first. This joins
 * installed VM locations to observed hits; it does not infer missing sites,
 * translate source maps, attribute dispatch or discharge graph obligations. */
export function debuggerCallSiteInventory(observation: NodeDebuggerObservation) {
  const call = observation.callObservation;
  const sites: Array<{ path: string; sourceSha256: string;
    location: { lineNumber: number; columnNumber: number }; hitSequences: number[] }> = [];
  const gaps: string[] = [];
  const result = () => ({ claim: "installed-vm-call-site-hit-counts" as const, certifies: false as const, sites, gaps });
  if (!call?.installedSites) { gaps.push("Installed call-site inventory was not retained; absence of hits is unknown."); return result(); }
  if (call.claim !== "call-site-breakpoint-hits-not-dispatch-attribution"
    || call.installedSites.length > 2000 || call.records.length > 2000) {
    gaps.push("Call-site inventory has an invalid claim or exceeds the owned collector limits."); return result();
  }
  const key = (site: { path: string; sourceSha256: string; location: { lineNumber: number; columnNumber: number } }) =>
    JSON.stringify([site.path, site.sourceSha256, site.location.lineNumber, site.location.columnNumber]);
  const indexed = new Map<string, typeof sites[number]>();
  for (const site of call.installedSites) {
    const scripts = observation.scripts.filter(script => script.path === site.path && script.sha256 === site.sourceSha256);
    if (!call.scopePaths.includes(site.path) || scripts.length !== 1
      || !/^[a-f0-9]{64}$/u.test(site.sourceSha256)
      || !Number.isSafeInteger(site.location.lineNumber) || site.location.lineNumber < 0
      || !Number.isSafeInteger(site.location.columnNumber) || site.location.columnNumber < 0
      || indexed.has(key(site))) {
      gaps.push("Installed site lacks a unique scoped script, valid coordinate or unique inventory entry."); continue;
    }
    indexed.set(key(site), { ...site, location: { ...site.location }, hitSequences: [] });
  }
  for (const [index, hit] of call.records.entries()) {
    const site = indexed.get(key(hit));
    if (hit.sequence !== index || !site) { gaps.push(`Call hit ${index} lacks its exact installed site or sequence.`); continue; }
    site.hitSequences.push(index);
  }
  // Partial inventories must not issue apparently zero-hit sites. Preserve
  // errors and require a complete valid join before publishing any counts.
  if (!gaps.length) sites.push(...indexed.values());
  return result();
}
