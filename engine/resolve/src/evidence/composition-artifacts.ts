import { createHash, createHmac } from "node:crypto";
import { readFile, lstat } from "node:fs/promises";
import { join } from "node:path";
import { privateMode } from "../host-platform.js";
import { isDeepStrictEqual } from "node:util";
import type { CommandEvidence, ReproductionOracle } from "../contracts.js";
import { parseServiceCompositionPlan,compositionInputPlacement } from "../runtime/service-composition.js";
import {verifyPlacedInputSubset} from './placed-input-subset.js';
import { postgresSessionObservation, correlatePostgresDispatch } from "../runtime/postgres-session-observer.js";
import type { NodeDebuggerObservation } from "../runtime/node-debugger-observer.js";
import { proofLedgerKeyPathForEvidence } from "./private-key.js";
import { validateCompositionCommand, validateCompositionReproductionPair } from "./composition-command.js";
import type { RuntimeState } from "../runtime/types.js";
import { verifyCompositionServiceLifecycle } from "./composition-isolation.js";
import { loadExecutionInputManifest, verifyExecutionInputSubset, type ExecutionInputManifestReference } from "./execution-input-manifest.js";
import {verifyDebuggerMappingInputs} from "./debugger-mapping-inputs.js";
import {verifySymlinkModeProjection} from './input-platform-projection.js';
import {validateSourceLoaderInventory} from '../runtime/source-loader.js';

export interface CompositionHandoff {
  schemaVersion: 1;
  sourceRunId: string;
  sourceEvidenceDirectory: string;
  sourceCommandId: string;
  baseRevision: string;
  planSha256: string;
}

/** A handoff conveys inputs, never an accepted reproduction or another run's
 * signing authority. Re-open its original authenticated evidence on every use. */
export async function loadCompositionHandoff(handoff: CompositionHandoff, baseRevision: string) {
  if (handoff.schemaVersion !== 1 || handoff.baseRevision !== baseRevision) throw new Error("Composition handoff belongs to a different source revision.");
  const state = JSON.parse(await readFile(join(handoff.sourceEvidenceDirectory, "runtime-state.json"), "utf8")) as RuntimeState;
  if (state.baseRevision !== baseRevision) throw new Error("Composition source ledger differs from the handoff revision.");
  const command = state.commands.find(item => item.id === handoff.sourceCommandId);
  if (!command) throw new Error("Composition handoff command is absent from its source ledger.");
  const loaded = await loadCompositionEvidence(command, handoff.sourceEvidenceDirectory);
  if (loaded.planSha256 !== handoff.planSha256) throw new Error("Composition handoff changed its frozen plan.");
  return loaded;
}

const stable = (value: unknown): unknown => Array.isArray(value) ? value.map(stable)
  : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right)).map(([key, value]) => [key, stable(value)])) : value;
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(stable(value))).digest("hex");

async function readProofKey(evidenceDirectory: string) {
  const keyPath = proofLedgerKeyPathForEvidence(evidenceDirectory), details = await lstat(keyPath);
  const key = await readFile(keyPath);
  if (!details.isFile() || details.isSymbolicLink() || !privateMode(details) || key.length !== 32) throw new Error("Composition proof key is not a private host key.");
  return key;
}

async function frozenComposition(planId: string, evidenceDirectory: string, key: Uint8Array) {
  if (!/^COMP-[a-f0-9]{64}$/u.test(planId)) throw new Error("Invalid retained composition plan coordinate.");
  const frozen = JSON.parse(await readFile(join(evidenceDirectory, `composition-plan-${planId.slice(5)}.json`), "utf8"));
  const parsed = parseServiceCompositionPlan(JSON.parse(frozen.canonicalJson));
  const expected = createHmac("sha256", key).update(`resolve:service-composition:v1\0${planId}`).digest("hex");
  if (frozen.planId !== planId || frozen.planSha256 !== parsed.sha256 || frozen.signature !== expected || parsed.canonicalJson !== frozen.canonicalJson
    || `COMP-${hash({ planSha256: parsed.sha256, recipeSha256: frozen.recipeSha256, applicationImage: frozen.applicationImage, engineBuildDigest: frozen.engineBuildDigest })}` !== planId) throw new Error("Retained composition plan failed host authentication.");
  return { frozen, parsed };
}

export async function loadCompositionPlanEvidence(planId: string, evidenceDirectory: string) {
  return await frozenComposition(planId, evidenceDirectory, await readProofKey(evidenceDirectory));
}

/** Read one complete host-owned composition without starting a runtime or
 * trusting model output. Used by consumers outside the runtime process. */
