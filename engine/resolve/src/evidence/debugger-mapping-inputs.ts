import {createHash} from "node:crypto";
import {readFile,writeFile,lstat} from "node:fs/promises";
import {join} from "node:path";
import {isDeepStrictEqual} from "node:util";
import {z} from "zod";
import type {NodeDebuggerObservation} from "../runtime/node-debugger-observer.js";
import {mapDebuggerCallables,mapDebuggerReturns,uniqueSourceReturnTargets,type DebuggerSourceInput} from "./debugger-source-mapping.js";

const limit=8_000_000;
const hash=(value:string|Buffer)=>createHash("sha256").update(value).digest("hex");
const reference=z.object({artifact:z.string().regex(/^debugger-inputs-[a-f0-9]{64}\.json$/u),sha256:z.string().regex(/^[a-f0-9]{64}$/u),bytes:z.number().int().min(1).max(limit)}).strict();
const bundle=z.object({schemaVersion:z.literal(1),inputs:z.array(z.object({path:z.string(),source:z.string(),emitted:z.string(),sourceMap:z.record(z.string(),z.unknown()).optional()}).strict()).max(16)}).strict();
export type DebuggerMappingInputReference=z.infer<typeof reference>;

export async function retainDebuggerMappingInputs(directory:string,inputs:readonly DebuggerSourceInput[]):Promise<DebuggerMappingInputReference>{
  const bytes=Buffer.from(JSON.stringify({schemaVersion:1,inputs}));
  if(bytes.length>limit)throw new Error("Debugger mapping input bundle exceeds its retained evidence bound.");
  const sha256=hash(bytes),ref={artifact:`debugger-inputs-${sha256}.json`,sha256,bytes:bytes.length};
  try{await writeFile(join(directory,ref.artifact),bytes,{mode:0o600,flag:"wx"});}
  catch(error){if((error as NodeJS.ErrnoException).code!=="EEXIST")throw error;}
  await loadInputs(directory,ref);
  return ref;
}

export async function loadInputs(directory:string,raw:unknown):Promise<DebuggerSourceInput[]>{
  const ref=reference.parse(raw);
  if(ref.artifact!==`debugger-inputs-${ref.sha256}.json`)throw new Error("Debugger input reference identity mismatch.");
  const path=join(directory,ref.artifact),stat=await lstat(path);
  if(!stat.isFile() || stat.isSymbolicLink() || stat.size!==ref.bytes)throw new Error("Debugger input artifact is not the declared file.");
  const bytes=await readFile(path);
  if(bytes.length!==ref.bytes || hash(bytes)!==ref.sha256)throw new Error("Debugger mapping input bytes changed.");
  // SourceMap validates the payload when translating; its exact bytes are also
  // checked against the protected loader observation before any mapping is used.
  return bundle.parse(JSON.parse(bytes.toString("utf8"))).inputs as unknown as DebuggerSourceInput[];
}

/** Recompute attribution from committed source and protected VM/loader bytes.
 * Signing a derived mapping alone cannot detect a producer's mapping mistake. */
export async function verifyDebuggerMappingInputs(directory:string,raw:unknown,observation:Record<string,unknown>):Promise<void>{
  const inputs=await loadInputs(directory,raw),debug=observation.sourceObservation as NodeDebuggerObservation;
  const sources=observation.sources as Array<{path:string;sha256:string}>;
  if(!debug || !Array.isArray(sources) || new Set(inputs.map(x=>x.path)).size!==inputs.length || inputs.length!==debug.scripts.length)throw new Error("Debugger mapping inputs do not cover the observed scripts.");
  for(const input of inputs){
    if(input.path.startsWith("/") || input.path.includes("\\") || input.path.split("/").some(part=>!part||part==="."||part===".."))throw new Error("Invalid debugger input source path.");
    const script=debug.scripts.find(x=>x.path===input.path),source=sources.find(x=>x.path===input.path);
    if(!script || !source || hash(input.source)!==source.sha256 || hash(input.emitted)!==script.sha256)throw new Error("Debugger mapping inputs differ from frozen source or executed bytes.");
    const emissions=debug.loaderEmissions?.filter(x=>x.path===input.path)??[];
    if(emissions.length>1 || emissions.length===1 && (emissions[0]!.emitted!==input.emitted || !isDeepStrictEqual(emissions[0]!.sourceMap,input.sourceMap))
      || !emissions.length && (input.source!==input.emitted || input.sourceMap!==undefined))throw new Error("Debugger mapping inputs differ from protected loader correspondence.");
  }
  const mapping={claim:"source-coordinate-translation-only",...mapDebuggerCallables(debug,inputs)};
  if(!isDeepStrictEqual(mapping,observation.sourceMapping))throw new Error("Source callable mapping does not reconstruct from exact inputs.");
  if(observation.sourceReturns!==undefined && !isDeepStrictEqual(mapDebuggerReturns(debug,inputs),observation.sourceReturns))throw new Error("Source return mapping does not reconstruct from exact inputs.");
  if(observation.sourceReturnTargets!==undefined && !isDeepStrictEqual(uniqueSourceReturnTargets(mapDebuggerReturns(debug,inputs)),observation.sourceReturnTargets))throw new Error("Source return selectors do not reconstruct from exact inputs.");
  if(observation.sourceCallableReturnTargets!==undefined && !isDeepStrictEqual(uniqueSourceReturnTargets(mapDebuggerReturns(debug,inputs),true),observation.sourceCallableReturnTargets))throw new Error("Source callable return selectors do not reconstruct from exact inputs.");
}
