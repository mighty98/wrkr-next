import { createHash } from 'node:crypto';
// The separate-kernel VZ lane (hostile-code isolation) is part of the wrkr cloud: ee/proof registers its verifier here.
export const laneReceiptVerifiers = {};

const SHA256 = /^sha256:[a-f0-9]{64}$/;
const GIT = /^[a-f0-9]{40}$/;

function fail(message) { throw new Error(`Cross-stack proof matrix rejected: ${message}`); }
function object(value, name) { if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`${name} must be an object`); return value; }
function sha(value, name) { if (typeof value !== 'string' || !SHA256.test(value)) fail(`${name} must be a sha256 identity`); return value; }
function git(value, name) { if (typeof value !== 'string' || !GIT.test(value)) fail(`${name} must be a pinned git revision`); return value; }
function allSourceDigests(proof, name) {
  const digests = object(proof.sourceDigests, `${name}.sourceDigests`);
  if (!Object.keys(digests).length) fail(`${name}.sourceDigests is empty`);
  for (const [path, digest] of Object.entries(digests)) sha(digest, `${name}.sourceDigests[${path}]`);
  return digests;
}
function hashUtf8(value) { return `sha256:${createHash('sha256').update(value).digest('hex')}`; }

/**
 * Validates source-bound receipts from each execution boundary and creates a
 * compact, portable matrix. Callers supply exact raw receipt bytes so an
 * identity cannot silently be substituted after a matrix is issued.
 */
