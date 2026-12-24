import { temporalControlDigest } from "@thewrkr/worlds/temporal-control";
import { WorldsDaemonExecutionPort } from "./resolve-worlds-executor.js";
import type { AssuranceProofJobRequest } from "./assurance-spine-jobs.js";
import { verifyCommandTemporalObservation, type VerifiedTemporalControlObservation, type VerifyCommandTemporalControl } from "../simulation/temporal-control-observation.js";
import { validateOwnedNodeBoundaryReceipt } from "../evidence/boundary.js";

export interface RetainedTemporalCommandBinding {
  commandId:string;
  nodeId:string;
  request:AssuranceProofJobRequest;
  /** Original daemon response or locally retained result. It is re-admitted
   * through verifyResult; its public temporal summary is never an input. */
  result:unknown;
}
export interface RetainedTemporalVerificationBinding {
  commandId:string; nodeId:string; repositoryId:string; revision:string;
  jobReceiptDigest:string; nodeReceiptDigest:string; adapterEvidenceDigest:string; outputDigest:string;
}

/** Preload one bounded set through the existing retained job->node->adapter->output
 * verifier. The synchronous callback is suitable for world certification only
 * inside this trusted host composition; no caller-provided summary is accepted. */
export async function createRetainedTemporalControlVerifier(input:{
  port:WorldsDaemonExecutionPort;
  bindings:readonly RetainedTemporalCommandBinding[];
  signal:AbortSignal;
}):Promise<{verifyTemporalControl:VerifyCommandTemporalControl; bindings:readonly RetainedTemporalVerificationBinding[]}> {
  if(!(input.port instanceof WorldsDaemonExecutionPort)||!Array.isArray(input.bindings)||input.bindings.length<1||input.bindings.length>128)throw Error("Retained temporal verification requires the production port and1..128 exact command bindings.");
  const summaries=new Map<string,{summary:VerifiedTemporalControlObservation;revision:string;path:string}>(),receipts:RetainedTemporalVerificationBinding[]=[];
  const usedNodes=new Set<string>();
  const verifiedJobs=new Map<string,{evidenceDigest:string;nodes:Array<{nodeId:string;status:string;evidenceDigest:string;adapterEvidenceDigest?:string;outputDigest?:string;temporalObservation?:import("./assurance-spine-jobs.js").AssuranceProofNodeResult["temporalObservation"]}>}>();
  for(const submitted of input.bindings){
    const binding=structuredClone(submitted);
    input.signal.throwIfAborted();
    if(typeof binding.commandId!=="string"||!binding.commandId||binding.commandId.length>256||summaries.has(binding.commandId))throw Error("Retained temporal command identity is invalid or duplicated.");
    // A references-v1 result includes enriched public nodes. Reconstruct only the
    // original transport comparison from its retained receipt; verifyResult then
    // independently reads and hashes that receipt before accepting these fields.
    let raw=binding.result;
    if(raw&&typeof raw==="object"&&!Array.isArray(raw)){
      const candidate=raw as {receipt?:{nodes?:unknown};nodes?:unknown};
      if(candidate.receipt?.nodes!==undefined)raw={...candidate,nodes:candidate.receipt.nodes};
    }
    const key=temporalControlDigest({request:binding.request,result:raw});
    let admitted=verifiedJobs.get(key);
    if(!admitted){
      const result=await input.port.verifyResult(raw,binding.request,input.signal);
      admitted={evidenceDigest:result.evidenceDigest,nodes:(result.nodes??[]).map(n=>({nodeId:n.nodeId,status:n.status,evidenceDigest:n.evidenceDigest,...(n.adapterEvidenceDigest?{adapterEvidenceDigest:n.adapterEvidenceDigest}:{}),...(n.outputDigest?{outputDigest:n.outputDigest}:{}),...(n.temporalObservation?{temporalObservation:n.temporalObservation}:{})}))};
      verifiedJobs.set(key,admitted);
    }
    input.signal.throwIfAborted();
    const nodes=(admitted.nodes??[]).filter(n=>n.nodeId===binding.nodeId);
    if(nodes.length!==1||nodes[0]!.status!=="passed")throw Error("Retained temporal command lacks an exact passed node.");
    const node=nodes[0]!,temporal=node.temporalObservation;
    if(!temporal||temporal.status!=="verified")throw Error("Retained temporal command has no verified finite observation.");
    if(temporal.nodeReceiptDigest!==node.evidenceDigest||temporal.adapterEvidenceDigest!==node.adapterEvidenceDigest||temporal.outputDigest!==node.outputDigest)throw Error("Retained temporal summary membership differs from admitted node.");
    const unique=`${admitted.evidenceDigest}:${binding.nodeId}`;
    if(usedNodes.has(unique))throw Error("One execution node cannot stand for several temporal command attempts.");usedNodes.add(unique);
    const intent=binding.request.proofIntent as {nodes?:Array<{id?:string;input?:{path?:unknown}}>};
    const selected=intent.nodes?.filter(n=>n.id===binding.nodeId);
    if(selected?.length!==1||typeof selected[0]!.input?.path!=="string")throw Error("Retained temporal source path is unavailable.");
    summaries.set(binding.commandId,{summary:structuredClone(temporal.observation),revision:binding.request.revision,path:selected[0]!.input!.path as string});
    receipts.push({commandId:binding.commandId,nodeId:binding.nodeId,repositoryId:binding.request.repositoryId,revision:binding.request.revision,jobReceiptDigest:admitted.evidenceDigest,nodeReceiptDigest:node.evidenceDigest,adapterEvidenceDigest:temporal.adapterEvidenceDigest,outputDigest:temporal.outputDigest});
  }
  return {bindings:Object.freeze(receipts.map(r=>Object.freeze(r))),verifyTemporalControl:command=>{
    const bound=summaries.get(command.id);if(!bound)throw Error("Command has no authenticated retained temporal node binding.");
    const provenance=validateOwnedNodeBoundaryReceipt(command);
    if(command.treeBefore!==bound.revision||command.treeAfter!==bound.revision||provenance.boundaryPath!==bound.path)throw Error("Command source differs from its retained temporal execution.");
    // Recheck the exact command every time; callers cannot mutate its stdout,
    // plan, process identity or source after preload and reuse the callback.
    return verifyCommandTemporalObservation(command,()=>structuredClone(bound.summary));
  }};
}
