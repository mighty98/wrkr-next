import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { CommandEvidence, SemanticOracle } from "../contracts.js";
import { deriveNerveProofObligations, nerveProofGraphForObligation, type NerveProofObligation } from "../runtime/coverage-obligations.js";
import { nerveGraphDigest, type NerveGraph } from "../runtime/nerve-graph.js";
import { loadCompositionEvidence } from "./composition-artifacts.js";
import { evaluateOracle } from "./oracle.js";
import { validateCompositionReplayInputs } from "./composition-command.js";
import { sourceCallableOwner, type mapDebuggerReturns, type mapDebuggerCallables } from "./debugger-source-mapping.js";
import { loadInputs } from "./debugger-mapping-inputs.js";
import type { NodeDebuggerObservation } from "../runtime/node-debugger-observer.js";
import {isCompositionStoredStateCoordinate} from '../runtime/service-composition.js';

/** A complete scenario remains a scenario. Bind a checked direct return or
 * one exact debugger-observed data return (including an already-fulfilled
 * native Promise at its return pause); entry counts alone do not
 * establish behavior. Database effects require a separate semantic carrier. */
export interface NerveCompositionBinding {
  mode: "composition-execution";
  obligationId: string;
  targetNodeId: string;
  templateCommandId: string;
  planId: string;
  target: { kind: "source-return"; actionId: string; invocationId: string; checkIds: string[] }
    | { kind: "observed-return"; actionId: string; invocationId: string; observationIndex: number; checkIds: string[] };
  fixedOracle: { semantic: SemanticOracle };
}

export interface NerveCompositionExecutionReceipt {
  schemaVersion: 1;
  issuer: "resolve-nerve-composition-execution@1";
  obligationId: string;
  obligationSha256: string;
  bindingSha256: string;
  baseGraphSha256: string;
  fixedGraphSha256: string;
  patchSha256: string;
  commandId: string;
  recordSha256: string;
  fixedTreeDigest: string;
  targetSha256: string;
  hmacSha256: string;
}

const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const mappingSchema = z.object({ mapped: z.array(z.object({ path: z.string(), symbol: z.string(), sourceSha256: digest,
  count: z.number().int().positive(), callable: z.object({ startLine: z.number().int(), endLine: z.number().int() }).passthrough() }).passthrough()), gaps: z.array(z.unknown()).length(0) }).passthrough();
const canonical = (value: unknown): string => JSON.stringify(value, (_key, item) => item && typeof item === "object" && !Array.isArray(item)
  ? Object.fromEntries(Object.entries(item).filter(([, value]) => value !== undefined).sort(([a], [b]) => a.localeCompare(b))) : item);
const sha = (value: unknown) => createHash("sha256").update(canonical(value)).digest("hex");
const mac = (value: unknown, key: Uint8Array) => {
  if (key.length !== 32) throw new Error("Composition target proof requires its private host key.");
  return createHmac("sha256", key).update(`resolve:composition-target:v1\0${canonical(value)}`).digest("hex");
};

function exactObligation(graph: NerveGraph, obligation: NerveProofObligation) {
  const view = nerveProofGraphForObligation(graph, obligation);
  if (!isDeepStrictEqual(deriveNerveProofObligations(view).find(item => item.id === obligation.id), obligation)) throw new Error("Composition target is not an exact frozen graph obligation.");
  return view;
}

function fixedView(base: NerveGraph, fixed: NerveGraph, obligation: NerveProofObligation) {
  const view = nerveProofGraphForObligation(base, obligation);
  const next = view === base ? fixed : fixed.invariantDomain;
  if (!next || !isDeepStrictEqual(view.query ?? null, next.query ?? null)) throw new Error("Composition target changed its causal/state-invariant graph query.");
  return next;
}

