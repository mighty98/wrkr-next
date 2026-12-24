import {requireInstalledProcessControls} from '@thewrkr/worlds-worker/process/process-control-readiness';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {assuranceDigest} from '@thewrkr/worlds-contracts/assurance-json';
import {admitProcessWorldPlan, admitTerminalPlan, admitOwnerTerminalPlan} from '@thewrkr/worlds-contracts/process-world';
import {processWallClockRange} from '@thewrkr/worlds-contracts/process-controls';
import {admitComposedWorld, composedWorldEvidence} from '@thewrkr/worlds-contracts/composed-world';
import {openOwnedNetworkWorld} from '@thewrkr/worlds-worker/network/network-world';
import {openStorageWorld, storageAdmissionResolution} from '@thewrkr/worlds-worker/storage/storage-world';
import {randomUUID} from 'node:crypto';
import {digest} from '@thewrkr/worlds-store/core/persistence';
import {materializeRepositoryAssuranceRuntime} from '@thewrkr/worlds-worker/repository/repository-assurance-materialization';
import {admitPythonAttributeResultFlow} from '@thewrkr/worlds-worker/python/python-attribute-flow-admission';
import {admitPythonAttributeObservation} from '@thewrkr/worlds-worker/python/python-attribute-admission';
import {admitPythonFiniteRegistryObservation} from '@thewrkr/worlds-worker/python/python-registry-admission';
import {derivePythonDependencyCompatibilityProfile, findRetainedPythonDependencyCompatibilityProfile} from '@thewrkr/worlds-worker/python/python-dependency-recovery';
import {createAssuranceContainerLease} from '@thewrkr/worlds-worker/assurance/assurance-container-lease';
import {buildPythonProcessInvocation, validateRepositoryCommandWorldInput, validateRepositoryScriptInput} from '@thewrkr/worlds-worker/repository/repository-script-invocation';
import {javaLauncher, processInvocation, processWorldGuests, requireRuntimeGuest, runProcessWorld, withRuntimeGuestOptions} from '@thewrkr/worlds-worker/process/process-world-runtime';
import {admitProcessBatch, processBatchInputs, processBatchCaseDigest} from '@thewrkr/worlds-contracts/process-batch';
import {runProcessBatch} from '@thewrkr/worlds-worker/process/process-batch-execution';
import {admitOwnerContainerDelivery,ownerContainerInvocation} from '@thewrkr/worlds-contracts/owner-container-delivery';
import {moduleTierPeer} from '@thewrkr/worlds-contracts/module-tier';
import {admitModuleTierRun} from '@thewrkr/worlds-worker/module/module-tier-admission';
import {moduleTierRunEvidence, prepareModuleTierGuest} from '@thewrkr/worlds-worker/module/module-tier-runtime';

/**
 * Runs a committed entry file of any materialized runtime (node, python, ruby,
 * php, dotnet, go, rust, jvm, container) inside its admitted process world.
 * the wrkr rediscovers the entry's boundary inventory from pinned source and
 * admits the plan against it; a plan written for another inventory, or one
 * that supplies an input without a cut, is refused before anything runs.
 *
 * With an admitted network world the two compose: one admission binds both
 * plans to this source and entry, every run gets a fresh network world whose
 * gateway answers the program's outside calls, and the evidence carries one
 * receipt set with the process and network receipts.
 *
 * With a module tier (`input.moduleTier`, a module-tier plan) Worlds
 * also rediscovers the entry's module boundaries, admits both plans under one
 * process and module admission, has the language's adapter install the cuts
 * (compiled in, or loaded by the run), and seals the module receipt from the
 * guest's audit. With a network world too, the one module tier admission and
 * receipt set name the process, network and module tiers together.
 *
 * With an admitted storage world (alone or next to a network world) its
 * engines are opened once, migrated and seeded before the first run, reset to
 * that seeded state before every run, and bound into the process through the
 * variables discovery proved it reads; the receipt set carries its receipt too.
 */
