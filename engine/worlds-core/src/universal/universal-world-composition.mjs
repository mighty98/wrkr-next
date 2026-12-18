import { createHash } from 'node:crypto';
import {readFile, rm} from 'node:fs/promises';
import { compileWorkloadPack } from '@thewrkr/worlds-core/core/workload';
import { verifyProviderPlan } from '@thewrkr/worlds-contracts/provider-contract';
import { deriveUniversalDependencyRuntimeBindings, verifyUniversalDependencyFabricResolution } from '@thewrkr/worlds-intake/core/universal-dependency-fabric';
import {ownedProtocolRuntimeCommand, verifyOwnedProtocolRuntime} from '@thewrkr/worlds-worker/core/protocol-runtime';
import {createOwnedTlsMaterial} from '@thewrkr/worlds-boundary/core/owned-tls';
import {loadGrpcReplayCheckpoint} from '@thewrkr/worlds-boundary/grpc/grpc-replay-checkpoint-store';
import {GRPC_REPLAY_ADMISSION_KEY_PURPOSE} from '@thewrkr/worlds-boundary/grpc/grpc-replay-gateway';
import {loadOpaqueTlsReplayCheckpoint} from '@thewrkr/worlds-boundary/core/opaque-tls-replay-checkpoint-store';
import {OPAQUE_TLS_REPLAY_ADMISSION_KEY_PURPOSE} from '@thewrkr/worlds-boundary/core/opaque-tls-replay';

const sha = value => `sha256:${createHash('sha256').update(JSON.stringify(value, (_, entry) => entry && typeof entry === 'object' && !Array.isArray(entry) ? Object.fromEntries(Object.keys(entry).sort().map(key => [key, entry[key]])) : entry)).digest('hex')}`;
const hash = value => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/i.test(value);
const plain = value => value && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
const id = value => typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_.:-]{0,127}$/.test(value);
// A discovery identity may contain a scoped package (for example
// `unmodelled-protocol:pkg:@scope/sdk`). `@` is data here, never a path escape.
const boundaryId = value => typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_.:@/-]{0,511}$/.test(value) && !value.split('/').includes('..');
const image = value => typeof value === 'string' && /^(?:[A-Za-z0-9._:/-]+@)?sha256:[a-f0-9]{64}$/.test(value);
const hostname = value => typeof value === 'string' && /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(value) ? value.toLowerCase() : null;
const envName = value => typeof value === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(value);
const secretRef = value => typeof value === 'string' && /^pwsecret:v1:[a-f0-9-]{36}$/.test(value);

/**
 * Move private replay artifacts into short-lived, world-scoped secret handles.
 * The fabric itself remains portable: it keeps content identities only, while
 * checkpoints, TLS private keys, and cache paths remain local to the worker.
 */
