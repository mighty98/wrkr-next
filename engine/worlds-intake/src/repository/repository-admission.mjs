import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {compileRepositoryModuleBuildClosure} from '@thewrkr/worlds-worker/repository/repository-module-build-closure';
import {repositoryCompilerLockEvidence} from '@thewrkr/worlds-worker/build/compiler-lock-proof';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { refusalForUnmodelledProtocolBoundary } from '@thewrkr/worlds-boundary/core/unmodelled-protocol';
import { compileRepositoryDiscovery } from '@thewrkr/worlds-intake/repository/repository-discovery';
import { verifyUniversalDependencyCaptureSchedule, verifyUniversalDependencyFabricPlanSet } from '@thewrkr/worlds-intake/core/universal-dependency-fabric';

const sha = value => `sha256:${createHash('sha256').update(value).digest('hex')}`;
function plain(value) { return !!value && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype; }
function canonical(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') { if (!Number.isFinite(value) || Object.is(value, -0)) throw new AdmissionRefusal('INVALID_DECLARATION', 'Declaration contains a non-canonical number'); return JSON.stringify(value); }
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (!plain(value)) throw new AdmissionRefusal('INVALID_DECLARATION', 'Declaration must contain only plain JSON values');
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
}
const digest = value => sha(canonical(value));
const measuredRuntimeKeyId = key => `sha256:${createHash('sha256').update(key).digest('hex')}`;
function measuredRuntimeMac(value, key) { return createHmac('sha256', key).update('worlds:measured-runtime-receipt:v1\0').update(canonical(value)).digest('hex'); }
function requireMeasuredRuntimeKey(key) { if (!(key instanceof Uint8Array) || key.byteLength < 32) throw new AdmissionRefusal('MEASURED_RUNTIME_TRUST_REQUIRED', 'Measured runtime admission requires a host-owned key of at least 32 bytes'); return Buffer.from(key); }
function safeHexEqual(left, right) { return typeof left === 'string' && typeof right === 'string' && /^[a-f0-9]{64}$/i.test(left) && /^[a-f0-9]{64}$/i.test(right) && timingSafeEqual(Buffer.from(left, 'hex'), Buffer.from(right, 'hex')); }
function fields(value, allowed, label) { if (!plain(value) || Object.keys(value).some(key => !allowed.includes(key))) throw new AdmissionRefusal('INVALID_DECLARATION', `${label} has unsupported fields`); return value; }
function array(value, label) { if (!Array.isArray(value)) throw new AdmissionRefusal('INVALID_DECLARATION', `${label} must be an array`); return value; }
function index(values, label) { const out = new Map(); for (const item of values) { if (!plain(item) || typeof item.id !== 'string' || !item.id || out.has(item.id)) throw new AdmissionRefusal('INVALID_DISCOVERY', `${label} has no unique IDs`); out.set(item.id, item); } return out; }
function command(item) { return typeof item.command==='string' ? item.command : typeof item.value==='string' ? item.value : null; }
function selected(map, id, label) { if (typeof id !== 'string' || !map.has(id)) throw new AdmissionRefusal('UNKNOWN_SELECTION', `${label} must name an evidence-backed candidate`); const item = map.get(id); if (item.redacted || (label !== 'runtime' && command(item)===null)) throw new AdmissionRefusal('SENSITIVE_OR_INCOMPLETE_SELECTION', `${label} cannot use redacted or incomplete evidence`); return item; }
function resolutions(entries, candidates, label, modes) {
  const out = new Map();
  for (const entry of array(entries, `${label} resolutions`)) { fields(entry, ['id', 'mode', 'contractDigest'], `${label} resolution`); if (typeof entry.id !== 'string' || !candidates.has(entry.id) || out.has(entry.id) || !modes.includes(entry.mode) || typeof entry.contractDigest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(entry.contractDigest)) throw new AdmissionRefusal('INVALID_RESOLUTION', `${label} resolution is not explicit and content-addressed`); out.set(entry.id, {id:entry.id,mode:entry.mode,contractDigest:entry.contractDigest}); }
  if (out.size !== candidates.size) throw new AdmissionRefusal('UNRESOLVED_SEMANTICS', `Every discovered ${label} candidate needs an explicit reviewed resolution`);
  return [...out.values()].sort((a,b)=>a.id.localeCompare(b.id));
}

export class AdmissionRefusal extends Error { constructor(code,message,details) { super(message); this.name='RepositoryAdmissionRefusal'; this.code=code; this.details=details; } toJSON() { return {kind:this.name,code:this.code,message:this.message,...(this.details===undefined?{}:{details:this.details})}; } }

/**
 * Compile the static half of a measured-discovery job.
 *
 * This is deliberately stronger than an opaque continuation and deliberately
 * weaker than execution authority.  It captures every candidate by a
 * canonical digest so an observation worker can inspect exactly the pinned
 * evidence it was asked to inspect.  It confers no right to install packages,
 * build source, start a process, or reach a provider.  A later execution
 * adapter must produce its own bounded, auditable receipt before it can ask
 * for admission.
 */
export function compileMeasuredDiscoveryPlan(discovery) {
  if (!plain(discovery) || discovery.kind !== 'RepositoryDiscovery' || discovery.status !== 'proposed' || !plain(discovery.capsule)) throw new AdmissionRefusal('INVALID_DISCOVERY', 'Measured discovery needs an unmodified repository discovery');
  const candidateTasks = (field, subject) => array(discovery[field], field).map(item => {
    if (!plain(item) || typeof item.id !== 'string' || !item.id) throw new AdmissionRefusal('INVALID_DISCOVERY', `${field} has no unique IDs`);
    // Do not carry commands into a generic control plane.  The original
    // discovery remains the sole source of command text and may be redacted.
    return { id: `${subject}:${item.id}`, subject, candidateId: item.id, candidateDigest: digest(item) };
  }).sort((a, b) => a.id.localeCompare(b.id));
  const uncertaintyTasks = array(discovery.uncertainties, 'uncertainties').map(item => {
    if (!plain(item) || typeof item.code !== 'string' || !item.code) throw new AdmissionRefusal('INVALID_DISCOVERY', 'uncertainties must have codes');
    return { id: `uncertainty:${item.code}:${digest(item).slice(7, 19)}`, subject: 'uncertainty', code: item.code, evidenceDigest: digest(item) };
  }).sort((a, b) => a.id.localeCompare(b.id));
  const tasks = [
    ...candidateTasks('runtimeCandidates', 'runtime'),
    ...candidateTasks('buildCandidates', 'build'),
    ...candidateTasks('startCandidates', 'start'),
    ...candidateTasks('stateCandidates', 'state'),
    ...candidateTasks('boundaryCandidates', 'boundary'),
    ...uncertaintyTasks,
  ];
  const body = {
    kind: 'MeasuredRepositoryDiscoveryPlan', version: 2,
    source: discovery.capsule.source, discoveryDigest: discovery.capsule.discoveryDigest,
    // This policy is checked by consumers rather than being prose: this plan
    // is evidence collection, never a disguised autonomous admission.
    policy: {
      execution: 'forbidden', dependencyInstallation: 'forbidden', network: 'forbidden', providerTraffic: 'forbidden',
      allowedActions: ['materialize-pinned-source', 'inspect-candidate-evidence', 'derive-observation-contract'],
      admission: 'forbidden-until-separate-reviewed-declaration',
    },
    tasks,
    completion: {
      requiredTaskIds: tasks.map(task => task.id),
      result: 'reviewable-observation-contract',
      automaticAdmission: false,
    },
  };
  return Object.freeze({ ...body, digest: digest(body) });
}
export function verifyMeasuredDiscoveryPlan(discovery, plan) {
  const expected = compileMeasuredDiscoveryPlan(discovery);
  if (!plain(plan) || plan.kind !== expected.kind || plan.version !== expected.version || plan.digest !== expected.digest || canonical(plan) !== canonical(expected)) throw new AdmissionRefusal('MEASURED_DISCOVERY_PLAN_MISMATCH', 'Measured discovery plan does not match the pinned repository discovery');
  return expected;
}

/** Validate a non-executing observation result produced against a measured
 * plan. It can record which evidence tasks were inspected, but cannot smuggle
 * a command, credentials, a runtime result, or an admission decision into the
 * repository-only lane. */
