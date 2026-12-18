// Public library surface. Target-specific contracts stay in Workload Packs.
export {
  WORLD_API_VERSION,
  FIDELITY,
  compileWorldSpec,
  fidelitySatisfies,
} from "@thewrkr/worlds-core/core/kernel";
export {
  compileWorkloadPack,
  verifyPlan,
  stateCompatibilityDigest,
  compareStateContracts,
} from "@thewrkr/worlds-core/core/workload";
export { WorldRuntime } from "@thewrkr/worlds-core/core/runtime";
export { composeUniversalDependencyWorld, composeUniversalDependencyWorldFromPrivateCache, prepareUniversalDependencyProtocolSecrets } from '@thewrkr/worlds-core/universal/universal-world-composition';
export { openWorldLease, executeWorldLease } from "@thewrkr/worlds-core/core/world-lease";
export { compileCausalClosure, verifyCausalClosure } from "@thewrkr/worlds-core/core/causal-closure";
export { DockerBackend } from "@thewrkr/worlds-worker/container/oci";
export { ensureHelperImage } from "@thewrkr/worlds-worker/container/helper-image";
export { startDaemon } from "@thewrkr/worlds-core/core/daemon";
export { verifyAssuranceProofIntent, assuranceDigest, canonicalAssuranceJson } from "@thewrkr/worlds-core/assurance/assurance-intent";
export { AssuranceSourceCapabilityBroker } from "@thewrkr/worlds-core/assurance/assurance-source-capability";
export { AssuranceProofExecutor } from "@thewrkr/worlds-core/assurance/assurance-proof-executor";
export { AssuranceAdapterRegistry } from "@thewrkr/worlds-core/assurance/assurance-adapters";
export { createNodeModuleAssuranceAdapter } from "@thewrkr/worlds-worker/node/node-module-assurance-adapter";
export { WorldServices } from "@thewrkr/worlds-core/core/world-services";
export { buildSource } from "@thewrkr/worlds-worker/build/source-build";
export { parseLiteralTurboPrune, runLiteralTurboPrune } from '@thewrkr/worlds-worker/core/turbo-prune-adapter';
export { acquirePinnedDockerfilePackages, replayPinnedDockerfilePackagesOffline } from '@thewrkr/worlds-worker/container/dockerfile-package-acquisition';
export { snapshotDockerfileRunAcquisition, replayDockerfileRunAcquisitionOffline, releaseDockerfileRunAcquisitionSnapshot } from '@thewrkr/worlds-worker/container/dockerfile-run-acquisition-snapshot';
export { snapshotDockerfileCompoundSetup, replayDockerfileCompoundSetupOffline } from '@thewrkr/worlds-worker/container/dockerfile-run-acquisition-snapshot';
export { compileRepositoryDiscovery, DiscoveryRefusal, REPOSITORY_DISCOVERY_VERSION } from '@thewrkr/worlds-intake/repository/repository-discovery';
export { admitRepositoryDiscovery, deriveAutonomousAdmission, deriveDependencyBootstrapAdmission, verifyDependencyBootstrapAdmission, compileDependencyBootstrapAdmissionSchedule, verifyDependencyBootstrapAdmissionSchedule, compileMeasuredDiscoveryPlan, verifyMeasuredDiscoveryPlan, verifyMeasuredDiscoveryObservation, compileMeasuredExecutionEscalation, issueMeasuredRuntimeExecutionReceipt, admitMeasuredRuntimeExecution, observeMeasuredRepositorySource, compilePinnedWorkspaceOutputEscalation, AdmissionRefusal } from '@thewrkr/worlds-intake/repository/repository-admission';
export { materializeDeclaredWorkspaceOutputs } from '@thewrkr/worlds-intake/core/workspace-output-materializer';
export { observeDockerfileBaseIdentity } from '@thewrkr/worlds-intake/dockerfile/dockerfile-base-observation';
export { observeDockerfilePackageAcquisition } from '@thewrkr/worlds-intake/dockerfile/dockerfile-package-observation';
export { rewriteDockerfileWithSetupSnapshot } from '@thewrkr/worlds-intake/dockerfile/dockerfile-snapshot-rewrite';
export { observeComposeImageIdentity } from '@thewrkr/worlds-intake/core/compose-image-observation';
export { resolveObservedImageFrontier } from '@thewrkr/worlds-intake/core/image-frontier-resolution';
export { materializeRepositoryCapsule } from '@thewrkr/worlds-intake/repository/repository-materializer';
export { compileMaterializationCacheIdentity } from '@thewrkr/worlds-store/core/materialization-cache-identity';
export { MaterializationCache } from '@thewrkr/worlds-store/core/materialization-cache';
export { forkOwnedStateFile, forkOwnedStateTree, ownedStateTreeIdentity } from '@thewrkr/worlds-core/state/owned-state-fork';
export {
  retainSourceBuildImage,
  restoreSourceBuildImage,
  releaseSourceBuildImageArtifact,
  readSourceBuildImageArtifact,
} from '@thewrkr/worlds-worker/build/source-build-artifact';
export {
  DurableJournal,
  MutationLedger,
  RecipeRunner,
  createCheckpoint,
  verifyCheckpoint,
  restoreCheckpoint,
  compareTwins,
  contentDigest,
} from "@thewrkr/worlds-core/state/state";
export {
  createExecRecipeAdapter,
  createHttpRecipeAdapter,
} from "@thewrkr/worlds-boundary/core/protocol-adapters";
export {
  EvidenceStore,
  ClaimLedger,
  ImpactGraph,
  PristineAuthority,
  CertifiedPool,
} from "@thewrkr/worlds-core/evidence/evidence";
export { BoundaryLab } from "@thewrkr/worlds-boundary/core/boundary";
export { IdentityAuthority } from "@thewrkr/worlds-boundary/core/identity";
export { issueSyntheticBrowserIdentity, installSyntheticBrowserSession, clearBrowserSession } from "@thewrkr/worlds-boundary/core/browser-identity";
export { BrowserPlane, bindWorldBrowser } from "@thewrkr/worlds-core/core/browser";
export {
  TelemetryReceiver,
  parseOtlpJson,
  parseTraceparent,
} from "@thewrkr/worlds-core/telemetry/telemetry";
export { SecretStore, Redactor, StreamingRedactor, assertNoRetainedPrivateKeyBytes, assertReusableArtifactMetadata } from "@thewrkr/worlds-core/core/secrets";
export { LeaseScheduler, AdmissionError } from "@thewrkr/worlds-core/core/scheduler";
export { EgressProxy } from "@thewrkr/worlds-boundary/core/egress";
export {
  compileCallbackContract,
  callbackSignature,
  CallbackDispatcher,
} from "@thewrkr/worlds-boundary/core/callbacks";
export { compileProviderContract, verifyProviderPlan } from '@thewrkr/worlds-contracts/provider-contract';
export { ProviderWorld } from '@thewrkr/worlds-boundary/provider/provider-contract';
export { ProviderStatePool } from '@thewrkr/worlds-boundary/provider/provider-state-pool';
export { compileBuildResources, recoverBuildLease } from '@thewrkr/worlds-worker/build/build-resources';
export { createOwnedTlsMaterial, OwnedTlsProxy } from '@thewrkr/worlds-boundary/core/owned-tls';
export { GitBoundary } from '@thewrkr/worlds-boundary/core/git-boundary';
export { importOpenApi, OPENAPI_IMPORT_LIMITS } from '@thewrkr/worlds-boundary/core/openapi-import';
export { EmulatorCatalog, EMULATOR_CATALOG_LIMITS } from '@thewrkr/worlds-boundary/core/emulator-catalog';
export { firebaseEmulatorStatePatch, firebaseEmulatorGracefulShutdownPatch, firebaseEmulatorExportCommand } from '@thewrkr/worlds-boundary/core/firebase-emulator-state';
export { CatalogueReceiptPool } from '@thewrkr/worlds-store/core/catalogue-receipt-pool';
export { PhysicalDirectoryFence } from '@thewrkr/worlds-store/physical/physical-directory-fence';
export { ResourceObserver, distribution } from '@thewrkr/worlds-core/telemetry/resource-observation';
export { ServiceResolver } from '@thewrkr/worlds-boundary/service/service-resolution';
export { compileDependencyResolution } from '@thewrkr/worlds-boundary/core/dependency-resolution';
export { sealGrpcProtocolObservation, compileGrpcModelRequirement } from '@thewrkr/worlds-boundary/grpc/grpc-protocol-observation';
export { createGrpcReplayCheckpoint, verifyGrpcReplayCheckpoint, startGrpcReplayGateway, admitGrpcReplayModel } from '@thewrkr/worlds-boundary/grpc/grpc-replay-gateway';
export { persistGrpcReplayCheckpoint, loadGrpcReplayCheckpoint } from '@thewrkr/worlds-boundary/grpc/grpc-replay-checkpoint-store';
export { sealOpaqueTlsProtocolObservation, createOpaqueTlsReplayCheckpoint, verifyOpaqueTlsReplayCheckpoint, startOpaqueTlsReplayGateway, admitOpaqueTlsReplayModel } from '@thewrkr/worlds-boundary/core/opaque-tls-replay';
export { persistOpaqueTlsReplayCheckpoint, loadOpaqueTlsReplayCheckpoint } from '@thewrkr/worlds-boundary/core/opaque-tls-replay-checkpoint-store';
export { generateServiceCandidate } from '@thewrkr/worlds-boundary/service/service-candidate-generator';
export { learnAutonomousServiceModels } from '@thewrkr/worlds-core/core/autonomous-service-learning';
export { restoreCallbackOwnedVolume } from '@thewrkr/worlds-boundary/core/callback-checkpoint';
export { exportBuildArtifact, materializeBuildArtifact, recoverBuildArtifactLease } from '@thewrkr/worlds-worker/build/build-artifacts';