export async function loadCompositionEvidence(command: CommandEvidence, evidenceDirectory: string, ancestors: readonly string[] = []): Promise<{
  plan: ReturnType<typeof parseServiceCompositionPlan>["plan"]; record: ReturnType<typeof validateCompositionCommand>; planSha256: string;
}> {
  if (ancestors.includes(command.id) || ancestors.length > 1) throw new Error("Composition reduction reference is cyclic or not a direct complete reference.");
  const provenance = command.compositionProvenance;
  if (!provenance || !/^COMP-[a-f0-9]{64}$/u.test(provenance.planId)
    || provenance.recordArtifact !== `composition-${command.id}.json` || !/^[a-f0-9-]{36}$/u.test(command.id)) throw new Error("Invalid retained composition coordinate.");
  const key = await readProofKey(evidenceDirectory);
  const { frozen, parsed } = await frozenComposition(provenance.planId, evidenceDirectory, key);
  const raw = JSON.parse(await readFile(join(evidenceDirectory, provenance.recordArtifact), "utf8"));
  const record = validateCompositionCommand(command, raw, parsed.plan, key);
  const inventory = record.preparation.inputManifest !== undefined ? await loadExecutionInputManifest(evidenceDirectory,
    record.preparation.inputManifest as ExecutionInputManifestReference, record.preparation.executionTree) : null;
  const placement=compositionInputPlacement(parsed.plan,record.preparation.inputReduction!==undefined);
  let nativeOrigin:Awaited<ReturnType<typeof loadExecutionInputManifest>>|undefined;
  if(placement==='linux-volume'){
    const native=record.preparation.nativeInput as {origin:unknown;originManifest:ExecutionInputManifestReference;projection:unknown;removed:boolean}|undefined;
    if(!native||native.removed!==true||!inventory)throw new Error('Native composition lacks verified inputs or cleanup');
    const origin=await loadExecutionInputManifest(evidenceDirectory,native.originManifest,native.origin);
    nativeOrigin=origin;
    if(origin.executionTree.inventoryMode!==inventory.executionTree.inventoryMode
      ||!isDeepStrictEqual(origin.sourcePaths,inventory.sourcePaths))throw new Error('Native input conversion reclassifies the inventory or source inputs');
    const projected=verifySymlinkModeProjection(origin.entries,inventory.entries,inventory.sourcePaths,inventory.executionTree.inventoryMode,0o777);
    if(!isDeepStrictEqual(projected,native.projection))throw new Error('Native input conversion does not reconstruct from retained entries');
  }else if(record.preparation.nativeInput!==undefined)throw new Error('Native input conversion was not frozen in the composition plan');
  if (record.preparation.inputReduction !== undefined) {
    const reduction = record.preparation.inputReduction as {referenceCommandId?: unknown};
    if (!inventory || !reduction || typeof reduction.referenceCommandId !== "string"
      || record.preparation.executionTree.inventoryMode !== "exact-support") throw new Error("Reduced composition lacks its exact input inventory or reference.");
    const state = JSON.parse(await readFile(join(evidenceDirectory, "runtime-state.json"), "utf8")) as RuntimeState;
    const referenceCommand = state.commands.find(item => item.id === reduction.referenceCommandId);
    if (!referenceCommand) throw new Error("Reduced composition reference is absent from its ledger.");
    const reference = await loadCompositionEvidence(referenceCommand, evidenceDirectory, [...ancestors, command.id]);
    const complete = reference.record;
    if (complete.preparation.inputReduction !== undefined || !complete.preparation.inputManifest
      || complete.preparation.executionTree.inventoryMode !== "complete-tree"
      || complete.planId !== record.planId || complete.treeBefore !== record.treeBefore
      || complete.treeAfter !== record.treeBefore || record.treeAfter !== record.treeBefore
      || complete.preparation.sourceSnapshotSha256 !== record.preparation.sourceSnapshotSha256
      || complete.service?.processId === record.service?.processId) throw new Error("Reduced composition changed its complete reference inputs or reused its state owner.");
    const referenceInventory = await loadExecutionInputManifest(evidenceDirectory,
      complete.preparation.inputManifest as ExecutionInputManifestReference, complete.preparation.executionTree);
    const referenceNative=complete.preparation.nativeInput as {origin:unknown;originManifest:ExecutionInputManifestReference}|undefined;
    const referenceOrigin=referenceNative?await loadExecutionInputManifest(evidenceDirectory,referenceNative.originManifest,referenceNative.origin):undefined;
    if(parsed.plan.reductionInputSource==='frozen-reference'){
      const expectedEpoch={kind:'frozen-reference@1',referenceCommandId:referenceCommand.id,
        originRootSha256:(referenceOrigin??referenceInventory).executionTree.rootSha256};
      if(!isDeepStrictEqual(record.preparation.inputEpoch,expectedEpoch))throw new Error('Frozen input epoch does not match its authenticated complete reference');
    }else if(record.preparation.inputEpoch!==undefined)throw new Error('Frozen input reuse was not declared in the composition plan');
    const expected = {referenceCommandId: referenceCommand.id,
      ...verifyPlacedInputSubset({placement:compositionInputPlacement(parsed.plan,false),inventory:referenceInventory,origin:referenceOrigin},
        {placement,inventory,origin:nativeOrigin},referenceInventory.sourcePaths)};
    if (!isDeepStrictEqual(record.preparation.inputReduction, expected)) throw new Error("Retained reduction does not reconstruct from its authenticated input inventories.");
  }else if(record.preparation.inputEpoch!==undefined)throw new Error('A complete reference cannot claim a reduced input epoch');
  if (record.serviceLifecycle !== undefined) await verifyCompositionServiceLifecycle({ evidenceRoot: evidenceDirectory,
    service: record.service!, recipeSha256: record.recipeSha256, witness: record.serviceLifecycle, observations: record.observations });
  if (record.engineBuildDigest !== frozen.engineBuildDigest || record.recipeSha256 !== frozen.recipeSha256 || record.applicationImage !== frozen.applicationImage) throw new Error("Retained composition execution differs from its frozen engine/service inputs.");
  for (const step of parsed.plan.steps.filter(step => step.kind === "source")) {
    const observed = record.observations[step.id]!;
    if(placement==='linux-volume'){
      const paths=[...new Set([...step.plan.steps,...step.plan.cleanup].flatMap(call=>call.op==='call-source'?[call.modulePath]:[]).concat(step.plan.observe?.sourcePaths??[]))];
      validateSourceLoaderInventory(observed.sourceLoader,paths,inventory!.entries);
    }
    if (typeof observed.executionArtifact !== "string" || !/^process-run-[a-f0-9-]{36}\.json$/u.test(observed.executionArtifact)) throw new Error("Invalid composition child artifact.");
    const execution = { ...JSON.parse(await readFile(join(evidenceDirectory, observed.executionArtifact), "utf8")), artifact: observed.executionArtifact };
    const { argv: _argv, stdout: _stdout, stderr: _stderr, ...witness } = execution;
    if (hash(execution) !== observed.executionSha256 || !isDeepStrictEqual(witness, observed.execution)) throw new Error("Retained child execution differs from its signed composition.");
    if (observed.sourceObservation && !isDeepStrictEqual(JSON.parse(execution.stdout), observed.sourceObservation)) throw new Error("Retained source observation differs from its protected supervisor output.");
    if((observed.sourceReturnTargets!==undefined || observed.sourceCallableReturnTargets!==undefined) && observed.mappingInputs===undefined)throw new Error("Source return selectors require exact mapping inputs.");
    if(observed.mappingInputs!==undefined)await verifyDebuggerMappingInputs(evidenceDirectory,observed.mappingInputs,observed);
    if (step.kind === "source" && step.plan.databaseObservation) {
      const database = observed.databaseObservation as { commandArtifact: string; label: string; observation: ReturnType<typeof postgresSessionObservation> };
      if (!/^service-command-[a-f0-9-]{36}\.json$/u.test(database.commandArtifact)) throw new Error("Invalid composition server-log artifact.");
      const collected = JSON.parse(await readFile(join(evidenceDirectory, database.commandArtifact), "utf8"));
      if (collected.processId !== record.service?.processId || collected.exitCode !== 0
        || !isDeepStrictEqual(postgresSessionObservation(collected.stdout, database.label), database.observation)) throw new Error("Retained server transcript differs from its signed composition.");
      const wire = (observed.sourceObservation as NodeDebuggerObservation | undefined)?.postgresWire;
      if (wire && !isDeepStrictEqual(correlatePostgresDispatch(wire, database.observation), observed.databaseDispatch)) throw new Error("Retained protocol correlation differs from the supervisor/server observations.");
    }
  }
  return { plan: parsed.plan, record, planSha256: parsed.sha256 };
}

/** Nemesis only supplies its buggy oracle. Derive the all-passing counterpart
 * from those same frozen predicates, then enforce the normal reproduction
 * discriminator and untouched controls. Healthy compositions are not bugs. */
export function validateCompositionFinding(command: CommandEvidence, plan: ReturnType<typeof parseServiceCompositionPlan>["plan"], buggy: ReproductionOracle) {
  if (!buggy.semantic) throw new Error("Composition finding requires a source-grounded semantic oracle.");
  const fixed = structuredClone(buggy);
  for (const assertion of fixed.semantic!.assertions) {
    if (assertion.kind !== "json" || typeof assertion.value !== "boolean") throw new Error("Composition finding requires boolean frozen predicate assertions.");
    assertion.value = true;
  }
  validateCompositionReproductionPair(command, plan, buggy, fixed);
}
