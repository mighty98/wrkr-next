import {createJvmSourceAuthority as jvmSourceWorker} from '@thewrkr/worlds-worker/jvm/jvm-source-authority';
export const createJvmSourceAuthority = (options = {}) => jvmSourceWorker({...options, repositoryIntake});
import {createGoNativeEvaluationAssuranceAdapter as nativeEvaluationWorker} from '@thewrkr/worlds-worker/go/go-native-evaluation-assurance-adapter';
import {createRepositorySurfaceManager as surfaceWorker} from '@thewrkr/worlds-worker/repository/repository-surface-manager';
import {createRepositoryServiceAssuranceAdapter as serviceWorker} from '@thewrkr/worlds-worker/assurance/repository-service-assurance-adapter';
import { Worker } from 'node:worker_threads';
import { deriveAutonomousAdmission, deriveRepositoryModuleAdmission, deriveDockerfileTargetAdmissions, deriveRepositoryScriptAdmission, deriveSourceEntrypointAdmission } from '@thewrkr/worlds-intake/repository/repository-admission';
import {deriveRustWorkspaceAdmission} from '@thewrkr/worlds-intake/core/rust-workspace-policy';
import { materializeRepositoryCapsule } from '@thewrkr/worlds-intake/repository/repository-materializer';
import { discoverNetworkBoundaryCandidates } from '@thewrkr/worlds-intake/network/network-boundary-discovery';
import { discoverStorageBoundaryCandidates } from '@thewrkr/worlds-intake/storage/storage-boundary-discovery';
import {discoverRepositoryProcessBoundaries} from '@thewrkr/worlds-intake/core/process-boundary-discovery';
import {discoverRepositoryModuleBoundaries, moduleAdapterRegistry} from '@thewrkr/worlds-intake/module/module-world-discovery';
import {createModuleWorldAssuranceAdapter as moduleWorker} from '@thewrkr/worlds-worker/repository/repository-module-world';
import {discoverRepositoryModuleTierBoundaries} from '@thewrkr/worlds-intake/module/module-tier-discovery';
import { createRepositoryRuntimeAssuranceAdapter as runtimeWorker, createControlledModuleWorldAssuranceAdapter as controlledWorker } from '@thewrkr/worlds-worker/assurance/repository-runtime-assurance-adapter';

function compileRepositoryDiscovery({repository, commit, signal}) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./repository-discovery-worker.mjs', import.meta.url), {workerData: {repository, commit}, resourceLimits: {maxOldGenerationSizeMb: 1024}, execArgv: []});
    let settled = false;
    const finish = async (error, value) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', abort);
      await worker.terminate();
      if (error) reject(error); else resolve(value);
    };
    const abort = () => { void finish(signal.reason instanceof Error ? signal.reason : new Error('Repository discovery aborted')); };
    worker.once('message', message => { void finish(message.error ? Object.assign(new Error(message.error.message), message.error) : null, message.result); });
    worker.once('error', error => { void finish(error); });
    worker.once('exit', code => { if (!settled) void finish(new Error(`Repository discovery worker exited without a result (${code})`)); });
    signal?.addEventListener('abort', abort, {once: true});
    if (signal?.aborted) abort();
  });
}

// Intake owns repository interpretation; workers own isolated execution. Inject
// the intake capabilities rather than making the worker depend back on intake.
const repositoryIntake = Object.freeze({discoverNetworkBoundaryCandidates,discoverStorageBoundaryCandidates,discoverProcessBoundaries: discoverRepositoryProcessBoundaries,discoverModuleBoundaries: discoverRepositoryModuleBoundaries,discoverModuleTierBoundaries: discoverRepositoryModuleTierBoundaries,moduleAdapterRegistry,deriveRustWorkspaceAdmission,deriveRepositoryModuleAdmission,compileRepositoryDiscovery, deriveAutonomousAdmission, deriveDockerfileTargetAdmissions, deriveRepositoryScriptAdmission, deriveSourceEntrypointAdmission, materializeRepositoryCapsule});
export const createRepositoryRuntimeAssuranceAdapter = (options = {}) => runtimeWorker({...options, repositoryIntake});
export const createControlledModuleWorldAssuranceAdapter = (options = {}) => controlledWorker({...options, repositoryIntake});
export const createModuleWorldAssuranceAdapter = (options = {}) => moduleWorker({...options, repositoryIntake});

export const createRepositoryServiceAssuranceAdapter = (options = {}) => serviceWorker({...options, repositoryIntake});
export {serviceMatchAssuranceAdapter} from '@thewrkr/worlds-worker/assurance/repository-service-assurance-adapter';

export const createRepositorySurfaceManager = (options = {}) => surfaceWorker({...options, repositoryIntake});
export {createRepositorySliceAssuranceAdapter,worldObservationAssuranceAdapters} from '@thewrkr/worlds-worker/assurance/repository-slice-assurance-adapter';

export {createGoCompilerEvidenceAssuranceAdapter} from '@thewrkr/worlds-worker/go/go-compiler-evidence-assurance-adapter';

export const createGoNativeEvaluationAssuranceAdapter=(options={})=>nativeEvaluationWorker({...options,repositoryIntake});

export {createRustDefinitionSurvivalAssuranceAdapter} from '@thewrkr/worlds-worker/rust/rust-definition-survival-assurance-adapter';
