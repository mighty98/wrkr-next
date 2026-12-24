import { assuranceDigest, canonicalAssuranceJson } from "@thewrkr/worlds";
import { validateBoundaryInventory, type BoundaryAdapterIdentityV1, type BoundaryCoordinateV1, type SourceAnchorV1 } from "@thewrkr/worlds/boundary-inventory";
import { admitOwnerTerminalPlan, admitProcessWorldPlan, processWorldPlanJsonSchema, validateProcessWorldEvidence } from "@thewrkr/worlds/process-world";
import { processWorldAdapter } from "@thewrkr/worlds/process-world-adapter";
import { cutFidelity, type CutFidelity } from "@thewrkr/worlds/world-fidelity";
import type { WorldExecutionReceiptV1 } from "@thewrkr/worlds/world-receipt";
import {admitOwnerContainerDelivery,ownerContainerInvocation,ownerDeliveryExpectedDigests,type OwnerContainerDelivery} from "@thewrkr/worlds/owner-container-delivery";
import { verifyNetworkWorldDiscovery } from "./network-world-admission.js";
import { verifyModuleTierDiscovery } from "./module-tier-verification.js";
import { verifyStorageWorldDiscovery } from "./storage-world-admission.js";

/**
 * Resolve's admission of a process world (plan rule 3). Worlds's evidence
 * is re-admitted from its parts, the adapter must be the one this Resolve
 * trusts by digest, every admitted cut must have been installed with no unused
 * or unexpected calls, and the observed output must be exactly the evidence's
 * observation. Escapes, open boundaries and inventory gaps become named gaps;
 * fidelity comes from each cut's receipt, never from the plan.
 */
export interface ProcessWorldGap { code: string; detail: string; coordinate: BoundaryCoordinateV1 | null; anchors: SourceAnchorV1[] }
export interface VerifiedProcessWorldCut { candidateId: string; coordinate: BoundaryCoordinateV1; anchors: SourceAnchorV1[]; mechanism: string; basis: string; calls: number; fidelity: CutFidelity }
export interface VerifiedProcessWorld {
  kind: "ResolveVerifiedProcessWorld"; version: 1;
  adapter: BoundaryAdapterIdentityV1; inventoryDigest: string; planDigest: string; receiptDigest: string; observationDigest: string;
  entryPath: string; determinismRuns: number; cuts: VerifiedProcessWorldCut[]; gaps: ProcessWorldGap[];
  ownerEntryDigest?:string;
  terminal?: {kind:"ResolveVerifiedTerminalObservation";version:1;planDigest:string;outputDigest:string;columns:number;rows:number;steps:ReadonlyArray<{matchedStart:number;matchedEnd:number;outputAtSend:number;sendDigest:string}>};
}

/** The identity this Resolve release trusts: the process-world adapter of the Worlds it was built with. */
export function trustedProcessWorldAdapter(): BoundaryAdapterIdentityV1 { return processWorldAdapter(); }

/** Checks a /boundaries/discover answer, rebuilds its world-author schema from the inventory and checks its network, storage and module tier parts. */
export function verifyProcessWorldDiscovery(value: unknown, request: { revision: string; entryPath: string }, trusted: BoundaryAdapterIdentityV1 = trustedProcessWorldAdapter()) {
  const answer = value as { kind?: unknown; version?: unknown; language?: unknown; inventory?: unknown; mechanisms?: unknown; planSchema?: unknown; network?: unknown; storage?: unknown; moduleTier?: unknown } | null;
  if (!answer || answer.kind !== "WorldsProcessWorldDiscovery" || answer.version !== 1 || typeof answer.language !== "string" || !answer.mechanisms || typeof answer.mechanisms !== "object" || Array.isArray(answer.mechanisms))
    throw new Error("Worlds returned an invalid process boundary discovery.");
  const inventory = validateBoundaryInventory(answer.inventory);
  if (inventory.source.revision !== request.revision || inventory.entry.path !== request.entryPath || inventory.entry.symbol !== null) throw new Error("Process boundary discovery describes a different entry or revision.");
  if (canonicalAssuranceJson(inventory.adapter) !== canonicalAssuranceJson(trusted)) throw new Error("Process boundary discovery came from an untrusted process-world adapter.");
  const mechanisms = answer.mechanisms as Record<string, string>;
  // The schema is rebuilt here; a model never sees a schema Worlds merely asserted.
  const planSchema = processWorldPlanJsonSchema(inventory, mechanisms as never);
  if (canonicalAssuranceJson(planSchema) !== canonicalAssuranceJson(answer.planSchema)) throw new Error("Process boundary discovery schema differs from its inventory.");
  return { kind: "WorldsProcessWorldDiscovery" as const, version: 1 as const, language: answer.language, inventory, mechanisms, planSchema, ...(answer.network !== undefined ? { network: verifyNetworkWorldDiscovery(answer.network, request) } : {}), ...(answer.storage !== undefined ? { storage: verifyStorageWorldDiscovery(answer.storage, request) } : {}), ...(answer.moduleTier !== undefined ? { moduleTier: verifyModuleTierDiscovery(answer.moduleTier, request) } : {}) };
}