async function sourceTarget(input: { graph: NerveGraph; targetNodeId: string; command: CommandEvidence; evidenceDirectory: string; fixedOracle: { semantic: SemanticOracle } }) {
  const { graph, command } = input;
  if (command.treeBefore !== command.treeAfter || graph.sourceCoordinate.revision !== command.treeBefore) throw new Error("Composition target belongs to a different or changed source tree.");
  const node = graph.nodes.find(node => node.id === input.targetNodeId);
  if (node?.kind !== "symbol" || !node.location) throw new Error("Composition return proof requires an exact source symbol; state effects remain unproven.");
  const loaded = await loadCompositionEvidence(command, input.evidenceDirectory);
  for (const assertion of input.fixedOracle.semantic.assertions) {
    if (assertion.kind !== "json" || assertion.channel !== "stdout" || assertion.operator !== "equals" || assertion.value !== true
      || !loaded.plan.checks.some(check => assertion.pointer === `/checks/${check.id}`)) throw new Error("Composition target requires successful predicates from its frozen plan.");
  }
  const candidates: NerveCompositionBinding["target"][] = [];
  for (const action of loaded.plan.steps) {
    if (action.kind !== "source" || action.role !== "action" || !action.plan.observe) continue;
    const observation = loaded.record.observations[action.id]!;
    const file = graph.fileReceipts.find(file => file.path === node.location!.path && file.disposition === "analyzed");
    if (action.plan.observe.returnSites) {
      const returns = observation.sourceReturns as ReturnType<typeof mapDebuggerReturns> | undefined;
      const debug = observation.sourceObservation as NodeDebuggerObservation | undefined;
      if (!returns || !Array.isArray(returns.mapped) || !Array.isArray(returns.gaps) || returns.gaps.length
        || !debug?.returnObservation || !action.plan.observe.sourcePaths.includes(node.location.path)) continue;
      const callables = observation.sourceMapping as ReturnType<typeof mapDebuggerCallables> | undefined;
      if (!callables || !Array.isArray(callables.mapped) || !Array.isArray(callables.gaps) || callables.gaps.length) continue;
      const owned = callables.mapped.filter(entry => entry.path === node.location!.path && entry.symbol === node.location!.symbol
        && entry.sourceSha256 === file?.sha256 && entry.callable.startLine >= node.location!.startLine && entry.callable.endLine <= node.location!.endLine);
      // A graph property can contain nested anonymous callbacks with the same
      // symbol label. Only its unique enclosing callable can prove its return.
      if (observation.mappingInputs===undefined) continue;
      const inputs=await loadInputs(input.evidenceDirectory,observation.mappingInputs);
      const source=inputs.find(item=>item.path===node.location!.path);
      const root=source?sourceCallableOwner(source,node.location.symbol):undefined;
      if (!root || !owned.some(entry=>isDeepStrictEqual(entry.callable,root))) continue;
      const matches = returns.mapped.map((entry, mappedIndex) => ({entry,mappedIndex})).filter(({entry}) =>
        entry.path === node.location!.path && entry.symbol === node.location!.symbol && entry.sourceSha256 === file?.sha256
        && isDeepStrictEqual(entry.callable,root)
        && entry.callable.startLine >= node.location!.startLine && entry.callable.endLine <= node.location!.endLine);
      // Multiple returns from one target require a sequence contract, not an
      // arbitrary choice of the first favorable observation.
      if (matches.length === 1) {
        const {entry,mappedIndex} = matches[0]!;
        const raw = debug.returnObservation.records[entry.observationIndex];
        if (!Number.isSafeInteger(entry.observationIndex) || entry.observationIndex < 0 || !raw
          || raw.path !== entry.path || raw.sourceSha256 !== entry.emittedSha256 || !isDeepStrictEqual(raw.value,entry.value)) throw new Error("Mapped return differs from the owned debugger record.");
        // These are bounded data snapshots at the exact return pause. A later
        // boundarySettlement or an unavailable/pending Promise is not a return
        // contract and cannot enter this path. Require the whole data predicate.
        if (entry.value.kind === "primitive" || entry.value.kind === "own-data" || entry.value.kind === "fulfilled-promise"
          || entry.value.kind === "typed-own-data" || entry.value.kind === "fulfilled-promise-typed") {
          const checkIds = loaded.plan.checks.filter(check => check.operator === "equals" && ("literal" in check.right
            || 'reference' in check.right && check.right.projection!==undefined && check.right.reference.stepId!==action.id
              && isCompositionStoredStateCoordinate(loaded.plan,check.right.reference))
            && check.left.stepId === action.id
            && (isDeepStrictEqual(check.left.path.map(String),["sourceReturns","mapped",String(mappedIndex),"value","value"])
              || observation.mappingInputs !== undefined && observation.sourceReturnTargets !== undefined
                && isDeepStrictEqual((observation.sourceReturnTargets as Record<string,unknown>)[JSON.stringify([entry.path,entry.symbol])],entry)
                && isDeepStrictEqual(check.left.path.map(String),["sourceReturnTargets",JSON.stringify([entry.path,entry.symbol]),"value","value"])
              || observation.mappingInputs !== undefined && observation.sourceCallableReturnTargets !== undefined
                && isDeepStrictEqual((observation.sourceCallableReturnTargets as Record<string,unknown>)[JSON.stringify([entry.path,entry.symbol,entry.callable.syntaxPath])],entry)
                && isDeepStrictEqual(check.left.path.map(String),["sourceCallableReturnTargets",JSON.stringify([entry.path,entry.symbol,entry.callable.syntaxPath]),"value","value"]))
            && input.fixedOracle.semantic.assertions.some(assertion => assertion.kind === "json" && assertion.channel === "stdout"
              && assertion.pointer === `/checks/${check.id}` && assertion.operator === "equals" && assertion.value === true)).map(check => check.id).sort();
          if (checkIds.length) candidates.push({kind:"observed-return",actionId:action.id,invocationId:action.plan.observe.stepId,observationIndex:entry.observationIndex,checkIds});
        }
      }
    }
    const index = action.plan.steps.findIndex(step => step.id === action.plan.observe!.stepId);
    const invocation = action.plan.steps[index];
    if (invocation?.op !== "call-source" || invocation.modulePath !== node.location.path
      || invocation.exportPath.join(".") !== node.location.exportedName) continue;
    const mapping = mappingSchema.parse(observation.sourceMapping);
    const matched = mapping.mapped.filter(entry => entry.path === node.location!.path && entry.symbol === node.location!.symbol
      && entry.sourceSha256 === file?.sha256 && entry.callable.startLine >= node.location!.startLine && entry.callable.endLine <= node.location!.endLine);
    if (matched.length !== 1) throw new Error("Composition target lacks an unambiguous byte-matched observed callable.");
    const returned = z.object({ steps: z.array(z.object({ id: z.string(), outcome: z.string() }).passthrough()) }).passthrough().parse(observation.observation).steps[index];
    if (returned?.id !== invocation.id || returned.outcome !== "returned") throw new Error("Composition return contract was not reached and returned.");
    const checkIds = loaded.plan.checks.filter(check => !("reference" in check.right && check.left.stepId === check.right.reference.stepId
      && isDeepStrictEqual(check.left.path.map(String), check.right.reference.path.map(String))))
      .filter(check => [check.left, ...("reference" in check.right ? [check.right.reference] : [])]
      .some(point => point.stepId === action.id && isDeepStrictEqual(point.path.map(String), ["observation", "steps", String(index), "value"])))
      .filter(check => input.fixedOracle.semantic.assertions.some(assertion => assertion.kind === "json" && assertion.channel === "stdout"
        && assertion.pointer === `/checks/${check.id}` && assertion.operator === "equals" && assertion.value === true))
      .map(check => check.id).sort();
    if (checkIds.length) candidates.push({ kind: "source-return", actionId: action.id, invocationId: invocation.id, checkIds });
  }
  if (candidates.length !== 1) throw new Error("Composition target needs one unambiguous returned value with a frozen predicate; source entry alone cannot prove it.");
  return { target: candidates[0]!, loaded };
}