export { compileCheckpointMigration } from '@thewrkr/worlds-core/state/checkpoint-migration';

export { verifyMissingServiceObservation } from '@thewrkr/worlds-boundary/service/service-observation';

export { ServiceRerun } from '@thewrkr/worlds-boundary/service/service-rerun';
export { verifyResolvedServiceObservation } from '@thewrkr/worlds-boundary/service/service-observation';

export { resolveComposeServiceClosure, launchComposeWorkspace, observeComposeWorkspace, destroyComposeWorkspace, startComposeWorkspace } from '@thewrkr/worlds-worker/core/compose-workspace';

export { compileMaterializationSourceClosure } from '@thewrkr/worlds-intake/source/source-closure';
export { bindRepositoryCapabilities } from '@thewrkr/worlds-intake/repository/repository-capability-bindings';

export { LocalObjectStore, canonicalJson, objectDigest } from '@thewrkr/worlds-store/core/object-store';
export { snapshotRepository, createRepositoryPack } from '@thewrkr/worlds-intake/repository/repository-pack';
export { S3ObjectStore, objectStoreFromEnvironment } from '@thewrkr/worlds-store/core/s3-object-store';

export { compileCrossStackProofMatrix } from "@thewrkr/worlds-core/core/cross-stack-proof-matrix";
export {
  MicroWorldKernel,
  microWorldRepetitionCoordinate,
  microWorldObservedReplayDigest,
  microWorldProofManifestDigest,
} from "../../worlds-microworld/src/kernel.mjs";