export function verifyMeasuredDiscoveryObservation(discovery, plan, observation) {
  // Recompute from the pinned discovery here. A self-consistent fabricated plan
  // is not evidence-bound and must not yield a valid observation receipt.
  plan = verifyMeasuredDiscoveryPlan(discovery, plan);
  fields(observation, ['kind', 'version', 'planDigest', 'inspectedTaskIds', 'status'], 'Measured discovery observation');
  if (observation.kind !== 'MeasuredRepositoryDiscoveryObservation' || observation.version !== 1 || observation.planDigest !== plan.digest || observation.status !== 'inspected') throw new AdmissionRefusal('INVALID_MEASURED_DISCOVERY_OBSERVATION', 'Measured observation must be an inspected result bound to its plan');
  const allowed = new Set(array(plan.tasks, 'plan tasks').map(task => task?.id));
  const inspected = array(observation.inspectedTaskIds, 'inspected task IDs');
  if (!inspected.length || new Set(inspected).size !== inspected.length || inspected.some(id => typeof id !== 'string' || !allowed.has(id))) throw new AdmissionRefusal('INVALID_MEASURED_DISCOVERY_OBSERVATION', 'Measured observation may inspect only distinct tasks present in its verified plan');
  const inspectedTaskIds = [...inspected].sort();
  const required = array(plan.completion?.requiredTaskIds, 'plan completion task IDs');
  const complete = required.length === inspectedTaskIds.length && required.every(id => inspectedTaskIds.includes(id));
  const body = { kind: observation.kind, version: observation.version, planDigest: observation.planDigest, inspectedTaskIds, status: observation.status, coverage: complete ? 'complete' : 'partial' };
  return Object.freeze({ ...body, digest: digest(body) });
}

/**
 * Compile the only valid hand-off after static measured discovery.  An
 * inspection receipt establishes that the worker saw every known candidate;
 * it cannot establish that one process is the repository's application.  This
 * request therefore remains non-executing and gives a future owned topology
 * adapter a bounded, content-addressed frontier.  It is intentionally not an
 * ExecutionCapsule and cannot be passed to the materializer.
 */
export function compileMeasuredExecutionEscalation(discovery, plan, observation) {
  const verifiedPlan = verifyMeasuredDiscoveryPlan(discovery, plan);
  const verifiedObservation = verifyMeasuredDiscoveryObservation(discovery, verifiedPlan, observation);
  let blocker;
  try {
    deriveAutonomousAdmission(discovery);
    throw new AdmissionRefusal('MEASURED_EXECUTION_NOT_REQUIRED', 'Measured execution escalation is valid only when autonomous repository admission remains unavailable');
  } catch (error) {
    if (!(error instanceof AdmissionRefusal)) throw error;
    if (error.code === 'MEASURED_EXECUTION_NOT_REQUIRED') throw error;
    blocker = { code: error.code, message: error.message };
  }
  const body = {
    kind: 'MeasuredExecutionEscalation', version: 1,
    source: verifiedPlan.source, discoveryDigest: verifiedPlan.discoveryDigest,
    planDigest: verifiedPlan.digest, observationDigest: verifiedObservation.digest,
    observationCoverage: verifiedObservation.coverage,
    status: 'runtime-topology-measurement-required', blocker,
    // A future adapter receives candidate identities only. It must obtain
    // command bytes from the pinned discovery and issue its own bounded
    // runtime receipt; it may never treat this document as build authority.
    frontier: verifiedPlan.tasks.map(task => task.id),
    requiredRuntimeReceipt: {
      sourceBinding: 'exact-commit-and-tree', candidateBinding: 'all-frontier-task-digests',
      ownedAdapter: true, resourceLimits: true, networkPolicy: 'explicit',
      providerPolicy: 'explicit', cleanupVerification: true, observedTopology: true,
    },
    execution: 'not-authorized', automaticAdmission: false,
  };
  return Object.freeze({ ...body, digest: digest(body) });
}

/**
 * Admit a runtime that was discovered by a sealed, worker-owned measurement
 * run. This is the hand-off that prevents an unfamiliar repository from
 * ending at a static escalation: the worker keeps command bytes private and
 * supplies only content-bound execution evidence. The resulting capsule can
 * be replayed by that same owned adapter; it never converts an observation
 * into a user-supplied shell command or an unrestricted launch right.
 */
/** Issue a host-authenticated receipt for a bounded measured runtime adapter.
 * The adapter supplies this only after its owned process/network observer has
 * terminated and verified cleanup; callers cannot turn an arbitrary JSON
 * observation into admission without the deployment key. */
export function issueMeasuredRuntimeExecutionReceipt(input, key) {
  const signingKey = requireMeasuredRuntimeKey(key);
  fields(input, ['kind', 'version', 'escalationDigest', 'source', 'frontierTaskIds', 'observer', 'limits', 'result'], 'Measured runtime receipt input');
  const unsigned = { ...input, keyId: measuredRuntimeKeyId(signingKey) };
  const hmacSha256 = measuredRuntimeMac(unsigned, signingKey), body = { ...unsigned, hmacSha256 };
  return Object.freeze({ ...body, digest: digest(body) });
}

export function admitMeasuredRuntimeExecution(discovery, plan, observation, runtimeReceipt, { key } = {}) {
  const escalation = compileMeasuredExecutionEscalation(discovery, plan, observation);
  const verificationKey = requireMeasuredRuntimeKey(key);
  fields(runtimeReceipt, ['kind', 'version', 'escalationDigest', 'source', 'frontierTaskIds', 'observer', 'limits', 'result', 'keyId', 'hmacSha256', 'digest'], 'Measured runtime receipt');
  if (runtimeReceipt.kind !== 'MeasuredRuntimeExecutionReceipt' || runtimeReceipt.version !== 1 || runtimeReceipt.escalationDigest !== escalation.digest || canonical(runtimeReceipt.source) !== canonical(escalation.source)) throw new AdmissionRefusal('MEASURED_RUNTIME_RECEIPT_MISMATCH', 'Measured runtime receipt is not bound to the exact execution escalation and source tree');
  const receiptBody = { ...runtimeReceipt }; delete receiptBody.digest;
  if (typeof runtimeReceipt.digest !== 'string' || runtimeReceipt.digest !== digest(receiptBody)) throw new AdmissionRefusal('MEASURED_RUNTIME_RECEIPT_INVALID', 'Measured runtime receipt has an invalid canonical digest');
  const signed = { ...receiptBody }; delete signed.hmacSha256;
  if (runtimeReceipt.keyId !== measuredRuntimeKeyId(verificationKey) || !safeHexEqual(runtimeReceipt.hmacSha256, measuredRuntimeMac(signed, verificationKey))) throw new AdmissionRefusal('MEASURED_RUNTIME_RECEIPT_UNTRUSTED', 'Measured runtime receipt is not authenticated by the configured host key');
  const expectedFrontier = [...escalation.frontier].sort();
  const frontier = array(runtimeReceipt.frontierTaskIds, 'Measured runtime receipt frontier task IDs');
  if (new Set(frontier).size !== frontier.length || canonical([...frontier].sort()) !== canonical(expectedFrontier)) throw new AdmissionRefusal('MEASURED_RUNTIME_FRONTIER_INCOMPLETE', 'Measured runtime receipt must cover every pinned discovery frontier task');
  fields(runtimeReceipt.observer, ['adapterId', 'adapterDigest', 'measurementHandle'], 'Measured runtime observer');
  if (typeof runtimeReceipt.observer.adapterId !== 'string' || !runtimeReceipt.observer.adapterId || !/^sha256:[a-f0-9]{64}$/.test(runtimeReceipt.observer.adapterDigest ?? '') || typeof runtimeReceipt.observer.measurementHandle !== 'string' || !runtimeReceipt.observer.measurementHandle) throw new AdmissionRefusal('MEASURED_RUNTIME_OBSERVER_INVALID', 'Measured runtime receipt needs one content-bound owned adapter and opaque measurement handle');
  fields(runtimeReceipt.limits, ['maxWallMillis', 'maxCpuMillis', 'maxMemoryBytes', 'egress', 'networkObservation', 'processTreeObservation'], 'Measured runtime limits');
  if (![runtimeReceipt.limits.maxWallMillis, runtimeReceipt.limits.maxCpuMillis, runtimeReceipt.limits.maxMemoryBytes].every(value => Number.isSafeInteger(value) && value > 0) || runtimeReceipt.limits.egress !== 'sealed' || runtimeReceipt.limits.networkObservation !== 'complete' || runtimeReceipt.limits.processTreeObservation !== 'complete') throw new AdmissionRefusal('MEASURED_RUNTIME_LIMITS_INVALID', 'Measured runtime execution requires positive resource limits plus sealed egress, complete network observation, and complete process-tree observation');
  fields(runtimeReceipt.result, ['status', 'runtimeDigest', 'buildDigest', 'startDigest', 'topologyDigest', 'outputDigest', 'cleanupVerified'], 'Measured runtime result');
  if (runtimeReceipt.result.status !== 'observed' || runtimeReceipt.result.cleanupVerified !== true || ['runtimeDigest', 'buildDigest', 'startDigest', 'topologyDigest', 'outputDigest'].some(key => !/^sha256:[a-f0-9]{64}$/.test(runtimeReceipt.result[key] ?? ''))) throw new AdmissionRefusal('MEASURED_RUNTIME_RESULT_INVALID', 'Measured runtime receipt needs a cleanup-verified observed runtime, build, start, topology, and output identity');
  const body = {
    kind: 'ExecutionCapsule', version: 1, executionStatus: 'admitted-measured-runtime', source: escalation.source,
    discoveryDigest: escalation.discoveryDigest, measuredRuntime: {
      receiptDigest: runtimeReceipt.digest, observer: runtimeReceipt.observer,
      runtimeDigest: runtimeReceipt.result.runtimeDigest, buildDigest: runtimeReceipt.result.buildDigest,
      startDigest: runtimeReceipt.result.startDigest, topologyDigest: runtimeReceipt.result.topologyDigest,
      limits: runtimeReceipt.limits,
    }, materializations: [],
  };
  return Object.freeze({ kind: 'MeasuredRuntimeAdmission', version: 1, status: 'admitted', runnable: true, executionStatus: body.executionStatus, runtimeReceiptDigest: runtimeReceipt.digest, capsule: { ...body, digest: digest(body) } });
}