export async function prepareNerveCompositionBinding(input: { graph: NerveGraph; obligation: NerveProofObligation; command: CommandEvidence; evidenceDirectory: string; fixedOracle: { semantic: SemanticOracle } }): Promise<NerveCompositionBinding> {
  const graph = exactObligation(input.graph, input.obligation);
  const { target } = await sourceTarget({ ...input, graph, targetNodeId: input.obligation.targetNodeId });
  const semantic = structuredClone(input.fixedOracle.semantic);
  const suffix = ` Exact Nerve target: ${input.obligation.targetNodeId}; obligation ${input.obligation.id}.`;
  if (!semantic.contract.statement.endsWith(suffix)) semantic.contract.statement += suffix;
  semantic.contract.evidencePaths = [...input.obligation.targetEvidencePaths];
  return { mode: "composition-execution", obligationId: input.obligation.id, targetNodeId: input.obligation.targetNodeId,
    templateCommandId: input.command.id, planId: input.command.compositionProvenance!.planId, target, fixedOracle: { semantic } };
}

export async function issueNerveCompositionExecutionReceipt(input: { baseGraph: NerveGraph; fixedGraph: NerveGraph; obligation: NerveProofObligation; binding: NerveCompositionBinding; template: CommandEvidence; command: CommandEvidence; evidenceDirectory: string; patchSha256: string; key: Uint8Array }): Promise<NerveCompositionExecutionReceipt> {
  const base = exactObligation(input.baseGraph, input.obligation);
  const prepared = await prepareNerveCompositionBinding({ graph: base, obligation: input.obligation, command: input.template, evidenceDirectory: input.evidenceDirectory, fixedOracle: input.binding.fixedOracle });
  if (!isDeepStrictEqual(prepared, input.binding) || input.command.id === input.template.id) throw new Error("Composition post-fix contract differs from its frozen preparation or reuses it.");
  const fixed = fixedView(input.baseGraph, input.fixedGraph, input.obligation);
  const baseNode = base.nodes.find(node => node.id === input.binding.targetNodeId), fixedNode = fixed.nodes.find(node => node.id === input.binding.targetNodeId);
  if (!baseNode || !fixedNode || baseNode.kind !== fixedNode.kind || baseNode.authority !== fixedNode.authority
    || baseNode.location?.path !== fixedNode.location?.path || baseNode.location?.symbol !== fixedNode.location?.symbol) throw new Error("Composition target disappeared or changed identity after the patch.");
  const observed = await sourceTarget({ graph: fixed, targetNodeId: input.binding.targetNodeId, command: input.command, evidenceDirectory: input.evidenceDirectory, fixedOracle: input.binding.fixedOracle });
  validateCompositionReplayInputs((await loadCompositionEvidence(input.template, input.evidenceDirectory)).record, observed.loaded.record);
  if (!isDeepStrictEqual(observed.target, input.binding.target) || input.command.compositionProvenance?.planId !== input.binding.planId || !evaluateOracle(input.command, input.binding.fixedOracle)) throw new Error("Composition post-fix execution does not satisfy the exact frozen target contract.");
  digest.parse(input.patchSha256);
  const body = { schemaVersion: 1 as const, issuer: "resolve-nerve-composition-execution@1" as const, obligationId: input.obligation.id,
    obligationSha256: sha(input.obligation), bindingSha256: sha(input.binding), baseGraphSha256: nerveGraphDigest(base), fixedGraphSha256: nerveGraphDigest(fixed),
    patchSha256: input.patchSha256, commandId: input.command.id, recordSha256: input.command.compositionProvenance!.recordSha256,
    fixedTreeDigest: input.command.treeBefore, targetSha256: sha(observed.target) };
  return { ...body, hmacSha256: mac(body, input.key) };
}

