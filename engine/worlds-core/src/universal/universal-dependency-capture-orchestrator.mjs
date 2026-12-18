import {createHash} from 'node:crypto';
import {
  verifyUniversalDependencyFabricPlanSet,
  verifyUniversalDependencyCaptureSchedule,
  resolveUniversalDependencyFabricPlan,
  deriveUniversalDependencyRuntimeBindings,
} from '@thewrkr/worlds-intake/core/universal-dependency-fabric';
import {learnUniversalDependencyFabricFromPrivateCaptures} from '@thewrkr/worlds-intake/core/protocol-capture-learning';
import {bootstrapDiscoveredProtocolCapture} from '@thewrkr/worlds-core/core/protocol-capture-bootstrap';
import {GRPC_REPLAY_ADMISSION_KEY_PURPOSE} from '@thewrkr/worlds-boundary/grpc/grpc-replay-gateway';
import {OPAQUE_TLS_REPLAY_ADMISSION_KEY_PURPOSE} from '@thewrkr/worlds-boundary/core/opaque-tls-replay';

const canonical = value => JSON.stringify(value, (_, item) => item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
const sha = value => `sha256:${createHash('sha256').update(canonical(value)).digest('hex')}`;
const plain = value => value && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
const id = value => typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_.:-]{0,127}$/.test(value);
const runtimeId = value => typeof value === 'string' && value.length > 0 && value.length <= 512 && !/[\u0000-\u001f\u007f]/.test(value);

function frontierReason(error) {
  const message = error instanceof Error ? error.message : String(error);
  if (/unique source-discovered|unambiguous bounded response|exactly one literal|statically discovered|No owned protocol collector/i.test(message)) return 'source-observation-insufficient';
  if (/Source target did not complete/i.test(message)) return 'source-execution-failed';
  if (/Recorder bootstrap allocation failed|runtime binding|TLS/i.test(message)) return 'private-recorder-allocation-failed';
  if (/capture artifact|admitted bootstrap execution|model/i.test(message)) return 'capture-admission-failed';
  return 'private-measurement-failed';
}

function contextsByRuntimeId(contexts) {
  if (!Array.isArray(contexts)) throw new Error('Worker-owned capture contexts are required');
  const result = new Map();
  for (const context of contexts) {
    if (!plain(context) || !runtimeId(context.targetRuntimeId) || !plain(context.target) || typeof context.repository !== 'string' || !context.repository || context.runtime?.secretStore !== context.secretStore || ['binding', 'responseBase64', 'transport', 'method'].some(key => key in context)) throw new Error('Each capture context must use one materialized target and the runtime-owned encrypted secret store');
    if (result.has(context.targetRuntimeId)) throw new Error('Capture contexts must have one entry per target runtime');
    result.set(context.targetRuntimeId, context);
  }
  return result;
}

function bindingObservation({fabric, receipt}) {
  const model = receipt.capture?.checkpoint ? receipt.capture : undefined;
  // The replay cell is selected by the admitted capture type. It is never a
  // caller/provider selection and the endpoint/CA pair came from source.
  const providerId = receipt.capture?.transport === 'grpc' ? 'grpc-replay' : 'opaque-tls-replay';
  const body = {
    kind: 'WorldsDependencyRuntimeBindingObservation', version: 1, status: 'observed',
    fabricDigest: fabric.digest, source: fabric.source, boundaryId: receipt.boundaryId,
    providerId, hostname: receipt.binding.hostname,
    configuration: receipt.binding.configuration, trust: receipt.binding.trust,
    privateNetwork: true, publicEgressDenied: true, cleanupVerified: receipt.cleanup === true,
  };
  if (!model || body.cleanupVerified !== true) throw new Error('Private capture receipt cannot create a runtime binding');
  return Object.freeze({...body, digest: sha(body)});
}

/**
 * Execute a complete pinned capture schedule using only worker-materialized
 * targets and worker-owned recorder coordinates.  It is the universal bridge
 * from discovery to learned replay: no SDK/vendor branch, public egress,
 * developer emulator image, or credential is accepted.  Any source ambiguity
 * becomes a signed frontier, never a fabricated model or a silent omission.
 */