/**
 * Re-observe a measured repository directly from its pinned Git objects.
 *
 * This is the most restrictive useful adapter for an ambiguous repository:
 * it validates source identity and every complete static observation without
 * executing customer code, installing dependencies, invoking a compiler, or
 * granting network access. The receipt is cacheable evidence for a later owned
 * topology adapter, never an execution capsule or a source-build contract.
 */
export function observeMeasuredRepositorySource({ repository, commit, plan, observation } = {}) {
  if (typeof repository !== 'string' || !repository || typeof commit !== 'string' || !/^[a-f0-9]{40,64}$/i.test(commit)) throw new AdmissionRefusal('INVALID_MEASURED_SOURCE_REQUEST', 'Measured source observation needs a local repository and full pinned commit');
  const discovery = compileRepositoryDiscovery({ repository, commit });
  const verifiedPlan = verifyMeasuredDiscoveryPlan(discovery, plan);
  const verifiedObservation = verifyMeasuredDiscoveryObservation(discovery, verifiedPlan, observation);
  if (verifiedObservation.coverage !== 'complete') throw new AdmissionRefusal('MEASURED_DISCOVERY_OBSERVATION_INCOMPLETE', 'Measured source observation needs every planned candidate to be inspected before it can bind source evidence');
  const escalation = compileMeasuredExecutionEscalation(discovery, verifiedPlan, observation);
  const body = {
    kind: 'MeasuredRepositorySourceObservation', version: 1,
    source: verifiedPlan.source, discoveryDigest: verifiedPlan.discoveryDigest,
    planDigest: verifiedPlan.digest, observationDigest: verifiedObservation.digest,
    sourceEvidenceDigest: digest({ capsule: discovery.capsule, evidence: discovery.evidence, components: discovery.components }),
    inspectedTaskIds: verifiedObservation.inspectedTaskIds,
    constraints: { customerProcessExecution: false, dependencyInstallation: false, compilerInvocation: false, network: false, providerTraffic: false },
    nextAction: escalation.status, execution: 'not-authorized',
  };
  return Object.freeze({ ...body, digest: digest(body) });
}

/**
 * A pnpm workspace is common repository evidence, not an executable command.
 * Preserve its exact lock/workspace identities as a narrowly scoped hand-off
 * to the source-output materializer. This cannot install packages, activate
 * pnpm, run a package script, or admit an application process.
 */
export function compilePinnedWorkspaceOutputEscalation(discovery) {
  if (!plain(discovery) || discovery.kind !== 'RepositoryDiscovery' || discovery.status !== 'proposed' || !plain(discovery.capsule) || !plain(discovery.source)) throw new AdmissionRefusal('INVALID_DISCOVERY', 'Pinned workspace escalation needs an unmodified repository discovery');
  const runtime = array(discovery.runtimeCandidates, 'runtime candidates').find(candidate => candidate?.id === 'node:package.json' && typeof candidate.packageManager === 'string');
  if (!runtime || !/^pnpm@\d+\.\d+\.\d+(?:\+sha512\.[a-f0-9]+)?$/i.test(runtime.packageManager)) throw new AdmissionRefusal('PINNED_PNPM_WORKSPACE_REQUIRED', 'Escalation requires one root package.json with an exact pnpm version');
  const evidence = new Map(array(discovery.evidence, 'discovery evidence').map(item => [item?.path, item]));
  const lock = evidence.get('pnpm-lock.yaml'), workspace = evidence.get('pnpm-workspace.yaml');
  if (!lock || !workspace || typeof lock.digest !== 'string' || typeof workspace.digest !== 'string') throw new AdmissionRefusal('PINNED_PNPM_WORKSPACE_REQUIRED', 'Escalation requires committed pnpm-lock.yaml and pnpm-workspace.yaml evidence');
  const body = {
    kind: 'PinnedWorkspaceOutputEscalation', version: 1, status: 'source-output-materialization-eligible',
    source: discovery.source, discoveryDigest: discovery.capsule.discoveryDigest,
    packageManager: runtime.packageManager,
    evidence: { rootPackage: runtime.evidence, lock: { path: lock.path, digest: lock.digest }, workspace: { path: workspace.path, digest: workspace.digest } },
    policy: { packageManagerExecution: 'forbidden', dependencyInstallation: 'forbidden', network: 'forbidden', customerProcessExecution: 'forbidden', sourceEdits: 'forbidden' },
    nextAction: { kind: 'workspace-output-materialize', requirements: ['exact-checkout-commit-and-tree', 'compiler-byte-sha256', 'declared-workspace-targets', 'expected-export-paths'], execution: 'not-authorized' },
  };
  return Object.freeze({ ...body, digest: digest(body) });
}

/**
 * Derive an admission only when committed evidence leaves exactly one safe
 * executable interpretation.  This is the repository-only lane: the caller
 * supplies no image, compose override, provider declaration, or launch
 * command.  A native Dockerfile is already an executable source contract;
 * its bases are pinned by the worker before it is built.  Every other layout
 * stays a proposal until measurement can establish its command and boundary
 * semantics, rather than letting a convenience heuristic execute arbitrary
 * source code.
 */
