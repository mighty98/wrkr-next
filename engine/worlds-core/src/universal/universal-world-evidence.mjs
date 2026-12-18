import {createHash} from 'node:crypto';
const sha = value => `sha256:${createHash('sha256').update(JSON.stringify(value, (_, entry) => entry && typeof entry === 'object' && !Array.isArray(entry) ? Object.fromEntries(Object.keys(entry).sort().map(key => [key, entry[key]])) : entry)).digest('hex')}`;
const hash = value => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/i.test(value);
const plain = value => value && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
const source = value => plain(value) && /^[a-f0-9]{40,64}$/i.test(value.commit) && /^[a-f0-9]{40,64}$/i.test(value.tree);
function sourceWorld(receipt) {
  if (!plain(receipt) || !['WorldsSourceGrpcWorldProof', 'WorldsSourceOpaqueWorldProof'].includes(receipt.kind) || receipt.version !== 1 || receipt.status !== 'passed' || !source(receipt.source) || ![receipt.targetImage, receipt.fabricDigest, receipt.worldDigest, receipt.planDigest, receipt.checkpointDigest, receipt?.rerun?.stdoutDigest, receipt?.simulatorRuntime?.image, receipt?.simulatorRuntime?.sourceDigest, receipt?.simulatorRuntime?.dockerfileDigest, receipt?.simulatorRuntime?.digest].every(hash) || receipt?.rerun?.exitCode !== 0 || receipt.privateEgress !== true || receipt.cleanup !== true || receipt.error !== null) throw new Error('Passed source-world receipt required');
  const observation = receipt.resourceObservation;
  if (observation !== undefined && (!plain(observation) || observation.complete !== true || !Array.isArray(observation.containers) || !observation.containers.length || !Array.isArray(observation.gaps) || observation.gaps.length || !Number.isFinite(observation.durationMs) || observation.durationMs < 0)) throw new Error('Source-world resource observation is incomplete');
  return receipt;
}
function cache(receipt) {
  if (!plain(receipt) || receipt.kind !== 'WorldsMaterializationCachePerformanceEvidence' || receipt.version !== 1 || receipt.status !== 'passed' || !source(receipt.source) || !hash(receipt.identity) || !plain(receipt.cache) || receipt.cache.coldStatus !== 'created' || receipt.cache.warmStatus !== 'reused' || !hash(receipt.cache.entryDigest) || !plain(receipt.cache.usage) || !Number.isSafeInteger(receipt.cache.usage.files) || receipt.cache.usage.files < 1 || !Number.isSafeInteger(receipt.cache.usage.bytes) || receipt.cache.usage.bytes < 1 || !plain(receipt.aggregate) || receipt.aggregate.kind !== 'WorldsCacheBenchmarkAggregate' || receipt.aggregate.version !== 1 || receipt.aggregate.identity !== receipt.identity || !hash(receipt.aggregate.digest) || !Number.isFinite(receipt.aggregate.coldPersistMs) || receipt.aggregate.coldPersistMs < 0 || !Number.isFinite(receipt.aggregate.warmReadMs) || receipt.aggregate.warmReadMs < 0 || receipt.aggregate.warmReadMs > receipt.aggregate.coldPersistMs || !Number.isSafeInteger(receipt.aggregate.retainedBytes) || receipt.aggregate.retainedBytes !== receipt.cache.usage.bytes) throw new Error('Passed immutable cache performance receipt required');
  return receipt;
}
/** Seal compact, secret-free operational facts from a successful source world
 * and immutable materialization cache. Raw traffic, TLS private keys, secret
 * handles, and container identifiers are deliberately absent. */
export function sealUniversalWorldOperationalEvidence({worldReceipt, cacheReceipt} = {}) {
  const world = sourceWorld(worldReceipt), cached = cache(cacheReceipt);
  if (world.source.commit !== cached.source.commit || world.source.tree !== cached.source.tree) throw new Error('World and cache evidence must bind the same pinned source');
  const resourceObservation = world.resourceObservation ? {
    complete: true,
    durationMs: world.resourceObservation.durationMs,
    containers: world.resourceObservation.containers.map(container => ({
      configuredMemoryBytes: container.configuredMemoryBytes,
      configuredNanoCpus: container.configuredNanoCpus,
      configuredPidsLimit: container.configuredPidsLimit,
      memoryBytes: container.metrics?.memoryBytes ?? null,
      pids: container.metrics?.pids ?? null,
    })),
  } : undefined;
  const body = {
    kind: 'WorldsUniversalWorldOperationalEvidence', version: 1, status: 'passed',
    source: {commit: world.source.commit, tree: world.source.tree},
    world: {
      kind: world.kind, targetImage: world.targetImage, fabricDigest: world.fabricDigest,
      worldDigest: world.worldDigest, planDigest: world.planDigest,
      checkpointDigest: world.checkpointDigest, rerunStdoutDigest: world.rerun.stdoutDigest,
      simulatorRuntime: structuredClone(world.simulatorRuntime),
      privateEgress: true, cleanupVerified: true, ...(resourceObservation ? {resourceObservation} : {}),
    },
    storage: {materializationIdentity: cached.identity, entryDigest: cached.cache.entryDigest, retainedFiles: cached.cache.usage.files, retainedBytes: cached.cache.usage.bytes, checkpointRetention: 'private-owned-cache'},
    performance: {coldMaterializationMs: cached.aggregate.coldPersistMs, warmMaterializationMs: cached.aggregate.warmReadMs, warmReuseFaster: cached.aggregate.warmReadMs <= cached.aggregate.coldPersistMs},
  };
  return Object.freeze({...body, digest: sha(body)});
}

