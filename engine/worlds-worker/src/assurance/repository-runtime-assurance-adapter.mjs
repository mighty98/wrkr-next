import {createJvmObservedBuildMembership} from '../../../worlds-contracts/src/jvm-build-membership.mjs';
import {executeNativeGoEntry,validateNativeEntryPolicy} from '@thewrkr/worlds-worker/core/native-go-entry-execution';
import {prepareTemporalModuleInvocation,driveTemporalModule} from '@thewrkr/worlds-worker/module/temporal-module-runner';
import {composeRuntimeTools,consumeRuntimeToolComposition} from '@thewrkr/worlds-worker/build/runtime-tool-composition';
import {executeJvmOperation} from '@thewrkr/worlds-worker/jvm/jvm-operation-runner';
import {validateJvmOperationInput} from '@thewrkr/worlds-worker/jvm/jvm-build-contract';
import {admitModuleResources,prepareModuleResourceWorld} from '@thewrkr/worlds-worker/module/module-resource-world';
import fs from 'node:fs/promises';
import {promisify} from 'node:util';
import {execFile} from 'node:child_process';
import {archivePinnedSource} from '@thewrkr/worlds-worker/build/source-archive';
import {validatePinnedSourceTree,extractSourceArchive} from '@thewrkr/worlds-worker/build/source-build';
const runSourceCommand=promisify(execFile);
import {executeRepositoryProcessWorld} from '@thewrkr/worlds-worker/repository/repository-process-world';
import {repositoryCompilerLockEvidence} from '@thewrkr/worlds-worker/build/compiler-lock-proof';
import path from 'node:path';
import { createAssuranceContainerLease } from '@thewrkr/worlds-worker/assurance/assurance-container-lease';
import {createAssuranceSourceLease} from '@thewrkr/worlds-worker/assurance/assurance-source-lease';
import { randomUUID, createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { digest } from '@thewrkr/worlds-store/core/persistence';
import { assuranceDigest } from '@thewrkr/worlds-core/assurance/assurance-intent';
import { materializeRepositoryAssuranceRuntime,resolveRepositoryBuildStorageOptions } from '@thewrkr/worlds-worker/repository/repository-assurance-materialization';
import { buildControlledModuleInvocation } from '@thewrkr/worlds-worker/module/controlled-module-runner';
import { assertControlledImportEdges } from '@thewrkr/worlds-worker/core/controlled-imports';
import { admitNetworkWorld, openOwnedNetworkWorld } from '@thewrkr/worlds-worker/network/network-world';
import { admitStorageWorldForSource, openStorageWorld } from '@thewrkr/worlds-worker/storage/storage-world';
import { assertNetworkBindingsUnshadowed } from '@thewrkr/worlds-contracts/network-world';

function commandInputs(input) {
  const environment=input.environment??{},files=input.files??[];
  if(!environment||typeof environment!=='object'||Array.isArray(environment)||Object.keys(environment).length>64||Object.entries(environment).some(([key,value])=>! /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(key)||typeof value!=='string'||value.includes('\0')||Buffer.byteLength(value)>32768)||Buffer.byteLength(JSON.stringify(environment))>65536)throw Error('Command environment must be a bounded literal map');
  if(!Array.isArray(files)||files.length>64)throw Error('Command files must be a bounded array');
  const paths=new Set();let bytes=0;
  for(const file of files){
    if(!file||Object.keys(file).some(key=>!['path','content'].includes(key))||typeof file.path!=='string'||!file.path||file.path.length>4096||file.path.includes('\\')||file.path.includes('\0')||path.posix.isAbsolute(file.path)||file.path.split('/').some(part=>!part||part==='.'||part==='..')||typeof file.content!=='string'||Buffer.byteLength(file.content)>1024*1024||paths.has(file.path))throw Error('Command files require unique relative UTF-8 paths and bounded content');
    paths.add(file.path);bytes+=Buffer.byteLength(file.content);
  }
  if(bytes>1024*1024||[...paths].some(file=>file.split('/').slice(0,-1).some((_,index,parts)=>paths.has(parts.slice(0,index+1).join('/')))))throw Error('Command file tree exceeds bounds or conflicts');
  return {environment,files};
}

function sealedModuleBuildClosure(closure, {revision, entryPath, entrypointDigest}) {
  if (!closure || typeof closure !== 'object' || Array.isArray(closure) || closure.kind !== 'RepositoryModuleBuildClosure' || closure.version !== 3 || closure.sourceCommit !== revision || closure.entryPath !== entryPath || typeof closure.digest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(closure.digest) || !Array.isArray(closure.sourceEvidence) || !closure.sourceEvidence.length || closure.sourceEvidence.length > 1024) return null;
  const seen = new Set();
  const sourceEvidence = [];
  for (const item of closure.sourceEvidence) {
    if (!item || typeof item !== 'object' || typeof item.path !== 'string' || typeof item.digest !== 'string' || !item.path || item.path.includes('\\') || item.path.startsWith('/') || item.path.includes('\0') || item.path.split('/').includes('..') || !/^sha256:[a-f0-9]{64}$/.test(item.digest) || seen.has(item.path)) return null;
    seen.add(item.path);
    sourceEvidence.push({path:item.path,digest:item.digest});
  }
  if (!sourceEvidence.some(item => item.path === entryPath && item.digest === entrypointDigest)) return null;
  return {kind:closure.kind,version:closure.version,sourceCommit:closure.sourceCommit,entryPath:closure.entryPath,digest:closure.digest,sourceEvidence:sourceEvidence.sort((a,b)=>a.path.localeCompare(b.path))};
}

/** Repository-only command execution. Runtime IDs identify committed discovery
 * evidence, never an arbitrary caller-supplied image or host filesystem mount.
 * A successful command is an observation; the assurance graph must independently
 * assert the expected behavior before its overall receipt can pass. */
export function createRepositoryRuntimeAssuranceAdapter({ backend, allowBuildNetwork = false, processControlPreinstalled = false, timeoutMs = 120000, memoryMiB = 1024, cpus = 1, controlled = false, buildResources, storagePolicy, worldRuntime, repositoryIntake, nativeGoEntry, networkWorld: networkWorldCapabilities = {}, sourceImageArtifactMaxBytes = backend?.maxArchiveBytes ?? 8 * 1024 ** 3, materializationWaitMs = 1800000 } = {}) {
  const {compileRepositoryDiscovery, deriveAutonomousAdmission, deriveDockerfileTargetAdmissions, materializeRepositoryCapsule} = repositoryIntake ?? {};
  if (![compileRepositoryDiscovery, deriveAutonomousAdmission, deriveDockerfileTargetAdmissions, materializeRepositoryCapsule].every(item => typeof item === 'function')) throw new Error('Repository intake capabilities are required by the runtime worker');
  if (!backend || typeof backend.run !== 'function') throw new Error('Repository runtime requires an owned OCI backend');
  if (!Number.isSafeInteger(sourceImageArtifactMaxBytes) || sourceImageArtifactMaxBytes < 1 || sourceImageArtifactMaxBytes > 8 * 1024 ** 3 || !Number.isSafeInteger(materializationWaitMs) || materializationWaitMs < 1) throw new Error('Invalid repository materialization policy');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || !Number.isSafeInteger(memoryMiB) || memoryMiB < 64 || !Number.isFinite(cpus) || cpus <= 0) throw new Error('Invalid repository runtime resource policy');
  const nativePolicy = nativeGoEntry === undefined ? undefined : validateNativeEntryPolicy(nativeGoEntry);
  const execute = async ({source,node,input,signal,onProgress}) => {
    source={...source};input=structuredClone(input);
    signal?.throwIfAborted();
    if (input && Object.hasOwn(input,'nativeGoTarget')) {
      if (controlled || !nativePolicy || !node || !['none','executed'].includes(node.code)) throw Error('Independent native Go entry observation is unavailable for this worker or invocation');
      const {output,evidence} = await executeNativeGoEntry({source,input,backend,policy:nativePolicy,signal});
      return {status:'passed',output,outputDigest:digest(output),evidence,evidenceDigest:assuranceDigest(evidence)};
    }
    if(input&&Object.hasOwn(input,'jvmTarget')){
      if(controlled||!node||!['none','executed'].includes(node.code)||Object.keys(input).some(key=>!['jvmTarget','jvmOperation'].includes(key)))throw Error('JVM operations require a bounded observation or owned product invocation');
      validateJvmOperationInput(input.jvmOperation);
      const runtime=await materializeRepositoryAssuranceRuntime({source,repositoryIntake,backend,jvmTarget:input.jvmTarget,signal,allowBuildNetwork,buildResources,storagePolicy,worldRuntime,sourceImageArtifactMaxBytes,materializationWaitMs});
      try{
        const observed=await executeJvmOperation({source,selection:runtime.selection,materialization:runtime.materialization,input:input.jvmOperation,backend,signal,timeoutMs,memoryMiB,cpus,requireProduct:node.code==='executed'});
        const {digest:originalDigest,...body}=observed;
        let membership;
        try { membership={buildMembership:createJvmObservedBuildMembership({selection:runtime.selection,modelReceipt:runtime.materialization.receipt,sourceBuildReceipt:runtime.materialization.sourceBuildReceipt})}; }
        catch(error) { if(error?.code!=='JVM_MEMBERSHIP_PACKET_TOO_LARGE')throw error; membership={buildMembershipUnavailable:'packet-size-limit',unknowns:[...body.unknowns,'jvm-build-membership-packet-size-limit']}; }
        const evidenceBody={...body,...membership};
        const evidence={...evidenceBody,digest:assuranceDigest(evidenceBody)};
        const output=evidence.output.result;
        return {status:'passed',output,outputDigest:digest(output),evidence,evidenceDigest:assuranceDigest(evidence)};
      }finally{await runtime.releaseImage();}
    }
    // A network world answers the command's outbound dependencies. It is
    // admitted against the pinned source before anything is built.
    const networkWorldInput = input && Object.hasOwn(input, 'networkWorld') ? input.networkWorld : undefined;
    if (networkWorldInput !== undefined) {
      // A script composes its process world with this network world; a module call has no network tier.
      if (controlled || typeof input.path === 'string') throw new Error('A network world attaches to repository commands and scripts, not module invocations');
      delete input.networkWorld;
    }
    const admittedWorld = networkWorldInput === undefined ? undefined : admitNetworkWorld({ source, networkWorld: networkWorldInput, repositoryIntake, capabilities: networkWorldCapabilities });
    // A storage world runs the command's data stores as owned engines, admitted against the pinned source the same way.
    const storageWorldInput = input && Object.hasOwn(input, 'storageWorld') ? input.storageWorld : undefined;
    if (storageWorldInput !== undefined) {
      if (controlled || typeof input.path === 'string') throw new Error('A storage world attaches to repository commands and scripts, not module invocations');
      delete input.storageWorld;
    }
    const admittedStorage = storageWorldInput === undefined ? undefined : admitStorageWorldForSource({ source, storageWorld: storageWorldInput, repositoryIntake });
    if (input && input.world !== undefined && typeof input.scriptPath !== 'string' && typeof input.entryPath !== 'string') throw new Error('A command\'s process world needs the committed entry its argv runs, to discover the boundaries it crosses');
    if (input && (typeof input.scriptPath === 'string' || input.world !== undefined)) {
      // A reviewed CLI entry or command of any runtime runs only inside its admitted process world, composed with its network world when it has one.
      if (controlled || !node || !['none', 'executed'].includes(node.code)) throw Error('A repository script or command world runs as an uncontrolled-module process world');
      return executeRepositoryProcessWorld({source, input, signal, onProgress, backend, repositoryIntake, allowBuildNetwork, processControlPreinstalled, buildResources, storagePolicy, worldRuntime, sourceImageArtifactMaxBytes, materializationWaitMs, timeoutMs, memoryMiB, cpus,
        ...(admittedWorld ? {networkWorld: {admitted: admittedWorld, inventory: networkWorldInput.inventory, plan: networkWorldInput.plan, keys: networkWorldCapabilities}} : {}),
        ...(admittedStorage ? {storageWorld: {admitted: admittedStorage, input: storageWorldInput}} : {})});
    }
    const moduleCall = input && typeof input.path === 'string';
    const ownedRustInvocation=!moduleCall&&input?.rustTarget!==undefined&&Array.isArray(input.argv)&&input.argv[0]==='/worlds-app';
    if (!moduleCall && node && node.code !== 'none' && !(ownedRustInvocation && node.code === 'executed')) throw new Error('Arbitrary runtime commands cannot attest executed repository code');
    const moduleInput = input;
    if (controlled && !moduleCall) throw new Error('Controlled runtime requires a module invocation');
    let moduleDigest,resourceBindings=[],temporalPrepared,temporalResult;
    if (moduleCall) {
      resourceBindings=admitModuleResources({source,resources:input.resources});
      if (Object.keys(input).some(key => ![...['path', 'exportName', 'arguments', 'runtimeId','resources'], ...(controlled ? ['boundaryBindings', 'controls', 'invocationPlan'] : [])].includes(key)) || path.posix.isAbsolute(input.path) || input.path.split('/').includes('..') || !/\.(?:[cm]?[jt]s)$/.test(input.path) || !/^[A-Za-z_$][\w$]*$/.test(input.exportName ?? '') || !Array.isArray(input.arguments) || JSON.stringify(input.arguments).length > 65536) throw new Error('Invalid repository module invocation');
      const bytes = execFileSync('git', ['-C', source.repository, 'show', `${source.revision}:${input.path}`], { maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
      moduleDigest = createHash('sha256').update(bytes).digest('hex');
      if(input.invocationPlan!==undefined){
        if(!controlled||input.boundaryBindings?.length||resourceBindings.length)throw Error('Temporal invocation currently requires a single source module and argument controls');
        temporalPrepared=prepareTemporalModuleInvocation({path:input.path,source:bytes.toString('utf8'),invocationPlan:input.invocationPlan,controls:input.controls,sessionId:randomUUID(),nonce:randomUUID()});
      }
      if (controlled) {
        if (!Array.isArray(input.boundaryBindings) || input.boundaryBindings.length > 64) throw new Error('Controlled bindings must be bounded');
        for (const binding of input.boundaryBindings) {
          if (!binding || typeof binding.importerPath !== 'string' || path.posix.isAbsolute(binding.importerPath) || binding.importerPath.split(/[\\/]/).includes('..') || binding.importerPath.includes('\0')) throw new Error('Invalid pinned boundary importer');
          const importer = execFileSync('git', ['-C', source.repository, 'show', `${source.revision}:${binding.importerPath}`], { maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
          if ('sha256:' + createHash('sha256').update(importer).digest('hex') !== binding.sourceDigest) throw new Error('Reviewed boundary importer does not match pinned source');
          assertControlledImportEdges(importer.toString('utf8'), binding.importerPath, input.boundaryBindings.filter(item => item.importerPath === binding.importerPath));
        }
      }
      input = { ...(input.runtimeId ? {runtimeId: input.runtimeId} : {}), argv: ['node'] };
    }
    if (!input || Object.keys(input).some(key => !['runtimeId', 'argv', 'cwd', 'rustTarget', 'environment', 'files', 'runtimeTools'].includes(key)) || !Array.isArray(input.argv) || !input.argv.length || input.argv.length > 128 || input.argv.some(value => typeof value !== 'string' || value.includes('\0') || value.length > 32768) || !input.argv[0] || (input.runtimeId !== undefined && (typeof input.runtimeId !== 'string' || input.runtimeId.length > 1024)) || (input.cwd !== undefined && (typeof input.cwd !== 'string' || !input.cwd || path.posix.isAbsolute(input.cwd) || input.cwd.split('/').includes('..') || input.cwd.includes('\0')))) throw new Error('Repository runtime input requires bounded argv and an optional repository-relative working directory');
    const supplied=commandInputs(input);
    if(input.rustTarget&&input.argv[0]!=='/worlds-app')throw Error('Selected Rust target requires invoking its owned compiled binary');
    const name = `pw-assurance-runtime-${randomUUID()}`;
    let invocationLease,lease,releaseImage,sourceStage,sourceDelivery,sourceLease,sourceBuild,compilationEvidence,resourceWorld,toolComposition,openedWorld,networkWorldEvidence,openedStorage,storageWorldEvidence;
    try {
      const runtime = await materializeRepositoryAssuranceRuntime({source,repositoryIntake,backend,runtimeId:input.runtimeId,rustTarget:input.rustTarget,sourcePath:moduleInput.path,moduleMode:moduleCall,...(moduleCall?{moduleInvocation:{path:moduleInput.path,boundaryBindings:moduleInput.boundaryBindings??[]}}:{}),signal,allowBuildNetwork,buildResources,storagePolicy,worldRuntime,sourceImageArtifactMaxBytes,materializationWaitMs});
      const {capsule,imageConfig}=runtime;releaseImage=runtime.releaseImage;let image=runtime.image;
      if(ownedRustInvocation){
        const selection=runtime.materialized?.materialization?.runtimeSelection?.rustBuildSelection,native=runtime.rustNativeSelection;
        if(selection?.kind!=='RustWorkspaceBuildSelection'||selection.version!==1||selection.revision!==source.revision||selection.manifestPath!==input.rustTarget.manifestPath||selection.binary!==input.rustTarget.binary||native?.kind!=='RustWorkspaceNativeSelection'||native.selectionDigest!==selection.digest||native.binary!==selection.binary||native.sourcePath!==selection.sourcePath)throw Error('Owned Rust invocation differs from selected source build');
        // This attests invocation of the selected built binary only. Native
        // metadata still carries effectClosure:false; no AST coverage is implied.
      }
      let effectiveEnvironment=supplied.environment,toolReceipt;
      if(input.runtimeTools!==undefined){
        if(moduleCall||controlled||Object.hasOwn(supplied.environment,'PATH')||Object.hasOwn(supplied.environment,'PYTHONHOME')||Object.hasOwn(supplied.environment,'PYTHONPATH'))throw Error('Runtime tool command cannot override provider discovery environment or combine invocation modes');
        toolComposition=await composeRuntimeTools({source,runtime,requests:input.runtimeTools,files:supplied.files,backend,allowNetwork:allowBuildNetwork,buildResources,...resolveRepositoryBuildStorageOptions({storagePolicy,worldRuntime,buildResources}),signal});
        const tool=consumeRuntimeToolComposition(toolComposition);image=tool.image;effectiveEnvironment={...supplied.environment,...tool.environment};toolReceipt=tool.receipt;
      }
      const imageWorkdir = imageConfig?.WorkingDir || '/';
      const inputRoot=supplied.files.length?'/worlds-input-'+randomUUID():null;
      const workdir=inputRoot??imageWorkdir;
      if (moduleCall) {
        const receipt=runtime.materialized.materialization.sourceBuildReceipt;if(receipt){if(receipt.image!==image||receipt.revision!==source.revision||receipt.sourceArchive?.sourcePolicy!=='exact-git-blobs-v2')throw Error('Module source build attestation differs from loaded runtime');sourceBuild={image,revision:source.revision,receiptDigest:assuranceDigest(receipt),sourceDigest:receipt.sourceDigest};}
        input.argv = temporalPrepared?.argv ?? buildControlledModuleInvocation({...moduleInput, entrypointDigest: moduleDigest, sourceBuild, typeScriptPolicy:runtime.materialized.materialization.runtimeSelection?.sourceDelivery==='ephemeral-git-archive-v1'?'admitted-native':'native-when-supported', compilerLockEvidence:repositoryCompilerLockEvidence({repository:source.repository,revision:source.revision,entryPath:moduleInput.path}), ...(controlled ? {} : {boundaryBindings: [], controls: {ports: []}})});
      }
      const cwd = input.cwd === undefined ? workdir : path.posix.join(workdir, input.cwd);
      if(runtime.materialized.materialization.runtimeSelection?.sourceDelivery==='ephemeral-git-archive-v1') {
        if(!moduleCall||workdir!=='/app')throw new Error('Ephemeral source requires an admitted module runtime');
        sourceLease=await createAssuranceSourceLease({cacheDirectory:source.cacheDirectory,revision:source.revision});
        sourceStage=sourceLease.directory;
        const archive=path.join(sourceStage,'source.tar'),destination=path.join(sourceStage,'source');
        const run=(command,args,options={})=>runSourceCommand(command,args,{...options,signal,timeout:120000,maxBuffer:options.maxBuffer??32*1024*1024});
        await validatePinnedSourceTree({source:source.repository,revision:source.revision,run});
        const archived=await archivePinnedSource({source:source.repository,revision:source.revision,file:archive,maxBytes:512*1024*1024,signal});
        await fs.mkdir(destination,{mode:0o700});
        await extractSourceArchive({archive,destination,maxBytes:512*1024*1024,run,removeOwnedDestinationOnFailure:true});
        signal?.throwIfAborted();
        sourceDelivery={kind:'EphemeralPinnedRepositorySource',version:1,revision:source.revision,tree:capsule.source.tree,archiveDigest:archived.digest,archiveBytes:archived.bytes,sourcePolicy:archived.sourcePolicy,retainedInImage:false};
      }
      if(supplied.files.length){
        invocationLease=await createAssuranceSourceLease({cacheDirectory:source.cacheDirectory,revision:source.revision});
        const payload=path.join(invocationLease.directory,'payload');await fs.mkdir(payload,{mode:0o700});await fs.chmod(payload,0o755);
        for(const file of supplied.files){
          let directory=payload;for(const part of file.path.split('/').slice(0,-1)){directory=path.join(directory,part);await fs.mkdir(directory,{recursive:true,mode:0o700});await fs.chmod(directory,0o755);}
          const destination=path.join(payload,file.path);await fs.writeFile(destination,file.content,{flag:'wx',mode:0o600});await fs.chmod(destination,0o644);
        }
      }
      resourceWorld=await prepareModuleResourceWorld({backend,worldRuntime,source,resources:resourceBindings,ttlMs:timeoutMs+120000+resourceBindings.length*30000,signal,applicationImage:image,applicationRoot:workdir,sourceBuild});
      lease = await createAssuranceContainerLease({backend,source,name,ttlMs:Math.max(1000,timeoutMs+30000+(sourceStage?120000:0)+(invocationLease?120000:0))});
      if(admittedWorld){
        if(resourceWorld)throw new Error('Module resources and a network world are not composed in one runtime yet');
        openedWorld=await openOwnedNetworkWorld({backend,admitted:admittedWorld,name,source,applicationImage:image,applicationRuntime:capsule.runtime?.runtime??'container',imageEnv:imageConfig?.Env??[],keys:networkWorldCapabilities,signal});
      }
      // The network world sets the keys it binds; the command's own environment may not set them too.
      if(admittedWorld)assertNetworkBindingsUnshadowed(admittedWorld.bindings,effectiveEnvironment,'The runtime command');
      if(admittedStorage){
        if(resourceWorld)throw new Error('Module resources and a storage world are not composed in one runtime yet');
        openedStorage=await openStorageWorld({backend,admitted:admittedStorage,name:`${name}-storage`,source,applicationImage:image,imageConfig,signal,workDirectory:source.cacheDirectory});
        if(openedWorld)await openedStorage.join(openedWorld.internalNetwork);
        // The storage world binds its engines' keys; the command's own environment may not set them too.
        for(const key of Object.keys(openedStorage.environment))if(Object.hasOwn(effectiveEnvironment,key))throw new Error(`The runtime command sets ${key}, which the storage world binds to its engine`);
        await openedStorage.beforeRun(0);
      }
      await backend.run(['create', ...lease.createArguments, ...(openedWorld?openedWorld.createArguments:[]), ...(openedStorage?openedStorage.createArguments:[]), '--name', name, '--network', openedWorld?.network??openedStorage?.network??resourceWorld?.network??'none', ...(resourceWorld?['--label',`dev.worlds.world=${resourceWorld.worldId}`,...Object.entries(resourceWorld.environment).flatMap(([key,value])=>['--env',`${key}=${value}`])]:[]), ...Object.entries(effectiveEnvironment).flatMap(([key,value])=>['--env',`${key}=${value}`]), '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--memory', `${memoryMiB}m`, '--memory-swap', `${memoryMiB}m`, '--cpus', String(cpus), '--pids-limit', '256', '--workdir', cwd, '--entrypoint', input.argv[0], image, ...input.argv.slice(1)], { signal });
      if(openedWorld)await openedWorld.prepare(name);
      if(sourceStage)await backend.run(['cp',path.join(sourceStage,'source')+'/.',name+':/app'],{signal,timeout:120000});
      if(invocationLease)await backend.run(['cp',path.join(invocationLease.directory,'payload')+'/.',name+':'+inputRoot],{signal,timeout:120000});
      await backend.run(['start', name], { signal });
      const executionDeadline=Date.now()+timeoutMs;
      if(temporalPrepared){
        const runtimeIdentity=JSON.parse(await backend.run(['inspect', '--format', '{{json .}}', name],{signal,maxBuffer:1024*1024}));
        if(!runtimeIdentity.Id||runtimeIdentity.Image!==image||!runtimeIdentity.State?.Running||!Number.isSafeInteger(runtimeIdentity.State.Pid)||runtimeIdentity.State.Pid<=0||!runtimeIdentity.State.StartedAt)throw Error('Temporal process incarnation is unavailable');
        let ready=false;
        while(Date.now()<Math.min(executionDeadline,Date.parse(runtimeIdentity.State.StartedAt)+10000)){
          signal?.throwIfAborted();
          const logs=await backend.run(['logs',name],{signal,maxBuffer:1024*1024});
          const frames=logs.split('\n').filter(line=>line.startsWith('WORLDS_TEMPORAL_READY='));
          if(frames.length>1)throw Error('Ambiguous temporal installation readiness');
          if(frames.length===1){const value=JSON.parse(frames[0].slice('WORLDS_TEMPORAL_READY='.length));if(value.sessionId!==temporalPrepared.sessionId||value.installationDigest!==temporalPrepared.installationDigest||value.port!==temporalPrepared.port)throw Error('Temporal installation readiness differs');ready=true;break;}
          await new Promise(resolve=>setTimeout(resolve,50));
        }
        if(!ready)throw Error('Temporal source/control installation did not become ready');
        temporalResult=await driveTemporalModule({prepared:temporalPrepared,signal,containerId:runtimeIdentity.Id,processIdentity:`docker:${runtimeIdentity.Id}:${runtimeIdentity.State.Pid}:${runtimeIdentity.State.StartedAt}`,timeoutMs:Math.max(1,executionDeadline-Date.now()),send:(argv,timeout)=>backend.run(['exec',name,...argv],{signal,timeout,maxBuffer:1024*1024})});
      }
      await backend.run(['wait', name], { timeout: Math.max(1,executionDeadline-Date.now()), signal });
      signal?.throwIfAborted();
      const state = JSON.parse(await backend.run(['inspect', '--format', '{{json .State}}', name], { signal }));
      const logs = await backend.run(['logs', name], { signal, includeStderr: true, maxBuffer: 16 * 1024 * 1024 });
      if (state.Running || state.OOMKilled || state.Error || !Number.isSafeInteger(state.ExitCode)) throw new Error(`Repository execution did not finish cleanly: ${state.OOMKilled ? 'memory limit exceeded' : state.Error || 'invalid terminal state'}`);
      if(openedStorage){await openedStorage.afterRun(0);storageWorldEvidence=await openedStorage.evidence();}
      if(openedWorld){
        networkWorldEvidence=await openedWorld.collect();
      }
      let output = { exitCode: state.ExitCode, logs };
      if (moduleCall) {
        if (state.ExitCode !== 0) throw new Error(`Pinned module execution failed: ${logs.slice(-8192)}`);
        const compilations=logs.split('\n').filter(line=>line.startsWith('WORLDS_COMPILATION='));if(compilations.length>1)throw Error('Module returned duplicate compiler evidence');if(compilations.length){compilationEvidence=JSON.parse(compilations[0].slice('WORLDS_COMPILATION='.length));if(!compilationEvidence||!Array.isArray(compilationEvidence.modules)||compilationEvidence.modules.length>10000||compilationEvidence.modules.some(item=>!item||['sourcePath','outputPath','mapPath'].some(key=>typeof item[key]!=='string'||path.posix.isAbsolute(item[key])||item[key].split('/').includes('..'))||['sourceDigest','outputDigest','mapDigest'].some(key=>!/^sha256:[a-f0-9]{64}$/.test(item[key]??'')))||(compilationEvidence.modules.length&&assuranceDigest(compilationEvidence.sourceBuild)!==assuranceDigest(sourceBuild)))throw Error('Module emitted output evidence differs from source build attestation');}
        const results = logs.split('\n').filter(line => line.startsWith('WORLDS_RESULT='));
        if (results.length !== 1) throw new Error('Pinned module did not return exactly one JSON observation');
        output = JSON.parse(results[0].slice('WORLDS_RESULT='.length));
        if(temporalResult&&assuranceDigest(output)!==assuranceDigest(temporalResult.observation))throw Error('Temporal final observation differs from host acknowledged terminal');
        if (!controlled) {
          if (!output.completed) throw new Error(`Pinned module execution failed: ${output.error}`);
          output = output.value;
        }
      }
      const moduleBuildClosure = moduleCall ? sealedModuleBuildClosure(runtime.materialized.materialization.runtimeSelection?.moduleBuildClosure, {revision:source.revision,entryPath:moduleInput.path,entrypointDigest:'sha256:'+moduleDigest}) : null;
      const cachedMaterialization=runtime.materialized?.materialization;
      const evidence = {kind:'WorldsRepositoryExecutionEvidence',version:1,source:{repositoryId:source.repositoryId ?? null,revision:source.revision},runtimeId:capsule.runtime.id,capsuleDigest:capsule.digest,image,invocationDigest:assuranceDigest(input.argv),...(Object.keys(effectiveEnvironment).length?{environmentDigest:assuranceDigest(effectiveEnvironment)}:{}),...(supplied.files.length?{inputFiles:supplied.files.map(file=>({path:file.path,digest:assuranceDigest(file.content)}))}:{}),...(toolReceipt?{runtimeTools:toolReceipt}:{}),cwd,network:networkWorldEvidence?'owned-network-world':storageWorldEvidence?'owned-storage-world':resourceWorld?'owned-deny-egress':'none',...(networkWorldEvidence?{networkWorld:networkWorldEvidence}:{}),...(storageWorldEvidence?{storageWorld:storageWorldEvidence}:{}),...(cachedMaterialization?.cacheIdentity?.digest?{materialization:{cacheIdentity:cachedMaterialization.cacheIdentity.digest,cache:cachedMaterialization.cache?.status??'not-retained'}}:{}),...(runtime.rustNativeSelection?{rustBuildSelection:runtime.materialized.materialization.runtimeSelection.rustBuildSelection,rustNativeSelection:runtime.rustNativeSelection}:{}),...(resourceWorld?{resources:resourceWorld.receipt}:{}),...(moduleBuildClosure?{moduleBuildClosure}:{}),...(compilationEvidence?.modules?.length?{compilationEvidence}:{}),...(sourceDelivery?{sourceDelivery}:{}),outputDigest:assuranceDigest(output),...(moduleDigest ? {entrypointDigest:'sha256:'+moduleDigest} : {})};
      if(temporalResult)evidence.temporalControl=temporalResult.evidence;
      if(resourceWorld){await lease.close();lease=null;evidence.resourceCleanup=await resourceWorld.close();resourceWorld=null;}
      return { status: 'passed', output, outputDigest: digest(output), evidence, evidenceDigest: assuranceDigest(evidence) };
    } finally {
      try{if (lease) await lease.close();}finally{try{try{await openedStorage?.close();}finally{await openedWorld?.close();}}finally{try{await resourceWorld?.close();}finally{try{await sourceLease?.close();}finally{try{await invocationLease?.close();}finally{try{await toolComposition?.release();}finally{await releaseImage?.();}}}}}}
    }
  };
  return Object.freeze({id:controlled?'controlled-module-world':'repository-runtime',...(!controlled&&nativePolicy?{nativeGoEntry:Object.freeze({version:1,policy:Object.freeze({...nativePolicy})})}:{}),inputModes:controlled?['module-world']:['command','script','module','jvm-library',...(nativePolicy?['native-go-entry']:[])],roles:['trigger','observation'],maximumCode:'executed',maximumFidelity:controlled?'simulated':'real',...(!controlled?{async evidenceRetained({evidenceRetained,adapterReference,signal}){await evidenceRetained.read(signal);return {status:'retained',reason:'source-scoped-observation',recordCount:1,recordDigest:adapterReference.adapterEvidenceDigest};}}:{}),execute});
}

export function createControlledModuleWorldAssuranceAdapter(options = {}) {
  return createRepositoryRuntimeAssuranceAdapter({...options, controlled: true});
}