export function deriveAutonomousAdmission(discovery, {denyEgressRuntime = false, storageWorld, networkWorldAnswers} = {}) {
  if (!plain(discovery) || discovery.kind !== 'RepositoryDiscovery' || discovery.status !== 'proposed' || discovery.runnable !== false || !plain(discovery.capsule)) throw new AdmissionRefusal('INVALID_DISCOVERY', 'Only an unmodified repository discovery may be derived automatically');
  const runtimeCandidates = array(discovery.runtimeCandidates, 'runtime candidates');
  const startCandidates = array(discovery.startCandidates, 'start candidates');
  const native = runtimeCandidates.filter(candidate => candidate?.runtime === 'container' && typeof candidate.id === 'string' && /^container:(.+)$/.test(candidate.id));
  const candidates = native.map(runtime => {
    const path = runtime.id.slice('container:'.length);
    const start = startCandidates.find(candidate => candidate?.id === `container-entrypoint:${path}` && candidate.kind === 'container-image-entrypoint' && candidate.command === 'image-config-entrypoint');
    return start ? { runtime, start } : null;
  }).filter(Boolean);
  // A committed Dockerfile is source evidence, not permission to ignore a
  // second application root. Selecting it from a mixed repository would make
  // the worker launch a convenient subset rather than the repository's one
  // demonstrated executable interpretation.
  if (candidates.length === 1 && runtimeCandidates.length === 1 && startCandidates.length === 1) {
    const { runtime, start } = candidates[0];
    const declaration = { runtimeId: runtime.id, buildCandidateIds: [], startCandidateId: start.id, stateResolutions: [], boundaryResolutions: [] };
    const admission = admitRepositoryDiscovery({ discovery, declaration });
    return Object.freeze({ kind: 'AutonomousRepositoryAdmission', version: 1, status: 'admitted', mode: 'repository-native-dockerfile', evidence: [{ runtimeId: runtime.id, startCandidateId: start.id }], declaration, admission });
  }
  // A source-language lane is equally repository-only when source evidence
  // names one runtime, at most one owned build, one start command, and no
  // state or protocol boundary. The worker still generates and pins its own
  // OCI recipe; callers never supply an image. Do not select a convenient
  // subproject from a polyglot repository or resolve an external service by
  // convention: both need measured topology evidence.
  const sourceRuntime = runtimeCandidates.filter(candidate => ['node', 'go', 'python', 'php', 'ruby', 'rust', 'jvm', 'dotnet'].includes(candidate?.runtime));
  // A repository can contain fixture or auxiliary manifests. Once discovery
  // has established one executable runtime, retain only build candidates
  // anchored to that runtime's immutable evidence. This is not a convenient
  // subproject selection: a second runtime/start still rejects admission.
  const selectedRuntime = sourceRuntime.length === 1 ? sourceRuntime[0] : null;
  const runtimeEvidencePaths = new Set(array(selectedRuntime?.evidence ?? [], 'runtime evidence').map(item => item?.path).filter(item => typeof item === 'string'));
  const builds = array(discovery.buildCandidates, 'build candidates').filter(candidate => array(candidate?.evidence ?? [], 'build evidence').some(item => runtimeEvidencePaths.has(item?.path)));
  const states = array(discovery.stateCandidates, 'state candidates');
  const boundaries = array(discovery.boundaryCandidates, 'boundary candidates');
  const uncertainties = array(discovery.uncertainties, 'uncertainties');
  // A large committed npm lock remains an exact Git-pinned installation
  // contract even when discovery does not parse its whole contents. It cannot
  // hide launch or provider semantics, so do not turn size alone into a
  // false measured-discovery requirement for an otherwise closed Node lane.
  const blockingUncertainties = uncertainties.filter(item => !(selectedRuntime?.runtime === 'node' && item?.code === 'DISCOVERY_EVIDENCE_TOO_LARGE' && array(item?.evidence ?? [], 'uncertainty evidence').some(evidence => evidence?.path === 'package-lock.json')));
  // A runtime the caller runs without egress (a service session on its deny-egress
  // network, or behind a network world's gateway that records every escape) can
  // never reach a dependency discovery could not classify; it is resolved as
  // deny-egress observation. Every other boundary still needs measured discovery.
  const unclassified = denyEgressRuntime ? boundaries.filter(item => item?.kind === 'sdk-dependency' && item.semantics === 'runtime-classification-required') : [];
  // Data stores an admitted storage world runs as owned engines, and outside APIs an admitted network world
  // answers, are resolved by those worlds, as for a reviewed entrypoint; anything else still needs measured discovery.
  const storage = storageWorldResolutions(discovery, storageWorld);
  const storageStates = new Set(storage.stateResolutions.map(item => item.id)), storageBoundaries = new Set(storage.boundaryResolutions.map(item => item.id));
  const answered = networkWorldBoundaryResolutions(discovery, networkWorldAnswers, new Set([...storageBoundaries, ...unclassified.map(item => item.id)])) ?? [];
  const remainingStates = states.filter(item => !storageStates.has(item?.id));
  if (runtimeCandidates.length !== 1 || sourceRuntime.length !== 1 || startCandidates.length !== 1 || builds.length > 1 || remainingStates.length || boundaries.length !== unclassified.length + storageBoundaries.size + answered.length || blockingUncertainties.length) throw new AdmissionRefusal('AUTONOMOUS_ADMISSION_AMBIGUOUS', 'Repository-only admission requires one closed executable interpretation. Multiple roots, state, external boundaries, or unresolved semantics enter measured discovery rather than an arbitrary launch.', { nextAction: 'measured-discovery', plan: compileMeasuredDiscoveryPlan(discovery) });
  const runtime = sourceRuntime[0], start = startCandidates[0];
  if (runtime.runtime === 'node') {
    // Node source has executable dependencies even when its entrypoint is a
    // single literal file. Only the conventional root npm lock is a closed
    // repository-only installation contract today. pnpm/yarn workspaces and
    // custom package-manager declarations retain their own semantics and go
    // through measured discovery rather than receiving a substituted install.
    const lock = Array.isArray(discovery.evidence) && discovery.evidence.some(item => item?.path === 'package-lock.json' && /^sha256:[a-f0-9]{64}$/.test(item.digest ?? ''));
    if (runtime.id !== 'node:package.json' || runtime.packageManager !== null || !lock) throw new AdmissionRefusal('NODE_LOCKED_SOURCE_LANE_REQUIRED', 'Repository-only Node admission requires one root package.json, no custom package-manager declaration, and a committed root package-lock.json; other Node layouts enter measured discovery.');
  }
  if (runtime.runtime === 'php') {
    // The PHP worker owns only the conventional root Composer-script shape.
    // Dependency-bearing Composer projects require a future validated
    // lock/install adapter. A script-only repository has no package-resolution
    // step for the worker to substitute or guess.
    if (runtime.id !== 'php:composer.json' || start.kind !== 'composer-script') throw new AdmissionRefusal('PHP_SOURCE_LANE_REQUIRED', 'Repository-only PHP admission requires one root composer.json and one literal Composer start script; other PHP layouts enter measured discovery.');
  }
  const declaration = { runtimeId: runtime.id, buildCandidateIds: builds.map(item => item.id), startCandidateId: start.id, stateResolutions: [...storage.stateResolutions],
    boundaryResolutions: [...unclassified.map(item => ({ id: item.id, mode: 'deny-egress-observe', contractDigest: digest(item) })), ...storage.boundaryResolutions, ...answered] };
  const admission = admitRepositoryDiscovery({ discovery, declaration });
  return Object.freeze({ kind: 'AutonomousRepositoryAdmission', version: 1, status: 'admitted', mode: 'repository-derived-source-lane', evidence: [{ runtimeId: runtime.id, startCandidateId: start.id, buildCandidateIds: declaration.buildCandidateIds }], declaration, admission });
}

/**
 * Admit one source target solely to observe an unresolved dependency through
 * the wrkr's private capture world.  This breaks the otherwise circular
 * requirement that a source image must exist before a dependency can be
 * learned, while withholding every product-world and certification right.
 */
export function deriveDependencyBootstrapAdmission({discovery, planSet, captureSchedule, targetRuntimeId, startCandidateId} = {}) {
  const verifiedPlans = verifyUniversalDependencyFabricPlanSet(planSet);
  const verifiedSchedule = verifyUniversalDependencyCaptureSchedule({discovery, planSet: verifiedPlans, schedule: captureSchedule});
  if (!plain(discovery) || discovery.kind !== 'RepositoryDiscovery' || discovery.status !== 'proposed' || !plain(discovery.capsule) || typeof targetRuntimeId !== 'string' || !targetRuntimeId) throw new AdmissionRefusal('DEPENDENCY_BOOTSTRAP_INPUT_INVALID','Pinned discovery, verified dependency schedules, and one target runtime are required');
  const plan = verifiedPlans.plans.find(item => item.target?.runtimeId === targetRuntimeId);
  const runtime = array(discovery.runtimeCandidates,'runtime candidates').find(item => item?.id === targetRuntimeId);
  if (!plan || !runtime || runtime.runtime !== plan.target.runtime) throw new AdmissionRefusal('DEPENDENCY_BOOTSTRAP_TARGET_INVALID','Bootstrap target must be one exact discovered runtime in the verified plan set');
  const jobs = verifiedSchedule.jobs.filter(job => job.targetRuntimeId === targetRuntimeId);
  if (!jobs.length) throw new AdmissionRefusal('DEPENDENCY_BOOTSTRAP_NOT_REQUIRED','A dependency bootstrap is only valid for a target with scheduled unresolved boundaries');
  const evidencePaths = new Set(array(runtime.evidence,'runtime evidence').map(item => item?.path).filter(item => typeof item === 'string'));
  const starts = array(discovery.startCandidates,'start candidates').filter(item => item?.redacted !== true && typeof command(item) === 'string' && array(item.evidence ?? [],'start evidence').some(evidence => evidencePaths.has(evidence?.path)));
  const builds = array(discovery.buildCandidates,'build candidates').filter(item => item?.redacted !== true && typeof command(item) === 'string' && array(item.evidence ?? [],'build evidence').some(evidence => evidencePaths.has(evidence?.path)));
  // A repository-native Dockerfile is itself the pinned build contract.  It
  // deliberately has no generated build command, unlike source-language
  // targets. Treat its matching image entrypoint as an exact zero-command
  // pair so dependency measurement can use the same worker materializer.
  const pairs = starts.map(start => ({start,build:builds.find(build => canonical(build.evidence ?? []) === canonical(start.evidence ?? [])) ?? null})).filter(pair => {
    if (pair.build !== null) return true;
    // A locked Node target has a complete worker-owned install step (`npm ci`,
    // or its declared pinned manager) in the materializer. A separate package
    // `build` script is optional: servers commonly expose several source
    // entrypoints such as backend, frontend, migration, and database helpers.
    // Schedule every exact start in its own private measurement world instead
    // of refusing the whole target or guessing one as the product command.
    if (runtime.runtime === 'node') return true;
    return runtime.runtime === 'container' && pair.start.kind === 'container-image-entrypoint' && pair.start.command === 'image-config-entrypoint';
  });
  const selectedPairs = startCandidateId === undefined ? pairs : pairs.filter(pair => pair.start.id === startCandidateId);
  if (selectedPairs.length !== 1 || (startCandidateId === undefined && pairs.length !== 1)) throw new AdmissionRefusal('DEPENDENCY_BOOTSTRAP_COMMAND_AMBIGUOUS','Bootstrap source execution requires one exact source-bound start/build pair. Multiple pairs are emitted by the bootstrap schedule for separate private measurements.');
  const {start,build} = selectedPairs[0];
  const body = {
    kind:'DependencyBootstrapExecutionCapsule',version:1,executionStatus:'measurement-bootstrap',source:discovery.capsule.source,discoveryDigest:discovery.capsule.discoveryDigest,
    runtime:{id:runtime.id,runtime:runtime.runtime},build:build ? [{id:build.id,kind:build.kind,command:command(build)}] : [],start:{id:start.id,kind:start.kind,command:command(start)},state:[],boundaries:[],
    measurement:{captureScheduleDigest:verifiedSchedule.digest,planSetDigest:verifiedPlans.digest,targetRuntimeId,startCandidateId:start.id,jobDigests:jobs.map(job=>sha(canonical(job))).sort(),network:'private-recorder-only',productExecution:false,certification:false},materializations:[],
  };
  const capsule=Object.freeze({...body,digest:digest(body)});
  return Object.freeze({kind:'DependencyBootstrapAdmission',version:1,status:'admitted-for-private-measurement',runnable:false,executionStatus:capsule.executionStatus,capsule});
}