export async function prepareUniversalDependencyProtocolSecrets({ fabric, bindingObservations, checkpointDirectory, secretStore, secretScope, tlsDirectory, worldId } = {}) {
  fabric = verifyUniversalDependencyFabricResolution(fabric);
  if (fabric.status !== 'resolved' || typeof checkpointDirectory !== 'string' || !checkpointDirectory || !secretStore || typeof secretStore.put !== 'function' || !plain(secretScope) || typeof tlsDirectory !== 'string' || !tlsDirectory || !id(worldId)) throw new Error('Resolved fabric, owned checkpoint/TLS directories, secret store, scope, and world identity are required');
  const bindings = deriveUniversalDependencyRuntimeBindings({fabric, observations: bindingObservations});
  const resolved = new Map(fabric.resolved.map(item => [item.boundaryId, item]));
  const protocolBindings = bindings.filter(binding => ['WorldsGrpcReplayModel', 'WorldsOpaqueTlsReplayModel'].includes(resolved.get(binding.boundaryId)?.result?.model?.kind));
  if (!protocolBindings.length) return Object.freeze({});
  // gRPC and opaque TLS replay checkpoints are host-keyed admissions. The
  // portable model only names one; the checkpoint loaded here must verify under
  // this host's key and bind the same boundary, observation and source as the model.
  const grpcReplay = protocolBindings.some(binding => resolved.get(binding.boundaryId).result.model.kind === 'WorldsGrpcReplayModel');
  const opaqueReplay = protocolBindings.some(binding => resolved.get(binding.boundaryId).result.model.kind === 'WorldsOpaqueTlsReplayModel');
  if (typeof secretStore.admissionKey !== 'function') throw new Error('Protocol replay requires the host SecretStore admission key');
  const grpcKey = grpcReplay ? secretStore.admissionKey(GRPC_REPLAY_ADMISSION_KEY_PURPOSE) : undefined;
  const opaqueKey = opaqueReplay ? secretStore.admissionKey(OPAQUE_TLS_REPLAY_ADMISSION_KEY_PURPOSE) : undefined;
  const tls = await createOwnedTlsMaterial({directory: tlsDirectory, worldId, hostnames: protocolBindings.map(binding => binding.hostname)});
  try {
    const [certificate, privateKey, caCertificate] = await Promise.all([readFile(tls.certPath), readFile(tls.keyPath), readFile(tls.caPath)]);
    const secrets = {};
    for (const binding of protocolBindings) {
      const model = resolved.get(binding.boundaryId).result.model;
      const grpc = model.kind === 'WorldsGrpcReplayModel';
      const checkpoint = grpc
        ? loadGrpcReplayCheckpoint({directory: checkpointDirectory, checkpointDigest: model.checkpointDigest, key: grpcKey}).checkpoint
        : loadOpaqueTlsReplayCheckpoint({directory: checkpointDirectory, checkpointDigest: model.checkpointDigest, key: opaqueKey}).checkpoint;
      if (!grpc && (checkpoint.boundaryId !== model.boundaryId || checkpoint.boundaryId !== binding.boundaryId || checkpoint.digest !== model.checkpointDigest || checkpoint.observationDigest !== model.observationDigest || checkpoint.source.commit !== model.source?.commit || checkpoint.source.tree !== model.source?.tree)) throw new Error('Opaque TLS replay checkpoint is not the one its admitted model names');
      if (grpc && (checkpoint.boundaryId !== model.boundaryId || checkpoint.boundaryId !== binding.boundaryId || checkpoint.method !== model.method || checkpoint.observationDigest !== model.observationDigest || checkpoint.source.commit !== model.source?.commit || checkpoint.source.tree !== model.source?.tree)) throw new Error('gRPC replay checkpoint is not the one its admitted model names');
      secrets[binding.boundaryId] = Object.freeze({
        replayKey: secretStore.put({name: `protocol-replay-key-${binding.boundaryId.replace(/[^A-Za-z0-9]/g, '-').slice(0, 72)}`, value: (grpc ? grpcKey : opaqueKey).toString('base64'), scope: secretScope}),
        checkpoint: secretStore.put({name: `protocol-checkpoint-${model.checkpointDigest.slice(7, 19)}`, value: JSON.stringify(checkpoint), scope: secretScope}),
        certificate: secretStore.put({name: `protocol-certificate-${binding.boundaryId.replace(/[^A-Za-z0-9]/g, '-').slice(0, 72)}`, value: certificate.toString('base64'), scope: secretScope}),
        privateKey: secretStore.put({name: `protocol-private-key-${binding.boundaryId.replace(/[^A-Za-z0-9]/g, '-').slice(0, 72)}`, value: privateKey.toString('base64'), scope: secretScope}),
        caCertificate: secretStore.put({name: `protocol-ca-${binding.boundaryId.replace(/[^A-Za-z0-9]/g, '-').slice(0, 72)}`, value: caCertificate.toString('base64'), scope: secretScope}),
      });
    }
    return Object.freeze(secrets);
  } finally {
    grpcKey?.fill(0); opaqueKey?.fill(0);
    await rm(tls.directory, {recursive: true, force: true});
  }
}

/**
 * Compile a fully resolved dependency fabric into a single private Workload
 * Pack.  It accepts only worker-materialized source and worker-owned simulator
 * images.  A repository never supplies a service image or credential.  The
 * final config map is an observed runtime binding: it is deliberately explicit
 * because package names alone cannot safely identify an SDK's endpoint or TLS
 * trust switch across languages.
 */
