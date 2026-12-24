import path from 'node:path';

import {assuranceDigest} from '@thewrkr/worlds-contracts/assurance-json';
import {admitModuleWorldPlan} from '@thewrkr/worlds-contracts/module-adapter';
import {digest} from '@thewrkr/worlds-store/core/persistence';
import {materializeRepositoryAssuranceRuntime} from '@thewrkr/worlds-worker/repository/repository-assurance-materialization';
import {createAssuranceContainerLease} from '@thewrkr/worlds-worker/assurance/assurance-container-lease';
import {runModuleWorld} from '@thewrkr/worlds-worker/module/module-world-runtime';

/**
 * Enters one function of a committed Python, Ruby or PHP file inside its
 * admitted module world. the wrkr rediscovers the entry's module bindings
 * from pinned source and admits the plan against them with the trusted
 * module adapter registry; a plan written for another inventory, or one that
 * cuts an open binding, is refused before anything runs.
 */
export function validateModuleWorldInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !['entryPath', 'symbol', 'world', 'runtimeId', 'cuts'].includes(key))) throw new Error('Module world input is invalid');
  if (typeof input.entryPath !== 'string' || !input.entryPath || input.entryPath.startsWith('/') || input.entryPath.includes('\\') || input.entryPath.split('/').some(part => !part || part === '.' || part === '..')) throw new Error('Module world entry path is invalid');
  if (typeof input.symbol !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/u.test(input.symbol)) throw new Error('Module world entry symbol is invalid');
  if (input.runtimeId !== undefined && (typeof input.runtimeId !== 'string' || !input.runtimeId)) throw new Error('Module world runtime id is invalid');
  return input;
}

export async function executeRepositoryModuleWorld({source, input, signal, backend, repositoryIntake, allowBuildNetwork, buildResources, storagePolicy, worldRuntime, sourceImageArtifactMaxBytes, materializationWaitMs, timeoutMs, memoryMiB, cpus, determinismRuns = 2}) {
  validateModuleWorldInput(input);
  if (typeof repositoryIntake?.discoverModuleBoundaries !== 'function' || typeof repositoryIntake?.moduleAdapterRegistry !== 'function') throw new Error('Module world requires the intake module discovery');
  const discovered = repositoryIntake.discoverModuleBoundaries({source, entryPath: input.entryPath, symbol: input.symbol});
  const registry = repositoryIntake.moduleAdapterRegistry();
  const admission = admitModuleWorldPlan(input.world, discovered.inventory, registry);
  if (input.cuts !== undefined) {
    // Coordinates the proof named for its analysis must be exactly the admitted cuts.
    const key = cut => JSON.stringify([cut.language, cut.importer, cut.specifier, cut.exportName]);
    const candidates = new Map(discovered.inventory.candidates.map(candidate => [candidate.id, candidate.coordinate]));
    const admitted = admission.plan.cuts.map(cut => key(candidates.get(cut.candidateId))).sort();
    if (!Array.isArray(input.cuts) || JSON.stringify(input.cuts.map(key).sort()) !== JSON.stringify(admitted)) throw new Error('Module world cut coordinates differ from the admitted cuts');
  }
  const runtime = await materializeRepositoryAssuranceRuntime({source, repositoryIntake, backend, runtimeId: input.runtimeId, sourcePath: input.entryPath, scriptMode: true, signal, allowBuildNetwork, buildResources, storagePolicy, worldRuntime, sourceImageArtifactMaxBytes, materializationWaitMs});
  try {
    const {capsule, imageConfig, image} = runtime;
    const workdir = imageConfig?.WorkingDir || '/';
    const world = await runModuleWorld({backend, image, imageConfig, language: discovered.language, inventory: discovered.inventory, admission, bindings: discovered.bindings, workdir, timeoutMs, memoryMiB, cpus,
      cacheDirectory: source.cacheDirectory, signal, runs: determinismRuns, verifyEntry: {path: path.posix.join(workdir, input.entryPath), digest: discovered.entryDigest},
      createLease: name => createAssuranceContainerLease({backend, source, name, ttlMs: Math.max(1000, timeoutMs + 150000)})});
    const moduleWorld = {kind: 'WorldsModuleWorldEvidence', version: 1, language: discovered.language, inventory: discovered.inventory, plan: admission.plan, receipt: world.receipt,
      observation: world.observation, observationDigest: world.observationDigest, audit: world.audit, guest: world.guest, determinismRuns: world.runs};
    const output = world.observation;
    const evidence = {kind: 'WorldsRepositoryExecutionEvidence', version: 1, source: {repositoryId: source.repositoryId ?? null, revision: source.revision}, runtimeId: capsule.runtime.id, capsuleDigest: capsule.digest, image,
      cwd: workdir, network: 'none', entrypointDigest: discovered.entryDigest, outputDigest: assuranceDigest(output), moduleWorld, determinismRuns: world.runs};
    return {status: 'passed', output, outputDigest: digest(output), evidence, evidenceDigest: assuranceDigest(evidence)};
  } finally { await runtime.releaseImage?.(); }
}

/** Runtime-worker adapter for function proofs in a module world. */
export function createModuleWorldAssuranceAdapter({backend, repositoryIntake, allowBuildNetwork = false, timeoutMs = 120000, memoryMiB = 1024, cpus = 1, buildResources, storagePolicy, worldRuntime, sourceImageArtifactMaxBytes = backend?.maxArchiveBytes ?? 8 * 1024 ** 3, materializationWaitMs = 1800000} = {}) {
  if (!backend || typeof backend.run !== 'function') throw new Error('Module world requires an owned OCI backend');
  return Object.freeze({
    id: 'module-world', inputModes: ['module-function'], roles: ['trigger'], maximumCode: 'executed', maximumFidelity: 'simulated',
    async execute({source, node, input, signal}) {
      if (!node || node.role !== 'trigger' || node.code !== 'executed') throw new Error('A module world executes its entry function as the proof trigger');
      return executeRepositoryModuleWorld({source, input: structuredClone(input), signal, backend, repositoryIntake, allowBuildNetwork, buildResources, storagePolicy, worldRuntime, sourceImageArtifactMaxBytes, materializationWaitMs, timeoutMs, memoryMiB, cpus});
    },
  });
}