/** Admits one executed process world and returns its verified cuts and gaps. `entryPath` is the script or command entry the proof named. */
export function verifyProcessWorldExecution(input: { evidence: unknown; output: unknown; revision: string; entryPath: string; plan: unknown; terminal?:unknown; ownerDelivery?:unknown; now: number; trusted?: BoundaryAdapterIdentityV1 }): VerifiedProcessWorld {
  const execution = input.evidence as { kind?: unknown; processWorld?: unknown; outputDigest?: unknown; determinismRuns?: unknown; source?: { revision?: unknown } } | null;
  if (!execution || execution.kind !== "WorldsRepositoryExecutionEvidence" || execution.processWorld === undefined) throw new Error("Repository execution evidence lacks its process world receipt.");
  if (execution.source?.revision !== input.revision) throw new Error("Process world evidence is for another revision.");
  const requestedOwner=input.ownerDelivery===undefined?undefined:admitOwnerContainerDelivery(input.ownerDelivery);
  const world = validateProcessWorldEvidence(execution.processWorld,requestedOwner?{ownerDelivery:requestedOwner}:{});
  if (input.terminal === undefined ? world.terminalPlan !== undefined : canonicalAssuranceJson(input.terminal) !== canonicalAssuranceJson(world.terminalPlan))
    throw new Error('Executed terminal plan differs from the reviewed interaction.');
  const evidence = execution.processWorld as { inventory: unknown; mechanisms: Record<string, string> };
  const inventory = verifiedProcessInventory(evidence.inventory, input);
  verifyTrustedAdapter(world.receipt.adapter, input.trusted);
  // The world that ran must be the world the proof asked for.
  if (admitProcessWorldPlan(input.plan, inventory, evidence.mechanisms as never).planDigest !== world.admission.planDigest) throw new Error("Process world ran a different world than the proof asked for.");
  if (!Number.isSafeInteger(execution.determinismRuns) || (execution.determinismRuns as number) < 2) throw new Error("Process world was not replayed to show that its admitted cuts determine the result.");
  const cuts = verifiedProcessCuts(world.receipt, inventory, input.now);
  // The output the oracle compares must be exactly what the world observed.
  const observation = world.observation;
  const output = input.output as { exitCode?: unknown; stdout?: unknown; stderr?: unknown; writes?: Array<{ path?: unknown; change?: unknown; content?: unknown }> } | null;
  if (!output || output.exitCode !== observation.exitCode || output.stdout !== observation.stdout || output.stderr !== observation.stderr || !Array.isArray(output.writes) || output.writes.length !== observation.writes.length
    || output.writes.some((write, index) => write.change !== observation.writes[index]!.change || write.content !== observation.writes[index]!.content || typeof write.path !== "string" || !observation.writes[index]!.path.endsWith(write.path.startsWith("/") ? write.path : `/${write.path}`))
    || execution.outputDigest !== assuranceDigest(output)) throw new Error("Process world output differs from its sealed observation.");
  const gaps: ProcessWorldGap[] = [...world.receipt.escapes.map(escape => escapeGap(escape.coordinate, escape.attempts)), ...processInventoryGaps(inventory)];
  // Worlds's validator binds each literal prompt and sent byte sequence to
  // the admitted stdin cut and the sealed PTY output. Carry only that verified
  // transcript metadata; it grants no additional source-causal closure.
  const terminal=world.terminalPlan&&observation.terminal?{
    kind:"ResolveVerifiedTerminalObservation" as const,version:1 as const,
    planDigest:observation.terminal.planDigest,outputDigest:observation.terminal.outputDigest,
    columns:world.terminalPlan.columns,rows:world.terminalPlan.rows,
    steps:observation.terminal.steps.map(step=>({...step})),
  }:undefined;
  if(terminal)gaps.push({
    code:"terminal-source-causality-unproven",
    detail:"The ordered terminal transcript proves the prompts, sent bytes and output, but does not identify the source paths responsible for that interaction.",
    coordinate:null,anchors:[],
  });
  return {
    kind: "ResolveVerifiedProcessWorld", version: 1, adapter: world.receipt.adapter, inventoryDigest: inventory.digest, planDigest: world.admission.planDigest,
    receiptDigest: world.receipt.digest, observationDigest: world.observationDigest, entryPath: input.entryPath, determinismRuns: execution.determinismRuns as number, cuts, gaps,
    ...(terminal?{terminal}:{}),
  };
}

