import type { NerveEdge, NerveFileReceipt, NerveNode } from "./nerve-graph.js";

export interface StateIdentityCandidate {
  rootResourceId: string;
  peerResourceId: string;
  kind: NerveNode["kind"];
  logicalName: string;
  peerLogicalName?: string;
  matchBasis?: "unresolved-qualification";
  status: "identity-unresolved";
  participants: Array<{ path: string; symbol: string | null; relation: NerveEdge["kind"]; direction: "into-state" | "from-state"; sha256: string;
    /** Source locations nominate investigation targets, not storage identity. */
    resourceAccesses?: NerveEdge["resourceAccesses"] }>;
}

const stateKinds = new Set(["database", "cache", "queue", "schema"]);
const operations = new Set(["reads", "writes", "publishes", "subscribes", "generates"]);

/** Presentation only. Full source-bound candidates stay in the graph artifact. */
export function summarizeStateIdentityCandidates(candidates:readonly StateIdentityCandidate[]){
  return {
    identityCandidateCount:candidates.length,
    identityCandidates:candidates.slice(0,40).map(candidate=>({...candidate,participantCount:candidate.participants.length,
      participants:candidate.participants.slice(0,4).map(participant=>({...participant,
        resourceAccessCount:participant.resourceAccesses?.length??0,
        ...(participant.resourceAccesses?{resourceAccesses:participant.resourceAccesses.slice(0,3)}:{})}))})),
    identityCandidatesTruncated:candidates.length>40||candidates.some(candidate=>candidate.participants.length>4
      ||candidate.participants.some(participant=>(participant.resourceAccesses?.length??0)>3)),
  };
}

/** Names nominate investigations, never aliases. Keep possible independent
 * participants outside the causal graph until identity is verified. Distinct
 * known authorities are excluded, not bridged through an unknown third one. */
export function nominateStateIdentityCandidates(roots: readonly NerveNode[], inventory: { nodes: readonly NerveNode[]; edges: readonly NerveEdge[]; fileReceipts: readonly NerveFileReceipt[] }): StateIdentityCandidate[] {
  const nodes = new Map(inventory.nodes.map(node => [node.id, node]));
  const hashes = new Map(inventory.fileReceipts.filter(file => file.disposition === "analyzed" && file.sha256).map(file => [file.path, file.sha256!]));
  const groups = new Map<string, NerveNode[]>();
  for (const node of inventory.nodes) {
    const logical = logicalName(node);
    if (!logical) continue;
    const key = candidateGroup(node.kind, logical), entries = groups.get(key) ?? [];
    entries.push(node); groups.set(key, entries);
  }
  const adjacent = new Map<string, NerveEdge[]>();
  for (const edge of inventory.edges) if (operations.has(edge.kind)) for (const id of [edge.from, edge.to]) {
    const entries = adjacent.get(id) ?? []; entries.push(edge); adjacent.set(id, entries);
  }
  const candidates: StateIdentityCandidate[] = [];
  for (const root of roots) {
    const logical = logicalName(root);
    if (!logical) continue;
    for (const peer of groups.get(candidateGroup(root.kind, logical)) ?? []) {
      const peerLogical = logicalName(peer)!;
      if (peer.id === root.id || root.authority && peer.authority && root.authority !== peer.authority) continue;
      // An unqualified relation may resolve through a schema/search path.
      // Two different explicit qualifications are not the same hypothesis.
      // This nominates an investigation; it never supplies a physical alias.
      const qualificationGap = peerLogical !== logical;
      if (qualificationGap && (!relationName(root.kind, logical) || !relationName(peer.kind, peerLogical)
        || relationName(root.kind, logical)!.includes('.') && relationName(peer.kind, peerLogical)!.includes('.'))) continue;
      if (!qualificationGap && root.authority && peer.authority) continue;
      const participants = new Map<string, StateIdentityCandidate["participants"][number]>();
      for (const edge of adjacent.get(peer.id) ?? []) {
        const producer = edge.to === peer.id, participant = nodes.get(producer ? edge.from : edge.to);
        if (!participant || !["symbol", "file"].includes(participant.kind)) continue;
        const path = participant.location?.path ?? participant.name, sha256 = hashes.get(path);
        if (!sha256 || edge.evidencePath !== path) continue;
        const resourceAccesses=(edge.resourceAccesses??[]).filter(access=>access.sourcePath===path&&access.sourceSha256===sha256);
        const value = { path, symbol: participant.location?.symbol ?? null, relation: edge.kind, direction: producer ? "into-state" as const : "from-state" as const, sha256,
          ...(resourceAccesses.length?{resourceAccesses}:{}) };
        participants.set(JSON.stringify(value), value);
      }
      if (participants.size) candidates.push({ rootResourceId: root.id, peerResourceId: peer.id, kind: root.kind, logicalName: logical,
        ...(qualificationGap ? {peerLogicalName:peerLogical, matchBasis:"unresolved-qualification" as const} : {}),
        status: "identity-unresolved", participants: [...participants.values()].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))) });
    }
  }
  return candidates.sort((a, b) => `${a.rootResourceId}\0${a.peerResourceId}`.localeCompare(`${b.rootResourceId}\0${b.peerResourceId}`));
}

function relationName(kind:NerveNode["kind"], logical:string):string|null {
  const prefix=kind==='database'?'row:':kind==='schema'?'relation:':null;
  return prefix&&logical.startsWith(prefix)?logical.slice(prefix.length):null;
}

function candidateGroup(kind:NerveNode["kind"], logical:string):string {
  const relation=relationName(kind,logical);
  return `${kind}\0${relation===null?logical:relation.split('.').at(-1)}`;
}

export function logicalName(node: NerveNode): string | null {
  if (!stateKinds.has(node.kind)) return null;
  if (node.authority) return node.name.startsWith(`${node.authority}|`) ? node.name.slice(node.authority.length + 1) : null;
  if (!node.name.startsWith("unknown:")) return null;
  for (const path of node.evidencePaths) if (node.name.endsWith(`@${path}`)) return node.name.slice(8, -(path.length + 1));
  return null;
}