/** Verify a portable, compact operational receipt without retaining raw traffic,
 * secret handles, keys, container identifiers, or mutable cache paths. */
export function verifyUniversalWorldOperationalEvidence(evidence) {
  if (!plain(evidence) || evidence.kind !== 'WorldsUniversalWorldOperationalEvidence' || evidence.version !== 1 || evidence.status !== 'passed' || !source(evidence.source) || !plain(evidence.world) || !['WorldsSourceGrpcWorldProof', 'WorldsSourceOpaqueWorldProof'].includes(evidence.world.kind) || ![evidence.world.targetImage, evidence.world.fabricDigest, evidence.world.worldDigest, evidence.world.planDigest, evidence.world.checkpointDigest, evidence.world.rerunStdoutDigest, evidence.world?.simulatorRuntime?.image, evidence.world?.simulatorRuntime?.sourceDigest, evidence.world?.simulatorRuntime?.dockerfileDigest, evidence.world?.simulatorRuntime?.digest].every(hash) || evidence.world.privateEgress !== true || evidence.world.cleanupVerified !== true || !plain(evidence.storage) || !hash(evidence.storage.materializationIdentity) || !hash(evidence.storage.entryDigest) || !Number.isSafeInteger(evidence.storage.retainedFiles) || evidence.storage.retainedFiles < 1 || !Number.isSafeInteger(evidence.storage.retainedBytes) || evidence.storage.retainedBytes < 1 || evidence.storage.checkpointRetention !== 'private-owned-cache' || !plain(evidence.performance) || !Number.isFinite(evidence.performance.coldMaterializationMs) || evidence.performance.coldMaterializationMs < 0 || !Number.isFinite(evidence.performance.warmMaterializationMs) || evidence.performance.warmMaterializationMs < 0 || evidence.performance.warmReuseFaster !== true || evidence.performance.warmMaterializationMs > evidence.performance.coldMaterializationMs || !hash(evidence.digest)) throw new Error('Invalid universal world operational evidence');
  if (evidence.world.resourceObservation !== undefined) {
    const observation = evidence.world.resourceObservation;
    if (!plain(observation) || observation.complete !== true || !Number.isFinite(observation.durationMs) || observation.durationMs < 0 || !Array.isArray(observation.containers) || !observation.containers.length || observation.containers.some(container => !plain(container) || !Number.isSafeInteger(container.configuredMemoryBytes) || container.configuredMemoryBytes < 16 * 1024 * 1024 || !Number.isSafeInteger(container.configuredNanoCpus) || container.configuredNanoCpus < 100000000 || !Number.isSafeInteger(container.configuredPidsLimit) || container.configuredPidsLimit < 16 || (container.memoryBytes !== null && (!Number.isFinite(container.memoryBytes) || container.memoryBytes < 0)) || (container.pids !== null && (!Number.isSafeInteger(container.pids) || container.pids < 1 || container.pids > container.configuredPidsLimit)))) throw new Error('Invalid universal world resource observation');
  }
  const {digest, ...body} = evidence;
  if (sha(body) !== digest) throw new Error('Universal world operational evidence digest mismatch');
  return Object.freeze({...body, digest});
}

const bootstrapKinds = new Set(['WorldsGrpcBootstrapToReplayWorldProof', 'WorldsOpaqueBootstrapToReplayWorldProof', 'WorldsHttpBootstrapToReplayWorldProof']);
function bootstrapWorld(receipt) {
  if (!plain(receipt) || !bootstrapKinds.has(receipt.kind) || receipt.version !== 1 || receipt.status !== 'passed' || !source(receipt.source) || ![receipt.targetImage, receipt.bootstrapCaptureDigest, receipt.bootstrapCheckpointDigest, receipt.finalPlanDigest, receipt?.rerun?.stdoutDigest].every(hash) || receipt?.rerun?.exitCode !== 0 || receipt.privateEgress !== true || receipt.bootstrapCleanup !== true || receipt.finalCleanup !== true || receipt.error !== null || !plain(receipt.bootstrapAutomation) || !['owned-grpc-recorder', 'owned-opaque-tls-recorder'].includes(receipt.bootstrapAutomation.collector) || receipt.bootstrapAutomation.binding !== 'source-derived' || receipt.bootstrapAutomation.provisionalResponse !== 'pinned-source-derived') throw new Error('Passed automatic bootstrap world receipt required');
  return receipt;
}
function statefulRestore(receipt) {
  if (!plain(receipt) || receipt.kind !== 'WorldsStatefulSimulatorSnapshotRestoreProof' || receipt.version !== 1 || receipt.status !== 'passed' || !source(receipt.source) || ![receipt.targetImage, receipt.executionCapsuleDigest, receipt.planDigest, receipt.checkpointDigest].every(hash) || receipt?.write?.cleanup !== true || receipt?.restore?.status !== 'passed' || receipt.restore.exitCode !== 0 || receipt.restore.cleanup !== true || receipt.publicEgressDenied !== true || receipt.error !== null) throw new Error('Passed stateful simulator restore receipt required');
  return receipt;
}

