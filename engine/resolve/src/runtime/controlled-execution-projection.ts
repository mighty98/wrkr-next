import {createHash} from "node:crypto";
import {readFile, realpath} from "node:fs/promises";
import {join, sep} from "node:path";
import {assertControlledImportEdges} from "@thewrkr/worlds/controlled-imports";
import {extractEcmaSymbolFacts} from "./topology-packs.js";
import {deriveNerveGraphId, nerveGraphDigest, type NerveGraph, type NerveEdge} from "./nerve-graph.js";

export interface ControlledImportBinding {
  nodeId: string; importerPath: string; moduleSpecifier: string; exportName: string; controlId: string; sourceDigest: string;
}

/** Project one invoked world, never the ordinary code-change impact graph.
 * Worlds validates the identical import replacement; the execution gate
 * separately checks the retained bindings against the submitted proof intent. */
export async function projectControlledExecution(root:string, graph:NerveGraph, bindings:readonly ControlledImportBinding[]):Promise<void> {
  if(!bindings.length || new Set(bindings.map(b=>b.nodeId)).size!==1 || graph.priorityRootNodeIds.length!==1) return;
  const nodes=new Map(graph.nodes.map(n=>[n.id,n]));
  const rootNode=nodes.get(graph.priorityRootNodeIds[0]!);
  if(!rootNode?.location || bindings.some(b=>b.importerPath!==rootNode.location!.path))return;
  const sourceGraphDigest=nerveGraphDigest(graph);
  const directory=await realpath(root), sourceFile=await realpath(join(directory,rootNode.location.path));
  if(!sourceFile.startsWith(directory+sep))throw new Error("Controlled importer escapes the immutable source.");
  const source=await readFile(sourceFile,"utf8");
  const sourceDigest="sha256:"+createHash("sha256").update(source).digest("hex");
  if(bindings.some(b=>b.sourceDigest!==sourceDigest))throw new Error("Controlled importer digest differs from pinned source.");
  assertControlledImportEdges(source,rootNode.location.path,bindings);
  const facts=extractEcmaSymbolFacts(rootNode.location.path,source);
  if(facts.analysisGaps.length) return;
  const selected=new Set(bindings.map(b=>`${b.moduleSpecifier}\0${b.exportName}`));
  const sites=new Map<string,Set<string>>();
  const siteKey=(site:{line:number;column:number;use:string})=>`${site.line}:${site.column}:${site.use}`;
  for(const reference of facts.importedSymbolReferences){
    if(!selected.has(`${reference.specifier}\0${reference.imported}`))continue;
    const owner=graph.nodes.find(n=>n.location?.path===rootNode.location!.path && n.location.symbol===reference.from);
    if(!owner)continue;
    const entries=sites.get(owner.id)??new Set<string>();
    for(const site of reference.sites??[])entries.add(siteKey(site));
    sites.set(owner.id,entries);
  }
  const removedEdges:string[]=[],cutProducers:string[]=[];
  const edges:NerveEdge[]=[];
  for(const edge of graph.edges){
    if(edge.kind!=="references" || !edge.referenceSites?.length || !sites.has(edge.to)){edges.push(edge);continue;}
    const remaining=edge.referenceSites.filter(site=>!sites.get(edge.to)!.has(siteKey(site)));
    if(remaining.length===edge.referenceSites.length){edges.push(edge);continue;}
    if(remaining.length){edges.push({...edge,referenceSites:remaining});continue;}
    removedEdges.push(edge.id);cutProducers.push(edge.from);
  }
  if(!removedEdges.length)return;
  // Summaries cannot bypass an edge that the loader replaces. Keep a summary
  // when at least one of its alternative call sites remains unbound.
  const filtered=edges.filter(edge=>!edge.invocationEffect?.calls.some(call=>{
    const caller=graph.nodes.find(n=>n.location?.path===call.caller.path&&n.location.symbol===call.caller.symbol);
    return caller && call.sites.length>0 && call.sites.every(site=>sites.get(caller.id)?.has(siteKey(site)));
  }));
  const walk=(seeds:readonly string[], values:readonly NerveEdge[], reverse:boolean)=>{
    const adjacent=new Map<string,string[]>();for(const e of values){const from=reverse?e.to:e.from,to=reverse?e.from:e.to;const a=adjacent.get(from)??[];a.push(to);adjacent.set(from,a);}
    const seen=new Set(seeds),queue=[...seeds];for(let i=0;i<queue.length;i++)for(const next of adjacent.get(queue[i]!)??[])if(!seen.has(next)){seen.add(next);queue.push(next);}return seen;
  };
  const upstream=walk(graph.priorityRootNodeIds,filtered.filter(e=>e.kind==="references"),true);
  const effects=walk([...upstream],filtered.filter(e=>!["owns","depends-on","imports","declares","contained-by","references","returns","may-return","may-dispatch","overlaps"].includes(e.kind)),false);
  const replaced=walk(cutProducers,graph.edges.filter(e=>e.kind==="references"),true);
  const removed=new Set([...replaced].filter(id=>!upstream.has(id)&&!effects.has(id)&&!graph.rootNodeIds.includes(id)));
  graph.nodes=graph.nodes.filter(n=>!removed.has(n.id));
  graph.edges=filtered.filter(e=>!removed.has(e.from)&&!removed.has(e.to));
  graph.uncertainties=graph.uncertainties.filter(g=>!g.nodeId||!removed.has(g.nodeId));
  for(const field of ["upstreamNodeIds","downstreamNodeIds","impactedNodeIds"] as const)graph[field]=graph[field].filter(id=>!removed.has(id));
  const retainedEdges=new Set(graph.edges.map(e=>e.id));
  graph.cuts=graph.cuts.filter(c=>!removed.has(c.targetNodeId)).map(c=>({...c,nodeIds:c.nodeIds.filter(id=>!removed.has(id)),edgeIds:c.edgeIds.filter(id=>retainedEdges.has(id))}));
  graph.controlledExecution={kind:"reviewed-import-substitution",sourceGraphDigest,bindings:[...bindings],removedEdgeIds:removedEdges.sort()};
  graph.certifiable=!graph.uncertainties.some(g=>g.blocking);
  graph.graphId=deriveNerveGraphId(graph);
}