export function composeUniversalDependencyWorld({ fabric, target, simulatorRuntime, bindingObservations, protocolSecrets = {}, metadata, revisions, claims, isolationClass = 'untrusted-build' } = {}) {
  fabric = verifyUniversalDependencyFabricResolution(fabric);
  if (fabric.status !== 'resolved' || fabric.pending.length) throw new Error('A complete resolved universal dependency fabric is required');
  if (!plain(target) || !id(target.id) || !image(target.image) || !plain(target.sourceBuild?.executionCapsule) || target.sourceBuild.executionCapsule.kind !== 'ExecutionCapsule' || !['admitted','admitted-measured-runtime'].includes(target.sourceBuild.executionCapsule.executionStatus) || !hash(target.sourceBuild.executionCapsule.digest)) throw new Error('Target must be a worker-materialized product execution capsule; private dependency-bootstrap images cannot compose a product world');
  let ownedRuntime; try { ownedRuntime = verifyOwnedProtocolRuntime(simulatorRuntime); } catch { throw new Error('A worker-materialized, source-proven the wrkr simulator runtime is required'); }
  if (!['trusted-product', 'tenant-separated', 'untrusted-build', 'hostile-code'].includes(isolationClass)) throw new Error('An explicit supported isolation class is required');
  if (!plain(metadata) || !id(metadata.name) || !plain(revisions) || !revisions.baseline || !revisions.candidate || !Array.isArray(claims) || !claims.length || !Array.isArray(bindingObservations) || !plain(protocolSecrets)) throw new Error('World metadata, revisions, claims, and sealed binding observations are required');
  const resolutions = new Map();
  for (const item of fabric.resolved) {
    if (!plain(item) || !boundaryId(item.boundaryId) || !plain(item.result) || item.result.resolved !== true || !hash(item.result.modelId) || resolutions.has(item.boundaryId)) throw new Error('Fabric must have one admitted model per boundary');
    const model = item.result.model;
    if (['WorldsGrpcReplayModel', 'WorldsOpaqueTlsReplayModel'].includes(model?.kind)) {
      const protocol = model.kind === 'WorldsGrpcReplayModel' ? 'grpc' : 'opaque-tls';
      const expectedCell = protocol === 'grpc' ? 'grpc-replay' : 'opaque-tls-replay';
      // A replay cell is exactly as real as its recording, never more.
      if (model.status !== 'admitted' || model.fidelity !== 'record-replay' || model.boundaryId !== item.boundaryId || !hash(model.checkpointDigest) || model.runtime?.kind !== 'WorldsOwnedProtocolCell' || model.runtime.cell !== expectedCell || !Array.isArray(model.runtime.command) || !model.runtime.command.length) throw new Error(`Invalid admitted ${protocol} replay model`);
      resolutions.set(item.boundaryId, { ...item, model, protocol });
      continue;
    }
    const contract = verifyProviderPlan(model?.contract ?? item.result.contract);
    resolutions.set(item.boundaryId, { ...item, model, contract, protocol: 'stateful-service' });
  }
  const bindings = deriveUniversalDependencyRuntimeBindings({ fabric, observations: bindingObservations });
  if (resolutions.size !== fabric.resolved.length || bindings.length !== resolutions.size) throw new Error('Every resolved dependency requires exactly one composition binding');
  const runtimeProvenance = Object.freeze({sourceDigest: ownedRuntime.sourceDigest, dockerfileDigest: ownedRuntime.dockerfileDigest, receiptDigest: ownedRuntime.digest});
  const bound = new Set(), serviceComponents = [], boundaries = [], targetEnv = { ...(target.env ?? {}) }, targetVolumes = [...(target.volumes ?? [])], targetCapabilities = new Set(target.requiresCapabilities ?? []);
  for (const binding of bindings) {
    if (!plain(binding) || Object.keys(binding).some(key => !['boundaryId', 'hostname', 'providerId', 'configuration', 'trust', 'observationDigest'].includes(key)) || !boundaryId(binding.boundaryId) || bound.has(binding.boundaryId) || !resolutions.has(binding.boundaryId) || !hostname(binding.hostname) || !id(binding.providerId) || !hash(binding.observationDigest) || !plain(binding.configuration) || !envName(binding.configuration.key) || binding.configuration.value !== `https://${binding.hostname}` || !plain(binding.trust) || !envName(binding.trust.key) || typeof binding.trust.value !== 'string' || !binding.trust.value.startsWith('/')) throw new Error('Every resolved dependency needs an exact observed endpoint and trust binding');
    bound.add(binding.boundaryId);
    const resolved = resolutions.get(binding.boundaryId), contract = resolved.contract;
    if (resolved.protocol === 'stateful-service' && (contract.providers.length !== 1 || contract.providers[0].id !== binding.providerId)) throw new Error('A composed simulator binding must select exactly one model provider');
    if (['grpc', 'opaque-tls'].includes(resolved.protocol) && binding.providerId !== resolved.model.runtime.cell) throw new Error('A composed protocol binding must select its admitted protocol cell');
    const suffix = sha({ fabric: fabric.digest, boundaryId: binding.boundaryId }).slice(7, 19);
    const componentId = `simulator-${suffix}`, stateVolume = `simstate-${suffix}`, caVolume = `simca-${suffix}`;
    if (Object.hasOwn(targetEnv, binding.configuration.key) || Object.hasOwn(targetEnv, binding.trust.key)) throw new Error('Observed simulator configuration collides with target environment');
    if (targetVolumes.some(volume => volume.name === caVolume || volume.mountPath === binding.trust.value)) throw new Error('Observed simulator trust binding collides with target volume');
    targetEnv[binding.configuration.key] = binding.configuration.value;
    targetEnv[binding.trust.key] = `${binding.trust.value}/provider-ca.pem`;
    targetVolumes.push({ name: caVolume, mountPath: binding.trust.value, readOnly: true });
    const capability = `private-service:${binding.boundaryId}`;
    targetCapabilities.add(capability);
    if (['grpc', 'opaque-tls'].includes(resolved.protocol)) {
      const secrets = protocolSecrets[binding.boundaryId];
      if (!plain(secrets) || !['certificate,checkpoint,privateKey,replayKey', 'caCertificate,certificate,checkpoint,privateKey,replayKey'].includes(Object.keys(secrets).sort().join(',')) || !secretRef(secrets.replayKey) || !secretRef(secrets.checkpoint) || !secretRef(secrets.certificate) || !secretRef(secrets.privateKey) || (secrets.caCertificate !== undefined && !secretRef(secrets.caCertificate))) throw new Error('An owned checkpoint and fresh TLS secret handles are required for each protocol replay cell');
      const prefix = resolved.protocol === 'grpc' ? 'WORLDS_GRPC' : 'WORLDS_OPAQUE';
      serviceComponents.push({
        id: componentId, image: ownedRuntime.image, workerOwnedRuntime: runtimeProvenance, command: ownedProtocolRuntimeCommand(ownedRuntime, resolved.model.runtime.cell),
        provides: [capability], networkAliases: [binding.hostname],
        secretEnv: { [`${prefix}_REPLAY_CHECKPOINT`]: secrets.checkpoint, [`${prefix}_TLS_CERTIFICATE_BASE64`]: secrets.certificate, [`${prefix}_TLS_PRIVATE_KEY_BASE64`]: secrets.privateKey, ...(secrets.caCertificate ? {[`${prefix}_TLS_CA_BASE64`]: secrets.caCertificate} : {}), [`${prefix}_REPLAY_KEY_BASE64`]: secrets.replayKey },
        env: { [`${prefix}_CA_OUTPUT_FILE`]: '/ca/provider-ca.pem', [`${prefix}_TLS_PORT`]: '443', WORLDS_DEPENDENCY_BOUNDARY_ID: binding.boundaryId, WORLDS_DEPENDENCY_MODEL_ID: resolved.result.modelId },
        volumes: [{ name: caVolume, mountPath: '/ca', readOnly: false }],
        resources: { memoryMb: 128, cpus: 0.25, pids: 64, tmpfsMb: 32 },
        health: { command: ['node', '-e', "const n=require('net').connect(443,'127.0.0.1');n.on('connect',()=>{n.end();process.exit(0)});n.on('error',()=>process.exit(1))"], timeoutMs: 30000, probeTimeoutMs: 5000 },
      });
      boundaries.push({ id: binding.boundaryId, componentId, provides: [`model:${binding.boundaryId}`], fidelity: resolved.model.fidelity, artifactDigest: resolved.result.modelId, destination: { hostname: binding.hostname, configurationObservationDigest: binding.observationDigest }, protocol: resolved.model.protocol ?? resolved.protocol, checkpointDigest: resolved.model.checkpointDigest });
      continue;
    }
    serviceComponents.push({
      id: componentId, image: ownedRuntime.image, workerOwnedRuntime: runtimeProvenance, command: ownedProtocolRuntimeCommand(ownedRuntime, 'provider'),
      provides: [capability], networkAliases: [binding.hostname],
      env: {
        WORLDS_PROVIDER_CONTRACT: JSON.stringify(contract),
        WORLDS_PROVIDER_HOSTS: JSON.stringify({ [binding.providerId]: binding.hostname }),
        WORLDS_PROVIDER_SECRET_BINDINGS: JSON.stringify({}),
        WORLDS_PROVIDER_CA_FILE: '/ca/provider-ca.pem', WORLDS_PROVIDER_DATA_HOST: '0.0.0.0', WORLDS_PROVIDER_TLS_PORT: '443',
        WORLDS_DEPENDENCY_BOUNDARY_ID: binding.boundaryId, WORLDS_DEPENDENCY_MODEL_ID: resolved.result.modelId,
      },
      volumes: [{ name: stateVolume, mountPath: '/data', readOnly: false }, { name: caVolume, mountPath: '/ca', readOnly: false }],
      resources: { memoryMb: 128, cpus: 0.25, pids: 64, tmpfsMb: 32 },
      health: { command: ['node', '-e', "const n=require('net').connect(9092,'127.0.0.1');n.on('connect',()=>{n.end();process.exit(0)});n.on('error',()=>process.exit(1))"], timeoutMs: 30000, probeTimeoutMs: 5000 },
    });
    boundaries.push({ id: binding.boundaryId, componentId, provides: [`model:${binding.boundaryId}`], fidelity: contract.fidelity, providerContract: contract, providerCoverageProbe: { argv: ['node', 'packages/worlds-boundary/src/provider-cell-client.mjs', 'quiesce-coverage'], timeoutMs: 10000 }, artifactDigest: resolved.result.modelId, destination: { hostname: binding.hostname, configurationObservationDigest: binding.observationDigest } });
  }
  if (bound.size !== resolutions.size) throw new Error('Dependency composition omitted a resolved model');
  const composedTarget = { ...structuredClone(target), provides: [...new Set(target.provides ?? [`target:${target.id}`])].sort(), requiresCapabilities: [...targetCapabilities].sort(), env: targetEnv, volumes: targetVolumes };
  const providerRequirements = Object.fromEntries(boundaries.filter(boundary => boundary.providerContract).map(boundary => [boundary.id, boundary.providerContract.selectedOperations]));
  const normalizedClaims = claims.map(claim => {
    if (!plain(claim) || !id(claim.id) || !Array.isArray(claim.requiresCapabilities) || !claim.requiresCapabilities.length) throw new Error('A composed claim must be a declared capability claim');
    return { ...structuredClone(claim), requiredProviderOperations: { ...(claim.requiredProviderOperations ?? {}), ...providerRequirements } };
  });
  const pack = compileWorkloadPack({ kind: 'WorkloadPack', apiVersion: 'worlds.dev/v1alpha1', metadata, revisions, isolationClass, publicEgress: false, egress: { mode: 'deny' }, components: [...serviceComponents, composedTarget], boundaries, claims: normalizedClaims });
  const body = { kind: 'WorldsUniversalDependencyWorld', version: 1, status: 'composed', fabricDigest: fabric.digest, target: { id: target.id, image: target.image, executionCapsuleDigest: target.sourceBuild.executionCapsule.digest }, simulatorRuntime: { image: ownedRuntime.image, sourceDigest: ownedRuntime.sourceDigest, dockerfileDigest: ownedRuntime.dockerfileDigest, digest: ownedRuntime.digest }, bindings: bindings.map(binding => ({ boundaryId: binding.boundaryId, hostname: binding.hostname, providerId: binding.providerId, observationDigest: binding.observationDigest })).sort((a, b) => a.boundaryId.localeCompare(b.boundaryId)), planDigest: pack.digest, policy: { developerSuppliedImages: 'forbidden', productionCredentials: 'forbidden', publicEgress: 'denied', services: 'worker-owned-stateful-simulators', configuration: 'runtime-observation-bound' } };
  return Object.freeze({ ...body, plan: pack, digest: sha(body) });
}

/** Compose a protocol world directly from worker-private replay cache. */
export async function composeUniversalDependencyWorldFromPrivateCache(options = {}) {
  if (!plain(options) || !plain(options.metadata) || !id(options.metadata.name)) throw new Error('World metadata is required to scope generated protocol secrets');
  const protocolSecrets = await prepareUniversalDependencyProtocolSecrets({
    fabric: options.fabric, bindingObservations: options.bindingObservations,
    checkpointDirectory: options.checkpointDirectory, secretStore: options.secretStore,
    secretScope: options.secretScope ?? {namespace: options.metadata.name},
    tlsDirectory: options.tlsDirectory, worldId: options.worldId ?? options.metadata.name,
  });
  return composeUniversalDependencyWorld({...options, protocolSecrets});
}