/** Verify delivered owner inputs separately from source-read cuts. A delivery
 * receipt never supplies causal read credit, even when the behavior passes. */
export function verifyOwnerContainerDeliveryExecution(input:{requested:unknown;terminal?:unknown;evidence:unknown;revision:string;entryPath:string}):ProcessWorldGap[]{
  const delivery=admitOwnerContainerDelivery(input.requested) as OwnerContainerDelivery;
  const terminal=input.terminal===undefined?undefined:admitOwnerTerminalPlan(input.terminal,delivery);
  if(!/(?:^|\/)Dockerfile(?:\.[A-Za-z0-9_.-]+)?$/u.test(input.entryPath))throw new Error('Owner delivery requires a committed Dockerfile entry.');
  const execution=input.evidence as {source?:{revision?:unknown};runtimeId?:unknown;image?:unknown;invocationDigest?:unknown;entrypointDigest?:unknown;determinismRuns?:unknown;processWorld?:{observationDigest?:unknown;terminalPlan?:unknown};ownerDelivery?:unknown}|null;
  const owner=execution?.ownerDelivery as {kind?:unknown;version?:unknown;caseDigest?:unknown;imageConfig?:unknown;receipts?:unknown}|undefined;
  if(execution?.source?.revision!==input.revision||execution.runtimeId!==`container:${input.entryPath}`||typeof execution.image!=='string'||!/^sha256:[a-f0-9]{64}$/u.test(execution.image)
    ||typeof execution.entrypointDigest!=='string'||!/^sha256:[a-f0-9]{64}$/u.test(execution.entrypointDigest)
    ||execution.determinismRuns!==2||typeof execution.processWorld?.observationDigest!=='string'
    ||owner?.kind!=='WorldsOwnerContainerDeliveryEvidence'||owner.version!==1||!Array.isArray(owner.receipts)||owner.receipts.length!==2)
    throw new Error('Owner delivery lacks its exact source, image, entry, and two fresh receipts.');
  if(canonicalAssuranceJson(terminal??null)!==canonicalAssuranceJson(execution.processWorld?.terminalPlan??null))
    throw new Error('Owner terminal execution differs from the reviewed interaction.');
  const argv=ownerContainerInvocation(delivery,owner.imageConfig as {Entrypoint?:string[]|null;Cmd?:string[]|null});
  const expected=ownerDeliveryExpectedDigests(delivery,argv);
  if(owner.caseDigest!==expected.caseDigest||execution.invocationDigest!==expected.invocationDigest)throw new Error('Owner delivery differs from the reviewed case or effective invocation.');
  const ids=new Set<string>();
  for(const raw of owner.receipts){
    const receipt=raw as {kind?:unknown;version?:unknown;caseDigest?:unknown;image?:unknown;containerId?:unknown;invocationDigest?:unknown;observationDigest?:unknown;environment?:unknown;files?:unknown;stdinDigest?:unknown;delivered?:{entry?:unknown;environment?:unknown;files?:unknown;stdin?:unknown};observedRead?:unknown;terminalSize?:unknown};
    if(receipt?.kind!=='OwnerContainerDeliveryReceipt'||receipt.version!==1||receipt.caseDigest!==expected.caseDigest||receipt.image!==execution.image
      ||typeof receipt.containerId!=='string'||!/^[a-f0-9]{64}$/u.test(receipt.containerId)||ids.has(receipt.containerId)
      ||receipt.invocationDigest!==expected.invocationDigest||receipt.observationDigest!==execution.processWorld.observationDigest
      ||canonicalAssuranceJson(receipt.environment)!==canonicalAssuranceJson(expected.environment)
      ||canonicalAssuranceJson(receipt.files)!==canonicalAssuranceJson(expected.files)||receipt.stdinDigest!==expected.stdinDigest
      ||receipt.delivered?.entry!==true||receipt.delivered.environment!==true||receipt.delivered.files!==true
      ||receipt.delivered.stdin!==(delivery.stdin===null?'absent':delivery.stdin===''?'zero-byte-stream':'host-write-complete')||receipt.observedRead!=='unknown'
      ||(terminal===undefined?receipt.terminalSize!==undefined:canonicalAssuranceJson(receipt.terminalSize)!==canonicalAssuranceJson({rows:terminal.rows,columns:terminal.columns,source:'engine-create'})))
      throw new Error('Owner delivery was not host-verified in two distinct fresh containers.');
    ids.add(receipt.containerId);
  }
  return [
    {code:'source-attribution-unproven',detail:'The Dockerfile image ran and produced the compared output, but no trusted observer identified the source paths responsible.',coordinate:null,anchors:[]},
    ...(delivery.argv.length||Object.keys(delivery.environment).length||delivery.stdin!==null||delivery.files.length?
      [{code:'input-delivered-read-unwitnessed',detail:'Approved inputs reached the container boundary; whether product code read each value was not witnessed.',coordinate:null,anchors:[]}]:[]),
  ];
}