export async function executeRepositoryProcessWorld({source, input, signal, onProgress, backend, repositoryIntake, allowBuildNetwork, processControlPreinstalled = false, buildResources, storagePolicy, worldRuntime, sourceImageArtifactMaxBytes, materializationWaitMs, timeoutMs, memoryMiB, cpus, determinismRuns = 2, recovery = null, networkWorld = null, storageWorld = null}) {
  const progress=event=>{try{onProgress?.({...event,attemptIndex:recovery?1:0});}catch{/* Diagnostic reporting never changes a proof. */}};
  // A script names its entry and is started by its language; a command names the entry its own argv runs.
  const command = input?.scriptPath === undefined;
  if (command) validateRepositoryCommandWorldInput(input); else validateRepositoryScriptInput(input);
  const entryPath = input.scriptPath ?? input.entryPath;
  if (typeof repositoryIntake?.discoverProcessBoundaries !== 'function') throw new Error('Process world requires the intake process-boundary discovery');
  const discovered = repositoryIntake.discoverProcessBoundaries({source, entryPath});
  const {inventory, mechanisms, language} = discovered;
  const admission = admitProcessWorldPlan(input.world, inventory, mechanisms);
  const selectedControls = inventory.candidates.filter(candidate => admission.plan.cuts.some(cut => cut.candidateId === candidate.id));
  const needsGuest = selectedControls.some(candidate => ['clock','random'].includes(candidate.coordinate.kind));
  if (processControlPreinstalled) await requireInstalledProcessControls({backend,cacheDirectory:source.cacheDirectory,signal,language,needsGuest,
    random:mechanisms?.random === 'runtime-random',guid:selectedControls.some(candidate => candidate.operations?.includes('Guid.NewGuid'))});
  const ownerDelivery=input.ownerDelivery===undefined?null:admitOwnerContainerDelivery(input.ownerDelivery);
  if(ownerDelivery&&(language!=='container'||command||admission.plan.inputs.argv.length||Object.keys(admission.plan.inputs.env).length||admission.plan.inputs.stdin!==null||admission.plan.inputs.files.length||admission.plan.clock!==null||admission.plan.randomSeed!==null||networkWorld||storageWorld))
    throw new Error('Owner Dockerfile delivery is separate from source-read cuts and outside worlds.');
  const terminalPlan = input.terminal === undefined ? null : ownerDelivery
    ? admitOwnerTerminalPlan(input.terminal, ownerDelivery) : admitTerminalPlan(input.terminal, admission);
  if (terminalPlan && admission.plan.cuts.some(cut => { const coordinate = inventory.candidates.find(candidate => candidate.id === cut.candidateId)?.coordinate; return coordinate?.kind === 'process' && coordinate.channel === 'stderr'; }))
    throw new Error('A PTY merges stderr into its terminal transcript and cannot install a separate stderr observation cut');
  const batch = input.batch === undefined ? null : admitProcessBatch(input.batch);
  const batchAdmissions = new Map((batch?.cases ?? []).map(item => [item.digest,
    admitProcessWorldPlan({...input.world, inputs: processBatchInputs(input.world, item.request)}, inventory, mechanisms)]));
  const composed = networkWorld || storageWorld ? admitComposedWorld({process: {inventory, plan: input.world, mechanisms}, ...(networkWorld ? {network: {inventory: networkWorld.inventory, plan: networkWorld.plan}} : {}), ...(storageWorld ? {storage: storageWorld.input} : {})}) : null;
  // One admission binds the module tier to the process world and, when the proof has them, its network and storage worlds.
  const moduleTier = input.moduleTier === undefined ? null : admitModuleTierRun({source, entryPath, plan: input.moduleTier, repositoryIntake,
    peers: [moduleTierPeer('process', composed?.process ?? admission, inventory), ...(composed?.network ? [moduleTierPeer('network', composed.network, networkWorld.inventory)] : []),
      ...(composed?.storage ? [moduleTierPeer('storage', composed.storage.admission, storageWorld.input.inventory)] : [])]});
  const moduleBuild = moduleTier?.build ?? null;
  const entryBytes = execFileSync('git', ['-C', source.repository, 'show', `${source.revision}:${entryPath}`], {maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe']});
  const entryDigest = createHash('sha256').update(entryBytes).digest('hex');
  progress({stage:'materializing'});
  const runtime = await materializeRepositoryAssuranceRuntime({source, repositoryIntake, backend, runtimeId: input.runtimeId, ...(command ? {} : {sourcePath: entryPath, scriptMode: true}), goProcessControl: language === 'go', ...(storageWorld ? {storageWorld: storageAdmissionResolution(storageWorld.admitted)} : {}), ...(moduleBuild ? {moduleTier: moduleBuild} : {}),
    ...(recovery?.profile ? {pythonDependencyProfile: recovery.profile} : {}), signal, allowBuildNetwork, buildResources, storagePolicy, worldRuntime, sourceImageArtifactMaxBytes, materializationWaitMs});
  let released = false, storage = null;
  const release = async () => { if (!released) { released = true; try { await storage?.close(); } finally { await runtime.releaseImage?.(); } } };
  try {
    const {capsule, imageConfig, image} = runtime;
    progress({stage:'image-ready',image});
    const runtimeLanguage = capsule.runtime.runtime === 'container' ? 'container' : language;
    const containerRandomCut = language === 'container' && admission.plan.cuts.some(cut => inventory.candidates.find(candidate => candidate.id === cut.candidateId)?.coordinate.kind === 'random');
    if (containerRandomCut) {
      // Source discovery links a literal C build to a Dockerfile CMD. An
      // inherited ENTRYPOINT or a changed materialized CMD would run something
      // else even when that source lineage was correct at the Git revision.
      const instructions = entryBytes.toString('utf8').split('\n').map(line => line.trim());
      const commands = instructions.filter(line => /^CMD\s+/iu.test(line));
      let declared;
      try { declared = commands.length === 1 ? JSON.parse(commands[0].replace(/^CMD\s+/iu, '')) : null; } catch { declared = null; }
      const actualEntrypoint = imageConfig?.Entrypoint ?? [], actualCommand = imageConfig?.Cmd ?? [];
      if (instructions.some(line => /^ENTRYPOINT\s+/iu.test(line)) || !Array.isArray(declared) || !declared.length || declared.some(item => typeof item !== 'string')
          || !Array.isArray(actualEntrypoint) || actualEntrypoint.length || !Array.isArray(actualCommand) || JSON.stringify(actualCommand) !== JSON.stringify(declared))
        throw Object.assign(new Error('The materialized container command does not exactly match the committed Dockerfile CMD without an ENTRYPOINT; native random source lineage is unproven.'), {code: 'PROCESS_WORLD_NATIVE_RANDOM_ENTRY_UNBOUND'});
    }
    const python = {scriptPath: entryPath, digest: entryDigest, attributeResolution: input.attributeResolution === true, attributeResultFlow: input.attributeResultFlow === true, registryResolution: input.registryResolution === true, terminal: Boolean(terminalPlan)};
    const randomSeed = admission.plan.cuts.some(cut => inventory.candidates.find(candidate => candidate.id === cut.candidateId).coordinate.kind === 'random') ? admission.plan.randomSeed : null;
    const invoke = (runtimeArguments, inputs = admission.plan.inputs) => ownerDelivery
      ? ownerContainerInvocation(ownerDelivery,imageConfig)
      : command
      ? withRuntimeGuestOptions({language, command: [...input.argv, ...inputs.argv], runtimeArguments, randomSeed}) ?? [...input.argv, ...inputs.argv]
      : processInvocation({language: runtimeLanguage, sourceLanguage: language, entryPath, imageConfig, argv: inputs.argv, randomSeed, wrap: arguments_ => buildPythonProcessInvocation({...python, argv: arguments_}), runtimeArguments});
    // Runtime guests: the Go overlay is compiled into the image; the OpenSSL provider (with the .NET startup hook that loads it),
    // the Node crypto guest and the java agent load next to the preloaded guest. The guest is the entry language's, also when
    // the program was built from the repository's own Dockerfile.
    const workdir = command && input.cwd ? path.posix.join(imageConfig?.WorkingDir || '/', input.cwd) : imageConfig?.WorkingDir || '/';
    progress({stage:'guest-preparing'});
    const {shim, runtimeGuest: guest} = ownerDelivery?{shim:null,runtimeGuest:null}:await processWorldGuests({backend, cacheDirectory: source.cacheDirectory, language, image, imageConfig: {...imageConfig, WorkingDir: workdir}, mechanisms, invocation: invoke([]), inventory, admission, needsGuest, inspectOnly:processControlPreinstalled, buildResources, allowNetwork: allowBuildNetwork, signal});
    let runtimeGuest = guest;
    requireRuntimeGuest({inventory, admission, runtimeGuest, goProcessControl: runtime.goProcessControl ?? null});
    let moduleRun = moduleTier ? await prepareModuleTierGuest(moduleTier, {source, runtime, options:{backend,repositoryIntake,allowBuildNetwork,buildResources,storagePolicy,worldRuntime,sourceImageArtifactMaxBytes,materializationWaitMs}, imageConfig, backend, cacheDirectory: source.cacheDirectory, allowNetwork: allowBuildNetwork, signal}) : null;
    // A JVM whose command has no java launcher takes the module agent with the process agent through one JAVA_TOOL_OPTIONS.
    if (language === 'jvm' && moduleRun?.arguments.length && javaLauncher(invoke([])) < 0) {
      const imageEnv = imageConfig?.Env ?? [];
      const options = [runtimeGuest?.env.JAVA_TOOL_OPTIONS ?? imageEnv.findLast(entry => entry.startsWith('JAVA_TOOL_OPTIONS='))?.slice('JAVA_TOOL_OPTIONS='.length), ...moduleRun.arguments].filter(Boolean).join(' ');
      const stderrNotices = Object.freeze([`Picked up JAVA_TOOL_OPTIONS: ${options}`]);
      if (runtimeGuest) runtimeGuest = Object.freeze({...runtimeGuest, env: Object.freeze({...runtimeGuest.env, JAVA_TOOL_OPTIONS: options}), stderrNotices});
      moduleRun = Object.freeze({...moduleRun, arguments: Object.freeze([]), env: Object.freeze({...moduleRun.env, JAVA_TOOL_OPTIONS: options}), stderrNotices});
    }
    const argv = invoke([...(runtimeGuest?.arguments ?? []), ...(moduleRun?.arguments ?? [])]);
    const observations = [];
    const extract = async streams => {
      if (command || runtimeLanguage !== 'python' || terminalPlan) return streams;
      const marker = new RegExp(`^WORLDS_SCRIPT_READY=${entryDigest}(?:\\r?\\n|$)`, 'gm');
      if ([...streams.stdout.matchAll(marker)].length !== 1) throw new Error(`Repository CLI preparation failed before execution: ${(streams.stdout + streams.stderr).slice(-4096)}`);
      let stdout = streams.stdout.replace(marker, '');
      const read = relative => execFileSync('git', ['-C', source.repository, 'show', `${source.revision}:${relative}`], {maxBuffer: 1048576, stdio: ['ignore', 'pipe', 'pipe']});
      const observed = {};
      if (python.attributeResultFlow) { const admitted = await admitPythonAttributeResultFlow(stdout, `sha256:${entryDigest}`, read); observed.attributeResultFlow = admitted.observation; stdout = admitted.logs; }
      if (python.attributeResolution) { const admitted = await admitPythonAttributeObservation(stdout, `sha256:${entryDigest}`, read, {requireLifecycle: true}); observed.attributeResolution = admitted.observation; stdout = admitted.logs; }
      if (python.registryResolution) { const admitted = admitPythonFiniteRegistryObservation(stdout, `sha256:${entryDigest}`); observed.registryResolution = admitted.observation; stdout = admitted.logs; }
      observations.push(observed);
      return {stdout, stderr: streams.stderr};
    };
    // The engines read the world's wall clock too: frozen at the start of the process tier's wall cut.
    const wallCut = admission.plan.clock && admission.plan.cuts.some(cut => { const coordinate = inventory.candidates.find(candidate => candidate.id === cut.candidateId).coordinate; return coordinate.kind === 'clock' && coordinate.source === 'wall'; });
    if (storageWorld) storage = await openStorageWorld({backend, admitted: storageWorld.admitted, name: `pw-assurance-storage-${randomUUID().slice(0, 8)}`, source, applicationImage: image, imageConfig, signal, workDirectory: source.cacheDirectory,
      ...(wallCut && shim ? {clock: {start: admission.plan.clock.start}, clockGuest: shim} : {})});
    progress({stage:'run-plan',baselineRuns:ownerDelivery?2:determinismRuns,totalRuns:(ownerDelivery?2:determinismRuns)+(batch?.cases.length??0)*2});
    const runOptions = {backend, image, imageConfig, language: runtimeLanguage, nativeContainerRandom: containerRandomCut,
      sourceBoundNodeSeed: !command && runtimeLanguage === 'container' && language === 'ecmascript' && randomSeed !== null,
      storage, entryPath, argv, inventory, admission, mechanisms, shim, runtimeGuest, workdir, timeoutMs, memoryMiB, cpus, terminalPlan,
      ...(ownerDelivery?{ownerDelivery}:{}),
      cacheDirectory: source.cacheDirectory, signal, runs: ownerDelivery?2:determinismRuns, extractStreams: extract, moduleTier: moduleRun,
      verifyEntry: !command && ['ecmascript', 'ruby', 'php'].includes(runtimeLanguage) ? {path: path.posix.join(workdir, entryPath), digest: `sha256:${entryDigest}`} : null,
      ...(networkWorld ? {openNetwork: async name => {
        // The world's certificates must be valid at every instant its clock cut shows the program: its start and, when the plan declares how many reads it answers, the last of them.
        const range = admission.plan.clock ? processWallClockRange(admission.plan.clock) : null;
        const opened = await openOwnedNetworkWorld({backend, admitted: networkWorld.admitted, name, source, applicationImage: image, applicationRuntime: capsule.runtime?.runtime ?? 'container', imageEnv: imageConfig?.Env ?? [], keys: networkWorld.keys, validAt: range ? [...new Set([range.first, range.last])] : [], signal});
        // What must agree across runs: every cut's calls and the coordinates the world refused.
        return {network: opened.network, createArguments: opened.createArguments, internalNetwork: opened.internalNetwork, prepare: opened.prepare, close: opened.close,
          collect: async run => { const evidence = await opened.collect(run); return {evidence, digest: assuranceDigest({cuts: evidence.receipt.cuts, escapes: evidence.receipt.escapes.map(escape => escape.coordinate)})}; }};
      }} : {}),
      createLease: name => createAssuranceContainerLease({backend, source, name, ttlMs: Math.max(1000, timeoutMs + 150000)})};
    const world = await runProcessWorld({...runOptions,onRunProgress:({phase,runIndex})=>progress({stage:'run',kind:'baseline',runIndex,phase})});
    const relative = file => file.startsWith(`${workdir === '/' ? '' : workdir}/`) ? file.slice(workdir === '/' ? 1 : workdir.length + 1) : file;
    const output = {exitCode: world.observation.exitCode, stdout: world.observation.stdout, stderr: world.observation.stderr,
      writes: world.observation.writes.map(write => ({path: relative(write.path), change: write.change, content: write.content}))};
    const processWorld = {kind: 'WorldsProcessWorldEvidence', version: 1, inventory, plan: admission.plan, mechanisms, receipt: world.receipt, observation: world.observation, observationDigest: world.observationDigest, control: world.control, ...(terminalPlan ? {terminalPlan} : {})};
    const storageEvidence = storage ? structuredClone(await storage.evidence()) : null;
    const evidence = {kind: 'WorldsRepositoryExecutionEvidence', version: 1, source: {repositoryId: source.repositoryId ?? null, revision: source.revision}, runtimeId: capsule.runtime.id, capsuleDigest: capsule.digest, image,
      invocationDigest: assuranceDigest(argv), cwd: workdir, network: networkWorld ? 'owned-network-world' : storageWorld ? 'owned-storage-world' : 'none', entrypointDigest: `sha256:${entryDigest}`, outputDigest: assuranceDigest(output),
      ...(ownerDelivery?{ownerDelivery:{kind:'WorldsOwnerContainerDeliveryEvidence',version:1,caseDigest:assuranceDigest(ownerDelivery),imageConfig:{Entrypoint:imageConfig?.Entrypoint??[],Cmd:imageConfig?.Cmd??[]},receipts:world.deliveryReceipts}}:{}),
      processWorld, ...(networkWorld ? {networkWorld: world.network.evidence} : {}), ...(storageEvidence ? {storageWorld: storageEvidence} : {}),
      ...(runtime.rustWorkspaceObservation?{rustWorkspaceObservation:runtime.rustWorkspaceObservation}:{}),
      ...(runtime.rustWorkspaceObservationUnavailable?{rustWorkspaceObservationUnavailable:runtime.rustWorkspaceObservationUnavailable}:{}),
      ...(composed ? {world: composedWorldEvidence({admission: composed, processReceipt: world.receipt, networkReceipt: world.network?.evidence.receipt, storageReceipt: storageEvidence?.receipt})} : {}), determinismRuns: world.runs, runtimeWrites: world.runtimeWrites, ...(shim ? {controlGuest: {digest: shim.digest, sourceDigest: shim.sourceDigest, architecture: shim.architecture}} : {}), ...(runtimeGuest ? {runtimeGuest: {kind: runtimeGuest.kind, digest: runtimeGuest.digest, ...(runtimeGuest.attach ? {attach: runtimeGuest.attach} : {}), ...(runtimeGuest.eagerLoad ? {eagerLoad: runtimeGuest.eagerLoad} : {})}} : {}), ...(runtime.goProcessControl ? {goProcessControl: runtime.goProcessControl} : {}),
      ...(moduleRun ? moduleTierRunEvidence(moduleTier, moduleRun, world.module, {process: world.receipt, ...(networkWorld ? {network: world.network.evidence.receipt} : {}), ...(storageEvidence ? {storage: storageEvidence.receipt} : {})}) : {}),
      ...(observations[0] ?? {}),
      ...(recovery ? {dependencyRecovery: {status: 'profile-executed', profileDigest: recovery.profile.digest, search: recovery.search, original: recovery.original}} : {})};
    if (!command && runtimeLanguage === 'python' && !recovery && allowBuildNetwork && capsule.runtime.runtime === 'python' && output.exitCode !== 0) {
      const logs = `${output.stdout}${output.stderr}`;
      let proposed;
      try {
        proposed = await findRetainedPythonDependencyCompatibilityProfile({source, output: {exitCode: output.exitCode, logs}, imageConfig})
          ?? await derivePythonDependencyCompatibilityProfile({source, backend, image, imageConfig, output: {exitCode: output.exitCode, logs}, runtimeId: capsule.runtime.id, allowNetwork: allowBuildNetwork, signal});
      } catch (error) {
        if (signal?.aborted || error?.code === 'CLEANUP_UNCONFIRMED') throw error;
        evidence.dependencyRecovery = {status: 'recovery-incomplete', errorCode: error?.code ?? 'COMPATIBILITY_RECOVERY_FAILED', errorDigest: assuranceDigest(String(error?.message ?? error))};
      }
      if (proposed?.profile) {
        await release();
        return executeRepositoryProcessWorld({source, input, signal, onProgress, backend, repositoryIntake, allowBuildNetwork, processControlPreinstalled, buildResources, storagePolicy, worldRuntime, sourceImageArtifactMaxBytes, materializationWaitMs, timeoutMs, memoryMiB, cpus, determinismRuns, networkWorld, storageWorld,
          recovery: {profile: proposed.profile, search: proposed.evidence, original: {image, capsuleDigest: capsule.digest, output, outputDigest: assuranceDigest(output)}}});
      }
      if (proposed) evidence.dependencyRecovery = {status: 'candidate-budget-exhausted', search: proposed.evidence};
    }
    if (batch) evidence.processBatch = await runProcessBatch({batch: input.batch, storage: Boolean(storage), module: Boolean(moduleRun), signal,
      execute: async (request,replicaIndex,caseIndex) => {
        const caseAdmission = batchAdmissions.get(processBatchCaseDigest(request));
        return runProcessWorld({...runOptions, admission: caseAdmission, runs: 1,
          onRunProgress:({phase})=>progress({stage:'run',kind:'batch',runIndex:(ownerDelivery?2:determinismRuns)+caseIndex*2+replicaIndex,caseIndex,replicaIndex,phase}),
          argv: invoke([...(runtimeGuest?.arguments ?? []), ...(moduleRun?.arguments ?? [])], caseAdmission.plan.inputs)});
      }});
    progress({stage:'sealing-output'});
    return {status: 'passed', output, outputDigest: digest(output), evidence, evidenceDigest: assuranceDigest(evidence)};
  } finally { await release(); }
}