export function verifyDependencyBootstrapAdmission({discovery, planSet, captureSchedule, targetRuntimeId, admission} = {}) {
  const expected=deriveDependencyBootstrapAdmission({discovery,planSet,captureSchedule,targetRuntimeId,startCandidateId:admission?.capsule?.measurement?.startCandidateId});
  if (!plain(admission) || canonical(admission)!==canonical(expected)) throw new AdmissionRefusal('DEPENDENCY_BOOTSTRAP_ADMISSION_MISMATCH','Bootstrap admission is not the exact private-measurement admission for its pinned discovery and capture schedule');
  return expected;
}

/** Enumerate every unambiguous source-bound entrypoint for a target. Each
 * candidate gets a separate private world; this schedule never chooses one
 * migration/seed/server command as the product by convention. */
export function compileDependencyBootstrapAdmissionSchedule({discovery,planSet,captureSchedule,targetRuntimeId} = {}) {
  const plans=verifyUniversalDependencyFabricPlanSet(planSet), schedule=verifyUniversalDependencyCaptureSchedule({discovery,planSet:plans,schedule:captureSchedule});
  const runtime=array(discovery?.runtimeCandidates,'runtime candidates').find(item=>item?.id===targetRuntimeId);
  if(!runtime||!plans.plans.some(plan=>plan.target?.runtimeId===targetRuntimeId)||!schedule.jobs.some(job=>job.targetRuntimeId===targetRuntimeId)) throw new AdmissionRefusal('DEPENDENCY_BOOTSTRAP_TARGET_INVALID','Bootstrap schedule requires one target with both fabric and capture work');
  const evidencePaths=new Set(array(runtime.evidence,'runtime evidence').map(item=>item?.path).filter(item=>typeof item==='string'));
  const starts=array(discovery.startCandidates,'start candidates').filter(item=>item?.redacted!==true&&typeof command(item)==='string'&&array(item.evidence??[],'start evidence').some(evidence=>evidencePaths.has(evidence?.path))).sort((left,right)=>left.id.localeCompare(right.id));
  const admissions=starts.map(start=>deriveDependencyBootstrapAdmission({discovery,planSet:plans,captureSchedule:schedule,targetRuntimeId,startCandidateId:start.id}));
  if(!admissions.length) throw new AdmissionRefusal('DEPENDENCY_BOOTSTRAP_COMMAND_AMBIGUOUS','No source-bound start/build pair is available for private dependency measurement');
  const body={kind:'DependencyBootstrapAdmissionSchedule',version:1,status:'scheduled',source:plans.source,planSetDigest:plans.digest,captureScheduleDigest:schedule.digest,targetRuntimeId,admissions};
  return Object.freeze({...body,digest:digest(body)});
}

export function verifyDependencyBootstrapAdmissionSchedule({discovery,planSet,captureSchedule,targetRuntimeId,schedule} = {}) {
  const expected=compileDependencyBootstrapAdmissionSchedule({discovery,planSet,captureSchedule,targetRuntimeId});
  if(!plain(schedule)||canonical(schedule)!==canonical(expected)) throw new AdmissionRefusal('DEPENDENCY_BOOTSTRAP_SCHEDULE_MISMATCH','Bootstrap schedule is not the complete source-derived private-measurement schedule for its pinned dependency plan');
  return expected;
}

/**
 * A repository may intentionally contain several independently deployable
 * Docker targets.  They are not competing guesses at one application: each
 * committed Dockerfile is a separately pinned source contract whose runtime
 * topology is measured after materialization.  Return one admission per
 * exact Dockerfile instead of forcing a caller to collapse a monorepo into an
 * arbitrary root process.
 */
export function deriveDockerfileTargetAdmissions(discovery) {
  if (!plain(discovery) || discovery.kind !== 'RepositoryDiscovery' || discovery.status !== 'proposed' || discovery.runnable !== false || !plain(discovery.capsule)) throw new AdmissionRefusal('INVALID_DISCOVERY', 'Only an unmodified proposed repository discovery may produce Dockerfile target admissions');
  const starts = index(discovery.startCandidates, 'start candidates');
  const targets = array(discovery.runtimeCandidates, 'runtime candidates')
    .filter(runtime => runtime?.runtime === 'container' && typeof runtime.id === 'string' && /^container:(.+)$/.test(runtime.id))
    .map(runtime => {
      const dockerfile = runtime.id.slice('container:'.length);
      const startCandidateId = `container-entrypoint:${dockerfile}`;
      const start = starts.get(startCandidateId);
      if (!start || start.kind !== 'container-image-entrypoint' || start.command !== 'image-config-entrypoint') return null;
      const declaration = { runtimeId: runtime.id, buildCandidateIds: [], startCandidateId, stateResolutions: [], boundaryResolutions: [] };
      const admission = admitRepositoryDiscovery({ discovery, declaration });
      return Object.freeze({ kind: 'DockerfileTargetAdmission', version: 1, status: 'admitted', target: { dockerfile, runtimeId: runtime.id, startCandidateId }, declaration, admission });
    })
    .filter(Boolean)
    .sort((left, right) => left.target.dockerfile.localeCompare(right.target.dockerfile));
  if (!targets.length) throw new AdmissionRefusal('DOCKERFILE_TARGET_UNAVAILABLE', 'Repository discovery has no complete Dockerfile target candidates');
  return Object.freeze(targets);
}

/** Narrow promotion for the one-source/one-literal-provider lane.  The
 * provider contract remains an explicit content-addressed input; this helper
 * merely removes the arbitrary manual selection when discovery is singular. */
export function deriveLiteralNodeProviderAdmission(discovery, { providerContractDigest } = {}) {
  if (typeof providerContractDigest !== 'string' || !/^sha256:[a-f0-9]{64}$/i.test(providerContractDigest)) throw new AdmissionRefusal('LITERAL_PROVIDER_CONTRACT_REQUIRED', 'A content-addressed provider contract is required');
  if (!plain(discovery) || discovery.kind !== 'RepositoryDiscovery' || discovery.status !== 'proposed' || discovery.runnable !== false) throw new AdmissionRefusal('INVALID_DISCOVERY', 'Only an unmodified proposed discovery may enter the literal provider lane');
  const runtimes=array(discovery.runtimeCandidates,'runtime candidates'), starts=array(discovery.startCandidates,'start candidates'), builds=array(discovery.buildCandidates,'build candidates'), states=array(discovery.stateCandidates,'state candidates'), boundaries=array(discovery.boundaryCandidates,'boundary candidates'), uncertainties=array(discovery.uncertainties,'uncertainties');
  const runtime=runtimes[0], start=starts[0], boundary=boundaries[0];
  const locked=Array.isArray(discovery.evidence)&&discovery.evidence.some(item=>item?.path==='package-lock.json'&&/^sha256:[a-f0-9]{64}$/i.test(item.digest??''));
  if (runtimes.length!==1 || runtime?.runtime!=='node' || runtime.id!=='node:package.json' || runtime.packageManager!==null || starts.length!==1 || start?.id!=='npm:package.json:start' || builds.length>1 || states.length || boundaries.length!==1 || boundary?.semantics!=='static-literal-http-request' || boundary.confidence!=='high' || !Array.isArray(boundary.evidence) || boundary.evidence.length!==1 || typeof boundary.evidence[0]?.origin!=='string' || typeof boundary.evidence[0]?.method!=='string' || typeof boundary.evidence[0]?.pathTemplate!=='string' || uncertainties.length || !locked) throw new AdmissionRefusal('LITERAL_NODE_PROVIDER_ADMISSION_AMBIGUOUS', 'Literal Node provider admission requires exactly one locked root Node runtime, root start script, high-confidence literal HTTP boundary, no state, build ambiguity, or uncertainty.', { nextAction:'measured-discovery', plan:compileMeasuredDiscoveryPlan(discovery) });
  const declaration={runtimeId:runtime.id,buildCandidateIds:builds.map(item=>item.id),startCandidateId:start.id,stateResolutions:[],boundaryResolutions:[{id:boundary.id,mode:'model',contractDigest:providerContractDigest}]};
  const admission=admitRepositoryDiscovery({discovery,declaration});
  return Object.freeze({kind:'AutonomousRepositoryAdmission',version:1,status:'admitted',mode:'literal-node-provider-source-lane',evidence:[{runtimeId:runtime.id,startCandidateId:start.id,boundaryId:boundary.id,providerContractDigest}],declaration,admission});
}

/** Reviewer-owned semantic admission. This has no target image, Dockerfile,
 * Compose, or Pack field: compute adapters materialize the capsule later. */
/** Select only the start candidate that runs the entry file named by a
 * reviewed CLI proof, for any runtime the materializer supports. This is a
 * scoped invocation, not a claim that the repository has one application. A
 * repository whose one application owns the entry is admitted as usual. */