type ProcessInventory = ReturnType<typeof validateBoundaryInventory>;

/** The process inventory of a world, which must describe exactly the requested entry at the requested revision. */
export function verifiedProcessInventory(value: unknown, request: { revision: string; entryPath: string }): ProcessInventory {
  const inventory = validateBoundaryInventory(value);
  if (inventory.source.revision !== request.revision || inventory.entry.path !== request.entryPath || inventory.entry.symbol !== null) throw new Error("Process world inventory describes a different entry or revision.");
  return inventory;
}

/** A process world counts only when the adapter that executed it is the one this Resolve trusts by digest. */
export function verifyTrustedAdapter(adapter: BoundaryAdapterIdentityV1, trusted: BoundaryAdapterIdentityV1 = trustedProcessWorldAdapter()): void {
  if (canonicalAssuranceJson(adapter) !== canonicalAssuranceJson(trusted)) throw new Error("Process world was executed by an untrusted process-world adapter.");
}

/** Every admitted cut was installed with no unused or unexpected calls; its fidelity comes from its receipt. */
export function verifiedProcessCuts(receipt: Pick<WorldExecutionReceiptV1, "cuts">, inventory: ProcessInventory, now: number): VerifiedProcessWorldCut[] {
  const candidates = new Map(inventory.candidates.map(candidate => [candidate.id, candidate]));
  return receipt.cuts.map(cut => {
    const candidate = candidates.get(cut.candidateId)!;
    if (!cut.installed) throw new Error(`Process world cut on ${canonicalAssuranceJson(candidate.coordinate)} was not installed.`);
    if (cut.unused.length || cut.unexpected.length) throw new Error(`Process world cut on ${canonicalAssuranceJson(candidate.coordinate)} reports unused or unexpected calls.`);
    return { candidateId: cut.candidateId, coordinate: candidate.coordinate, anchors: candidate.anchors, mechanism: cut.mechanism, basis: cut.basis, calls: cut.calls, fidelity: cutFidelity(cut, now) };
  });
}

/** An access the world observed that no admitted cut controlled. */
export function escapeGap(coordinate: BoundaryCoordinateV1, attempts: number): ProcessWorldGap {
  const kind = coordinate.kind;
  return { code: `uncontrolled-${kind}`, detail: `The world observed ${attempts} ${kind} access${attempts === 1 ? "" : "es"} that no admitted cut controlled.`, coordinate, anchors: [] };
}

/** Open boundaries and inventory gaps: what discovery could not close. */
export function processInventoryGaps(inventory: ProcessInventory): ProcessWorldGap[] {
  return [
    ...inventory.candidates.filter(candidate => candidate.completeness === "open").flatMap(candidate => candidate.openFindings.map(finding => ({ code: finding.code, detail: finding.detail, coordinate: candidate.coordinate, anchors: candidate.anchors }))),
    ...inventory.gaps.map(gap => ({ code: gap.code, detail: gap.detail, coordinate: null, anchors: gap.anchors })),
  ];
}

/**
 * Cut anchors against the source Resolve analysed: an anchor in an analysed
 * file with other bytes refutes the world (throws); an anchor in a file the
 * analysis never read is returned as a gap.
 */
export function anchorGaps(cuts: readonly VerifiedProcessWorldCut[], analysedFiles: ReadonlyMap<string, string | null>): ProcessWorldGap[] {
  const gaps: ProcessWorldGap[] = [];
  for (const cut of cuts) for (const anchor of cut.anchors) {
    const sha256 = analysedFiles.get(anchor.path);
    if (sha256 === undefined || sha256 === null) { gaps.push({ code: "cut-outside-analysis", detail: `A cut is anchored in ${anchor.path}, which the analysis did not read.`, coordinate: cut.coordinate, anchors: [anchor] }); continue; }
    if (`sha256:${sha256.replace(/^sha256:/u, "")}` !== anchor.sourceDigest) throw new Error(`Process world cut anchor in ${anchor.path} differs from the analysed source.`);
  }
  return gaps;
}

/**
 * Every cut must match the source Resolve analysed: an anchor in an analysed
 * file with other bytes refutes the world; an anchor in a file the analysis
 * never read leaves that cut undischarged and becomes a gap.
 */
export function anchorProcessWorld(world: VerifiedProcessWorld, analysedFiles: ReadonlyMap<string, string | null>): VerifiedProcessWorld {
  return { ...world, gaps: [...world.gaps, ...anchorGaps(world.cuts, analysedFiles)] };
}
