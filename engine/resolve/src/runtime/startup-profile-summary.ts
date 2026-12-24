import { createHash } from "node:crypto";

/** Bounded self-sample summary, not wall-time attribution or a call graph.
 * URL/name digests identify truncated labels without retaining huge data URLs. */
export function summarizeStartupProfile(profile: Record<string, unknown>) {
  const nodes = profile.nodes as Array<{ id: number; callFrame: { functionName: string; url: string; lineNumber: number; columnNumber: number } }>;
  const samples = profile.samples as number[], deltas = profile.timeDeltas as number[];
  if (!Array.isArray(nodes) || !Array.isArray(samples) || !Array.isArray(deltas) || samples.length !== deltas.length
    || samples.some(id => !Number.isSafeInteger(id)) || deltas.some(value => !Number.isFinite(value) || value < 0)) return undefined;
  const byId = new Map(nodes.map(node => [node.id, node]));
  if (byId.size !== nodes.length || nodes.some(node => !Number.isSafeInteger(node.id) || !node.callFrame
    || typeof node.callFrame.functionName !== "string" || typeof node.callFrame.url !== "string"
    || !Number.isSafeInteger(node.callFrame.lineNumber) || !Number.isSafeInteger(node.callFrame.columnNumber))) return undefined;
  const totals = new Map<number, { samples: number; microseconds: number }>();
  let unknownSamples = 0, unknownMicroseconds = 0, totalMicroseconds = 0;
  for (let i = 0; i < samples.length; i++) {
    const id = samples[i]!, delta = deltas[i]!;
    totalMicroseconds += delta;
    if (!byId.has(id)) { unknownSamples++; unknownMicroseconds += delta; continue; }
    const total = totals.get(id) ?? { samples: 0, microseconds: 0 };
    total.samples++; total.microseconds += delta; totals.set(id, total);
  }
  const label = (value: string) => ({ text: value.startsWith("data:") ? "[data URL omitted]" : value.slice(0, 400),
    sha256: createHash("sha256").update(value).digest("hex"), truncated: value.startsWith("data:") || value.length > 400 });
  const topFrames = [...totals].sort((a,b) => b[1].microseconds-a[1].microseconds || a[0]-b[0]).slice(0,50).map(([id,total]) => {
    const frame = byId.get(id)!.callFrame;
    return { id, ...total, functionName: label(frame.functionName), url: label(frame.url), lineNumber: frame.lineNumber, columnNumber: frame.columnNumber };
  });
  // CPU-profile node IDs are call-tree occurrences, not unique functions.
  // Ranking occurrences alone can hide a loader routine spread across thousands
  // of import paths. Aggregate exact locations before truncating the profile.
  const locations=new Map<string,{frame:typeof nodes[number]["callFrame"];samples:number;microseconds:number;occurrences:number}>();
  for(const [id,total] of totals){
    const frame=byId.get(id)!.callFrame;
    const key=JSON.stringify([frame.functionName,frame.url,frame.lineNumber,frame.columnNumber]);
    const grouped=locations.get(key)??{frame,samples:0,microseconds:0,occurrences:0};
    grouped.samples+=total.samples;grouped.microseconds+=total.microseconds;grouped.occurrences++;
    locations.set(key,grouped);
  }
  const topLocations=[...locations].sort((a,b)=>b[1].microseconds-a[1].microseconds||a[0].localeCompare(b[0])).slice(0,50)
    .map(([,group])=>({samples:group.samples,microseconds:group.microseconds,occurrences:group.occurrences,
      functionName:label(group.frame.functionName),url:label(group.frame.url),lineNumber:group.frame.lineNumber,columnNumber:group.frame.columnNumber}));
  return { claim: "startup-self-sample-summary" as const, certifies: false as const,
    note: "Sample deltas attributed to sampled leaf frames, including idle/GC frames; not CPU utilization, causal wait attribution, or an uninstrumented benchmark.",
    nodeCount: nodes.length, sampleCount: samples.length, totalMicroseconds, unknownSamples, unknownMicroseconds,
    otherMicroseconds: totalMicroseconds-unknownMicroseconds-topFrames.reduce((sum,frame)=>sum+frame.microseconds,0), topFrames,
    locationGrouping:"exact-name-url-line-column-not-causal-attribution" as const,topLocations,
    otherLocationMicroseconds:totalMicroseconds-unknownMicroseconds-topLocations.reduce((sum,frame)=>sum+frame.microseconds,0) };
}