/**
 * The state and boundary candidates of a repository discovery that an
 * admitted storage world answers: the data clients of exactly the engines it
 * runs (by provider), the compose services that declare those engines, and the
 * coarse per-manifest data client only when the world cuts every store storage
 * discovery proved. Each is resolved in mode `storage-engine`, bound to the
 * world's admission digest; anything else stays unresolved.
 */
export function storageWorldResolutions(discovery, storageWorld) {
  if (!storageWorld) return { stateResolutions: [], boundaryResolutions: [] };
  if (!plain(storageWorld) || !/^sha256:[a-f0-9]{64}$/.test(storageWorld.digest ?? '') || !Array.isArray(storageWorld.engines) || typeof storageWorld.complete !== 'boolean') throw new AdmissionRefusal('INVALID_STORAGE_WORLD', 'A storage world resolution needs its admission digest and engines');
  const engines = new Set(storageWorld.engines.map(item => item.engine)), services = new Set(storageWorld.engines.flatMap(item => item.services ?? []));
  const sql = ['postgres', 'mysql', 'sqlite'].some(engine => engines.has(engine));
  const providers = { pg: 'postgres', postgres: 'postgres', mysql: 'mysql', mongodb: 'mongodb', mongoose: 'mongodb', redis: 'redis', ioredis: 'redis', amqplib: 'rabbitmq', kafkajs: 'kafka', sqlite: 'sqlite' };
  const answers = candidate => {
    const id = String(candidate.id);
    const compose = /^compose-(?:state|image):[^:]+:(.+)$/.exec(id);
    if (compose) return services.has(compose[1]);
    const provider = /^(?:go-state|go-data-boundary|package|package-state|unmodelled-protocol):.+:([^:]+)$/.exec(id)?.[1];
    if (provider !== undefined) return ['prisma', 'typeorm', 'sequelize'].includes(provider) ? sql : engines.has(providers[provider] ?? provider);
    if (/^python-(?:state|dependency):/.test(id)) return storageWorld.complete && engines.size > 0;
    return false;
  };
  const resolve = candidates => array(candidates, 'candidates').filter(answers).map(candidate => ({ id: candidate.id, mode: 'storage-engine', contractDigest: storageWorld.digest }));
  return { stateResolutions: resolve(discovery.stateCandidates), boundaryResolutions: resolve(discovery.boundaryCandidates) };
}

export function deriveRepositoryScriptAdmission(discovery, {sourcePath, runtimeId, storageWorld} = {}) {
  if (!plain(discovery) || discovery.kind !== 'RepositoryDiscovery' || discovery.status !== 'proposed') throw new AdmissionRefusal('INVALID_DISCOVERY', 'Script admission requires pinned source discovery');
  if (typeof sourcePath !== 'string' || !sourcePath || sourcePath.startsWith('/') || sourcePath.split('/').includes('..')) throw new AdmissionRefusal('INVALID_SCRIPT_ENTRY', 'Script admission requires a repository-relative entry file');
  const starts = array(discovery.startCandidates, 'start candidates').filter(item => startRunsEntry(item, sourcePath));
  if (!starts.length) return deriveAutonomousAdmission(discovery);
  if (starts.length !== 1) throw new AdmissionRefusal('SCRIPT_ENTRY_OWNER_AMBIGUOUS', 'Reviewed CLI entry is run by more than one committed start command');
  const start = starts[0];
  const evidence = new Set(start.evidence.map(item => item.path));
  const runtimes = array(discovery.runtimeCandidates, 'runtime candidates').filter(item => item.evidence.some(part => evidence.has(part.path)) && (runtimeId === undefined || item.id === runtimeId));
  if (runtimes.length !== 1) throw new AdmissionRefusal('SCRIPT_ENTRY_OWNER_AMBIGUOUS', 'Reviewed CLI entry must have one source-bound runtime owner');
  const runtime = runtimes[0];
  const paths = new Set(runtime.evidence.map(item => item.path));
  const startPaths = new Set([...evidence].filter(item => !paths.has(item)));
  // A build belongs to this entry when it shares the start's own evidence
  // (for example the Go main package), else when it is anchored to the runtime.
  const owned = discovery.buildCandidates.filter(item => item.evidence.some(part => startPaths.has(part.path)));
  const builds = runtime.runtime === 'python' ? discovery.buildCandidates.filter(item => item.kind === 'python-project-install-observed' && item.evidence.some(part => paths.has(part.path)))
    : owned.length ? owned : discovery.buildCandidates.filter(item => item.evidence.some(part => paths.has(part.path)));
  // Data clients an admitted storage world runs as owned engines are resolved by it.
  const storage = runtime.runtime === 'container' ? {stateResolutions: [], boundaryResolutions: []} : storageWorldResolutions(discovery, storageWorld);
  // A reviewed script runs in a process world, which always has no network
  // (or, composed, only the network world's gateway, which records every
  // escape): a dependency discovery could not classify can never be reached
  // there, only observed failing. It is resolved as deny-egress observation;
  // every other boundary, uncertainty or state candidate still refuses.
  const storageResolved = new Set(storage.boundaryResolutions.map(item => item.id));
  const unclassified = discovery.boundaryCandidates.filter(item => !storageResolved.has(item.id) && item.kind === 'sdk-dependency' && item.semantics === 'runtime-classification-required');
  if ((runtime.runtime === 'python' ? builds.length !== 1 : builds.length > 1) || discovery.uncertainties.length || discovery.stateCandidates.length !== storage.stateResolutions.length || discovery.boundaryCandidates.length !== storage.boundaryResolutions.length + unclassified.length)
    throw new AdmissionRefusal('SCRIPT_ENTRY_BOUNDARIES_UNRESOLVED', 'Reviewed CLI source still has unresolved build, state or external boundaries');
  const declaration = {runtimeId: runtime.id, buildCandidateIds: builds.map(item => item.id), startCandidateId: start.id, stateResolutions: storage.stateResolutions, boundaryResolutions: [...storage.boundaryResolutions, ...unclassified.map(item => ({id: item.id, mode: 'deny-egress-observe', contractDigest: digest(item)}))]};
  return Object.freeze({kind: 'RepositoryScriptAdmission', version: 2, status: 'admitted', mode: `source-bound-${runtime.runtime}-entry`, declaration, admission: admitRepositoryDiscovery({discovery, declaration})});
}

/** Whether a discovered start command runs exactly this committed entry file. */
function startRunsEntry(candidate, entry) {
  const evidence = Array.isArray(candidate?.evidence) ? candidate.evidence.map(item => item?.path).filter(item => typeof item === 'string') : [];
  const directory = file => file.includes('/') ? file.slice(0, file.lastIndexOf('/')) : '.';
  const within = (root, file) => root === '.' || file.startsWith(`${root}/`);
  switch (candidate?.kind) {
    case 'python-package-script': return candidate.id === `python-script:${entry}`;
    case 'go-module-executable': return entry.endsWith('.go') && evidence.some(file => file.endsWith('.go') && directory(file) === directory(entry));
    case 'rust-package-binary': return evidence.some(file => file.endsWith('Cargo.toml') && within(directory(file) === '.' ? 'src' : `${directory(file)}/src`, entry)) && entry.endsWith('.rs');
    case 'jvm-plain-main': case 'jvm-maven-jar': return evidence.includes(entry);
    case 'dotnet-assembly': return entry.endsWith('.cs') && evidence.some(file => /\.(?:cs|fs)proj$/u.test(file) && within(directory(file), entry));
    case 'ruby-root-app': return entry === 'app.rb';
    case 'ruby-procfile-script': return evidence.includes(entry) && entry.endsWith('.rb');
    case 'composer-script': return typeof candidate.command === 'string' && new RegExp(`^php\\s+(?:\\./)?${entry.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}(?:\\s|$)`, 'u').test(candidate.command);
    case 'npm-script': return /\.(?:[cm]?js|[cm]?ts)$/u.test(entry) && evidence.some(file => file.endsWith('package.json') && within(directory(file), entry)) && /:start$/u.test(candidate.id ?? '');
    case 'container-image-entrypoint': return candidate.id === `container-entrypoint:${entry}`;
    default: return false;
  }
}

/** A service proof may select an exact committed main package. Other build
 * tools and UI roots remain in discovery, but are not confused with this
 * reviewed process. No state or external authority is thereby certified. */
/**
 * The outside API boundaries of a discovery that an admitted network world
 * answers: every one must be a high-confidence literal HTTP(S) client call to
 * an authority the world serves. Each resolves as a model whose contract is
 * the world's answer for those authorities. Boundaries another tier resolved
 * (`resolved`, a storage world's data clients) are not its to answer; any
 * other one leaves the discovery unresolved.
 */