export { synthesizeSourceBoundTargetTopology, admitDockerfileBaseResolution, admitDockerfileBaseResolutionReceipt } from "@thewrkr/worlds-intake/repository/repository-target-topology";
export { deriveDockerfileTargetAdmissions } from "@thewrkr/worlds-intake/repository/repository-admission";
export { compileUniversalDependencyFabricPlan, compileUniversalDependencyFabricPlans, verifyUniversalDependencyFabricPlan, verifyUniversalDependencyFabricPlanSet, compileUniversalDependencyCaptureSchedule, verifyUniversalDependencyCaptureSchedule, verifyUniversalDependencyFabricResolution, resolveUniversalDependencyFabricPlan, deriveUniversalDependencyRuntimeBindings } from '@thewrkr/worlds-intake/core/universal-dependency-fabric';
export { admitPrivateProtocolCapture, learnUniversalDependencyFabricFromPrivateCaptures } from '@thewrkr/worlds-intake/core/protocol-capture-learning';
export { bootstrapOpaqueTlsProtocolCapture, bootstrapGrpcProtocolCapture, bootstrapDiscoveredProtocolCapture, bootstrapDiscoveredProtocolCaptures, deriveDiscoveredProtocolRuntimeBinding, deriveDiscoveredProtocolExecution, deriveSourceBoundProvisionalResponse } from '@thewrkr/worlds-core/core/protocol-capture-bootstrap';
export { executeUniversalDependencyCaptureSchedule } from '@thewrkr/worlds-core/universal/universal-dependency-capture-orchestrator';
export { executeUniversalDependencyReplayWorld } from '@thewrkr/worlds-core/universal/universal-dependency-replay-executor';
export { compileTargetExecutionProofPrerequisites } from "@thewrkr/worlds-intake/core/target-execution-proof";
export { compileDatabaseStateRestorationEvidencePlan } from "@thewrkr/worlds-intake/database/database-state-restoration-evidence";
export { compileProviderOperationEvidencePlan } from "@thewrkr/worlds-intake/core/provider-operation-evidence";
export { compileSourceAuthorizedDomainBinding } from "@thewrkr/worlds-intake/source/source-authorized-domain-binding";
export { compileObservedSourceAuthorizedDomainBinding } from "@thewrkr/worlds-intake/source/source-authorized-domain-binding";
export { deriveLockedNodeSdkOperationCandidate } from '@thewrkr/worlds-intake/core/locked-node-sdk-operation';
export { prepareDomainSimulatorGatewayWorkload, attestDomainSimulatorGatewayWorkload } from '@thewrkr/worlds-worker/core/domain-simulator-workload';
export { prepareProviderCellPrivateObservation, verifyProviderCellPrivateObservation } from '@thewrkr/worlds-worker/core/provider-cell-observation';
export { prepareResolveProcessWorldBridge } from '@thewrkr/worlds-intake/core/resolve-process-world-bridge';
export { admitContractBoundSimulatorCheckpoint, replayContractBoundSimulatorOffline } from '@thewrkr/worlds-boundary/provider/provider-simulator-checkpoint';
export { compileDatabaseQueryOperationEvidencePlan } from '@thewrkr/worlds-intake/database/database-query-operation-evidence';
export { compileDatabaseRouteOperationEvidencePlan } from '@thewrkr/worlds-intake/database/database-route-operation-evidence';
export { admitDatabaseRouteExecutionObservation } from '@thewrkr/worlds-intake/database/database-route-execution-observation';
export { bindDatabaseRouteExecutionObservationToTarget } from '@thewrkr/worlds-intake/core/target-execution-proof';
export { compileRouteExecutionObservationCollector } from '@thewrkr/worlds-intake/core/route-execution-observation-collector';
export { compileHostProcessRouteExecutionObservationCollector } from '@thewrkr/worlds-intake/core/route-execution-observation-collector';
export { compileDependencyAcquisitionCapability } from '@thewrkr/worlds-intake/core/dependency-acquisition-capability';
export { verifyFullProductExecutionCompleteness } from '@thewrkr/worlds-intake/core/full-product-execution-completeness';
export { sealExecutionCoverageObservation, verifySealedExecutionCoverageObservation } from '@thewrkr/worlds-intake/core/sealed-execution-coverage';
export { persistDependencyCapability, readDependencyCapability, clearDependencyCapability } from '@thewrkr/worlds-store/core/dependency-capability-cache';
export { measureDependencyCapabilityCache } from '@thewrkr/worlds-store/core/dependency-capability-cache';
export { compileArtifactIdentityScope, canShareArtifactScope } from '@thewrkr/worlds-store/core/artifact-identity-scope';
export { acquireDependencyCapabilityReader, releaseDependencyCapabilityReader, clearDependencyCapabilityFenced } from '@thewrkr/worlds-store/core/dependency-capability-cache';
export { admitExecutionObservationCompatibility } from '@thewrkr/worlds-intake/core/execution-observation-compatibility';
export { planDependencyCapabilityRetry } from '@thewrkr/worlds-intake/core/dependency-acquisition-capability';
export { sealEscalationReceipt } from '@thewrkr/worlds-intake/core/escalation-receipt';
export { admitDependencyResourcePlan } from '@thewrkr/worlds-intake/core/dependency-acquisition-capability';
export { compilePrivateRegistryEscalation } from '@thewrkr/worlds-intake/core/private-registry-escalation';
export { aggregateCacheBenchmarks } from '@thewrkr/worlds-store/core/cache-benchmark-aggregate';
export { bindMaterializationBenchmark } from '@thewrkr/worlds-store/core/cache-benchmark-aggregate';
export { sanitizeIsolatedWorkspace } from '@thewrkr/worlds-worker/core/isolated-workspace-sanitizer';
export { preparePnpmPortableDependencyPlatform } from '@thewrkr/worlds-worker/node/pnpm-platform-preparation';
export { compileServiceDependencyEscalation } from '@thewrkr/worlds-intake/core/service-dependency-escalation';
export { retainPnpmCache, verifyPnpmCacheReplay } from '@thewrkr/worlds-worker/node/pnpm-cache-acquisition';
export { admitDependencyClosureEvidence } from '@thewrkr/worlds-intake/core/dependency-closure-evidence';
export { admitPnpmOfflineProductionDependencyClosure } from '@thewrkr/worlds-intake/core/dependency-closure-evidence';
export { bindLegacyPnpmReceiptProvenance } from '@thewrkr/worlds-intake/core/dependency-closure-evidence';
export { admitSourceBuildClosure } from '@thewrkr/worlds-intake/source/source-build-closure';
export { deriveFunctionalRuntimeClosure, admitFunctionalRuntimeRelease } from '@thewrkr/worlds-worker/build/runtime-closure-fallback';
export { admitFunctionalRuntimeObservation } from '@thewrkr/worlds-intake/core/functional-runtime-observation';
export { compileDeployStallEscalation } from '@thewrkr/worlds-intake/core/deploy-stall-escalation';
export { materializeSealedRuntimeClosure } from '@thewrkr/worlds-worker/build/sealed-runtime-closure';
export { materializeExecutableRuntimeClosure } from '@thewrkr/worlds-worker/build/executable-runtime-closure';
export { admitWarmRestoreReceipt } from '@thewrkr/worlds-store/core/warm-restore-admission';
export { attestOwnedDependencyBinaryAcquisition } from '@thewrkr/worlds-worker/build/dependency-binary-acquisition';
export { MICRO_WORLD_FIDELITY, MICRO_WORLD_BEHAVIOR_DIMENSIONS, MICRO_WORLD_DIMENSIONS, microWorldFidelityIncludes, microWorldDimensionsFromBehavior, compileMicroWorldCertificationCoordinate, MicroWorldCertificationKernel } from '../../worlds-microworld/src/index.mjs';
export { microWorldOpaqueReconstructionCoordinate, MicroWorldOpaqueCertificationKernel, reconstructOpaqueMicroWorldCertificate } from '../../worlds-microworld/src/reconstruction.mjs';
export { issueGlobalMicroWorldCertificate, verifyGlobalMicroWorldCertificate } from '../../worlds-microworld/src/global-certification.mjs';
export { admitDomainPreservingSimulatorGateway, startDomainPreservingSimulatorGateway, prepareDomainPreservingSimulatorWorld, restoreDomainPreservingSimulatorWorld } from '@thewrkr/worlds-boundary/core/domain-preserving-simulator-gateway';
export { attestDerivedLockTransformation } from '@thewrkr/worlds-intake/core/derived-lock-transformation';
export { admitDerivedLockOfflineDependencyClosure } from '@thewrkr/worlds-intake/core/dependency-closure-evidence';
export { bindFunctionalRuntimeClosure } from '@thewrkr/worlds-intake/core/functional-runtime-closure-binding';
export { openOwnedPrivateDockerNetwork, closeOwnedPrivateDockerNetwork } from '@thewrkr/worlds-worker/network/owned-private-network';
export { observeOwnedContainerOperation, verifyOwnedContainerOperationObservation } from '@thewrkr/worlds-worker/container/owned-container-operation-observation';
export { observeTwoPhaseOwnedContainerOperation, verifyTwoPhaseOwnedContainerOperationObservation } from '@thewrkr/worlds-worker/container/owned-container-operation-observation';
export { produceEnrichedSourceOperationObservation, verifyEnrichedSourceOperationObservation } from '@thewrkr/worlds-worker/process/enriched-source-operation-observation';
export { issueOwnedMultiProcessOperationReceipt, verifyOwnedMultiProcessOperationReceipt } from '@thewrkr/worlds-worker/process/multi-process-operation-receipt';
export { produceEnrichedMultiProcessSourceOperationObservation, verifyEnrichedMultiProcessSourceOperationObservation } from '@thewrkr/worlds-worker/process/enriched-multi-process-operation-observation';
export { extractBoundedCommandLanguageGrammar } from '@thewrkr/worlds-intake/core/bounded-command-language-grammar';
export { extractCompoundEntrypointTopology } from '@thewrkr/worlds-intake/core/compound-entrypoint-topology';
export { analyzeSymbolicCommandLanguage } from '@thewrkr/worlds-intake/core/symbolic-command-language-analysis';
export { scheduleAuthorityCollection, verifyAuthorityCollectionSchedule, issueAuthorityCollectionBatchObservation, verifyAuthorityCollectionBatchObservation, aggregateAuthorityCollection } from '@thewrkr/worlds-intake/core/authority-collection-schedule';