/** Seal the product-level dependency-fabric evidence packet. It retains only
 * immutable identities and completed lifecycle facts; raw traffic, simulator
 * state, credentials, checkpoint paths, and container ids remain private. */
export function sealUniversalDependencyFabricEvidence({protocolReceipts, statefulReceipt, cacheReceipt} = {}) {
  if (!Array.isArray(protocolReceipts) || protocolReceipts.length < 3) throw new Error('At least three cross-protocol receipts are required');
  const protocols = protocolReceipts.map(bootstrapWorld).sort((a, b) => a.kind.localeCompare(b.kind) || a.source.commit.localeCompare(b.source.commit));
  if (new Set(protocols.map(receipt => receipt.kind)).size < 3) throw new Error('gRPC, opaque TLS, and HTTPS receipts are required');
  const stateful = statefulRestore(statefulReceipt), cached = cache(cacheReceipt);
  const body = {kind: 'WorldsUniversalDependencyFabricEvidence', version: 1, status: 'passed', protocolWorlds: protocols.map(receipt => ({kind: receipt.kind, source: {commit: receipt.source.commit, tree: receipt.source.tree}, targetImage: receipt.targetImage, captureDigest: receipt.bootstrapCaptureDigest, checkpointDigest: receipt.bootstrapCheckpointDigest, planDigest: receipt.finalPlanDigest, rerunStdoutDigest: receipt.rerun.stdoutDigest, collector: receipt.bootstrapAutomation.collector, privateEgress: true, cleanupVerified: true})), statefulWorld: {source: {commit: stateful.source.commit, tree: stateful.source.tree}, targetImage: stateful.targetImage, executionCapsuleDigest: stateful.executionCapsuleDigest, planDigest: stateful.planDigest, checkpointDigest: stateful.checkpointDigest, restored: true, privateEgress: true, cleanupVerified: true}, storage: {materializationIdentity: cached.identity, entryDigest: cached.cache.entryDigest, retainedFiles: cached.cache.usage.files, retainedBytes: cached.cache.usage.bytes}, performance: {coldMaterializationMs: cached.aggregate.coldPersistMs, warmMaterializationMs: cached.aggregate.warmReadMs, warmReuseFaster: cached.aggregate.warmReadMs <= cached.aggregate.coldPersistMs}};
  return Object.freeze({...body, digest: sha(body)});
}

export function verifyUniversalDependencyFabricEvidence(evidence) {
  if (!plain(evidence) || evidence.kind !== 'WorldsUniversalDependencyFabricEvidence' || evidence.version !== 1 || evidence.status !== 'passed' || !Array.isArray(evidence.protocolWorlds) || evidence.protocolWorlds.length < 3 || new Set(evidence.protocolWorlds.map(world => world?.kind)).size < 3 || evidence.protocolWorlds.some(world => !plain(world) || !bootstrapKinds.has(world.kind) || !source(world.source) || ![world.targetImage, world.captureDigest, world.checkpointDigest, world.planDigest, world.rerunStdoutDigest].every(hash) || !['owned-grpc-recorder', 'owned-opaque-tls-recorder'].includes(world.collector) || world.privateEgress !== true || world.cleanupVerified !== true) || !plain(evidence.statefulWorld) || !source(evidence.statefulWorld.source) || ![evidence.statefulWorld.targetImage, evidence.statefulWorld.executionCapsuleDigest, evidence.statefulWorld.planDigest, evidence.statefulWorld.checkpointDigest].every(hash) || evidence.statefulWorld.restored !== true || evidence.statefulWorld.privateEgress !== true || evidence.statefulWorld.cleanupVerified !== true || !plain(evidence.storage) || !hash(evidence.storage.materializationIdentity) || !hash(evidence.storage.entryDigest) || !Number.isSafeInteger(evidence.storage.retainedFiles) || evidence.storage.retainedFiles < 1 || !Number.isSafeInteger(evidence.storage.retainedBytes) || evidence.storage.retainedBytes < 1 || !plain(evidence.performance) || !Number.isFinite(evidence.performance.coldMaterializationMs) || evidence.performance.coldMaterializationMs < 0 || !Number.isFinite(evidence.performance.warmMaterializationMs) || evidence.performance.warmMaterializationMs < 0 || evidence.performance.warmReuseFaster !== true || evidence.performance.warmMaterializationMs > evidence.performance.coldMaterializationMs || !hash(evidence.digest)) throw new Error('Invalid universal dependency fabric evidence');
  const {digest, ...body} = evidence; if (sha(body) !== digest) throw new Error('Universal dependency fabric evidence digest mismatch');
  return Object.freeze({...body, digest});
}
