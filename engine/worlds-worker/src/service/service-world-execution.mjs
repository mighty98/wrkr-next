import {requireInstalledProcessControls} from '@thewrkr/worlds-worker/process/process-control-readiness';
import {randomBytes} from 'node:crypto';
import {setTimeout as waitForObservation} from 'node:timers/promises';
import {assuranceDigest as digest} from '@thewrkr/worlds-contracts/assurance-json';
import {admitServiceWorld, serviceInstanceDigest, serviceWorldDifferences, SERVICE_WORLD_LIMITS} from '@thewrkr/worlds-contracts/service-world';
import {composedTierReceipts, networkTier, storageTier} from '@thewrkr/worlds-contracts/world-composition';
import {storageAdmissionResolution} from '@thewrkr/worlds-worker/storage/storage-world';
import {redactServiceRequestAuth} from '@thewrkr/worlds-contracts/service-request-auth';
import {materializeRepositoryAssuranceRuntime} from '@thewrkr/worlds-worker/repository/repository-assurance-materialization';
import {committedCargoLock} from '@thewrkr/worlds-worker/network/network-world';
import {ensureOwnedProtocolRuntime} from '@thewrkr/worlds-worker/core/protocol-runtime';
import {processWorldGuests, requireRuntimeGuest, sealProcessWorldReceipt} from '@thewrkr/worlds-worker/process/process-world-runtime';
import {prepareServiceProcessWorld} from '@thewrkr/worlds-worker/service/service-process-world';
import {moduleTierInput} from '@thewrkr/worlds-contracts/module-tier';
import {moduleTierRunEvidence, prepareModuleTierGuest} from '@thewrkr/worlds-worker/module/module-tier-runtime';
import {createOwnedValues, createServiceRequester, expandTemplates, redactOwnedValues, serviceActions, serviceBatchEvidence, serviceLaunchControls, stage} from '@thewrkr/worlds-worker/assurance/repository-service-assurance-adapter';
import {admitServiceBatch} from '@thewrkr/worlds-contracts/service-batch';
import {runServiceBatch} from '@thewrkr/worlds-worker/service/service-batch-execution';

/**
 * Runs one http-service proof inside a service world: the service's process
 * world (env, files, clock, randomness, write-diff) composed with its network
 * world. the wrkr rediscovers the service entry's process inventory from
 * pinned source and admits the plan, its request clock and every other tier
 * as one service world before anything is built.
 *
 * The reviewed request sequence then runs against two fresh instances of the
 * service, each in a fresh copy of the same world: the same env, files,
 * clock schedule, random seed, credentials and outside stand-ins. Before
 * each request the wall clock is moved to that request's instant when the
 * schedule names one, and the guests' counters are read around every
 * request, so each request is a receipt segment with the reads it made.
 * Responses, write-diffs and outside calls of the two instances must agree;
 * otherwise the world is refused as nondeterministic and the differing
 * fields are named.
 */
export function validateServiceWorldInput(input) {
  const world = input.processWorld;
  if (!world || typeof world !== 'object' || Array.isArray(world) || Object.keys(world).sort().join(',') !== 'plan,requestClock') throw new Error('A service process world is a plan and its request clock');
  if (JSON.stringify(world).length > 2 * 1024 * 1024) throw new Error('Service process world exceeds its admission limit');
  // The process guest replaces the Go coverage build, and an embedded-state restart would start a process the world did not admit.
  if (input.goCoverage !== undefined || input.carrierDemand !== undefined || input.evaluationDemand !== undefined) throw new Error('A service process world cannot be combined with Go coverage observation');
  if (input.workflow?.some(action => action.kind === 'restart')) throw new Error('A service process world does not cover embedded-state restarts');
  // The world's own env cut is the service's environment; a second reviewed environment beside it would be unaccounted for.
  if (input.launchEnvironment !== undefined) throw new Error('A service process world owns the service environment and cannot add a launch environment');
  if (!Array.isArray(world.requestClock) || world.requestClock.length !== serviceActions(input).length) throw new Error('A service process world schedules the clock for exactly each request');
  if (input.batch !== undefined) admitServiceBatch(input.batch);
}