export function compileCrossStackProofMatrix({ entries, requireCompleteExecution = false } = {}) {
  if (typeof requireCompleteExecution !== 'boolean') fail('requireCompleteExecution must be boolean');
  if (!Array.isArray(entries) || !entries.length) fail('entries must be a non-empty array');
  const seen = new Set();
  const verified = entries.map((entry) => {
    object(entry, 'entry');
    const { id, lane, receipt: suppliedReceipt, receiptBytes, expected = {} } = entry;
    if (typeof id !== 'string' || !id) fail('entry.id is required');
    if (seen.has(id)) fail(`duplicate entry id ${id}`);
    seen.add(id);
    if (typeof receiptBytes !== 'string') fail(`${id}.receiptBytes must be exact raw UTF-8 receipt content`);
    let receipt; try { receipt = JSON.parse(receiptBytes); } catch { fail(`${id}.receiptBytes is not JSON`); }
    object(receipt, `${id}.receipt`); object(expected, `${id}.expected`);
    // The parsed raw bytes are authoritative; a separately supplied object cannot
    // replace the evidence whose digest is emitted into the matrix.
    if (suppliedReceipt !== undefined && JSON.stringify(suppliedReceipt) !== JSON.stringify(receipt)) fail(`${id}.receipt object does not match receiptBytes`);
    const receiptDigest = hashUtf8(receiptBytes);
    let source;
    // A source-build receipt proves admission and immutable materialization.
    // It does *not* prove that a process actually ran under the advertised
    // isolation limits.  Keep that distinction in the portable matrix so a
    // broad language list cannot be misread as a broad execution claim.
    let coverage = { sourceBound: true, materialized: false, isolatedExecution: false, resourceBound: false, cleanupVerified: false };
    if (lane === 'source-build') {
      const capsule = object(receipt?.admission?.capsule, `${id}.receipt.admission.capsule`);
      const build = object(receipt?.materialization?.sourceBuildReceipt, `${id}.receipt.materialization.sourceBuildReceipt`);
      const sourceCommit = git(capsule?.source?.commit, `${id}.capsule.source.commit`);
      const sourceTree = git(capsule?.source?.tree, `${id}.capsule.source.tree`);
      if (build.revision !== sourceCommit || receipt?.materialization?.cacheIdentity?.sourceCommit !== sourceCommit || receipt?.materialization?.cacheIdentity?.sourceTree !== sourceTree || build?.launchBinding?.sourceRevision !== sourceCommit) fail(`${id} source revision/tree disagreement`);
      if (expected.runtime && capsule?.runtime?.runtime !== expected.runtime) fail(`${id} runtime mismatch`);
      if (receipt?.materialization?.cacheIdentity?.runtime !== capsule?.runtime?.runtime) fail(`${id} runtime cache identity disagreement`);
      const image = sha(build.image, `${id}.sourceBuildReceipt.image`);
      if (!Array.isArray(build?.executionCapsule?.outputs) || !build.executionCapsule.outputs.some((output) => output?.identity === image) || build?.launchBinding?.image !== image) fail(`${id} built image disagreement`);
      sha(capsule.discoveryDigest, `${id}.capsule.discoveryDigest`);
      source = { kind: 'git', revision: sourceCommit, runtime: capsule.runtime.runtime, image };
      coverage = { ...coverage, materialized: true, resourceBound: build?.buildResources?.enforced === true };
    } else if (lane === 'source-build-vz') {
      // A source-build receipt establishes immutable OCI bytes; this companion
      // receipt establishes that those exact bytes ran in the separate-kernel
      // VZ lane and that the owned lifecycle reached terminal cleanup.
      if (!expected.trustedPublicKey) fail(`${id} needs a pinned VZ verification key`);
      if (typeof laneReceiptVerifiers['source-build-vz'] !== 'function') fail(`${id} uses the VZ lane, which is part of the wrkr cloud (ee/proof)`);
      let verified; try { verified = laneReceiptVerifiers['source-build-vz'](receipt, {trustedPublicKey: expected.trustedPublicKey}); }
      catch (error) { fail(`${id} VZ execution receipt is invalid: ${error.message}`); }
      if (expected.runtime && verified.source.runtime !== expected.runtime) fail(`${id} runtime mismatch`);
      source = {kind: 'git', revision: verified.source.revision, runtime: verified.source.runtime, image: verified.source.image};
      coverage = {sourceBound: true, materialized: true, isolatedExecution: true, resourceBound: true, cleanupVerified: true};
    } else if (lane === 'php-source-lane') {
      const sourceBuild = receipt;
      const revision = git(sourceBuild.revision, `${id}.revision`);
      if (expected.runtime && sourceBuild?.runtime?.runtime !== expected.runtime) fail(`${id} runtime mismatch`);
      sha(sourceBuild.discoveryDigest, `${id}.discoveryDigest`); sha(sourceBuild.image, `${id}.image`); sha(sourceBuild.artifactDigest, `${id}.artifactDigest`);
      if (sourceBuild?.sourceClosure?.kind !== 'MaterializationSourceClosure' || sourceBuild.containerAbsent !== true) fail(`${id} is not a closed cleaned source lane`);
      if (typeof sourceBuild.output !== 'string' || !sourceBuild.output || sourceBuild?.limits?.network !== 'none' || sourceBuild?.limits?.readOnly !== true || !Number.isSafeInteger(sourceBuild?.limits?.memoryMB) || sourceBuild.limits.memoryMB < 1 || !Number.isSafeInteger(sourceBuild?.limits?.pids) || sourceBuild.limits.pids < 1) fail(`${id} lacks an isolated, bounded execution observation`);
      source = { kind: 'git', revision, runtime: sourceBuild.runtime.runtime, image: sourceBuild.image };
      coverage = { ...coverage, materialized: true, isolatedExecution: true, resourceBound: true, cleanupVerified: true };
    } else if (lane === 'native-docker') {
      const capsule = object(receipt?.admission?.capsule, `${id}.receipt.admission.capsule`);
      if (receipt.kind !== 'AutonomousRepositoryAdmission' || receipt.status !== 'admitted' || receipt.mode !== 'repository-native-dockerfile') fail(`${id} is not an admitted native Docker proof`);
      if (capsule?.runtime?.runtime !== 'container' || capsule?.runtime?.id !== 'container:Dockerfile') fail(`${id} native Docker runtime mismatch`);
      const revision = git(capsule?.source?.commit, `${id}.source.commit`); sha(capsule.discoveryDigest, `${id}.discoveryDigest`); sha(capsule.digest, `${id}.capsule.digest`);
      source = { kind: 'git', revision, runtime: 'container', image: null };
    } else if (lane === 'compose') {
      const build = object(receipt.build, `${id}.build`); const result = object(receipt.result, `${id}.result`);
      const revision = git(build.revision, `${id}.build.revision`);
      if (result.status !== 'passed' || result.commit !== revision || build.image !== result.sourceImage) fail(`${id} compose build/result identity disagreement`);
      sha(build.image, `${id}.build.image`);
      // Service names belong to the admitted repository, never to the proof
      // engine.  The receipt establishes a closed, exact membership set; it
      // must not encode an example application's Redis/token topology.
      if (!Array.isArray(result.services) || !result.services.length || result.services.some(service => typeof service !== 'string' || !service) || new Set(result.services).size !== result.services.length || result.members !== result.services.length || typeof result.isolatedNetwork !== 'string' || !result.isolatedNetwork) fail(`${id} invalid isolated Compose membership`);
      if (!Array.isArray(result.baseImages) || !result.baseImages.length) fail(`${id} missing pinned Compose bases`);
      for (const image of result.baseImages) { if (typeof image !== 'string' || !image.includes('@sha256:') || !SHA256.test(image.slice(image.indexOf('@') + 1))) fail(`${id} has unpinned Compose base image`); }
      source = { kind: 'git', revision, runtime: 'compose', image: build.image };
      coverage = { ...coverage, materialized: true, isolatedExecution: true, cleanupVerified: true };
    } else if (lane === 'compose-bound') {
      if (receipt.kind !== 'WorldsComposeSourceImageBindingReceipt' || receipt.version !== 2 || receipt.status !== 'passed') fail(`${id} is not a passed resource-bound Compose binding receipt`);
      const revision = git(receipt?.source?.revision, `${id}.source.revision`);
      sha(receipt?.source?.discoveryDigest, `${id}.source.discoveryDigest`);
      const image = sha(receipt?.sourceBuild?.image, `${id}.sourceBuild.image`);
      if (receipt?.sourceBuild?.baseImagesPinned !== true || !Array.isArray(receipt.sourceBuild.baseImages) || !receipt.sourceBuild.baseImages.length || receipt.sourceBuild.baseImages.some(value => typeof value !== 'string' || !/@sha256:[a-f0-9]{64}$/u.test(value))) fail(`${id} has unpinned Compose source bases`);
      if (receipt?.launch?.sourceImage !== image || !Array.isArray(receipt.launch.services) || !receipt.launch.services.length || !Number.isSafeInteger(receipt.launch.members) || receipt.launch.members !== receipt.launch.services.length || typeof receipt.launch.isolatedNetwork !== 'string' || !receipt.launch.isolatedNetwork) fail(`${id} launch does not bind exact source image and closure`);
      if (receipt?.cleanup?.networkAbsent !== true || receipt?.cleanup?.imageAbsent !== true) fail(`${id} cleanup absence is incomplete`);
      const resources = object(receipt.resources, `${id}.resources`);
      if (resources.verified !== true || !object(resources.policy, `${id}.resources.policy`) || !Number.isSafeInteger(resources.policy.memoryBytes) || resources.policy.memoryBytes < 128 * 1024 * 1024 || !Number.isSafeInteger(resources.policy.cpuMilli) || resources.policy.cpuMilli < 100 || !Number.isSafeInteger(resources.policy.pids) || resources.policy.pids < 16) fail(`${id} resource admission is incomplete`);
      source = { kind: 'git', revision, runtime: receipt.source.runtime, image };
      coverage = { ...coverage, materialized: true, isolatedExecution: true, resourceBound: true, cleanupVerified: true };
    } else if (lane === 'two-phase-operation') {
      // V2 is the first portable two-process form: it must carry the source
      // tree and complete dependency/scope identities. V1 remains deliberately
      // non-comparable because it has no source-tree coordinate.
      if (receipt.kind !== 'WorldsOwnedTwoPhaseContainerOperationObservation' || receipt.version !== 2 || receipt.status !== 'observed') fail(`${id} is not a complete two-phase v2 receipt`);
      const revision = git(receipt?.identity?.sourceRevision, `${id}.identity.sourceRevision`);
      const sourceTree = git(receipt?.identity?.sourceTree, `${id}.identity.sourceTree`);
      sha(receipt?.identity?.sourceDigest, `${id}.identity.sourceDigest`); sha(receipt?.identity?.image, `${id}.identity.image`);
      if (!receipt.identity?.dependency || !sha(receipt.identity.dependency.lockSha256, `${id}.dependency.lockSha256`) || !sha(receipt.identity.dependency.packageSha256, `${id}.dependency.packageSha256`) || !receipt.scope || receipt.scope.complete !== true || !sha(receipt.scope.sha256, `${id}.scope.sha256`) || !receipt.lifecycle?.controlStart || !receipt.lifecycle?.operationExec || receipt.lifecycle.operationExit?.exitCode !== 0 || receipt.cleanup?.containerAbsent !== true) fail(`${id} two-phase dependency identity, scope, lifecycle, or cleanup is incomplete`);
      if (expected.revision && revision !== expected.revision) fail(`${id} expected revision mismatch`);
      if (expected.sourceTree && sourceTree !== expected.sourceTree) fail(`${id} expected source tree mismatch`);
      source = { kind: 'git', revision, runtime: 'two-phase-operation', image: receipt.identity.image };
      coverage = { ...coverage, materialized: true, isolatedExecution: true, resourceBound: receipt.resources?.enforced === true, cleanupVerified: true };
    } else if (lane === 'universal-source-protocol-world') {
      if (!['WorldsSourceGrpcWorldProof', 'WorldsSourceOpaqueWorldProof', 'WorldsSourceOpaqueAutoFabricWorldProof'].includes(receipt.kind) || receipt.version !== 1 || receipt.status !== 'passed') fail(`${id} is not a passed source protocol-world receipt`);
      const revision = git(receipt?.source?.commit, `${id}.source.commit`);
      const sourceTree = git(receipt?.source?.tree, `${id}.source.tree`);
      const image = sha(receipt.targetImage, `${id}.targetImage`);
      sha(receipt.fabricDigest, `${id}.fabricDigest`); sha(receipt.worldDigest, `${id}.worldDigest`); sha(receipt.planDigest, `${id}.planDigest`); sha(receipt.checkpointDigest, `${id}.checkpointDigest`); sha(receipt?.rerun?.stdoutDigest, `${id}.rerun.stdoutDigest`); sha(receipt?.simulatorRuntime?.image, `${id}.simulatorRuntime.image`); sha(receipt?.simulatorRuntime?.sourceDigest, `${id}.simulatorRuntime.sourceDigest`); sha(receipt?.simulatorRuntime?.dockerfileDigest, `${id}.simulatorRuntime.dockerfileDigest`); sha(receipt?.simulatorRuntime?.digest, `${id}.simulatorRuntime.digest`);
      if (receipt?.rerun?.exitCode !== 0 || receipt.privateEgress !== true || receipt.cleanup !== true || receipt.error !== null) fail(`${id} source protocol-world execution, egress, or cleanup is incomplete`);
      if (receipt.kind === 'WorldsSourceOpaqueAutoFabricWorldProof' && receipt.manualProtocolSecrets !== false) fail(`${id} automatic protocol-world receipt used a manual secret handoff`);
      if (receipt.resourceObservation !== undefined) {
        const observation = object(receipt.resourceObservation, `${id}.resourceObservation`);
        if (observation.complete !== true || !Array.isArray(observation.containers) || !observation.containers.length || !Array.isArray(observation.gaps) || observation.gaps.length || !Number.isFinite(observation.durationMs) || observation.durationMs < 0) fail(`${id} resource observation is incomplete`);
        for (const container of observation.containers) {
          if (!container?.running || !Number.isSafeInteger(container.configuredMemoryBytes) || container.configuredMemoryBytes < 16 * 1024 * 1024 || !Number.isSafeInteger(container.configuredNanoCpus) || container.configuredNanoCpus < 100000000 || !Number.isSafeInteger(container.configuredPidsLimit) || container.configuredPidsLimit < 16 || !container.metrics || !Number.isFinite(container.metrics.memoryBytes) || container.metrics.memoryBytes < 0 || !Number.isFinite(container.metrics.memoryLimitBytes) || container.metrics.memoryLimitBytes !== container.configuredMemoryBytes || !Number.isFinite(container.metrics.cpuPercent) || container.metrics.cpuPercent < 0 || !Number.isSafeInteger(container.metrics.pids) || container.metrics.pids < 1 || container.metrics.pids > container.configuredPidsLimit) fail(`${id} resource observation violates the admitted envelope`);
        }
      }
      if (expected.sourceTree && sourceTree !== expected.sourceTree) fail(`${id} expected source tree mismatch`);
      source = { kind: 'git', revision, runtime: expected.runtime ?? 'source-protocol-world', image };
      coverage = { sourceBound: true, materialized: true, isolatedExecution: true, resourceBound: true, cleanupVerified: true };
    } else if (lane === 'universal-bootstrap-to-replay-world') {
      if (!['WorldsOpaqueBootstrapToReplayWorldProof', 'WorldsGrpcBootstrapToReplayWorldProof', 'WorldsHttpBootstrapToReplayWorldProof'].includes(receipt.kind) || receipt.version !== 1 || receipt.status !== 'passed') fail(`${id} is not a passed bootstrap-to-replay world receipt`);
      const revision = git(receipt?.source?.commit, `${id}.source.commit`);
      git(receipt?.source?.tree, `${id}.source.tree`);
      const image = sha(receipt.targetImage, `${id}.targetImage`);
      sha(receipt.bootstrapCaptureDigest, `${id}.bootstrapCaptureDigest`); sha(receipt.bootstrapCheckpointDigest, `${id}.bootstrapCheckpointDigest`); sha(receipt.finalPlanDigest, `${id}.finalPlanDigest`); sha(receipt?.rerun?.stdoutDigest, `${id}.rerun.stdoutDigest`);
      if (receipt?.rerun?.exitCode !== 0 || receipt.privateEgress !== true || receipt.bootstrapCleanup !== true || receipt.finalCleanup !== true || receipt.error !== null) fail(`${id} bootstrap capture/replay, egress, or cleanup is incomplete`);
      const expectedCollector = receipt.kind === 'WorldsGrpcBootstrapToReplayWorldProof' ? 'owned-grpc-recorder' : 'owned-opaque-tls-recorder';
      if (expected.dispatcher === true && (receipt?.bootstrapAutomation?.collector !== expectedCollector || receipt.bootstrapAutomation.binding !== 'source-derived' || receipt.bootstrapAutomation.provisionalResponse !== 'pinned-source-derived')) fail(`${id} did not prove automatic source-bound collector selection`);
      source = {kind: 'git', revision, runtime: expected.runtime ?? 'bootstrap-to-replay-world', image};
      coverage = {sourceBound: true, materialized: true, isolatedExecution: true, resourceBound: true, cleanupVerified: true};
    } else if (lane === 'source-only-language-world') {
      const sourceOnly = {WorldsDotnetSourceOnlyWorldProof: {runtime: 'dotnet', stdout: 'worlds-dotnet-source-ok', bases: 2}, WorldsJvmSourceOnlyWorldProof: {runtime: 'jvm', stdout: 'worlds-jvm-source-ok', bases: 1}}[receipt.kind];
      if (!sourceOnly || receipt.version !== 1 || receipt.status !== 'passed') fail(`${id} is not a passed source-only language-world proof`);
      const revision = git(receipt?.source?.commit, `${id}.source.commit`);
      git(receipt?.source?.tree, `${id}.source.tree`);
      if (receipt.admission !== 'repository-derived-source-lane' || receipt?.execution?.network !== 'none' || receipt.execution.readOnly !== true || receipt.execution.stdout !== sourceOnly.stdout || receipt.cleanup !== true) fail(`${id} source-only execution boundary is incomplete`);
      const materialization = object(receipt.materialization, `${id}.materialization`);
      sha(materialization.image, `${id}.materialization.image`); sha(materialization.sourceDigest, `${id}.materialization.sourceDigest`); sha(materialization.effectiveSourceDigest, `${id}.materialization.effectiveSourceDigest`); sha(materialization.dockerfileDigest, `${id}.materialization.dockerfileDigest`);
      if (!Array.isArray(materialization.baseImages) || materialization.baseImages.length < sourceOnly.bases || materialization.baseImages.some(value => typeof value !== 'string' || !/@sha256:[a-f0-9]{64}$/i.test(value))) fail(`${id} has no pinned generated language bases`);
      if (expected.runtime && expected.runtime !== sourceOnly.runtime) fail(`${id} runtime mismatch`);
      source = { kind: 'git', revision, runtime: sourceOnly.runtime, image: materialization.image };
      coverage = { sourceBound: true, materialized: true, isolatedExecution: true, resourceBound: true, cleanupVerified: true };
    } else if (lane === 'universal-private-world') {
      if (receipt.kind !== 'WorldsUniversalPrivateWorldExecution' || receipt.version !== 1 || receipt.status !== 'passed' || receipt?.case?.status !== 'passed' || receipt?.case?.result?.exitCode !== 0 || receipt?.completion !== 'completed' || !Array.isArray(receipt.verdicts) || !receipt.verdicts.length || receipt.verdicts.some(verdict => verdict?.status !== 'proven') || receipt?.cleanup?.verified !== true || Object.values(receipt.cleanup.residue ?? {}).some(value => !Array.isArray(value) || value.length) || !sha(receipt.worldDigest, `${id}.worldDigest`) || !sha(receipt.planDigest, `${id}.planDigest`)) fail(`${id} universal private-world receipt lacks execution, sealed claims, or verified cleanup`);
      source = { kind: 'sealed-private-world', runtime: 'universal-private-world', image: null };
      coverage = { sourceBound: false, materialized: false, isolatedExecution: true, resourceBound: true, cleanupVerified: true };
    } else if (lane === 'universal-private-world-matrix') {
      if (receipt.kind !== 'WorldsCrossRuntimePrivateWorldValidation' || receipt.version !== 1 || receipt.status !== 'passed' || !Array.isArray(receipt.results) || receipt.results.length < 2 || new Set(receipt.results.map(result => result?.runtime)).size !== receipt.results.length) fail(`${id} cross-runtime private-world receipt is incomplete`);
      for (const result of receipt.results) {
        if (typeof result?.runtime !== 'string' || result.status !== 'passed' || result.case !== 'passed' || result?.caseOutput?.exitCode !== 0 || result.completion !== 'completed' || result.cleanup !== true || !sha(result.planDigest, `${id}.${result.runtime}.planDigest`) || !object(result.source, `${id}.${result.runtime}.source`) || !git(result.source.commit, `${id}.${result.runtime}.source.commit`) || !git(result.source.tree, `${id}.${result.runtime}.source.tree`) || !sha(result.targetImage, `${id}.${result.runtime}.targetImage`) || !sha(result.executionCapsuleDigest, `${id}.${result.runtime}.executionCapsuleDigest`)) fail(`${id} cross-runtime private-world result lacks source-bound execution evidence`);
      }
      source = { kind: 'git-source-set', runtime: 'universal-private-world-matrix', image: null };
      coverage = { sourceBound: true, materialized: true, isolatedExecution: true, resourceBound: true, cleanupVerified: true };
    } else if (lane === 'stateful-simulator-snapshot-restore') {
      if (receipt.kind !== 'WorldsStatefulSimulatorSnapshotRestoreProof' || receipt.version !== 1 || receipt.status !== 'passed') fail(`${id} is not a passed stateful simulator restore receipt`);
      const revision = git(receipt?.source?.commit, `${id}.source.commit`); git(receipt?.source?.tree, `${id}.source.tree`);
      const image = sha(receipt.targetImage, `${id}.targetImage`); sha(receipt.executionCapsuleDigest, `${id}.executionCapsuleDigest`); sha(receipt.planDigest, `${id}.planDigest`); sha(receipt.checkpointDigest, `${id}.checkpointDigest`);
      if (receipt?.write?.cleanup !== true || receipt?.restore?.status !== 'passed' || receipt.restore.exitCode !== 0 || receipt.restore.cleanup !== true || receipt.publicEgressDenied !== true || receipt.error !== null) fail(`${id} stateful write, checkpoint restore, egress, or cleanup is incomplete`);
      source = {kind: 'git', revision, runtime: expected.runtime ?? 'stateful-simulator', image};
      coverage = {sourceBound: true, materialized: true, isolatedExecution: true, resourceBound: true, cleanupVerified: true};
    } else if (lane === 'provider' || lane === 'browser') {
      if (lane === 'provider' && receipt.kind === 'WorldsDomainPreservingSimulatorGatewayCrashRecoveryReceipt') {
        if (receipt.version !== 2 || receipt.status !== 'recovered-after-crash') fail(`${id} provider gateway receipt is not a complete recovery proof`);
        allSourceDigests(receipt, id); sha(receipt.sourceBindingDigest, `${id}.sourceBindingDigest`); sha(receipt.checkpointDigest, `${id}.checkpointDigest`); sha(receipt.contractDigest, `${id}.contractDigest`);
        if (receipt?.privateWorld?.internal !== true || receipt.privateWorld.noMasquerade !== true || receipt?.tls?.verified !== true || receipt?.checkpointRecovery?.freshGateway !== true || receipt.checkpointRecovery.exactRequest !== true || receipt.checkpointRecovery.status < 200 || receipt.checkpointRecovery.status > 299 || receipt?.state?.checkpointRestore !== true || receipt?.egress?.publicDenied !== true || receipt?.cleanup?.network !== true || receipt.cleanup.fixtureDirectoryRemoved !== true || receipt?.resources?.verified !== true || !Number.isSafeInteger(receipt.resources?.policy?.memoryBytes) || receipt.resources.policy.memoryBytes < 128 * 1024 * 1024 || !Number.isSafeInteger(receipt.resources?.policy?.cpuMilli) || receipt.resources.policy.cpuMilli < 100 || !Number.isSafeInteger(receipt.resources?.policy?.pids) || receipt.resources.policy.pids < 16 || receipt?.verdict?.passed !== true || receipt?.regressionRefusal?.exercised !== true) fail(`${id} provider gateway proof is incomplete`);
        source = { kind: 'source-digest-set', runtime: lane, image: null };
        coverage = { ...coverage, materialized: true, isolatedExecution: true, resourceBound: true, cleanupVerified: true };
      } else if (lane === 'browser' && receipt.kind === 'WorldsOwnedBrowserCellExecutionReceipt') {
        if (receipt.version !== 1 || receipt.status !== 'passed') fail(`${id} browser-cell receipt is not passed`);
        allSourceDigests(receipt, id); sha(receipt.image, `${id}.image`); sha(receipt.planDigest, `${id}.planDigest`); sha(receipt.worldIdDigest, `${id}.worldIdDigest`);
        if (receipt?.binding?.backend !== 'docker-oci' || receipt.binding.publicEgress !== false || receipt.binding.transport !== 'cdp-relay-v1' || receipt.binding.cacheStorage?.supported !== true || receipt.binding.cacheProcessStorage?.supported !== true || receipt?.resources?.verified !== true || !Number.isSafeInteger(receipt.resources?.policy?.memoryBytes) || receipt.resources.policy.memoryBytes < 128 * 1024 * 1024 || !Number.isSafeInteger(receipt.resources?.policy?.cpuMilli) || receipt.resources.policy.cpuMilli < 100 || !Number.isSafeInteger(receipt.resources?.policy?.pids) || receipt.resources.policy.pids < 16 || receipt?.execution?.visit?.status !== 200 || typeof receipt.execution.text !== 'string' || !receipt.execution.text || !sha(receipt.execution?.checkpoint?.digest, `${id}.execution.checkpoint.digest`) || receipt.execution.checkpoint.guarantee !== 'cookies-localstorage-indexeddb' || !sha(receipt.execution?.trace?.digest, `${id}.execution.trace.digest`) || receipt.execution.trace.encryption !== 'aes-256-gcm' || receipt?.cleanup?.world !== true || receipt.cleanup.directory !== true) fail(`${id} browser-cell proof is incomplete`);
        source = { kind: 'source-digest-set', runtime: lane, image: receipt.image };
        coverage = { ...coverage, materialized: true, isolatedExecution: true, resourceBound: true, cleanupVerified: true };
      } else {
        if (receipt.passed !== true) fail(`${id} proof is not passed`);
        allSourceDigests(receipt, id);
        if (lane === 'provider') {
          sha(receipt.policyDigest, `${id}.policyDigest`);
          if (receipt?.verdict?.passed !== true || receipt?.regressionRefusal?.exercised !== true) fail(`${id} does not prove provider policy/refusal`);
        } else {
          sha(receipt.planDigest, `${id}.planDigest`);
          if (!Array.isArray(receipt.images) || !receipt.images.length || receipt?.cleanup?.verified !== true || Object.values(receipt.cleanup.residue ?? {}).some((v) => !Array.isArray(v) || v.length)) fail(`${id} browser cleanup proof is incomplete`);
          for (const image of receipt.images) sha(image.image, `${id}.images[].image`);
        }
        source = { kind: 'source-digest-set', runtime: lane, image: null };
        coverage = { ...coverage, isolatedExecution: true, cleanupVerified: lane === 'browser' ? true : false };
      }
    } else fail(`${id} has unsupported lane ${lane}`);
    if (expected.revision && source.revision !== expected.revision) fail(`${id} expected revision mismatch`);
    return { id, lane, receiptDigest, source, coverage };
  });
  const incomplete = verified.flatMap(entry => Object.entries(entry.coverage)
    .filter(([, covered]) => !covered)
    .map(([property]) => ({ id: entry.id, property })));
  if (requireCompleteExecution && incomplete.length) {
    fail(`complete execution proof is missing: ${incomplete.map(item => `${item.id}.${item.property}`).join(', ')}`);
  }
  return {
    kind: 'WorldsCrossStackProofMatrix',
    version: 2,
    status: incomplete.length ? 'partial' : 'complete',
    entries: verified,
    incomplete,
  };
}