export async function executeUniversalDependencyCaptureSchedule({discovery, planSet, schedule, contexts, checkpointDirectory} = {}) {
  const verifiedPlanSet = verifyUniversalDependencyFabricPlanSet(planSet);
  const verifiedSchedule = verifyUniversalDependencyCaptureSchedule({schedule, discovery, planSet: verifiedPlanSet});
  const byRuntime = contextsByRuntimeId(contexts);
  // A target without scheduled dependency work has an empty, already-complete
  // fabric. Requiring it to build an image merely to discover that fact wastes
  // CPU, memory, and registry traffic. Only targets with an owned capture job
  // receive a bootstrap context; every plan is still resolved below.
  const expectedTargets = new Set(verifiedSchedule.jobs.map(job => job.targetRuntimeId));
  if (byRuntime.size !== expectedTargets.size || [...expectedTargets].some(key => !byRuntime.has(key))) throw new Error('Every target with scheduled dependency capture needs one worker-owned capture context');

  const records = [], fabricResolutions = [], runtimeBindings = [], privateBindingObservations = [], privateFailures = [];
  for (const plan of verifiedPlanSet.plans) {
    const context = byRuntime.get(plan.target.runtimeId);
    const jobs = verifiedSchedule.jobs.filter(job => job.targetRuntimeId === plan.target.runtimeId);
    const captures = [], frontiers = [];
    for (const job of jobs) {
      const request = plan.requests.find(candidate => candidate.boundaryId === job.boundaryId);
      if (!request) throw new Error('Capture schedule selected a boundary absent from its pinned plan');
      if (job.lane !== 'private-protocol-capture') {
        frontiers.push({jobId: job.id, boundaryId: job.boundaryId, requestDigest: job.requestDigest, reason: 'bounded-runtime-classification-required'});
        continue;
      }
      try {
        const receipt = await bootstrapDiscoveredProtocolCapture({
          ...context, request, source: plan.source, discovery, plan, requestKey: context.requestKey ?? job.id,
        });
        if (!receipt.privateCapture) throw new Error('Owned capture handoff is unavailable');
        captures.push(receipt);
        records.push({jobId: job.id, boundaryId: job.boundaryId, status: 'captured', receipt});
      } catch (error) {
        const reason = frontierReason(error);
        privateFailures.push(Object.freeze({jobId: job.id, boundaryId: job.boundaryId, reason, message: String(error instanceof Error ? error.message : error).slice(0, 8192)}));
        frontiers.push({jobId: job.id, boundaryId: job.boundaryId, requestDigest: job.requestDigest, reason, failureDigest: sha({reason, message: error instanceof Error ? error.message : String(error)})});
        records.push({jobId: job.id, boundaryId: job.boundaryId, status: 'frontier', reason});
      }
    }
    const resolution = captures.length
      ? await learnUniversalDependencyFabricFromPrivateCaptures({plan, captures: captures.map(receipt => receipt.privateCapture), checkpointDirectory, key: captures.some(receipt => receipt.capture?.transport === 'grpc') ? context.secretStore.admissionKey(GRPC_REPLAY_ADMISSION_KEY_PURPOSE) : undefined, opaqueKey: captures.some(receipt => receipt.capture?.transport !== 'grpc') ? context.secretStore.admissionKey(OPAQUE_TLS_REPLAY_ADMISSION_KEY_PURPOSE) : undefined})
      : await resolveUniversalDependencyFabricPlan({plan, observations: [], checkpointDirectory});
    const observations = resolution.status === 'resolved' && resolution.resolved.length
      ? captures.map(receipt => bindingObservation({fabric: resolution, receipt}))
      : [];
    const bindings = observations.length
      ? deriveUniversalDependencyRuntimeBindings({fabric: resolution, observations})
      : [];
    fabricResolutions.push(resolution);
    runtimeBindings.push(...bindings);
    privateBindingObservations.push(...observations);
    for (const pending of resolution.pending) if (!frontiers.some(item => item.boundaryId === pending.boundaryId)) frontiers.push({boundaryId: pending.boundaryId, requestDigest: pending.requestDigest, reason: pending.nextAction});
    records.push({targetRuntimeId: plan.target.runtimeId, status: resolution.status === 'resolved' ? 'learned' : 'frontier', resolutionDigest: resolution.digest, learnedBoundaryCount: resolution.resolved.length, pendingBoundaryCount: resolution.pending.length, frontier: frontiers.sort((a,b) => a.boundaryId.localeCompare(b.boundaryId))});
  }
  const portableRecords = records.map(record => record.receipt ? {...record, receipt: Object.fromEntries(Object.entries(record.receipt))} : record);
  const status = fabricResolutions.every(resolution => resolution.status === 'resolved') ? 'learned' : 'frontier';
  const body = {
    kind: 'WorldsUniversalDependencyCaptureExecution', version: 1, status,
    source: verifiedSchedule.source, planSetDigest: verifiedPlanSet.digest, scheduleDigest: verifiedSchedule.digest,
    records: portableRecords, resolutions: fabricResolutions.map(resolution => ({targetRuntimeId: verifiedPlanSet.plans.find(plan => plan.digest === resolution.planDigest)?.target.runtimeId, digest: resolution.digest, status: resolution.status})).sort((a,b) => a.targetRuntimeId.localeCompare(b.targetRuntimeId)),
    runtimeBindings: runtimeBindings.map(binding => ({boundaryId: binding.boundaryId, hostname: binding.hostname, providerId: binding.providerId, observationDigest: binding.observationDigest})).sort((a,b) => a.boundaryId.localeCompare(b.boundaryId)),
    policy: {publicEgress: 'denied', developerSuppliedProviderConfiguration: 'forbidden', unknownDependency: 'explicit-frontier', learnedReuse: 'content-addressed-private-checkpoint'},
  };
  const execution = {...body, digest: sha(body)};
  // Replay material stays worker-private. Portable scheduling receipts expose
  // only identities; the next owned executor receives these sealed objects in
  // memory and never needs to reconstruct traffic or endpoints from logs.
  Object.defineProperty(execution, 'privateResolutions', {value: Object.freeze([...fabricResolutions]), enumerable: false, writable: false, configurable: false});
  Object.defineProperty(execution, 'privateBindingObservations', {value: Object.freeze(privateBindingObservations), enumerable: false, writable: false, configurable: false});
  Object.defineProperty(execution, 'privateFailures', {value: Object.freeze(privateFailures), enumerable: false, writable: false, configurable: false});
  return Object.freeze(execution);
}