export async function executeServiceWorld({options, source, input, signal, admittedWorld, admittedStorage, moduleTier, sourceDigest, entrypoint}) {
  const {repositoryIntake, backend} = options;
  if (typeof repositoryIntake?.discoverProcessBoundaries !== 'function') throw new Error('A service process world requires the intake process-boundary discovery');
  const entryPath = input.entrypointPath ?? input.sourcePath;
  const {inventory, mechanisms, language} = repositoryIntake.discoverProcessBoundaries({source, entryPath});
  const admission = await stage('SERVICE_WORLD_ADMISSION_FAILED', async () => admitServiceWorld({process: {inventory, plan: input.processWorld.plan, mechanisms}, requestClock: input.processWorld.requestClock,
    tiers: [...(input.networkWorld === undefined ? [] : [networkTier({inventory: input.networkWorld.inventory, plan: input.networkWorld.plan})]), ...(input.storageWorld === undefined ? [] : [storageTier(input.storageWorld)]),
      // The module tier (already admitted beside its network and storage peers) is one more tier of the service world.
      ...(moduleTier ? [moduleTierInput({inventory: moduleTier.discovered.inventory, plan: input.moduleTier}, repositoryIntake.moduleAdapterRegistry())] : [])]}));
  if (moduleTier && admission.admissions.module.planDigest !== moduleTier.admitted.module.planDigest) throw new Error('The service world admitted another module plan than its module tier');
  const selectedControls = inventory.candidates.filter(candidate => admission.process.plan.cuts.some(cut => cut.candidateId === candidate.id));
  if(options.processControlPreinstalled) await requireInstalledProcessControls({backend,cacheDirectory:source.cacheDirectory,signal,language,needsGuest:true,
    random:mechanisms?.random === 'runtime-random',guid:selectedControls.some(candidate => candidate.operations?.includes('Guid.NewGuid'))});
  const runtime = await stage('SERVICE_MATERIALIZATION_FAILED', () => materializeRepositoryAssuranceRuntime({...options, source, sourcePath: entryPath, entrypointMode: input.entrypointPath !== undefined, runtimeId: input.runtimeId,
    ...(input.runtimeAssets ? {runtimeAssets: input.runtimeAssets} : {}), goProcessControl: language === 'go', denyEgressRuntime: true, ...(moduleTier?.build ? {moduleTier: moduleTier.build} : {}), ...(admittedStorage ? {storageWorld: storageAdmissionResolution(admittedStorage)} : {}), ...(admittedWorld ? {networkWorldAnswers: {hostnames: [...new Set(admittedWorld.routes.map(route => route.hostname))]}} : {}), signal}));
  // Each instance's session releases what it was handed; the image is released once, after the last instance.
  let released = false;
  const releaseImage = async () => { if (!released) { released = true; await runtime.releaseImage?.(); } };
  try {
    // A service world always installs the guest: an uncut clock or random read must be counted and named as an escape.
    const imageCommand = [...(runtime.imageConfig?.Entrypoint ?? []), ...(runtime.imageConfig?.Cmd ?? [])];
    const {shim, runtimeGuest: processGuest} = await stage('SERVICE_WORLD_GUEST_FAILED', () => processWorldGuests({backend, cacheDirectory: source.cacheDirectory, language, image: runtime.image, imageConfig: runtime.imageConfig, mechanisms, invocation: imageCommand, inventory, admission: admission.process, needsGuest: true, inspectOnly:options.processControlPreinstalled === true, buildResources:options.buildResources, allowNetwork: options.allowBuildNetwork === true, signal}));
    requireRuntimeGuest({inventory, admission: admission.process, runtimeGuest: processGuest, goProcessControl: runtime.goProcessControl});
    const moduleGuest = moduleTier ? await stage('MODULE_TIER_GUEST_FAILED', () => prepareModuleTierGuest(moduleTier, {source, runtime, options, imageConfig: runtime.imageConfig, backend, cacheDirectory: source.cacheDirectory, allowNetwork: options.allowBuildNetwork === true, signal})) : null;
    const {runtimeGuest, moduleRun} = joinModuleGuest(processGuest, moduleGuest);
    const world = await stage('PROCESS_WORLD_GUEST_UNINSTALLABLE', async () => prepareServiceProcessWorld({inventory, admission: admission.process, language, shim, runtimeGuest, imageCommand}));
    const {launchRepositoryServiceSession} = await import('@thewrkr/worlds-worker/repository/repository-service-session');
    // Both instances get the same owned credentials, trace context and world.
    const stateValues = createOwnedValues(input);
    const traceId = randomBytes(16).toString('hex'), traceparent = `00-${traceId}-${randomBytes(8).toString('hex')}-01`;
    const simulatorRuntime = admittedWorld ? await stage('NETWORK_WORLD_RUNTIME_FAILED', () => ensureOwnedProtocolRuntime({backend})) : null;
    const actions = serviceActions(input);
    const batch = input.batch === undefined ? null : admitServiceBatch(input.batch);
    const instances = [];
    for (let index = 0; index < SERVICE_WORLD_LIMITS.instances; index += 1) {
      const last = index === SERVICE_WORLD_LIMITS.instances - 1;
      instances.push(await runInstance({launchRepositoryServiceSession, options, source, input, signal, world, actions, stateValues, traceparent, traceId, primary: index === 0,
        runtime: {...runtime, releaseImage: last ? releaseImage : undefined},
        // The world's certificates must be valid at every instant the clock cut shows the service.
        networkWorld: admittedWorld ? {admitted: admittedWorld, simulatorRuntime, keys: options.networkWorld ?? {}, cargoLock: committedCargoLock(source),
          validAt: admission.process.plan.clock ? [admission.process.plan.clock.start, ...admission.requestClock.filter(Boolean)] : []} : undefined,
        storageWorld: admittedStorage ? {admitted: admittedStorage} : undefined, moduleRun, requestClock: admission.requestClock, batch}));
    }
    const [primary] = instances;
    if (new Set(instances.map(instance => instance.compared.digest)).size !== 1) {
      const differences = serviceWorldDifferences(instances[0].compared.value, instances[1].compared.value);
      throw Object.assign(new Error(`The service world is not deterministic: two fresh instances in the same world differed in ${differences.join(', ') || 'their observation'}. Something outside the admitted cuts reached the result.`),
        {code: 'SERVICE_WORLD_NONDETERMINISTIC', details: {kind: 'service-world-nondeterministic', differences: [...differences],
          random: instances.map(instance => ({calls: instance.control?.randomCalls ?? null, bytes: instance.control?.randomBytes ?? null,
            segments: instance.segments.map(segment => ({calls: segment.randomCalls ?? null, bytes: segment.randomBytes ?? null}))}))}});
    }
    const workdir = runtime.imageConfig?.WorkingDir || '/';
    const cuts = world.admission.plan.cuts.map(cut => ({...cut, candidate: inventory.candidates.find(candidate => candidate.id === cut.candidateId)}));
    const receipt = sealProcessWorldReceipt({inventory, admission: admission.process, cuts, observation: {writes: primary.observation.writes}, control: primary.control, workdir, runtimeGuest});
    const receipts = composedTierReceipts(admission.composition, {process: receipt, ...(primary.networkWorld ? {network: primary.networkWorld.receipt} : {}), ...(primary.storageWorld ? {storage: primary.storageWorld.receipt} : {}), ...(primary.module ? {module: primary.module.receipt} : {})});
    const serviceWorld = {kind: 'WorldsServiceWorldEvidence', version: 1, admissionDigest: admission.digest, inventory, plan: admission.process.plan, mechanisms, requestClock: [...admission.requestClock],
      receipt, observation: primary.observation, observationDigest: digest(primary.observation), segments: primary.segments, control: primary.control,
      instances: instances.map(instance => instance.instance), receipts: [...receipts]};
    const output = primary.output;
    const evidence = {telemetry: primary.telemetry, serviceWorld, ...(primary.networkWorld ? {networkWorld: primary.networkWorld} : {}), ...(primary.storageWorld ? {storageWorld: primary.storageWorld} : {}),
      // The module tier's own evidence and receipt set (its network and storage peers), as a service without a process world carries it.
      ...(primary.module ? moduleTierRunEvidence(moduleTier, moduleRun, primary.module, {...(primary.networkWorld ? {network: primary.networkWorld.receipt} : {}), ...(primary.storageWorld ? {storage: primary.storageWorld.receipt} : {})}) : {}),
      ...(input.auth === undefined ? {} : {requestAuth: redactServiceRequestAuth(input.auth)}), ...(primary.observationWindow ? {observationWindow: primary.observationWindow} : {}),
      source: source.revision, sourcePath: input.sourcePath, sourceDigest, ...(entrypoint ? {entrypoint} : {}), session: primary.session, traceId, outputDigest: digest(output),
      controlGuest: {digest: shim.digest, sourceDigest: shim.sourceDigest, architecture: shim.architecture}, ...(runtimeGuest ? {runtimeGuest: {kind: runtimeGuest.kind, digest: runtimeGuest.digest}} : {}), ...(runtime.goProcessControl ? {goProcessControl: runtime.goProcessControl} : {}),
      replica: {session: instances[1].session, cleanup: instances[1].cleanup}, cleanup: primary.cleanup,
      // The generated cases each instance ran after the reviewed requests: two outcomes per case, agreed or named.
      ...(batch ? {serviceBatch: serviceBatchEvidence(batch, instances.map(instance => instance.batch))} : {})};
    return {status: 'passed', traceIds: [traceId], output, outputDigest: digest(output), evidence, evidenceDigest: digest(evidence)};
  } finally { await releaseImage(); }
}