function networkWorldBoundaryResolutions(discovery, answered, resolved = new Set()) {
  if (answered === undefined) return null;
  if (!plain(answered) || !Array.isArray(answered.hostnames) || !answered.hostnames.length || answered.hostnames.some(name => typeof name !== 'string' || !name)) throw new AdmissionRefusal('INVALID_NETWORK_WORLD_ANSWER', 'Answered boundaries name the authorities an admitted network world serves');
  const hostnames = new Set(answered.hostnames), boundaries = array(discovery.boundaryCandidates, 'boundary candidates').filter(item => !resolved.has(item?.id));
  if (!boundaries.length || boundaries.some(item => item?.kind !== 'third-party-api-client' || item.semantics !== 'static-literal-http-request' || item.confidence !== 'high' || !hostnames.has(item.target))) return null;
  const contractDigest = digest({kind: 'WorldsNetworkWorldAnswer', version: 1, hostnames: [...hostnames].sort()});
  return boundaries.map(item => ({id: item.id, mode: 'model', contractDigest}));
}

export function deriveSourceEntrypointAdmission(discovery, {sourcePath, runtimeId, storageWorld, networkWorldAnswers} = {}) {
  if (!plain(discovery) || discovery.kind !== 'RepositoryDiscovery' || discovery.status !== 'proposed') throw new AdmissionRefusal('INVALID_DISCOVERY', 'Entrypoint admission requires pinned source discovery');
  const starts = discovery.startCandidates.filter(item => item.kind === 'go-module-executable' && item.evidence.some(part => part.path === sourcePath));
  if (starts.length !== 1) throw new AdmissionRefusal('SOURCE_ENTRYPOINT_AMBIGUOUS', 'Reviewed service entrypoint must identify one committed main package');
  const start = starts[0], paths = new Set(start.evidence.map(item => item.path));
  const runtimes = discovery.runtimeCandidates.filter(item => item.runtime === 'go' && item.evidence.some(part => paths.has(part.path)) && (runtimeId === undefined || item.id === runtimeId));
  const builds = discovery.buildCandidates.filter(item => item.kind === 'go-build' && item.evidence.some(part => part.path === sourcePath));
  // This lane builds the selected Go main package with the wrkr's own
  // recipe. A separate repository Dockerfile is not an input to that build,
  // so its source-local uncertainties cannot block this entrypoint. Bind the
  // exception to the Dockerfile component's exact source digest; mixed,
  // missing, or selected evidence still blocks admission.
  const selectedPaths = new Set([sourcePath, ...start.evidence.map(item => item.path), ...runtimes.flatMap(item => item.evidence.map(part => part.path)), ...builds.flatMap(item => item.evidence.map(part => part.path))]);
  const separateDockerfileEvidence = new Set(discovery.components.filter(item => item.kind === 'container-build-evidence')
    .flatMap(item => item.evidence).filter(part => !selectedPaths.has(part.path)).map(part => `${part.path}\0${part.digest}`));
  const separateDockerfileUncertainty = item => Array.isArray(item?.evidence) && item.evidence.length > 0
    && item.evidence.every(part => typeof part?.path === 'string' && typeof part?.digest === 'string'
      && separateDockerfileEvidence.has(`${part.path}\0${part.digest}`));
  // A capped whole-repository provider scan is not a discovered provider and
  // never grants authority to contact one. Bind it as an explicit unresolved
  // boundary for the service session's existing deny-egress observation world.
  const otherUncertainties=discovery.uncertainties.filter(item=>item?.code!=='STATIC_PROVIDER_SOURCE_SCAN_CAPPED'&&!separateDockerfileUncertainty(item));
  // Data clients an admitted storage world runs as owned engines are resolved by it.
  const storage=storageWorldResolutions(discovery,storageWorld);
  const storageStates=new Set(storage.stateResolutions.map(item=>item.id)),storageBoundaries=new Set(storage.boundaryResolutions.map(item=>item.id));
  const remainingStates=discovery.stateCandidates.filter(item=>!storageStates.has(item.id));
  const stateCandidate=remainingStates.length===1?remainingStates[0]:null;
  const ownedState=stateCandidate&&runtimes.length===1&&embeddedStateContract(stateCandidate,runtimes[0]);
  // Outside APIs the proof's admitted network world answers are resolved boundaries, not unresolved evidence.
  const answered=networkWorldBoundaryResolutions(discovery,networkWorldAnswers,storageBoundaries)??[];
  if (runtimes.length !== 1 || builds.length !== 1 || otherUncertainties.length || (remainingStates.length&&!ownedState) || discovery.boundaryCandidates.length !== storageBoundaries.size + answered.length) throw new AdmissionRefusal('SOURCE_ENTRYPOINT_UNRESOLVED', 'Selected service still needs unambiguous build, state, or boundary evidence');
  const {discovery:scopedDiscovery,scanBoundaries}=deriveDenyEgressObservationDiscovery(discovery);
  const declaration = {runtimeId:runtimes[0].id,buildCandidateIds:builds.map(item=>item.id),startCandidateId:start.id,stateResolutions:[...(ownedState?[{id:stateCandidate.id,mode:'checkpoint',contractDigest:ownedState.digest}]:[]),...storage.stateResolutions],boundaryResolutions:[...scanBoundaries.map(item=>({id:item.id,mode:'deny-egress-observe',contractDigest:item.uncertaintyDigest})),...storage.boundaryResolutions,...answered]};
  return Object.freeze({kind:'SourceEntrypointAdmission',version:2,status:'admitted',mode:ownedState?'reviewed-main-package-owned-embedded-state':answered.length?'reviewed-main-package-network-world':scanBoundaries.length?'reviewed-main-package-deny-egress-observation':'reviewed-main-package',declaration,staticProviderScanCaps:scanBoundaries.map(({id,uncertaintyDigest})=>({id,uncertaintyDigest})),admission:admitRepositoryDiscovery({discovery:scopedDiscovery,declaration})});
}

// The declaration authorizes only a bounded runtime discovery of an owned
// data directory. It is not evidence that the application wrote there: the
// service session must independently discover, mount and observe that state.
export function embeddedStateContract(candidate,runtime) {
  if(!plain(candidate)||candidate.kind!=='embedded-database-state'||candidate.domain!=='sqlite'||!plain(runtime)||runtime.runtime!=='go'||typeof runtime.id!=='string'||!runtime.id.startsWith('go:'))return null;
  const manifest=runtime.id.slice(3);
  if(!array(candidate.evidence??[],'embedded state evidence').some(item=>item?.path===manifest))return null;
  const body={kind:'WorldsOwnedEmbeddedStateContract',version:1,candidateId:candidate.id,candidateDigest:digest(candidate),runtimeId:runtime.id,discovery:'bounded-image-cli-help',baseline:'fresh-private-volume',checkpoint:'stopped-service-volume',egress:'deny'};
  return {...body,digest:digest(body)};
}

// Keep the synthetic boundary derivation in one place. The materializer
// independently re-admits the selected declaration from original discovery,
// so it must reconstruct exactly the same bounded view rather than trusting a
// caller-carried synthetic candidate.
export function deriveDenyEgressObservationDiscovery(discovery) {
  const scanCaps=array(discovery?.uncertainties,'discovery uncertainties').filter(item=>item?.code==='STATIC_PROVIDER_SOURCE_SCAN_CAPPED');
  const scanBoundaries=scanCaps.map(item=>({id:`uncertainty:${item.code}:${digest(item).slice(7,19)}`,kind:'worlds-static-provider-scan-cap',semantics:'static-provider-scan-incomplete',confidence:'unknown',evidence:item.evidence??[],uncertaintyDigest:digest(item)}));
  return {discovery:scanBoundaries.length?{...discovery,boundaryCandidates:[...array(discovery.boundaryCandidates,'boundary candidates'),...scanBoundaries]}:discovery,scanBoundaries};
}

