import type { NerveEdge } from "./nerve-graph.js";

export interface NerveWalkStep {
  nodeId: string;
  depth: number;
  previous: NerveWalkStep | null;
  edge: NerveEdge | null;
}

/** Domain overlap is not equivalence: A intersects M and M intersects B does
 * not imply A intersects B. Adapters enumerate direct intersections. Do not
 * compose consecutive overlap edges, but do continue through an actual
 * producer/consumer operation. Keep both arrival states so an earlier overlap
 * arrival cannot hide a later operational path through the same node. */
export function walkNerveGraph(roots: readonly string[], edges: Iterable<NerveEdge>, options: {
  reverse?: boolean;
  maxDepth?: number;
  expand?: (edge: NerveEdge, from: string, to: string) => boolean;
} = {}): Map<string, NerveWalkStep> {
  const adjacency = new Map<string, Array<{ next: string; edge: NerveEdge }>>();
  for (const edge of edges) {
    const from = options.reverse ? edge.to : edge.from, next = options.reverse ? edge.from : edge.to;
    const items = adjacency.get(from) ?? [];
    items.push({ next, edge }); adjacency.set(from, items);
  }
  const rootSet = new Set(roots), witnesses = new Map<string, NerveWalkStep>();
  const stateKey = (id: string, overlap: boolean): string => `${overlap ? "1" : "0"}:${id}`;
  const queued = new Set([...rootSet].map(id => stateKey(id, false)));
  const queue: NerveWalkStep[] = [...rootSet].map(nodeId => ({ nodeId, depth: 0, previous: null, edge: null }));
  for (let cursor = 0; cursor < queue.length; cursor++) {
    const current = queue[cursor]!;
    if (current.depth >= (options.maxDepth ?? Infinity)) continue;
    for (const { next, edge } of adjacency.get(current.nodeId) ?? []) {
      if (current.edge?.kind === "overlaps" && edge.kind === "overlaps") continue;
      const step: NerveWalkStep = { nodeId: next, depth: current.depth + 1, previous: current, edge };
      if (!rootSet.has(next) && !witnesses.has(next)) witnesses.set(next, step);
      // A terminal source-envelope cut is evidence of reachability, not an
      // expanded state. Another grounded arrival may still expand this node.
      if (options.expand && !options.expand(edge, current.nodeId, next)) continue;
      const key = stateKey(next, edge.kind === "overlaps");
      if (!queued.has(key)) { queued.add(key); queue.push(step); }
    }
  }
  return witnesses;
}

export function reconstructNervePath(step: NerveWalkStep | undefined): { nodeIds: string[]; edges: NerveEdge[] } | null {
  if (!step?.previous) return null;
  const nodeIds: string[] = [], edges: NerveEdge[] = [];
  for (let current: NerveWalkStep | null = step; current; current = current.previous) {
    nodeIds.push(current.nodeId);
    if (current.edge) edges.push(current.edge);
  }
  return { nodeIds: nodeIds.reverse(), edges: edges.reverse() };
}