/** One fresh service instance in the world: launch, startup segment, each request as a segment, then writes, counters and outside calls. */
async function runInstance({launchRepositoryServiceSession, options, source, input, signal, world, actions, stateValues, traceparent, traceId, primary, runtime, networkWorld, storageWorld, moduleRun = null, requestClock, batch = null}) {
  const session = await stage('SERVICE_LAUNCH_FAILED', () => launchRepositoryServiceSession({...options, source, runtime, signal, telemetry: true, // The adapter's network-world capabilities are not a network world: each tier is passed explicitly.
    processWorld: world, networkWorld, storageWorld, ...(moduleRun ? {moduleTier: moduleRun} : {}),
    ...(input.port === undefined ? {} : {port: input.port}), ...serviceLaunchControls(input, stateValues)}));
  let result, cleanup;
  try {
    const counters = () => stage('SERVICE_WORLD_COUNTERS_FAILED', () => session.world.counters());
    const zero = {wallReads: 0, wallAnswers: 0, monotonicReads: 0, monotonicAnswers: 0, randomCalls: 0, randomBytes: 0};
    const segment = (phase, index, clock, before, after) => ({phase, index, clock, ...Object.fromEntries(Object.keys(zero).map(key => [key, after[key] - before[key]]))});
    const request = createServiceRequester({session, stateValues, traceparent, signal});
    let before = await counters();
    const segments = [segment('startup', null, null, zero, before)], outputs = [];
    for (let index = 0; index < actions.length; index += 1) {
      if (requestClock[index] !== null) { await stage('SERVICE_WORLD_CLOCK_FAILED', () => session.world.moveClock(requestClock[index])); before = await counters(); }
      outputs.push(await request(actions[index]));
      const after = await counters();
      segments.push(segment('request', index, requestClock[index], before, after));
      before = after;
    }
    const output = input.workflow ? {...outputs.at(-1), steps: outputs} : outputs[0];
    let observationWindow;
    if (input.postResponseObservationMs !== undefined) {
      const started = performance.now();
      await stage('SERVICE_OBSERVATION_INTERRUPTED', () => waitForObservation(input.postResponseObservationMs, undefined, {signal}));
      observationWindow = {kind: 'ServicePostResponseObservation', version: 1, requestedMs: input.postResponseObservationMs, elapsedMs: performance.now() - started, completionClaim: false};
    }
    const writes = await stage('SERVICE_WORLD_WRITES_FAILED', () => session.world.writes());
    const control = {...await counters()};
    const networkWorldEvidence = session.collectNetworkWorld ? await stage('NETWORK_WORLD_RECEIPT_FAILED', () => session.collectNetworkWorld()) : undefined;
    // Each instance's storage world is fresh and seeded the same; what its engines served and ended in must agree too.
    const storageWorldEvidence = session.collectStorageWorld ? await stage('STORAGE_WORLD_RECEIPT_FAILED', () => session.collectStorageWorld()) : undefined;
    const moduleCollected = session.collectModuleTier ? await stage('MODULE_TIER_RECEIPT_FAILED', () => session.collectModuleTier()) : undefined;
    const telemetry = primary ? await stage('SERVICE_TELEMETRY_FAILED', () => session.collectTrace(traceId, signal)) : undefined;
    // Generated cases run only once the reviewed requests' evidence is complete, so they never change it.
    const clockAt = requestClock.filter(Boolean).at(-1) ?? null;
    const batchRun = batch ? await stage('SERVICE_BATCH_FAILED', () => runServiceBatch({session, batch, stateValues, expand: expandTemplates, redact: redactOwnedValues, signal, clockAt})) : null;
    const observation = {outputDigest: digest(output), writes};
    // What must agree across instances: the responses, the files written, and every cut's calls and the coordinates each outside tier refused.
    const outside = networkWorldEvidence || storageWorldEvidence || moduleCollected ? {...(networkWorldEvidence ? {network: {cuts: networkWorldEvidence.receipt.cuts, escapes: networkWorldEvidence.receipt.escapes.map(escape => escape.coordinate)}} : {}),
      ...(storageWorldEvidence ? {storage: {cuts: storageWorldEvidence.receipt.cuts, escapes: storageWorldEvidence.receipt.escapes.map(escape => escape.coordinate)}} : {}),
      ...(moduleCollected ? {module: {cuts: moduleCollected.receipt.cuts, escapes: moduleCollected.receipt.escapes.map(escape => escape.coordinate)}} : {})} : null;
    const instance = {observationDigest: digest(observation), outsideDigest: outside ? digest(outside) : null};
    const compared = {output, writes, outside};
    result = {output, observation, segments, control, telemetry, batch: batchRun, networkWorld: networkWorldEvidence, storageWorld: storageWorldEvidence, module: moduleCollected, observationWindow, session: session.receipt,
      instance: {...instance, digest: serviceInstanceDigest(instance)}, compared: {value: compared, digest: serviceInstanceDigest(instance)}};
  } finally { cleanup = await session.close(); }
  return {...result, cleanup};
}