export function admitRepositoryDiscovery({discovery,declaration}={}) {
  if (!plain(discovery) || discovery.kind!=='RepositoryDiscovery' || discovery.status!=='proposed' || discovery.runnable!==false || !plain(discovery.capsule)) throw new AdmissionRefusal('INVALID_DISCOVERY','Only an unmodified proposed repository discovery may be admitted');
  fields(declaration,['runtimeId','buildCandidateIds','startCandidateId','stateResolutions','boundaryResolutions'],'Reviewed declaration');
  const runtime=selected(index(discovery.runtimeCandidates,'runtime candidates'),declaration.runtimeId,'runtime');
  // A committed Dockerfile is an exact executable source contract, but a
  // monorepo-wide static scan cannot establish which unrelated dependencies
  // its selected target will invoke. Permit source materialization and defer
  // behavioral boundary closure to the measured world. This never certifies
  // an unknown protocol: runtime observation and the wrkr boundary admission
  // still require a validated model, recording, or explicit refusal.
  const runtimeBoundaryDiscovery = runtime.runtime === 'container';
  if (runtimeBoundaryDiscovery && (declaration.stateResolutions.length || declaration.boundaryResolutions.length)) throw new AdmissionRefusal('CONTAINER_RUNTIME_BOUNDARY_DECLARATION_FORBIDDEN','Repository-native Dockerfile materialization derives state and boundary closure from measured execution, not a static monorepo declaration');
  // For non-container adapters the selected command itself is the scoped
  // execution contract, so unsupported protocol candidates remain a strict
  // pre-build refusal rather than being silently treated as HTTP.
  const storageAnswered = new Set(array(declaration.boundaryResolutions, 'boundary resolutions').filter(item => item?.mode === 'storage-engine').map(item => item.id));
  const protocolRefusal = runtimeBoundaryDiscovery ? null : [...discovery.boundaryCandidates].filter(item => !storageAnswered.has(item.id)).map(refusalForUnmodelledProtocolBoundary).filter(Boolean).sort()[0];
  if (protocolRefusal) throw new AdmissionRefusal(protocolRefusal, 'Repository evidence requires a protocol family with no validated Universal Core v1 model');
  const builds=index(discovery.buildCandidates,'build candidates'), buildIds=array(declaration.buildCandidateIds,'build candidate IDs');
  if(new Set(buildIds).size!==buildIds.length)throw new AdmissionRefusal('INVALID_DECLARATION','Build candidate IDs must be unique');
  const build=buildIds.map(id=>selected(builds,id,'build'));
  const start=selected(index(discovery.startCandidates,'start candidates'),declaration.startCandidateId,'start');
  const state=runtimeBoundaryDiscovery ? [] : resolutions(declaration.stateResolutions,index(discovery.stateCandidates,'state candidates'),'state',['seed','checkpoint','branch','external-readonly','storage-engine']);
  const boundaryCandidates=index(discovery.boundaryCandidates,'boundary candidates');
  const boundaries=runtimeBoundaryDiscovery ? [] : resolutions(declaration.boundaryResolutions,boundaryCandidates,'boundary',['model','recording','real-canary','unsupported','deny-egress-observe','storage-engine']);
  const denyEgress=item=>item?.kind==='worlds-static-provider-scan-cap'||(item?.kind==='sdk-dependency'&&item.semantics==='runtime-classification-required');
  if(boundaries.some(item=>item.mode==='deny-egress-observe'&&!denyEgress(boundaryCandidates.get(item.id))))throw new AdmissionRefusal('INVALID_RESOLUTION','Deny-egress observation is reserved for a bounded static provider scan uncertainty or an unclassified dependency');
  if(boundaries.some(item=>item.mode==='unsupported'))throw new AdmissionRefusal('UNSUPPORTED_BOUNDARY','An unsupported dependency cannot be admitted to execution');
  const declarationBody={runtimeId:runtime.id,buildCandidateIds:build.map(item=>item.id),startCandidateId:start.id,stateResolutions:state,boundaryResolutions:boundaries},declarationDigest=digest(declarationBody);
  const body={kind:'ExecutionCapsule',version:1,executionStatus:'admitted',source:discovery.capsule.source,discoveryDigest:discovery.capsule.discoveryDigest,declarationDigest,runtime:{id:runtime.id,runtime:runtime.runtime},build:build.map(item=>({id:item.id,kind:item.kind,command:command(item)})),start:{id:start.id,kind:start.kind,command:command(start)},state,boundaries,materializations:[]};
  return {kind:'RepositoryAdmission',version:1,status:'admitted',runnable:true,executionStatus:'admitted',declarationDigest,capsule:{...body,digest:digest(body)}};
}

/** A reviewed module is an invocation scope, not an assertion that every
 * application in a monorepo has one launch or that its boundaries are closed. */
export function deriveRepositoryModuleAdmission(discovery, {repository,sourcePath,boundaryBindings=[]}={}) {
  if (!plain(discovery)||discovery.kind!=='RepositoryDiscovery'||discovery.status!=='proposed'||typeof sourcePath!=='string'||path.posix.isAbsolute(sourcePath)||sourcePath.split('/').includes('..')) throw new AdmissionRefusal('INVALID_MODULE_ADMISSION','Pinned module source is required');
  const revision=discovery.capsule.source.commit;
  const actual=execFileSync('git',['-C',repository,'rev-parse',revision+'^{tree}'],{encoding:'utf8'}).trim();
  if(actual!==discovery.capsule.source.tree)throw new AdmissionRefusal('MODULE_SOURCE_CHANGED','Module source tree differs from discovery');
  const closure=compileRepositoryModuleBuildClosure({repository,revision,entryPath:sourcePath,boundaryBindings});
  if(closure.kind!=='RepositoryModuleBuildClosure'||!Array.isArray(closure.externalImports))throw new AdmissionRefusal('MODULE_BUILD_CLOSURE_UNRESOLVED',closure.reason??'Module import closure unavailable');
  const locks=repositoryCompilerLockEvidence({repository,revision,entryPath:sourcePath});
  const manifests=locks.filter(item=>path.posix.basename(item.path)==='package.json').map(item=>({...item,json:JSON.parse(execFileSync('git',['-C',repository,'show',revision+':'+item.path],{encoding:'utf8',maxBuffer:1024**2}))}));
  const owner=manifests[0];
  if(!owner||owner.json.name!==closure.entryPackage)throw new AdmissionRefusal('MODULE_OWNER_UNRESOLVED','Module must have one nearest committed package');
  const ownerEvidence=discovery.evidence?.filter(item=>item.path===owner.path)??[];
  if(ownerEvidence.length!==1||ownerEvidence[0].digest!==owner.digest)throw new AdmissionRefusal('MODULE_OWNER_EVIDENCE_MISMATCH','Module owner must match one exact pinned discovery manifest');
  const runtimeMatches=discovery.runtimeCandidates.filter(item=>item.id==='node:'+owner.path);
  if(runtimeMatches.length>1||runtimeMatches.some(item=>item.runtime!=='node'||!item.evidence?.some(e=>e.path===owner.path&&e.digest===owner.digest)))throw new AdmissionRefusal('MODULE_RUNTIME_UNRESOLVED','Module package has conflicting discovered runtime evidence');
  // Process discovery intentionally filters library packages without launchers.
  // A closed explicit module invocation instead derives its Node identity from
  // its nearest pinned package; it does not invent an application start command.
  const runtime=runtimeMatches[0]??{id:'node:'+owner.path,runtime:'node'};
  const packageManager=manifests.find(item=>typeof item.json.packageManager==='string')?.json.packageManager??null;
  // The dependency-free lane is an owned toolchain, not permission to
  // disregard an explicit repository runtime. Unsupported ranges keep the
  // existing repository recipe path rather than guessing compatibility.
  const runtimeEvidence=[];
  for(const manifest of manifests){const declared=manifest.json.engines?.node;if(declared!==undefined&&declared!=='*'&&declared!=='24.15.0'&&declared!=='=24.15.0')throw new AdmissionRefusal('MODULE_BUILD_CLOSURE_UNRESOLVED','Repository Node declaration requires its own build lane');}
  let runtimeDirectory=path.posix.dirname(sourcePath);
  while(true){
    for(const name of ['.nvmrc','.node-version']){
      const file=runtimeDirectory==='.'?name:path.posix.join(runtimeDirectory,name);let bytes;
      try{bytes=execFileSync('git',['-C',repository,'show',revision+':'+file],{maxBuffer:4096,stdio:['ignore','pipe','pipe']});}catch(error){if(error.status===128)continue;throw error;}
      if(!/^(?:v)?24\.15\.0$/.test(bytes.toString('utf8').trim()))throw new AdmissionRefusal('MODULE_BUILD_CLOSURE_UNRESOLVED','Pinned Node declaration requires its own build lane');
      runtimeEvidence.push({path:file,digest:sha(bytes)});
    }
    if(runtimeDirectory==='.')break;runtimeDirectory=path.posix.dirname(runtimeDirectory);
  }
  const minimal=closure.packages.length===0&&closure.externalImports.length===0;
  if(!minimal)throw new AdmissionRefusal('MODULE_BUILD_CLOSURE_UNRESOLVED','Module requires the repository dependency build lane');
  const selection={sourcePath,boundaryBindings,ownerManifest:owner.path,packageManager,minimal,closure,compilerLockEvidence:locks,runtimeEvidence,ownedNodeVersion:'24.15.0'};
  const declaration={runtimeId:runtime.id,buildCandidateIds:[],startCandidateId:'module:'+sourcePath,stateResolutions:[],boundaryResolutions:[]};
  const declarationDigest=digest({declaration,selection});
  const body={kind:'ExecutionCapsule',version:1,executionStatus:'admitted',source:discovery.capsule.source,discoveryDigest:discovery.capsule.discoveryDigest,declarationDigest,runtime:{id:runtime.id,runtime:'node'},build:[],start:{id:declaration.startCandidateId,kind:'repository-module',command:'node'},state:[],boundaries:[],materializations:[]};
  const admission={kind:'RepositoryAdmission',version:1,status:'admitted',runnable:true,executionStatus:'admitted',declarationDigest,capsule:{...body,digest:digest(body)}};
  const result={kind:'RepositoryModuleAdmission',version:1,status:'admitted',declaration,selection,admission};
  return {...result,digest:digest(result)};
}
export function verifyRepositoryModuleAdmission(discovery, repository, value) {
  const expected=deriveRepositoryModuleAdmission(discovery,{repository,sourcePath:value?.selection?.sourcePath,boundaryBindings:value?.selection?.boundaryBindings});
  if(digest(value)!==digest(expected))throw new AdmissionRefusal('MODULE_ADMISSION_CHANGED','Module admission differs from independently derived source identity');
  return expected.admission;
}