export function verifyNerveCompositionExecutionReceipt(receipt: NerveCompositionExecutionReceipt, input: { baseGraph: NerveGraph; fixedGraph: NerveGraph; obligation: NerveProofObligation; binding: NerveCompositionBinding; command: CommandEvidence; patchSha256: string; key: Uint8Array }): void {
  const base = exactObligation(input.baseGraph, input.obligation), fixed = fixedView(input.baseGraph, input.fixedGraph, input.obligation);
  const { hmacSha256, ...body } = receipt;
  if (receipt.issuer !== "resolve-nerve-composition-execution@1" || receipt.schemaVersion !== 1
    || receipt.obligationId !== input.obligation.id || receipt.obligationSha256 !== sha(input.obligation) || receipt.bindingSha256 !== sha(input.binding)
    || receipt.baseGraphSha256 !== nerveGraphDigest(base) || receipt.fixedGraphSha256 !== nerveGraphDigest(fixed) || receipt.patchSha256 !== input.patchSha256
    || receipt.commandId !== input.command.id || receipt.commandId === input.binding.templateCommandId || receipt.recordSha256 !== input.command.compositionProvenance?.recordSha256
    || input.binding.planId !== input.command.compositionProvenance?.planId || receipt.targetSha256 !== sha(input.binding.target)
    || receipt.fixedTreeDigest !== fixed.sourceCoordinate.revision || input.command.treeBefore !== receipt.fixedTreeDigest || input.command.treeAfter !== receipt.fixedTreeDigest
    || !evaluateOracle(input.command, input.binding.fixedOracle) || !/^[a-f0-9]{64}$/u.test(hmacSha256)
    || !timingSafeEqual(Buffer.from(hmacSha256, "hex"), Buffer.from(mac(body, input.key), "hex"))) throw new Error("Composition target receipt does not authenticate the exact obligation, graph, patch and successful command.");
}