export { sealUniversalWorldOperationalEvidence, verifyUniversalWorldOperationalEvidence, sealUniversalDependencyFabricEvidence, verifyUniversalDependencyFabricEvidence } from '@thewrkr/worlds-core/universal/universal-world-evidence';

export { ensureOwnedProtocolRuntime, verifyOwnedProtocolRuntime, ownedProtocolRuntimeCommand } from '@thewrkr/worlds-worker/core/protocol-runtime';
export { scheduleRuntimeDomainCollection, verifyRuntimeDomainCollectionSchedule, issueRuntimeDomainCollectionBatchObservation, verifyRuntimeDomainCollectionBatchObservation, aggregateRuntimeDomainCollection } from '@thewrkr/worlds-intake/core/runtime-domain-collection-schedule';
export { scheduleResidualClosureWork, verifyResidualClosureSchedule, issueResidualClosureBatchObservation, verifyResidualClosureBatchObservation, aggregateResidualClosureWork } from '@thewrkr/worlds-intake/core/residual-closure-schedule';
export { executeResidualClosureBatch } from '@thewrkr/worlds-worker/build/residual-closure-worker';
export { issueMeasuredRuntimeTopologyReceipt } from '@thewrkr/worlds-worker/build/measured-runtime-topology';

export { persistMeasuredRuntimeReplay, loadMeasuredRuntimeReplay, verifyMeasuredRuntimeReplayArtifact } from '@thewrkr/worlds-worker/build/measured-runtime-replay-store';
export { replayMeasuredRuntime } from '@thewrkr/worlds-worker/build/measured-runtime-replay-store';