/**
 * One JVM or .NET process takes both the process guest and the module guest.
 * The module guest's launcher arguments join the process guest's (after the
 * `java` launcher), and an option variable both set (JAVA_TOOL_OPTIONS,
 * DOTNET_STARTUP_HOOKS) carries both values, so neither replaces the other.
 */
const JOINED_OPTIONS = Object.freeze({JAVA_TOOL_OPTIONS: ' ', DOTNET_STARTUP_HOOKS: ':'});
export function joinModuleGuest(runtimeGuest, moduleRun) {
  if (!moduleRun) return {runtimeGuest, moduleRun};
  let guest = runtimeGuest, run = moduleRun;
  if (run.arguments.length && guest?.attach === 'launcher-arguments') {
    guest = Object.freeze({...guest, arguments: Object.freeze([...guest.arguments, ...run.arguments])});
    run = Object.freeze({...run, arguments: Object.freeze([])});
  } else if (run.arguments.length && guest?.attach === 'java-tool-options') {
    run = Object.freeze({...run, arguments: Object.freeze([]), env: Object.freeze({...run.env, JAVA_TOOL_OPTIONS: run.arguments.join(' ')})});
  }
  const env = {...run.env};
  const joined = {};
  for (const [key, separator] of Object.entries(JOINED_OPTIONS))
    if (Object.hasOwn(env, key) && Object.hasOwn(guest?.env ?? {}, key)) { joined[key] = `${guest.env[key]}${separator}${env[key]}`; delete env[key]; }
  if (Object.keys(joined).length) {
    guest = Object.freeze({...guest, env: Object.freeze({...guest.env, ...joined}), ...(guest.stderrNotices ? {stderrNotices: Object.freeze(guest.stderrNotices.map(notice => notice.startsWith('Picked up JAVA_TOOL_OPTIONS: ') && joined.JAVA_TOOL_OPTIONS ? `Picked up JAVA_TOOL_OPTIONS: ${joined.JAVA_TOOL_OPTIONS}` : notice))} : {})});
    run = Object.freeze({...run, env: Object.freeze(env)});
  }
  return {runtimeGuest: guest, moduleRun: run};
}
