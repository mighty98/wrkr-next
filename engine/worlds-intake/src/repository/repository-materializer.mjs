import {rubyCapsuleRecipe} from '@thewrkr/worlds-intake/ruby/ruby-entrypoint';
const PHP_RUNTIME_IMAGE = 'php:8.3-alpine@sha256:afdf8b1fee58486ccc0dab5f30f634b86873d56dac985f71ba217945647c05ad';
const PHP_COMPOSER_IMAGE = 'composer:2@sha256:af98f42dfff7c68ba8d53c2164fd9fde1087b7d449514baa38c418b1f6bc4bac';
import {validCacheableSourceReceipt} from '@thewrkr/worlds-store/core/materialization-cache';
import {readSourceBuildImageArtifact} from '@thewrkr/worlds-worker/build/source-build-artifact';
import {registerAssuranceResource} from '@thewrkr/worlds-worker/assurance/assurance-request-scope';
import {isOwnedRustWorkspaceMetadata} from '@thewrkr/worlds-worker/rust/rust-workspace-metadata';
import {verifyRustWorkspaceAdmission} from '@thewrkr/worlds-intake/core/rust-workspace-policy';
import {realpathSync} from 'node:fs';
import {compilePythonDependencyProfileRecipe} from '@thewrkr/worlds-worker/python/python-dependency-profile';
import {goCoverageRecipe,goCoverageBuildStages} from '@thewrkr/worlds-worker/go/go-source-coverage';
import {normalizeGoInitializationDemand} from '@thewrkr/worlds-worker/go/go-initialization-demand';
import {adaptGoDockerfileProcessControl,goProcessControlBuildStages,goProcessControlLabel} from '@thewrkr/worlds-worker/go/go-process-control';
import {moduleTierBuildAdapter} from '@thewrkr/worlds-worker/module-tier/adapters';
import {derivePythonRuntimePolicy,pythonRuntimeFallbackAllowed} from '@thewrkr/worlds-intake/core/python-runtime-policy';
import {migrateEquivalentModuleMaterialization} from '@thewrkr/worlds-intake/module/module-materialization-equivalence';
import { admitRepositoryDiscovery, verifyDependencyBootstrapAdmission, verifyRepositoryModuleAdmission, deriveDenyEgressObservationDiscovery, embeddedStateContract, AdmissionRefusal } from '@thewrkr/worlds-intake/repository/repository-admission';
import {compileRepositoryModuleBuildClosure} from '@thewrkr/worlds-worker/repository/repository-module-build-closure';
import { buildSource } from '@thewrkr/worlds-worker/build/source-build';
import { digest } from '@thewrkr/worlds-store/core/persistence';
import { firebaseEmulatorStatePatch } from '@thewrkr/worlds-boundary/core/firebase-emulator-state';
import { compileMaterializationCacheIdentity } from '@thewrkr/worlds-store/core/materialization-cache-identity';
import { restoreSourceBuildImage, isImageWriteOperationalError } from '@thewrkr/worlds-worker/build/source-build-artifact';
import {runOwnedImageWrite,isMissingDockerImageError} from '@thewrkr/worlds-worker/container/image-write-operation';
import { compileMaterializationSourceClosure } from '@thewrkr/worlds-intake/source/source-closure';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';

// Repository-native Dockerfiles may legitimately consume the complete pinned
// monorepo (for example through COPY --from=<repo> . .). These are admission
// ceilings, not allocations: staging grows only with archived source bytes.
// Keep enough headroom for a compressed archive plus its extracted context.
const DEFAULT_SOURCE_ARCHIVE_MAX_BYTES = 512 * 1024 * 1024;
const DEFAULT_SOURCE_STAGING_MAX_BYTES = 1024 * 1024 * 1024;

// Worktrees of the same Git object store can reuse dependency acquisition
// mounts. The enclosing capability-owned cache directory remains the tenant
// boundary; immutable source/build identities are still computed separately.
function dependencyWorkerCacheKey(repository,runtimeId) {
  const common=execFileSync('git',['-C',repository,'rev-parse','--path-format=absolute','--git-common-dir'],{encoding:'utf8',maxBuffer:16384,stdio:['ignore','pipe','pipe']}).trim();
  const directory=realpathSync(path.resolve(repository,common));
  return digest({repositoryCommonDirectory:directory,runtime:runtimeId}).slice(7);
}
function shell(value) { return typeof value==='string' && value.length>0 && value.length<=4096 && !value.includes('\0'); }
// Project only explicitly selected, committed runtime files. This keeps
// compiled images small without giving a workload host mounts or an unbounded
// source tree at execution time.
function compileRuntimeAssetPlan({repository,commit,runtimeAssets}) {
  if (runtimeAssets === undefined) return null;
  if (!Array.isArray(runtimeAssets) || runtimeAssets.length < 1 || runtimeAssets.length > 64) throw new AdmissionRefusal('RUNTIME_ASSET_SELECTION_INVALID','Runtime assets must be a bounded list of committed source files');
  const paths=[...new Set(runtimeAssets)].sort();
  if(paths.length!==runtimeAssets.length || paths.some(runtimeAssetPath=>typeof runtimeAssetPath!=='string'||runtimeAssetPath.length<1||runtimeAssetPath.length>1024||runtimeAssetPath.startsWith('/')||runtimeAssetPath.includes('\\')||runtimeAssetPath.includes('\0')||runtimeAssetPath.split('/').some(segment=>!segment||segment==='.'||segment==='..'||!/^[A-Za-z0-9._-]+$/.test(segment)))) throw new AdmissionRefusal('RUNTIME_ASSET_SELECTION_INVALID','Runtime assets must be distinct safe repository-relative file paths');
  let totalBytes=0;
  const assets=paths.map(runtimeAssetPath=>{
    const entry=execFileSync('git',['-C',repository,'ls-tree','-z',commit,'--',runtimeAssetPath],{encoding:'utf8',maxBuffer:8192,stdio:['ignore','pipe','pipe']});
    const match=/^(100644|100755) blob ([a-f0-9]{40,64})\t([^\0]+)\0$/u.exec(entry);
    if(!match || match[3]!==runtimeAssetPath) throw new AdmissionRefusal('RUNTIME_ASSET_NOT_COMMITTED','Each runtime asset must be a regular file at the pinned source revision');
    const bytes=Number(execFileSync('git',['-C',repository,'cat-file','-s',`${commit}:${runtimeAssetPath}`],{encoding:'utf8',maxBuffer:64,stdio:['ignore','pipe','pipe']}).trim());
    if(!Number.isSafeInteger(bytes)||bytes<0||bytes>4*1024*1024||(totalBytes+=bytes)>16*1024*1024) throw new AdmissionRefusal('RUNTIME_ASSET_CAPACITY_EXCEEDED','Runtime asset selection exceeds the bounded source-file capacity');
    return {path:runtimeAssetPath,digest:`sha256:${createHash('sha256').update(execFileSync('git',['-C',repository,'show',`${commit}:${runtimeAssetPath}`],{maxBuffer:4*1024*1024+1,stdio:['ignore','pipe','pipe']})).digest('hex')}`,bytes};
  });
  const body={kind:'WorldsRuntimeAssetProjection',version:1,assets};
  return {...body,digest:digest(body)};
}
function injectRuntimeAssetProjection(dockerfile, plan, source) {
  if(!plan) return dockerfile;
  const lines=plan.assets.map(asset=>source==='build'
    ? `COPY --from=build /src/${asset.path} /worlds-assets/${asset.path}`
    : `RUN mkdir -p /worlds-assets/${path.posix.dirname(asset.path)==='.'?'':path.posix.dirname(asset.path)} && cp -- /app/${asset.path} /worlds-assets/${asset.path}`);
  const marker='\nCMD ', position=dockerfile.lastIndexOf(marker);
  if(position<0) throw new AdmissionRefusal('RUNTIME_ASSET_PROJECTION_UNSUPPORTED','The selected runtime recipe has no final owned command boundary for runtime asset projection');
  return `${dockerfile.slice(0,position)}\n# worlds-runtime-assets ${plan.digest}\n${lines.join('\n')}${dockerfile.slice(position)}`;
}
/**
 * Some container backends cannot run APT's unprivileged `_apt` downloader
 * reliably even though the same image's gpgv validates the fetched Release
 * files.  Keep APT's signature policy intact, but make the downloader use the
 * build user for the one static package-acquisition layer.  The override is
 * removed before the layer is committed.  This is a backend compatibility
 * adaptation, never a repository- or provider-specific patch.
 */
function adaptStaticAptDownloaderSandbox(source) {
  const lines=source.split(/\r?\n/), ranges=[];
  for(let start=0;start<lines.length;start+=1) {
    const initial=/^(\s*RUN(?:\s+--[^\s]+(?:=[^\s]+)?)*\s+)(.*)$/i.exec(lines[start]);
    if(!initial) continue;
    let end=start, command=initial[2];
    while(/\\\s*$/.test(lines[end])&&end+1<lines.length) command=`${command.replace(/\\\s*$/,' ')}${lines[++end].trim()}`;
    if(!/\bapt(?:-get)?\s+(?:update|upgrade|install)\b/i.test(command)) { start=end; continue; }
    // `trap` removes the compatibility file on both success and failure.  A
    // multi-line RUN may continue through a final shell fragment, so appending
    // cleanup to a physical line is not a reliable lifecycle boundary.
    lines[start]=`${initial[1]}trap 'rm -f /etc/apt/apt.conf.d/99-worlds-apt-downloader' EXIT; printf '%s\\n' 'APT::Sandbox::User "root";' > /etc/apt/apt.conf.d/99-worlds-apt-downloader && ${initial[2]}`;
    ranges.push({startLine:start+1,endLine:end+1});
    start=end;
  }
  if(!ranges.length) return {source,adaptation:null};
  const body={kind:'WorldsStaticAptDownloaderCompatibility',version:1,reason:'apt-unprivileged-downloader-platform-failure',preserves:'repository-signature-verification',ranges};
  return {source:lines.join('\n'),adaptation:{...body,digest:digest(body)}};
}
function classifySourceBuildFailure(error) {
  // This is an observed lifecycle state, not a reading of Docker stderr.
  // The final request-scope cleanup receipt can later confirm recovery.
  if(error?.code==='CLEANUP_UNCONFIRMED'&&error?.failureParts?.cleanupAtBuildReturn==='unconfirmed')return {kind:'source-build-cleanup-unconfirmed-at-return',origin:'worker-resource',nextAction:'inspect-the-bounded-source-build-diagnostic-and-final-request-cleanup-receipt'};
  // Build output is never carried into a portable receipt. A small set of
  // stable engine/source signatures can still distinguish an invalid pinned
  // source contract from an exhausted worker or transient acquisition path.
  const messages=[], pending=[error], seen=new Set();
  while(pending.length) {
    const current=pending.pop();
    if (!current || seen.has(current)) continue;
    if ((typeof current==='object'||typeof current==='function')) seen.add(current);
    messages.push(current instanceof Error ? current.message : String(current));
    if (current?.cause) pending.push(current.cause);
    if (Array.isArray(current?.errors)) pending.push(...current.errors);
  }
  const message=messages.join('\n');
  if (error?.code==='BUILD_WORKER_MEMORY_EXHAUSTED' || /(?:out of memory|cannot allocate memory|exhausted its declared memory limit)/iu.test(message)) return {kind:'worker-memory-exhausted',origin:'worker-resource',nextAction:'retry-the-same-pinned-plan-with-a-larger-owned-build-memory-lease-and-retained-dependency-cache'};
  if (/(?:failed to receive status|rpc error: code = unavailable).{0,160}(?:build|error)|(?:build|buildkit).{0,160}(?:failed to receive status|rpc error: code = unavailable)/isu.test(message)) return {kind:'worker-buildkit-unavailable',origin:'worker-control-plane',nextAction:'recover-the-owned-buildkit-worker-and-reschedule-the-same-pinned-plan-under-its-resource-concurrency-profile'};
  if (/contains (?:a )?private PEM key|OCI_SECRET_AUDIT_PRIVATE_PEM/i.test(message)||/^OCI_SECRET_AUDIT_PRIVATE_PEM/.test(error?.code??'')) return {kind:'artifact-secret-audit-rejected',origin:'worker-artifact-policy',nextAction:'use-a-verified-owned-runtime-distribution-or-remove-private-key-material-from-the-retained-artifact'};
  if (/exceeds layer member bounds/i.test(message)) return {kind:'artifact-audit-member-capacity-exceeded',origin:'worker-artifact-policy',nextAction:'raise-the-bounded-OCI-member-audit-capacity-for-the-admitted-artifact-budget'};
  if (error?.code === 'OCI_SECRET_AUDIT_BOUNDS' || /OCI (?:audit|archive).*(?:bounds|exceeds)|decompressed layer exceeds/i.test(message)) return {kind:'artifact-audit-capacity-exceeded',origin:'worker-artifact-policy',nextAction:'stream-audit-the-immutable-OCI-artifact-without-buffering-the-entire-archive'};
  if (/(?:npm ci|frozen-lockfile|package-lock|lock file).{0,300}(?:not in sync|missing|mismatch)|(?:not in sync|missing|mismatch).{0,300}(?:npm ci|frozen-lockfile|package-lock|lock file)/isu.test(message) || /npm ci/iu.test(message) && /Missing:.*from lock file/isu.test(message)) return {kind:'repository-lockfile-inconsistent',origin:'pinned-source-contract',nextAction:'repair-or-select-a-new-pinned-commit-then-retry-the-same-repository-only-plan'};
  if (/(?:no space left|ENOSPC|disk quota|staging byte quota)/iu.test(message)) return {kind:'worker-storage-exhausted',origin:'worker-resource',nextAction:'reclaim-or-increase-owned-worker-storage-then-retry-the-same-pinned-plan'};
  if (/(?:permission denied while trying to connect to the docker|cannot connect to the docker daemon|docker control access denied)/iu.test(message)) return {kind:'worker-control-unavailable',origin:'worker-control-plane',nextAction:'restore-owned-container-backend-access-then-retry-the-same-pinned-plan'};
  if (/(?:temporary failure (?:in name resolution|resolving)|could not resolve host|network is unreachable|connection reset|tls handshake timeout|i\/o timeout)/iu.test(message)) return {kind:'build-acquisition-unavailable',origin:'worker-acquisition-path',nextAction:'retry-the-same-pinned-plan-after-the-owned-build-acquisition-path-recovers'};
  if (/(?:\/bin\/sh:\s*)?[A-Za-z0-9_.-]+:\s*not found/iu.test(message)) return {kind:'repository-build-tool-missing',origin:'pinned-source-contract',nextAction:'repair-the-committed-build-script-or-dependency-lock-then-retry-the-same-repository-only-plan'};
  return {kind:'source-build-diagnostic-required',origin:'unclassified',nextAction:'capture-a-bounded-worker-build-diagnostic; then retry-the-same-pinned-plan-or-repair-the-committed-build-contract'};
}

function firebaseManifestFromStart(start) {
  const match = /^npm:([^:]+):firebase-emulators$/.exec(start?.id ?? '');
  if (!match || start.kind !== 'npm-script') return null;
  const manifest = match[1];
  if (manifest.startsWith('/') || manifest.split('/').includes('..') || !manifest.endsWith('package.json')) return null;
  return manifest;
}
function hasFirebaseEmulatorTopology(discovery, capsule) {
  return discovery.components.some(component => component.kind === 'firebase-emulator-service')
    && capsule.state.some(state => state.id.startsWith('firebase-state:'));
}
function pinnedPnpmVersion(packageManager) {
  const match = /^pnpm@(\d+\.\d+\.\d+)$/.exec(packageManager ?? '');
  return match?.[1] ?? null;
}
function pinnedYarnClassicVersion(packageManager) {
  // Yarn Berry has project-local release and plugin semantics.  The worker does
  // not infer those semantics from a packageManager field.  Yarn Classic has a
  // bounded, lockfile-driven install contract that Corepack can provision at an
  // exact worker-selected version.
  const match = /^yarn@(1\.\d+\.\d+)$/.exec(packageManager ?? '');
  return match?.[1] ?? null;
}
function nodeScriptInvocation(candidate, manager = 'npm') {
  // Admission keeps the source script text for review, but npm owns the local
  // binary path and lifecycle environment. Running that text through `/bin/sh`
  // loses node_modules/.bin and breaks ordinary locked projects.
  const match = /^npm:([^:]+):([A-Za-z0-9_-]+(?::[A-Za-z0-9_-]+)*)$/.exec(candidate?.id ?? '');
  if (candidate?.kind !== 'npm-script' || !match) return null;
  const manifest = match[1], script = match[2], directory = path.posix.dirname(manifest);
  if (!/^(?:[A-Za-z0-9_.-]+\/)*package\.json$/.test(manifest) || manifest.split('/').includes('..')) return null;
  if (manager === 'pnpm') return directory === '.' ? `pnpm run ${script}` : `pnpm --dir ${directory} run ${script}`;
  if (manager === 'yarn') return directory === '.' ? `yarn run ${script}` : `yarn --cwd ${directory} run ${script}`;
  return directory === '.' ? `npm run -- ${script}` : `npm --prefix ${directory} run -- ${script}`;
}

function nodeLockfileRoot(discovery, manifest, packageManager) {
  const manager = pinnedPnpmVersion(packageManager) ? 'pnpm' : pinnedYarnClassicVersion(packageManager) ? 'yarn' : 'npm';
  const names = manager === 'pnpm' ? ['pnpm-lock.yaml'] : manager === 'yarn' ? ['yarn.lock'] : ['package-lock.json', 'npm-shrinkwrap.json'];
  const evidence = new Set((discovery.evidence ?? []).filter(item => /^sha256:[a-f0-9]{64}$/i.test(item?.digest ?? '')).map(item => item.path));
  let directory = path.posix.dirname(manifest);
  while (true) {
    for (const name of names) {
      const candidate = directory === '.' ? name : `${directory}/${name}`;
      if (evidence.has(candidate)) return { manager, directory, lockfile: candidate };
    }
    if (directory === '.') break;
    directory = path.posix.dirname(directory);
  }
  throw new AdmissionRefusal('NODE_LOCKFILE_REQUIRED', `Node materialization requires the exact committed ${names.join(' or ')} at the selected package or workspace root`);
}
function firebaseDockerfile(script) {
  return [
    'FROM eclipse-temurin:21-jdk-jammy AS java',
    'FROM node:22-bookworm',
    'COPY --from=java /opt/java/openjdk /opt/java/openjdk',
    'ENV JAVA_HOME=/opt/java/openjdk',
    'ENV PATH=/opt/java/openjdk/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    'WORKDIR /app',
    'COPY . .',
    // Every committed npm lockfile is an independently reproducible local
    // package boundary.  This handles standard npm monorepos without asking
    // callers to supply a bespoke recipe or enumerate workspace directories.
    // Discover only committed workspace boundaries.  Searching after the first
    // install must never descend into generated node_modules trees, whose own
    // package-lock files would turn one repository into an unbounded series of
    // accidental nested installs.
    "RUN find . -path '*/node_modules' -prune -o -name package-lock.json -type f -print0 | sort -z | xargs -0 -r -n1 dirname | while IFS= read -r directory; do (cd \"$directory\" && npm ci --ignore-scripts); done",
    'RUN mkdir -p /worlds/firebase-state/data',
    'VOLUME ["/worlds/firebase-state"]',
    `CMD ["npm", "run", ${JSON.stringify(script)}]`,
    '',
  ].join('\n');
}
function normalizedRepository(reference) {
  let value=reference.split('@')[0];
  const slash=value.lastIndexOf('/'), colon=value.lastIndexOf(':');
  if(colon>slash)value=value.slice(0,colon);
  return value.replace(/^docker\.io\/library\//,'').replace(/^index\.docker\.io\/library\//,'').replace(/^library\//,'');
}
async function resolveDockerImage(image, {backend,allowNetwork,refreshBaseImages,signal,storagePolicy,scheduler,schedulerOwner}) {
  let inspected;
  try { inspected=JSON.parse(await backend.run(['image','inspect',image],{signal})); signal?.throwIfAborted(); } catch(error) { signal?.throwIfAborted(); if(!isMissingDockerImageError(error,image))throw Object.assign(Error('Source image engine inspection is unavailable',{cause:error}),{code:'SOURCE_IMAGE_ENGINE_UNAVAILABLE'}); inspected=null; }
  let resolved=(inspected?.[0]?.RepoDigests??[]).find(value=>typeof value==='string'&&normalizedRepository(value)===normalizedRepository(image)&&/@sha256:[a-f0-9]{64}$/i.test(value));
  if (refreshBaseImages || !resolved) {
    if (!allowNetwork) throw new Error('network required');
    if(storagePolicy)await runOwnedImageWrite({backend,operation:{kind:'pull',reference:image},storagePolicy,scheduler,schedulerOwner,signal});
    else await backend.run(['pull',image],{signal,timeout:1800000,discardOutput:true});
    inspected=JSON.parse(await backend.run(['image','inspect',image],{signal}));
    resolved=(inspected[0]?.RepoDigests??[]).find(value=>typeof value==='string'&&normalizedRepository(value)===normalizedRepository(image)&&/@sha256:[a-f0-9]{64}$/i.test(value));
  }
  if(!resolved)throw new Error('registry digest missing');
  // A registry can expose the same immutable manifest under aliases such as
  // `python@sha256:…` and `docker.io/library/python@sha256:…`.  The source
  // recipe is part of the materialization cache identity, so retaining the
  // daemon's arbitrary RepoDigests ordering would make byte-identical builds
  // miss the cache.  Preserve the immutable digest while emitting one stable,
  // portable spelling of the repository name.
  const manifest = /@sha256:([a-f0-9]{64})$/i.exec(resolved)?.[1];
  if (!manifest) throw new Error('registry digest missing');
  return `${normalizedRepository(resolved)}@sha256:${manifest.toLowerCase()}`;
}
async function pinDockerfileBases(source, {backend,allowNetwork,refreshBaseImages=false,signal,storagePolicy,scheduler,schedulerOwner}) {
  const lines=source.split(/\r?\n/); let changed=false;
  const stages=new Set(lines.map(line=>/^\s*FROM\s+(?:--platform=[^\s]+\s+)?[^\s]+\s+AS\s+([A-Za-z0-9_-]+)\s*$/i.exec(line)?.[1]?.toLowerCase()).filter(Boolean));
  for(let index=0;index<lines.length;index++) {
    const match=/^(\s*FROM\s+(?:--platform=[^\s]+\s+)?)([^\s]+)(.*)$/i.exec(lines[index]);
    if(match && stages.has(match[2].toLowerCase()))continue;
    if(match && match[2]!=='scratch' && !/@sha256:[a-f0-9]{64}$/i.test(match[2])) {
      const image=match[2];
      if(image.startsWith('$') || image.includes('${'))throw new AdmissionRefusal('CONTAINER_BASE_UNRESOLVED','Repository-native Dockerfile has a dynamic FROM image that cannot be pinned safely');
      try { lines[index]=`${match[1]}${await resolveDockerImage(image,{backend,allowNetwork,refreshBaseImages,signal,storagePolicy,scheduler,schedulerOwner})}${match[3]}`; changed=true; }
      catch(error) { signal?.throwIfAborted(); if(isImageWriteOperationalError(error)||error?.code==='SOURCE_IMAGE_ENGINE_UNAVAILABLE')throw error; throw new AdmissionRefusal(allowNetwork?'CONTAINER_BASE_RESOLUTION_FAILED':'CONTAINER_BASE_RESOLUTION_NETWORK_REQUIRED', allowNetwork?`Worlds could not resolve ${image} to an immutable registry digest`:`Worlds has no locally resolved immutable digest for ${image}; an explicitly networked build is required once`); }
      continue;
    }
    const copy=/^(\s*(?:COPY|ADD)\s+(?:--[^\s]+\s+)*--from=)([^\s]+)(.*)$/i.exec(lines[index]);
    if(!copy || stages.has(copy[2].toLowerCase()) || /^\d+$/.test(copy[2]) || !/[\/:@]/.test(copy[2]) || /@sha256:[a-f0-9]{64}$/i.test(copy[2]))continue;
    const image=copy[2];
    if(image.startsWith('$') || image.includes('${'))throw new AdmissionRefusal('CONTAINER_COPY_SOURCE_UNRESOLVED','Repository-native Dockerfile has a dynamic COPY --from image that cannot be pinned safely');
    try { lines[index]=`${copy[1]}${await resolveDockerImage(image,{backend,allowNetwork,refreshBaseImages,signal,storagePolicy,scheduler,schedulerOwner})}${copy[3]}`; changed=true; }
    catch(error) { signal?.throwIfAborted(); if(isImageWriteOperationalError(error)||error?.code==='SOURCE_IMAGE_ENGINE_UNAVAILABLE')throw error; throw new AdmissionRefusal(allowNetwork?'CONTAINER_COPY_SOURCE_RESOLUTION_FAILED':'CONTAINER_COPY_SOURCE_RESOLUTION_NETWORK_REQUIRED', allowNetwork?`Worlds could not resolve COPY --from ${image} to an immutable registry digest`:`Worlds has no locally resolved immutable digest for COPY --from ${image}; an explicitly networked build is required once`); }
  }
  return {source:lines.join('\n'),rewritten:changed};
}
function repositoryNamedDockerContexts(source, repository, commit) {
  // A detached checkout is commonly given an ephemeral directory name.  A
  // Dockerfile's named context still refers to the repository's durable
  // identity (for example `COPY --from=service-repo`).  Resolve only names
  // proven by the checkout itself: its directory, origin remote, or root
  // package name.  This keeps a named context bound to the one pinned source
  // archive without requiring a caller supplied context path or an app-specific
  // alias table.
  const repositoryNames=new Set([path.basename(path.resolve(repository)).toLowerCase()]);
  try {
    const remote=execFileSync('git',['-C',repository,'config','--get','remote.origin.url'],{encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim();
    const match=/(?:^|[/:])([^/:]+?)(?:\.git)?$/.exec(remote);
    if(match?.[1]) repositoryNames.add(match[1].toLowerCase());
  } catch {}
  try {
    const manifest=JSON.parse(execFileSync('git',['-C',repository,'show',`${commit}:package.json`],{encoding:'utf8',stdio:['ignore','pipe','ignore']}));
    if(typeof manifest?.name==='string') {
      const name=manifest.name.split('/').at(-1)?.toLowerCase();
      if(name&&/^[a-z][a-z0-9_-]{0,62}$/.test(name)) repositoryNames.add(name);
    }
  } catch {}
  const stages=new Set(source.split(/\r?\n/).map(line=>/^\s*FROM\s+(?:--platform=[^\s]+\s+)?[^\s]+\s+AS\s+([A-Za-z0-9_-]+)\s*$/i.exec(line)?.[1]?.toLowerCase()).filter(Boolean));
  const contexts={};
  for (const line of source.split(/\r?\n/)) {
    const reference=/^\s*(?:COPY|ADD)\s+(?:--[^\s]+\s+)*--from=([^\s]+)/i.exec(line)?.[1];
    if(!reference || stages.has(reference.toLowerCase()) || /^\d+$/.test(reference) || /[\/:@]/.test(reference))continue;
    if(!/^[a-z][a-z0-9_-]*$/i.test(reference))throw new AdmissionRefusal('CONTAINER_NAMED_CONTEXT_UNSUPPORTED',`Dockerfile named context '${reference}' has an unsupported identifier`);
    if(!repositoryNames.has(reference.toLowerCase()))throw new AdmissionRefusal('CONTAINER_NAMED_CONTEXT_UNRESOLVED',`Dockerfile requires named context '${reference}', which does not match a durable identity of this pinned repository`);
    contexts[reference]='.';
  }
  return contexts;
}
const copiedSecretBasenames = new Set(['.npmrc','.yarnrc','.yarnrc.yml','.pypirc','.netrc','.env','.env.local','.env.development.local','.env.production.local','.env.test.local','.env.selfhosted.local']);
function credentialMaterial(bytes) {
  // A source-controlled registry URL is configuration, not a secret. A value
  // assigned to a credential-bearing key, or credentials embedded in a URL,
  // must never enter a retained image layer.
  return /(?:^|\n)\s*(?:\/\/[^\n]*:)?(?:_authToken|_auth|_password|password|passwd|secret|api[_-]?key|access[_-]?token)\s*=\s*[^\s#][^\n]*/i.test(bytes)
    || /:\/\/[^/\s:@]+:[^@\s]+@/i.test(bytes);
}
function refuseDockerfileSecretCopy(source, repository, commit) {
  const lines=source.split(/\r?\n/);
  for(let index=0;index<lines.length;index+=1) {
    const line=lines[index].trim();
    if(!/^(?:COPY|ADD)\s/i.test(line) || /--from(?:=|\s)/i.test(line)) continue;
    // JSON and shell Dockerfile forms both retain the literal source token.
    // A wildcard or variable may resolve to a credential file, so it remains a
    // typed discovery requirement instead of being permitted optimistically.
    const instruction=line.replace(/^(?:COPY|ADD)\s+/i,'').trim();
    let tokens;
    if(instruction.startsWith('[')) {
      try { tokens=JSON.parse(instruction); } catch { throw new AdmissionRefusal('CONTAINER_SECRET_COPY_DISCOVERY_REQUIRED',`Dockerfile line ${index+1} has an unparseable JSON COPY instruction.`); }
      if(!Array.isArray(tokens)||tokens.some(token=>typeof token!=='string')) throw new AdmissionRefusal('CONTAINER_SECRET_COPY_DISCOVERY_REQUIRED',`Dockerfile line ${index+1} has a non-literal JSON COPY instruction.`);
    } else tokens=(instruction.match(/(?:"(?:[^"\\]|\\.)*"|'[^']*'|[^\s])+/g)??[])
      .filter(token=>!token.startsWith('--')).map(token=>token.replace(/^['"]|['"]$/g,''));
    const sources=tokens.slice(0,-1);
    for(const candidate of sources) {
      const base=path.posix.basename(candidate.replace(/\\/g,'/'));
      if(copiedSecretBasenames.has(base)) {
        let bytes;
        try { bytes=execFileSync('git',['-C',repository,'show',`${commit}:${candidate.replace(/^\.\//,'')}`],{encoding:'utf8',stdio:['ignore','pipe','pipe'],maxBuffer:1024*1024}); }
        catch { throw new AdmissionRefusal('CONTAINER_SECRET_COPY_DISCOVERY_REQUIRED',`Dockerfile line ${index+1} copies credential-bearing '${base}', but its exact committed bytes are unavailable.`); }
        if(credentialMaterial(bytes)) throw new AdmissionRefusal('CONTAINER_SECRET_COPY_REFUSED',`Dockerfile line ${index+1} copies credential material from '${base}' into an image. Use an owned BuildKit secret mount or a source-safe recipe; Worlds will not retain it in an image layer.`);
      }
      if(/[?*]/.test(candidate) && /(?:npmrc|yarnrc|pypirc|netrc|\.env)/i.test(candidate)) throw new AdmissionRefusal('CONTAINER_SECRET_COPY_DISCOVERY_REQUIRED',`Dockerfile line ${index+1} has a credential-bearing COPY glob. Resolve its exact committed source set before materialization.`);
    }
  }
}
export function rewritePnpmWorkspaceSourceClosure(source) {
  const lines=source.split(/\r?\n/);
  // A common monorepo Dockerfile copies a hand-maintained package allowlist
  // after a lockfile install. That list is an optimization, not a dependency
  // contract, and can omit a transitive workspace package. For this exact
  // static shape, replace only the post-install source-copy block with the
  // complete immutable Git archive. Base, install, and build commands stay
  // source-declared; no application command is invented.
  let install=-1;
  for(let index=0;index<lines.length;index+=1) {
    if(!/^\s*RUN\s+/i.test(lines[index])) continue;
    let end=index, command=lines[index];
    while(/\\\s*$/.test(lines[end])&&end+1<lines.length) command=`${command.replace(/\\\s*$/,' ')}${lines[++end].trim()}`;
    if(/\bpnpm\s+install\b.*--frozen-lockfile/i.test(command)) { install=end; break; }
  }
  const logical=source.replace(/\\\r?\n/g,' ');
  if(install<0 || !/^\s*RUN\s+.*\bpnpm\s+(?:exec\s+)?turbo\s+run\s+build\b/im.test(logical)) return {source,rewritten:false};
  const copied=[];
  for(let index=install+1;index<lines.length;index+=1) {
    if(!/^\s*COPY\s+/i.test(lines[index]) || /--from(?:=|\s)/i.test(lines[index])) continue;
    copied.push(index);
  }
  // Do not rewrite a simple single-root Dockerfile: this path is narrowly for
  // an explicit multi-workspace copy plan where omissions are possible.
  if(copied.length<3 || !copied.some(index=>/^\s*COPY\s+(?:\.\/)?(?:apps|packages|services|libs|modules)\//i.test(lines[index]))) return {source,rewritten:false};
  const first=copied[0];
  lines[first]='# Worlds immutable workspace-source closure';
  for(const index of copied.slice(1)) lines[index]=`# Worlds workspace-source closure replaces pinned COPY line ${index+1}`;
  lines.splice(first+1,0,'COPY . .');
  return {source:lines.join('\n'),rewritten:true};
}
function repositoryDockerfileContext(source, dockerfile, repository, commit) {
  const tracked = execFileSync('git', ['-C', repository, 'ls-tree', '-r', '--name-only', '-z', commit], {encoding: 'utf8', maxBuffer: 32 * 1024 * 1024}).split('\0').filter(Boolean);
  const paths = new Set(tracked), directories = new Set(['.']);
  for (const file of tracked) { let directory = path.posix.dirname(file); while (directory !== '.') { directories.add(directory); directory = path.posix.dirname(directory); } }
  const sources = [];
  for (const line of source.replace(/\\\r?\n/g, ' ').split(/\r?\n/)) {
    if (!/^\s*(?:COPY|ADD)\s+/i.test(line) || /--from(?:=|\s)/i.test(line)) continue;
    const body = line.trim().replace(/^(?:COPY|ADD)\s+/i, '').replace(/^(?:--[\w-]+(?:=[^\s]+)?\s+)*/, '');
    let tokens;
    if (body.startsWith('[')) { try { tokens = JSON.parse(body); } catch { continue; } }
    else tokens = body.match(/(?:"[^"\n]*"|'[^'\n]*'|[^\s])+/g)?.map(token => token.replace(/^['"]|['"]$/g, ''));
    for (const token of tokens?.slice(0, -1) ?? []) if (typeof token === 'string' && token !== '.' && token !== './' && !/[?*$]/.test(token) && !/^[a-z]+:\/\//i.test(token)) sources.push(token.replace(/^\.\//, '').replace(/^\//, '').replace(/\/$/, ''));
  }
  let candidate = path.posix.dirname(dockerfile);
  while (true) {
    if (sources.every(sourcePath => { const resolved = path.posix.join(candidate, sourcePath); return paths.has(resolved) || directories.has(resolved); })) return candidate;
    if (candidate === '.') break;
    candidate = path.posix.dirname(candidate);
  }
  throw new AdmissionRefusal('CONTAINER_BUILD_CONTEXT_UNRESOLVED', 'No repository ancestor satisfies the pinned Dockerfile COPY sources');
}
async function nativeDockerfilePath(capsule, discovery, repository, backend, allowNetwork, refreshBaseImages = false, imageWriteOptions = {}, goProcessControl = false) {
  const runtime = /^container:(.+)$/.exec(capsule.runtime.id ?? '')?.[1];
  const start = /^container-entrypoint:(.+)$/.exec(capsule.start.id ?? '')?.[1];
  if (!runtime || runtime !== start || capsule.runtime.runtime !== 'container' || capsule.start.kind !== 'container-image-entrypoint' || capsule.start.command !== 'image-config-entrypoint' || capsule.build.length !== 0) throw new AdmissionRefusal('UNSUPPORTED_CONTAINER_DECLARATION', 'Repository-native Dockerfile materialization requires its matching admitted image entrypoint and no generated build commands');
  if (runtime.startsWith('/') || runtime.split('/').includes('..') || !/(^|\/)Dockerfile[^/]*$/i.test(runtime)) throw new AdmissionRefusal('INVALID_CONTAINER_DOCKERFILE', 'Repository-native Dockerfile path is invalid');
  const candidate = discovery.runtimeCandidates.find(item => item.id === capsule.runtime.id);
  const expected = candidate?.evidence?.find(item => item.path === runtime)?.digest;
  if (!/^sha256:[a-f0-9]{64}$/.test(expected ?? '')) throw new AdmissionRefusal('INVALID_CONTAINER_DOCKERFILE', 'Selected Dockerfile must be exact committed discovery evidence');
  let source;
  try { source = execFileSync('git', ['-C', repository, 'show', `${capsule.source.commit}:${runtime}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1024 * 1024 }); }
  catch { throw new AdmissionRefusal('CONTAINER_DOCKERFILE_UNREADABLE', 'Selected Dockerfile could not be read from the pinned revision'); }
  const actual = `sha256:${createHash('sha256').update(source).digest('hex')}`;
  if (actual !== expected) throw new AdmissionRefusal('CONTAINER_DOCKERFILE_DRIFT', 'Selected Dockerfile bytes no longer match pinned discovery evidence');
  refuseDockerfileSecretCopy(source, repository, capsule.source.commit);
  const sourceClosure=rewritePnpmWorkspaceSourceClosure(source);
  // The guest is compiled into the Dockerfile's own Go builds before base
  // pinning, while each builder's declared toolchain tag is still readable.
  // A Dockerfile it cannot reach is built unchanged, without the guest label.
  const goInjection=goProcessControl?adaptGoDockerfileProcessControl(sourceClosure.source):null;
  const resolved=await pinDockerfileBases(goInjection?.rewritten?goInjection.source:sourceClosure.source,{backend,allowNetwork,refreshBaseImages,...imageWriteOptions});
  return {
    path: runtime,
    // Infer the nearest ancestor containing every literal COPY operand. A
    // nested Dockerfile can intentionally build from its repository root.
    contextPath: repositoryDockerfileContext(source, runtime, repository, capsule.source.commit),
    source:resolved.source,
    rewritten:sourceClosure.rewritten||resolved.rewritten||Boolean(goInjection?.rewritten),
    namedContexts:repositoryNamedDockerContexts(resolved.source, repository, capsule.source.commit),
    ...(goInjection?{goProcessControl:goInjection.injection}:{}),
  };
}
/**
 * Current OCI adapter for an admitted repository capsule. The developer still
 * supplies only repository+commit: this adapter creates a bounded Dockerfile
 * from selected evidence. Language adapters use deliberately constrained
 * command shapes. A committed Dockerfile is a generic fallback for unfamiliar
 * runtime families; the worker pins its concrete base tags before build. It remains source evidence rather than
 * a caller-supplied image or an unreviewed execution contract.
 */
export async function materializeRepositoryCapsule({discovery,declaration,rustAdmission,rustNativeSelection,moduleAdmission,bootstrapAdmission,dependencyPlanSet,dependencyCaptureSchedule,repository,backend,artifactDirectory,stagingDirectory,allowNetwork=false,refreshBaseImages=false,sourceImageArtifactMaxBytes,targetPlatform=`linux/${process.arch==='arm64'?'arm64':process.arch==='x64'?'amd64':process.arch}`,materializerVersion=3,materializationCache,buildResources,buildReceiptFile,scheduler,schedulerOwner,storagePolicy,runtimeStage,runtimePurpose='application',moduleInvocation,pythonDependencyProfile,goCoverage=false,goProcessControl=false,moduleTier,initializationDemand,carrierDemand,evaluationDemand,runtimeAssets,signal,retainLaunchImage,imageLeaseCacheDirectory}={}) {
  signal?.throwIfAborted();
  // A module world whose adapter installs at build time compiles its cuts into the program.
  const moduleBuild=moduleTier===undefined?null:moduleTierBuildAdapter(moduleTier.language);
  if (buildResources !== undefined && (typeof buildReceiptFile !== 'string' || !path.isAbsolute(buildReceiptFile))) throw new AdmissionRefusal('BUILD_LEASE_RECEIPT_REQUIRED','Resource-bounded materialization requires an operator-owned absolute build lease receipt path');
  if(moduleAdmission&&(bootstrapAdmission!==undefined||digest(declaration)!==digest(moduleAdmission.declaration)))throw new AdmissionRefusal('MODULE_ADMISSION_CHANGED','Module and ordinary declarations cannot conflict');
  if(rustAdmission&&(moduleAdmission||bootstrapAdmission||digest(declaration)!==digest(rustAdmission.declaration)))throw new AdmissionRefusal('RUST_ADMISSION_CHANGED','Rust and other declarations cannot conflict');
  if(rustAdmission&&(!isOwnedRustWorkspaceMetadata(rustNativeSelection)||rustNativeSelection?.selectionDigest!==rustAdmission.selection.digest))throw new AdmissionRefusal('RUST_METADATA_REQUIRED','Rust workspace requires matching native metadata');
  const scopedDiscovery=declaration?.boundaryResolutions?.some(item=>item?.mode==='deny-egress-observe')?deriveDenyEgressObservationDiscovery(discovery).discovery:discovery;
  const admission=rustAdmission?verifyRustWorkspaceAdmission(discovery,repository,rustAdmission):moduleAdmission ? verifyRepositoryModuleAdmission(discovery,repository,moduleAdmission) : bootstrapAdmission===undefined
    ? admitRepositoryDiscovery({discovery:scopedDiscovery,declaration})
    : verifyDependencyBootstrapAdmission({discovery,planSet:dependencyPlanSet,captureSchedule:dependencyCaptureSchedule,targetRuntimeId:bootstrapAdmission?.capsule?.runtime?.id,admission:bootstrapAdmission});
  const capsule=admission.capsule;
  if(moduleTier!==undefined&&(!moduleBuild||capsule.runtime.runtime!==moduleTier.language||runtimePurpose!=='application'||goCoverage))throw new AdmissionRefusal('INVALID_MODULE_WORLD_BUILD','A module world build installs its cuts only into the plain application build of its own language');
  // Native Go evidence repeatedly compiles source-derived collectors for
  // distinct demands. Without an owned BuildKit lease, the generic source
  // builder deliberately uses --no-cache and has no compiler cgroup. Refuse
  // that lane before any build is allocated: an admitted proof must not turn
  // each demand into an unbounded, full repository rebuild.
  if(goCoverage&&capsule.runtime.runtime==='go'&&!buildResources)throw new AdmissionRefusal('GO_NATIVE_BUILD_RESOURCES_REQUIRED','Native Go evidence requires operator-configured pinned BuildKit resources');
  // Both evidence-only Go lanes build the native evidence stage alone: no
  // application binary, final runtime stage, state or runtime assets.
  const goEvidenceWorkbench=runtimePurpose==='go-service-evidence-workbench';
  const goEvidenceOnly=runtimePurpose==='go-native-evaluation'||runtimePurpose==='go-service-evidence'||goEvidenceWorkbench;
  let goServiceEvidenceDemandDigests,goEvidenceWorkbenchShape;
  const runtimeAssetPlan=compileRuntimeAssetPlan({repository,commit:capsule.source.commit,runtimeAssets});
  if(runtimeAssetPlan && (moduleAdmission || capsule.runtime.runtime==='container' || goEvidenceOnly)) throw new AdmissionRefusal('RUNTIME_ASSET_PROJECTION_UNSUPPORTED','The selected runtime contract does not retain a worker-owned final source stage for runtime assets');
  if(!['node','python','go','rust','php','ruby','jvm','dotnet','container'].includes(capsule.runtime.runtime))throw new AdmissionRefusal('UNSUPPORTED_MATERIALIZER_RUNTIME',`No installed materializer supports ${capsule.runtime.runtime}`);
  // Discovery records the declared Node package manager. The worker may select
  // only a recipe it owns at an exact version. It never substitutes npm for a
  // repository that declares pnpm/yarn, because that would change dependency
  // resolution before the application ever starts.
  let nodePackageManager=null, nodeInstallRoot='.', nodeManager='npm';
  if(capsule.runtime.runtime==='node'&&!moduleAdmission){
    const runtime=discovery.runtimeCandidates.find(candidate=>candidate.id===capsule.runtime.id);
    if(!runtime)throw new AdmissionRefusal('INVALID_DISCOVERY','Selected Node runtime evidence is missing');
    nodePackageManager=runtime.packageManager ?? null;
    const manifest=capsule.runtime.id.slice('node:'.length);
    if(nodePackageManager!==null&&!/^npm(?:@|$)/.test(nodePackageManager)&&!pinnedPnpmVersion(nodePackageManager)&&!pinnedYarnClassicVersion(nodePackageManager))throw new AdmissionRefusal('UNSUPPORTED_NODE_PACKAGE_MANAGER',`No worker-owned materializer supports declared package manager ${nodePackageManager}`);
    const lock = nodeLockfileRoot(discovery, manifest, nodePackageManager);
    nodeInstallRoot = lock.directory; nodeManager = lock.manager;
  }
  if(!shell(capsule.start.command)||capsule.build.some(item=>!shell(item.command)))throw new AdmissionRefusal('INVALID_ADMITTED_COMMAND','Admitted command is not safe for the OCI materializer');
  // The base image is a worker-owned content locator, never a developer input.
  // COPY occurs after source archiving; the Dockerfile itself is not persisted
  // in, or read from, the supplied repository.
  const pythonEntry=/^([A-Za-z_][A-Za-z0-9_.]*):([A-Za-z_][A-Za-z0-9_]*)$/.exec(capsule.start.command);
  let dockerfile, nativeDockerfile, pythonRuntimeSelection, runtimeAssetSource;
  const firebaseManifest = capsule.runtime.runtime === 'node' ? firebaseManifestFromStart(capsule.start) : null;
  const firebase = firebaseManifest !== null && hasFirebaseEmulatorTopology(discovery, capsule);
  // A reviewed state-resolution digest is only a declaration. It cannot by
  // itself create, restore, or isolate application data. Today this recipe
  // installs the Firebase emulator state patch; other stateful source lanes
  // need an owned runtime binding before their image can be used as a proof.
  const embeddedCandidate=capsule.state.length===1?discovery.stateCandidates.find(item=>item.id===capsule.state[0].id):null;
  const embeddedRuntime=discovery.runtimeCandidates.find(item=>item.id===capsule.runtime.id);
  const embeddedContract=embeddedCandidate&&embeddedRuntime?embeddedStateContract(embeddedCandidate,embeddedRuntime):null;
  const embeddedState=runtimePurpose==='application'&&capsule.runtime.runtime==='go'&&capsule.state.length===1&&capsule.state[0].mode==='checkpoint'&&embeddedContract?.digest===capsule.state[0].contractDigest;
  // Native Go evaluation builds compiler evidence without building or running
  // the application, mounting its state, or claiming a stateful proof. A
  // checkpoint contract is required for the application lane, not for this
  // separate source-only acquisition lane.
  // State a storage world resolved is owned by that world: its engines are created, seeded and reset there, never in this image.
  const imageState = capsule.state.filter(state => state.mode !== 'storage-engine');
  if (imageState.length && !goEvidenceOnly && !embeddedState && (!firebase || imageState.some(state => !state.id.startsWith('firebase-state:'))))
    throw new AdmissionRefusal('STATE_RUNTIME_UNAVAILABLE', 'Selected application state has no owned materialization and restoration binding');
  const patches = firebase ? [firebaseEmulatorStatePatch({ path: firebaseManifest, script: 'firebase-emulators' })] : [];
  if(capsule.runtime.runtime==='container') {
    if(goProcessControl&&(runtimeStage!==undefined||runtimePurpose!=='application'))throw new AdmissionRefusal('INVALID_GO_PROCESS_CONTROL','The Go process control guest is compiled only into the final stage of a repository Dockerfile application');
    nativeDockerfile=await nativeDockerfilePath(capsule, discovery, repository, backend, allowNetwork, refreshBaseImages,{signal,storagePolicy,scheduler,schedulerOwner},goProcessControl);
    dockerfile=nativeDockerfile.source;
  } else if(moduleAdmission) {
    // This lane admits only an exact AST-proven local/node-builtin closure.
    // The shared controlled runner retains source semantics and owns TS loading;
    // a dependency-bearing closure continues through the repository build lane.
    dockerfile=[`# worlds-module-admission: ${moduleAdmission.digest}`,'FROM node:24.15.0-slim@sha256:4e6b70dd6cbfc88c8157ba19aa3d9f9cce6ba4703576d55459e45efcbc9c5f5d','WORKDIR /app','CMD ["node"]',''].join('\n');
  } else if(firebase) {
    dockerfile = firebaseDockerfile('firebase-emulators');
    runtimeAssetSource='app';
  } else if(capsule.runtime.runtime==='node') {
    const pnpmVersion=pinnedPnpmVersion(nodePackageManager);
    const yarnClassicVersion=pinnedYarnClassicVersion(nodePackageManager);
    const installPrefix=nodeInstallRoot==='.' ? '' : `cd /app/${nodeInstallRoot} && `;
    // Corepack-managed workspace tools may obey a repository-pinned Node
    // runtime and acquire its distribution during install. Those artifacts are
    // commonly glibc-only; Alpine's musl base turns a valid locked workspace
    // into a platform failure. Keep the compact Alpine base for ordinary npm
    // lanes and select the worker-owned slim glibc base only where that
    // package-manager contract needs it.
    const nodeBase=(pnpmVersion||yarnClassicVersion)?'node:22-bookworm-slim':'node:22-alpine';
    const install=pnpmVersion
      ? [`RUN corepack enable && corepack prepare pnpm@${pnpmVersion} --activate`,`RUN ${installPrefix}COREPACK_ENABLE_PROJECT_SPEC=0 pnpm install --frozen-lockfile --ignore-scripts`]
      : yarnClassicVersion
        ? [`RUN corepack enable && corepack prepare yarn@${yarnClassicVersion} --activate`,`RUN ${installPrefix}COREPACK_ENABLE_PROJECT_SPEC=0 yarn install --frozen-lockfile --ignore-scripts --non-interactive`]
        // The selected Node base is pinned by digest before the build receipt
        // is issued, so its bundled npm is an exact worker-owned toolchain.
        // `npm ci` then verifies the committed dependency graph and never
        // rewrites it; lifecycle scripts remain disabled until an admitted
        // build command explicitly runs after installation.
        : [`RUN ${installPrefix}npm ci --ignore-scripts`];
    const buildCommands=capsule.build.map(candidate=>nodeScriptInvocation(candidate,nodeManager)), startCommand=nodeScriptInvocation(capsule.start,nodeManager);
    if (buildCommands.some(command=>command===null) || !startCommand) throw new AdmissionRefusal('UNSUPPORTED_NODE_SCRIPT_DECLARATION','Node OCI materialization requires source-derived npm script candidates');
    dockerfile=[`FROM ${nodeBase}`,'WORKDIR /app','COPY . .',...install,...buildCommands.map(command=>`RUN ${command}`),`CMD ["/bin/sh", "-lc", ${JSON.stringify(startCommand)}]`,''].join('\n');
    runtimeAssetSource='app';
  } else if(capsule.runtime.runtime==='python') {
    const start=pythonEntry?`python -c ${JSON.stringify(`from ${pythonEntry[1]} import ${pythonEntry[2]}; ${pythonEntry[2]}()`)}`:capsule.start.kind==='python-package-script'&&/^python -m [A-Za-z_][A-Za-z0-9_.]*$/.test(capsule.start.command)?capsule.start.command:null;
    if(!start)throw new AdmissionRefusal('UNSUPPORTED_PYTHON_ENTRY','Python OCI materializer requires a simple module:function reviewed entry point');
    const pythonManifest=capsule.runtime.id.slice('python:'.length);
    if(!pythonManifest||path.posix.isAbsolute(pythonManifest)||pythonManifest.split('/').includes('..'))throw new AdmissionRefusal('PYTHON_RUNTIME_DECLARATION_INVALID','Python runtime identity must name its committed package manifest');
    const pythonDirectory=path.posix.dirname(pythonManifest);
    const pythonPolicy=derivePythonRuntimePolicy({repository,revision:capsule.source.commit,projectDirectory:pythonDirectory==='.'?'':pythonDirectory});
    const pythonVersion=pythonPolicy.status==='declared'?pythonPolicy.selectedVersion:pythonRuntimeFallbackAllowed(pythonPolicy,'3.13')?'3.13':null;
    if(!pythonVersion)throw new AdmissionRefusal('PYTHON_RUNTIME_DECLARATION_UNRESOLVED','Committed Python runtime declarations conflict, have unsupported semantics, or exclude the worker default',{policy:pythonPolicy});
    pythonRuntimeSelection={policy:pythonPolicy,selectedVersion:pythonVersion,selection:pythonPolicy.status==='declared'?'highest-source-declared-profile':'explicit-worker-default-for-unspecified-runtime',defaultVersion:pythonPolicy.status==='runtime-unspecified'?'3.13':null};
    const pythonBase=`python:${pythonVersion}-slim`;
    // The complete declaration decision is retained in the immutable image;
    // generated-recipe digest and registry-pinned base bind it into cache identity.
    const pythonPolicyLabels=[`# worlds-python-runtime-policy ${pythonPolicy.digest}`,`LABEL dev.worlds.python-runtime-policy-base64="${Buffer.from(JSON.stringify(pythonRuntimeSelection)).toString('base64')}"`];
    const dependencyProfile=pythonDependencyProfile?compilePythonDependencyProfileRecipe({profile:pythonDependencyProfile,repository,revision:capsule.source.commit,pythonVersion,projectDirectory:pythonDirectory==='.'?'':pythonDirectory}):null;
    if(dependencyProfile&&!capsule.build.some(item=>item.kind==='python-project-install-observed'))throw new AdmissionRefusal('PYTHON_DEPENDENCY_PROFILE_UNSUPPORTED','Compatibility profiles apply only to an unlocked observed Python project build');
    if(dependencyProfile)pythonRuntimeSelection.dependencyProfileDigest=dependencyProfile.digest;
    const uvBuild=capsule.build.filter(item=>item.kind==='python-uv-sync-locked');
    if (uvBuild.length) {
      if(uvBuild.length!==1||capsule.build.length!==1||uvBuild[0].command!=='uv sync --frozen --no-dev')throw new AdmissionRefusal('UNSUPPORTED_UV_DECLARATION','UV materialization requires one source-derived frozen no-dev sync command');
      // UV itself is worker-owned and pinned by the generated-recipe base
      // resolver. The repository supplies only its immutable uv.lock; frozen
      // sync may install those bytes but cannot re-resolve the graph.
      dockerfile=['FROM ghcr.io/astral-sh/uv:0.6.14 AS uv',`FROM ${pythonBase}`,...pythonPolicyLabels,'COPY --from=uv /uv /uvx /bin/','WORKDIR /app','COPY . .','RUN uv sync --frozen --no-dev',`CMD ["/bin/sh", "-lc", ${JSON.stringify(start.replace(/^python /,'./.venv/bin/python '))}]`,''].join('\n');
    } else {
      const observedProject=capsule.build.some(item=>item.kind==='python-project-install-observed');
      dockerfile=[`FROM ${pythonBase}`,...pythonPolicyLabels,'WORKDIR /app','COPY . .',...(observedProject?['RUN mkdir -p /opt/worlds']:[]),...(dependencyProfile?[dependencyProfile.label,dependencyProfile.install]:[]),...capsule.build.map(item=>`RUN ${dependencyProfile?item.command.replace('pip install ','pip install --no-deps --no-build-isolation '):item.command}`),...(dependencyProfile?[dependencyProfile.verify]:[]),`CMD ["/bin/sh", "-lc", ${JSON.stringify(start)}]`,''].join('\n');
    }
    runtimeAssetSource='app';
  } else if(capsule.runtime.runtime==='go') {
    const goBuild=/^go build (\.\/?(?:[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*)?)$/.exec(capsule.build[0]?.command??'');
    if(capsule.start.kind!=='go-module-executable'||capsule.start.command!=='./worlds-app'||capsule.build.length!==1||!goBuild||goBuild[1].includes('..'))throw new AdmissionRefusal('UNSUPPORTED_GO_DECLARATION','Go OCI materializer requires one exact source-bound Go main-package build command');
    const runtime=discovery.runtimeCandidates.find(candidate=>candidate.id===capsule.runtime.id);
    const modulePath=capsule.runtime.id.slice('go:'.length), goVersion=runtime?.evidence?.find(item=>item.path===modulePath)?.goVersion;
    if(typeof goVersion!=='string'||!/^1\.[0-9]{1,2}$/.test(goVersion)||modulePath.startsWith('/')||modulePath.split('/').includes('..')||!modulePath.endsWith('go.mod'))throw new AdmissionRefusal('GO_TOOLCHAIN_UNRESOLVED','Go materialization requires the exact Go language version and safe selected go.mod path declared by pinned runtime evidence');
    // A Go module is rooted at its own go.mod, not necessarily the repository
    // root. The Docker context remains the complete pinned source archive, but
    // compilation is anchored at the selected module so a polyglot monorepo
    // cannot accidentally build sibling modules or fail to find go.mod.
    const moduleDirectory=path.posix.dirname(modulePath), workdir=moduleDirectory==='.'?'/src':`/src/${moduleDirectory}`;
    if(runtimePurpose==='go-native-evaluation'&&(!goCoverage||!evaluationDemand))throw new AdmissionRefusal('INVALID_NATIVE_EVALUATION_PURPOSE','Native evaluation requires an exact demand');
    if(runtimePurpose==='go-service-evidence'&&(!goCoverage||initializationDemand===undefined&&carrierDemand===undefined&&evaluationDemand===undefined))throw new AdmissionRefusal('INVALID_SERVICE_EVIDENCE_PURPOSE','Service evidence requires an exact demand');
    if(goEvidenceWorkbench&&(!goCoverage||initializationDemand!==undefined||carrierDemand!==undefined||evaluationDemand!==undefined))throw new AdmissionRefusal('INVALID_SERVICE_EVIDENCE_WORKBENCH','A Go service evidence workbench is built once per revision without demands');
    const coverage=goCoverage?goCoverageRecipe({target:goBuild[1],goVersion,revision:capsule.source.commit,initializationDemand,carrierDemand,evaluationDemand,workbench:goEvidenceWorkbench}):null;
    // What a proof needs to apply its demand to this workbench with the same recipe steps.
    if(goEvidenceWorkbench)goEvidenceWorkbenchShape={goTarget:goBuild[1],goVersion,workdir};
    // The exact normalized demands this evidence image reads, as its labels carry them.
    if(runtimePurpose==='go-service-evidence')goServiceEvidenceDemandDigests={evaluation:evaluationDemand?.digest??null,carrier:carrierDemand?.digest??null,initialization:initializationDemand===undefined?null:normalizeGoInitializationDemand({...initializationDemand,revision:capsule.source.commit,target:goBuild[1]}).digest};
    // Large generated SDK packages can make one Go compiler process consume
    // several GiB. BuildKit's one-vertex policy does not cap that internal
    // fan-out, so derive a conservative compiler lane count from the owned
    // cgroup lease. Six GiB per lane leaves room for BuildKit and the module
    // cache; immutable cache identity includes the resulting recipe.
    const goCompilerParallelism=buildResources?Math.max(1,Math.min(Math.floor(buildResources.cpus),Math.floor(buildResources.memoryMB/6144))):1;
    const goCompilerThreads=buildResources?Math.max(goCompilerParallelism,Math.min(64,Math.floor(buildResources.cpus))):1;
    if(goProcessControl&&(coverage||runtimePurpose!=='application'))throw new AdmissionRefusal('INVALID_GO_PROCESS_CONTROL','The Go process control guest builds only a plain application binary for a process world');
    const buildStages=moduleBuild?moduleBuild.buildStages({cuts:moduleTier.cuts,baseImage:`golang:${goVersion}-alpine`,workdir,target:goBuild[1],entryPath:moduleTier.entryPath,processControl:goProcessControl}):goProcessControl?goProcessControlBuildStages({baseImage:`golang:${goVersion}-alpine`,workdir,target:goBuild[1]}):coverage?goCoverageBuildStages({recipe:coverage,baseImage:`golang:${goVersion}-alpine`,workdir,nativeOnly:goEvidenceOnly,compilerParallelism:goCompilerParallelism,compilerThreads:goCompilerThreads}):[`FROM golang:${goVersion}-alpine AS build`,'WORKDIR /src','COPY . .',`WORKDIR ${workdir}`,`RUN --mount=type=cache,target=/root/.cache/go-build --mount=type=cache,target=/go/pkg/mod go build -o /out/worlds-app ${goBuild[1]}`];
    const runtimeEvidence=coverage?coverage.evidenceRuntime.map(line=>line.replace('COPY --from=build ','COPY --from=pw-go-evidence ')):[];
    // A service evidence image is the demand-reading half of one service
    // build: the selected source stage and evidence recipe of the application
    // image, without the application. Its instrumentation labels equal the
    // application image's own; only its demand labels differ.
    // A workbench is the evidence stage itself (toolchain, selected source,
    // collectors, warmed caches): a proof applies its demand to a container of
    // it instead of baking each demand into another image build.
    dockerfile=goEvidenceWorkbench
      ? ['# syntax=docker/dockerfile:1.7',...buildStages,'FROM pw-go-evidence',...coverage.applicationRuntime.filter(line=>line.startsWith('LABEL ')),'LABEL dev.worlds.native-only="go-service-evidence-workbench-v1"','CMD ["/bin/sleep","90"]',''].join('\n')
      : goEvidenceOnly
      ? ['# syntax=docker/dockerfile:1.7',...buildStages,'FROM alpine:3.21',...coverage.applicationRuntime.filter(line=>line.startsWith('LABEL ')),...runtimeEvidence,'LABEL dev.worlds.native-only="'+(runtimePurpose==='go-native-evaluation'?'go-evaluation-v1':'go-service-evidence-v1')+'"','CMD ["/bin/sleep","90"]',''].join('\n')
      : ['# syntax=docker/dockerfile:1.7',...buildStages,'FROM alpine:3.21','COPY --from=build /out/worlds-app /worlds-app',...(goProcessControl?[goProcessControlLabel()]:[]),...(moduleBuild?[moduleBuild.buildLabel(moduleTier.cuts)]:[]),...(coverage?coverage.applicationRuntime:[]),...runtimeEvidence,'CMD ["/worlds-app"]',''].join('\n');
    runtimeAssetSource='build';
  } else if(capsule.runtime.runtime==='ruby') {
    try { dockerfile = rubyCapsuleRecipe(capsule); } catch { throw new AdmissionRefusal('UNSUPPORTED_RUBY_DECLARATION','Ruby OCI materializer requires one locked, source-declared root or Procfile Ruby script'); }
    runtimeAssetSource='app';
  } else if(capsule.runtime.runtime==='php') {
    if(capsule.start.kind!=='composer-script')throw new AdmissionRefusal('UNSUPPORTED_PHP_ENTRY','PHP OCI materializer requires a reviewed single-command Composer start script');
    dockerfile=phpCapsuleRecipe(capsule);
    runtimeAssetSource='app';
  } else if(capsule.runtime.runtime==='dotnet') {
    const runtime=discovery.runtimeCandidates.find(candidate=>candidate.id===capsule.runtime.id);
    const framework=runtime?.framework;
    const assembly=/^dotnet \.worlds-out\/([A-Za-z0-9_.-]+)\.dll$/.exec(capsule.start.command)?.[1];
    const project=capsule.runtime.id.slice('dotnet:'.length);
    const evidence=runtime?.evidence?.find(item=>item.path===project);
    const packageReferences=evidence?.packageReferences, locked=evidence?.locked===true;
    const expectedBuild=packageReferences ? `dotnet build --locked-mode ${project}` : `dotnet build ${project}`;
    if(typeof framework!=='string'||!/^net([1-9][0-9]*)\.[0-9]+$/.test(framework)||!assembly||!Number.isSafeInteger(packageReferences)||packageReferences<0||(packageReferences>0&&!locked)||capsule.start.kind!=='dotnet-assembly'||capsule.build.length!==1||capsule.build[0].kind!=='dotnet-locked-build'||capsule.build[0].command!==expectedBuild)throw new AdmissionRefusal('UNSUPPORTED_DOTNET_DECLARATION','Dotnet OCI materializer requires a literal executable TargetFramework, project path, reproducible dependency closure, and assembly launch.');
    const major=/^net([1-9][0-9]*)\./.exec(framework)[1], restore=packageReferences ? `dotnet restore --locked-mode ${project}` : `dotnet restore --ignore-failed-sources ${project}`;
    // An ASP.NET Core project needs the aspnet shared framework; a module world builds its cuts into /out.
    const sdkImage=`mcr.microsoft.com/dotnet/sdk:${major}.0-alpine`, sharedRuntime=evidence?.sharedFramework==='aspnetcore'?'aspnet':'runtime';
    const buildStages=moduleBuild?moduleBuild.buildStages({cuts:moduleTier.cuts,sdkImage,project,restore,framework}):[`FROM ${sdkImage} AS build`,'WORKDIR /src','COPY . .',`RUN ${restore} && dotnet publish --no-restore -c Release -o /out ${project}`];
    dockerfile=[...buildStages,`FROM mcr.microsoft.com/dotnet/${sharedRuntime}:${major}.0-alpine`,'WORKDIR /app','COPY --from=build /out .',...(moduleBuild?moduleBuild.runtimeStage(moduleTier.cuts,'/app'):[]),`CMD ["dotnet", "${assembly}.dll"]`,''].join('\n');
    runtimeAssetSource='build';
  } else if(capsule.runtime.runtime==='jvm') {
    const jdk='eclipse-temurin:21-jdk-alpine@sha256:6ea5548706b60ac0a602eaf48af74792cbab012d90e811ca8db6184b16b5c3d6';
    const mavenJar=capsule.start.kind==='jvm-maven-jar'?/^java -jar (target\/[A-Za-z0-9._-]+\.jar)$/.exec(capsule.start.command)?.[1]:null;
    if(mavenJar&&capsule.build.length===1&&capsule.build[0].kind==='jvm-maven-package'&&capsule.build[0].command==='mvn -B -q -DskipTests package') {
      // Denied build egress must also put Maven in offline mode. Cached or
      // vendored dependencies can build; missing artifacts remain a real build refusal.
      const mavenMode=allowNetwork?'':'--offline ';
      dockerfile=['# syntax=docker/dockerfile:1.7','FROM maven:3.9.9-eclipse-temurin-21-alpine AS build','WORKDIR /src','COPY . .',`RUN --mount=type=cache,target=/root/.m2 mvn ${mavenMode}-B -q -DskipTests package && mkdir -p /out && cp ${mavenJar} /out/app.jar`,`FROM ${jdk}`,'WORKDIR /app','COPY --from=build /out/app.jar /app/app.jar','CMD ["java", "-jar", "/app/app.jar"]',''].join('\n');
      runtimeAssetSource='build';
    } else {
      if(capsule.start.kind!=='jvm-plain-main'||capsule.start.command!=='java -cp .worlds-out Main'||capsule.build.length!==1||capsule.build[0].kind!=='jvm-plain-main-build'||capsule.build[0].command!=='javac -d .worlds-out src/main/java/Main.java')throw new AdmissionRefusal('UNSUPPORTED_JVM_DECLARATION','JVM OCI materializer supports only the reviewed dependency-free package-free Main.java convention and a root Maven project that packages one executable jar');
      dockerfile=[`FROM ${jdk}`,'WORKDIR /app','COPY . .','RUN javac -d .worlds-out src/main/java/Main.java','CMD ["java", "-cp", ".worlds-out", "Main"]',''].join('\n');
      runtimeAssetSource='app';
    }
  } else if(rustAdmission) {
    if(moduleBuild)throw new AdmissionRefusal('INVALID_MODULE_WORLD_BUILD','A Rust module world installs its cuts only into the reviewed default Cargo package binary build');
    const s=rustAdmission.selection,output=path.posix.join('/worlds-target',s.profile==='dev'?'debug':s.profile,s.binary),quote=value=>"'"+value.replaceAll("'","'\"'\"'")+"'";
    if(!/^rust@sha256:[a-f0-9]{64}$/.test(rustNativeSelection.compilerImage))throw new AdmissionRefusal('RUST_COMPILER_IDENTITY_REQUIRED','Native Rust compiler registry digest is required');
    dockerfile=[`FROM ${rustNativeSelection.compilerImage} AS build`,'WORKDIR /src',`ENV RUSTUP_TOOLCHAIN=${s.toolchain} CARGO_TARGET_DIR=/worlds-target`,'COPY . .',`# worlds-rust-selection ${s.digest}`,`RUN --mount=type=cache,target=/usr/local/cargo/registry --mount=type=cache,target=/usr/local/cargo/git --mount=type=cache,target=/worlds-target ${s.command.map(quote).join(' ')} && mkdir -p /out && cp ${quote(output)} /out/worlds-app`,'FROM debian:bookworm-slim','WORKDIR /app','COPY --from=build /out/worlds-app /worlds-app','CMD ["/worlds-app"]',''].join('\n');
    runtimeAssetSource='build';
  } else {
    const rustBinary=/^\.\/target\/release\/([A-Za-z0-9_-]+)$/.exec(capsule.start.command);
    if(capsule.start.kind!=='rust-package-binary'||!rustBinary||capsule.build.length!==1||capsule.build[0].command!=='cargo build --locked --release')throw new AdmissionRefusal('UNSUPPORTED_RUST_DECLARATION','Rust OCI materializer supports only a reviewed default Cargo package binary with a locked release build');
    const buildStages=moduleBuild?moduleBuild.buildStages({cuts:moduleTier.cuts,baseImage:'rust:1.88-bookworm',workdir:'/src',entryPath:moduleTier.entryPath}):['FROM rust:1.88-bookworm AS build','WORKDIR /src','COPY . .','RUN cargo build --locked --release'];
    dockerfile=[...buildStages,'FROM debian:bookworm-slim',`COPY --from=build /src/target/release/${rustBinary[1]} /worlds-app`,...(moduleBuild?[moduleBuild.buildLabel(moduleTier.cuts)]:[]),'CMD ["/worlds-app"]',''].join('\n');
    runtimeAssetSource='build';
  }
  // A test/runtime closure may live in an existing build stage rather than
  // the production stage, which often deliberately omits source and dev tools.
  // Select only a literal named stage from the pinned Dockerfile. Appending a
  // final FROM records the selection in the recipe and therefore cache key.
  if(evaluationDemand!==undefined&&(!goCoverage||nativeDockerfile||capsule.runtime.runtime!=='go'))throw new AdmissionRefusal('GO_EVALUATION_DEMAND_UNSUPPORTED','Evaluation demand requires an instrumented source-built Go runtime');
  if(carrierDemand!==undefined&&(!goCoverage||nativeDockerfile||capsule.runtime.runtime!=='go'))throw new AdmissionRefusal('GO_CARRIER_DEMAND_UNSUPPORTED','Carrier demand requires an instrumented source-built Go runtime');
  if(initializationDemand!==undefined&&(!goCoverage||nativeDockerfile||capsule.runtime.runtime!=='go'))throw new AdmissionRefusal('GO_INITIALIZATION_DEMAND_UNSUPPORTED','Initialization demand requires an instrumented source-built Go runtime');
  if(typeof goCoverage!=='boolean'||(goCoverage&&capsule.runtime.runtime!=='go'))throw new AdmissionRefusal('GO_COVERAGE_RUNTIME_UNSUPPORTED','Go coverage requires an admitted source-built Go runtime');
  if(runtimePurpose==='go-native-evaluation'&&(!goCoverage||!evaluationDemand||capsule.runtime.runtime!=='go'||nativeDockerfile||runtimeStage))throw new AdmissionRefusal('INVALID_NATIVE_EVALUATION_PURPOSE','Native evaluation requires a source-derived Go evidence stage');
  if((runtimePurpose==='go-service-evidence'||runtimePurpose==='go-service-evidence-workbench')&&(!goCoverage||capsule.runtime.runtime!=='go'||nativeDockerfile||runtimeStage||moduleTier!==undefined))throw new AdmissionRefusal('INVALID_SERVICE_EVIDENCE_PURPOSE','Service evidence requires a source-derived Go evidence stage');
  if (!['application', 'repository-module', 'go-native-evaluation', 'go-service-evidence', 'go-service-evidence-workbench'].includes(runtimePurpose)) throw new AdmissionRefusal('INVALID_RUNTIME_PURPOSE', 'Unknown runtime materialization purpose');
  let runtimeSelection=runtimePurpose==='go-native-evaluation'?{purpose:runtimePurpose,applicationBuilt:false,applicationExecuted:false,evaluationDemandDigest:evaluationDemand.digest}:runtimePurpose==='go-service-evidence'?{purpose:runtimePurpose,applicationBuilt:false,applicationExecuted:false,demandDigests:goServiceEvidenceDemandDigests}:goEvidenceWorkbench?{purpose:runtimePurpose,applicationBuilt:false,applicationExecuted:false,...goEvidenceWorkbenchShape}:rustAdmission?{purpose:runtimePurpose,rustBuildSelection:rustAdmission.selection,rustNativeSelection,unresolved:rustAdmission.unresolved,causalCompleteness:false}:moduleAdmission?{purpose:'repository-module',sourceDelivery:'ephemeral-git-archive-v1',moduleBuildClosure:moduleAdmission.selection.closure,moduleAdmissionDigest:moduleAdmission.digest,compilerLockEvidence:moduleAdmission.selection.compilerLockEvidence}:pythonRuntimeSelection?{purpose:runtimePurpose,pythonRuntimePolicy:pythonRuntimeSelection}:undefined;
  if(nativeDockerfile?.goProcessControl)runtimeSelection={purpose:runtimePurpose,goProcessControl:nativeDockerfile.goProcessControl};
  if (runtimeStage !== undefined) {
    const stages = [...dockerfile.matchAll(/^FROM\s+\S+(?:\s+AS\s+([A-Za-z0-9_-]+))\s*$/gim)].map(match => match[1]);
    if (!nativeDockerfile || typeof runtimeStage !== 'string' || !stages.includes(runtimeStage)) throw new AdmissionRefusal('INVALID_REPOSITORY_RUNTIME_STAGE', 'Runtime stage must name an existing stage in the pinned repository Dockerfile');
    if (runtimePurpose === 'repository-module') {
      const headers = [...dockerfile.matchAll(/^FROM\s+\S+\s+AS\s+([A-Za-z0-9_-]+)\s*$/gim)];
      const selectedIndex = headers.findIndex(match => match[1] === runtimeStage);
      const start = headers[selectedIndex].index, end = headers[selectedIndex + 1]?.index ?? dockerfile.length;
      const stageSource = dockerfile.slice(start, end);
      const instructions = [...stageSource.matchAll(/^[A-Z]+\s+(?:[^\n]*\\\r?\n)*[^\n]*(?:\n|$)/gm)];
      let installed = false, cutoff;
      for (const instruction of instructions) {
        const logical = instruction[0].replace(/\\\r?\n/g, ' ');
        if (/^RUN\b/.test(logical) && /\b(?:npm|pnpm|yarn)\b.*\b(?:install|ci)\b/.test(logical)) installed = true;
        if (installed && /^RUN\b/.test(logical) && /\brm\b.*(?:^|[\s/])node_modules\b/.test(logical) && /\b(?:npm|pnpm|yarn)\b.*\b(?:deploy|prune)\b/.test(logical)) { cutoff = instruction; break; }
      }
      runtimeSelection = {purpose: runtimePurpose, stage: runtimeStage, checkpoint: cutoff ? {beforeInstructionDigest: digest(cutoff[0]), retainedStageDigest: digest(stageSource.slice(0, cutoff.index))} : null};
      if (cutoff) dockerfile = dockerfile.slice(0, start + cutoff.index) + '\n' + dockerfile.slice(end);
      if (moduleInvocation?.path) {
        const closure=compileRepositoryModuleBuildClosure({repository,revision:capsule.source.commit,entryPath:moduleInvocation.path,boundaryBindings:moduleInvocation.boundaryBindings??[],controlsDigest:moduleInvocation.controlsDigest??null});
        const retained=stageSource.slice(0,cutoff?.index??stageSource.length);
        const builds=[...retained.matchAll(/^[A-Z]+\s+(?:[^\n]*\\\r?\n)*[^\n]*(?:\n|$)/gm)].filter(item=>/^RUN\b/.test(item[0])&&/\bpnpm\s+(?:exec\s+)?turbo\s+run\s+build\b/.test(item[0].replace(/\\\r?\n/g,' ')));
        if(closure.kind==='RepositoryModuleBuildClosure'&&closure.packages.length&&builds.length===1){
          const instruction=builds[0],filters=[...instruction[0].matchAll(/--filter(?:=|\s+)([^\s]+)/g)];
          if(filters.length===1&&filters[0][1]===closure.entryPackage+'...'){
            const replacement=instruction[0].replace(filters[0][0],closure.packages.map(name=>`--filter=${name}...`).join(' '));
            const position=start+instruction.index;
            dockerfile=dockerfile.slice(0,position)+`# worlds-source-invocation-closure ${closure.digest}\n`+replacement+dockerfile.slice(position+instruction[0].length);
            runtimeSelection.moduleBuildClosure={...closure,originalInstructionDigest:digest(instruction[0]),adaptedInstructionDigest:digest(replacement)};
          }else runtimeSelection.moduleBuildClosure={kind:'RepositoryModuleBuildClosureFallback',reason:'Declared build filter does not match source entry package'};
        }else runtimeSelection.moduleBuildClosure=closure.kind==='RepositoryModuleBuildClosure'?{kind:'RepositoryModuleBuildClosureFallback',reason:'No unique supported workspace build instruction'}:closure;
      }
    }
    dockerfile += `\nFROM ${runtimeStage} AS worlds-assurance-runtime\n`;
    nativeDockerfile = { ...nativeDockerfile, rewritten: true };
  }
  // Dependency declarations do not prove network access is needed. Validate
  // and restore an existing immutable artifact before attempting acquisition;
  // a cache miss reaches buildSource with the caller's network policy intact.
  // Every image name in a worker recipe is resolved to the immutable registry
  // digest before cache identity or build. This applies equally to generated
  // language lanes and repository Dockerfiles; a floating worker base would
  // otherwise make the same pinned Git revision execute different bytes.
  if(runtimeAssetPlan){if(!runtimeAssetSource)throw new AdmissionRefusal('RUNTIME_ASSET_PROJECTION_UNSUPPORTED','The selected runtime recipe cannot project committed runtime assets');dockerfile=injectRuntimeAssetProjection(dockerfile,runtimeAssetPlan,runtimeAssetSource);}
  const pinnedRecipe=await pinDockerfileBases(dockerfile,{backend,allowNetwork,refreshBaseImages,signal,storagePolicy,scheduler,schedulerOwner});
  dockerfile=pinnedRecipe.source;
  const aptCompatibility=adaptStaticAptDownloaderSandbox(dockerfile);
  dockerfile=aptCompatibility.source;
  const sourceClosureBase=compileMaterializationSourceClosure({repository,commit:capsule.source.commit,runtime:capsule.runtime.runtime,startCommand:capsule.start.command,buildCommands:capsule.build.map(item=>item.command)});
  const sourceClosure=runtimeAssetPlan?{...sourceClosureBase,runtimeAssets:runtimeAssetPlan}:sourceClosureBase;
  const cacheIdentity=compileMaterializationCacheIdentity({sourceCommit:capsule.source.commit,sourceTree:capsule.source.tree,discoveryDigest:capsule.discoveryDigest,runtime:capsule.runtime.runtime,generatedDockerfile:dockerfile+'\n# worlds-source-policy: exact-git-blobs-v2\n# worlds-source-closure: '+digest(sourceClosure)+'\n'+(buildResources&&materializationCache?'\n# worlds-cache-policy: input-addressed-layers-v2\n':''),targetPlatform,buildNetworkPolicy:'artifact-identity-only',materializerVersion,...(buildResources?{buildkitImage:buildResources.buildkitImage}:{})});
  let cacheRecovery, cacheLease;
  if(materializationCache){
    await materializationCache.recoverPending(cacheIdentity,{validatePublished:reference=>readSourceBuildImageArtifact(reference)});
    const retained=materializationCache.retain(cacheIdentity);
    if(retained.status==='contended')throw new AdmissionRefusal('MATERIALIZATION_CACHE_CONTENDED','An owned worker retains this materialization; retry after its lease settles');
    const cached=retained.entry;
    if(cached){
      const reference=cached.executionCapsule.materializations.find(item=>item?.kind==='oci-archive-v1');
      try { if(!validCacheableSourceReceipt(cached.sourceBuildReceipt,cacheIdentity))throw new Error('Cached source receipt lacks immutable final-recipe provenance'); if(retainLaunchImage)await retainLaunchImage({image:reference.image});await restoreSourceBuildImage({backend,reference,signal,storagePolicy,scheduler,schedulerOwner});if(retainLaunchImage)await retainLaunchImage({image:reference.image}); return {kind:'RepositoryCapsuleMaterialization',version:1,admission,materialization:{kind:'oci-source-build-v1',...(runtimeSelection?{runtimeSelection}:{}),cacheIdentity,cache:{status:'reused',entryDigest:cached.digest},sourceBuildReceipt:cached.sourceBuildReceipt,executionCapsule:cached.executionCapsule}}; }
      catch (error) { if(signal?.aborted||isImageWriteOperationalError(error)||['LAUNCH_IMAGE_LEASE_FAILED','SOURCE_IMAGE_ENGINE_UNAVAILABLE','EACCES','EPERM','EIO','EMFILE','ENFILE'].includes(error?.code))throw error;cacheRecovery=materializationCache.invalidate(cacheIdentity, {reason:'retained-artifact-validation-failed'}); } finally {retained.release();}
    }
    if(runtimeSelection?.moduleBuildClosure?.version===2){
      const migrated=await migrateEquivalentModuleMaterialization({cache:materializationCache,identity:cacheIdentity,dockerfile,verifySourceReceipt:validCacheableSourceReceipt,signal});
      if(migrated){const hold=materializationCache.retain(cacheIdentity);if(hold.status!=='hit')throw new AdmissionRefusal('MATERIALIZATION_CACHE_CONTENDED','Migrated artifact ownership changed; retry');try{const reference=hold.entry.executionCapsule.materializations.find(item=>item.kind==='oci-archive-v1');if(retainLaunchImage)await retainLaunchImage({image:reference.image});await restoreSourceBuildImage({backend,reference,signal,storagePolicy,scheduler,schedulerOwner});if(retainLaunchImage)await retainLaunchImage({image:reference.image});return {kind:'RepositoryCapsuleMaterialization',version:1,admission,materialization:{kind:'oci-source-build-v1',runtimeSelection,cacheIdentity,cache:{status:'reused',entryDigest:migrated.digest,equivalence:migrated.equivalence},sourceBuildReceipt:migrated.sourceBuildReceipt,executionCapsule:hold.entry.executionCapsule}};}finally{hold.release();}}
    }
    let acquisition=materializationCache.acquire(cacheIdentity,{owner:`materializer-${process.pid}`,retainHit:true});
    if(acquisition.status==='hit'){
      const hit=acquisition;
      const cached=hit.entry, reference=cached.executionCapsule.materializations.find(item=>item?.kind==='oci-archive-v1');
      try { if(!validCacheableSourceReceipt(cached.sourceBuildReceipt,cacheIdentity))throw new Error('Cached source receipt lacks immutable final-recipe provenance'); if(retainLaunchImage)await retainLaunchImage({image:reference.image});await restoreSourceBuildImage({backend,reference,signal,storagePolicy,scheduler,schedulerOwner});if(retainLaunchImage)await retainLaunchImage({image:reference.image}); return {kind:'RepositoryCapsuleMaterialization',version:1,admission,materialization:{kind:'oci-source-build-v1',...(runtimeSelection?{runtimeSelection}:{}),cacheIdentity,cache:{status:'reused',entryDigest:cached.digest},sourceBuildReceipt:cached.sourceBuildReceipt,executionCapsule:cached.executionCapsule}}; }
      catch(error) {
        if(signal?.aborted||isImageWriteOperationalError(error)||['LAUNCH_IMAGE_LEASE_FAILED','SOURCE_IMAGE_ENGINE_UNAVAILABLE','EACCES','EPERM','EIO','EMFILE','ENFILE'].includes(error?.code))throw error;
        cacheRecovery=materializationCache.invalidate(cacheIdentity,{reason:'retained-artifact-validation-failed'});
        // A cache entry may appear between the optimistic lookup and acquire.
        // Once it fails immutable artifact validation, acquire a fresh lease
        // before rebuilding; never publish against that retired hit.
        hit.release();
        acquisition=materializationCache.acquire(cacheIdentity,{owner:`materializer-${process.pid}`,retainHit:true});
      } finally {hit.release();}
    }
    if(acquisition.status==='contended')throw new AdmissionRefusal('MATERIALIZATION_CACHE_CONTENDED','An owned worker is already materializing this exact immutable source identity; retry after its terminal receipt');
    if(acquisition.status!=='owner')throw new AdmissionRefusal('MATERIALIZATION_CACHE_ACQUISITION_INVALID','Materialization cache acquisition did not yield an owned rebuild lease');
    cacheLease=acquisition.lease;artifactDirectory=materializationCache.artifactDirectory(cacheIdentity);
    try{registerAssuranceResource(materializationCache.trackRecovery(cacheIdentity,cacheLease,{receiptFile:buildReceiptFile??null,admittedCapsule:capsule}));}catch(error){materializationCache.release(cacheLease,{cleanup:false});cacheLease=undefined;throw error;}
  }
  let retainedPublication;
  const publishRetained=receipt=>{
    if(!materializationCache)return;
    if(!validCacheableSourceReceipt(receipt,cacheIdentity))throw new AdmissionRefusal('MATERIALIZATION_RECEIPT_INVALID','Retained build lacks immutable source provenance');
    const worker=receipt.executionCapsule;
    if(!Array.isArray(worker?.materializations)||!Array.isArray(worker?.outputs)||typeof worker?.sourceReceiptDigest!=='string')throw new AdmissionRefusal('MATERIALIZATION_RECEIPT_INVALID','Retained build lacks execution provenance');
    const {digest:ignored,...body}=capsule;
    const fields={...body,sourceReceiptDigest:worker.sourceReceiptDigest,outputs:worker.outputs,materializations:worker.materializations,...(runtimeAssetPlan?{sourceClosure}:{})};
    retainedPublication=materializationCache.publish({identity:cacheIdentity,sourceBuildReceipt:receipt,executionCapsule:{...fields,digest:digest(fields)},lease:cacheLease,retainLease:true});
  };
  try {
  const sourcePaths=sourceClosureBase.mode==='complete-tree'?undefined:[...new Set([...sourceClosureBase.paths,...(runtimeAssetPlan?.assets.map(asset=>asset.path)??[])])].sort();
  const receipt=await buildSource({context:repository,revision:capsule.source.commit,...(nativeDockerfile&&!nativeDockerfile.rewritten&&!pinnedRecipe.rewritten&&!aptCompatibility.adaptation?{dockerfile:nativeDockerfile.path}:{generatedDockerfile:dockerfile}),...(nativeDockerfile?{contextPath:nativeDockerfile.contextPath}:{}),...(nativeDockerfile&&Object.keys(nativeDockerfile.namedContexts).length?{repositoryNamedContexts:Object.keys(nativeDockerfile.namedContexts).sort()}:{}),...(aptCompatibility.adaptation?{compatibilityAdaptation:aptCompatibility.adaptation}:{}),...(runtimeSelection?.moduleBuildClosure?{moduleBuildClosure:runtimeSelection.moduleBuildClosure}:{}),patches,...(sourcePaths?{sourcePaths}:{}),stagingMaxBytes:DEFAULT_SOURCE_STAGING_MAX_BYTES,sourceArchiveMaxBytes:DEFAULT_SOURCE_ARCHIVE_MAX_BYTES,...(sourceImageArtifactMaxBytes===undefined?{}:{sourceImageArtifactMaxBytes}),...(buildResources?{resources:buildResources}:{})},{backend,allowNetwork,artifactDirectory,stagingDirectory,storagePolicy,signal,retainLaunchImage,imageLeaseCacheDirectory,...(materializationCache?{onRetainedSourceReceipt:publishRetained,onArtifactDirectoryCreated:allocation=>materializationCache.recordArtifact(cacheLease,allocation)}:{}),...(buildResources&&materializationCache?{buildCacheDirectory:path.join(materializationCache.directory,'build-workers',dependencyWorkerCacheKey(repository,capsule.runtime.id))}:{}),...(buildReceiptFile?{receiptFile:buildReceiptFile}:{}),...(scheduler?{scheduler}:{}),...(schedulerOwner?{schedulerOwner}:{})});
  // Preserve the reviewed execution meaning while adding a worker-owned
  // materialization. The archive capsule alone is provenance for an OCI image;
  // it must not discard the admitted start/runtime/state declaration needed by
  // another compute backend such as VZ.
  const sourceExecutionCapsule=receipt.executionCapsule;
  const materializations=sourceExecutionCapsule?.materializations;
  if(!Array.isArray(materializations)||!Array.isArray(sourceExecutionCapsule?.outputs)||typeof sourceExecutionCapsule?.sourceReceiptDigest!=='string')throw new AdmissionRefusal('MATERIALIZATION_RECEIPT_INVALID','Worker source build did not retain a complete owned execution materialization');
  const {digest:ignored,...admittedBody}=capsule;
  // A usable world capsule needs both proofs: the admitted repository
  // semantics (runtime/start/boundaries) and the worker's exact OCI output
  // identity.  Dropping outputs here made a successful materialization
  // impossible to compose into a world because WorkloadPack rightly rejected
  // an image with no retained output provenance.
  const executionCapsuleFields={...admittedBody,sourceReceiptDigest:sourceExecutionCapsule.sourceReceiptDigest,outputs:sourceExecutionCapsule.outputs,materializations,...(runtimeAssetPlan?{sourceClosure}:{})};
  const executionCapsule={...executionCapsuleFields,digest:digest(executionCapsuleFields)};
  let cache;
  if(materializationCache){
    const published=retainedPublication??materializationCache.publish({identity:cacheIdentity,sourceBuildReceipt:receipt,executionCapsule,lease:cacheLease});
    if(retainedPublication)materializationCache.release(cacheLease);
    // publish consumed the exact lease. A later exception must not attempt a
    // second release and accidentally erase a newly rebuilt artifact.
    cacheLease=undefined;
    cache={status:cacheRecovery?.invalidated?'healed-rebuilt':'created',entryDigest:published.digest,...(cacheRecovery?.invalidated?{quarantine:cacheRecovery.quarantine}:{})};
  }
  return {kind:'RepositoryCapsuleMaterialization',version:1,admission,materialization:{kind:'oci-source-build-v1',...(runtimeSelection?{runtimeSelection}:{}),cacheIdentity,...(cache?{cache}:{}),sourceBuildReceipt:receipt,executionCapsule,sourceClosure}};
  } catch(error) {
    if(cacheLease)materializationCache.release(cacheLease,{cleanup:!retainedPublication});
    // A repository with an invalid lockfile or a failing committed Dockerfile
    // is not an engine dead-end. Preserve the pinned source coordinate and a
    // stable failure identity, but do not leak command output (which can hold
    // registry URLs or incidental source data) into portable control records.
    if (error instanceof AdmissionRefusal || isImageWriteOperationalError(error) || ['SOURCE_IMAGE_ENGINE_UNAVAILABLE','BUILD_STORAGE_PRESSURE','STORAGE_CLEANUP_UNCONFIRMED','BUILD_MEMORY_PRESSURE','BUILD_CPU_CAPACITY_EXCEEDED','BUILD_PHYSICAL_CAPACITY_UNAVAILABLE'].includes(error?.code)) throw error;
    const message=error instanceof Error ? error.message : String(error), classification=classifySourceBuildFailure(error);
    const refusal=new AdmissionRefusal('SOURCE_MATERIALIZATION_FAILED','The pinned repository could not be materialized by its committed build contract.',{
      source:capsule.source,
      runtimeId:capsule.runtime.id,
      stage:'worker-owned-immutable-source-build',
      failureDigest:digest({kind:'WorldsSourceMaterializationFailure',version:1,source:capsule.source,runtimeId:capsule.runtime.id,message,...(error?.failureParts?{failureParts:error.failureParts}:{})}),
      classification,
      nextAction:classification.nextAction,
    });
    // The portable refusal intentionally carries only a stable digest. Keep
    // a bounded, non-enumerable worker handoff so the recovery controller can
    // distinguish an invalid lock, missing toolchain, or failing source build
    // and choose its next owned action without exposing build output to queues
    // or persisted repository records.
    Object.defineProperty(refusal,'privateDiagnostic',{value:Object.freeze({message:message.slice(0,8192),code:typeof error?.code==='string'?error.code:undefined,...(error?.failureParts?{failureParts:error.failureParts}:{}),...(error?.failureReasons?{failureReasons:error.failureReasons}:{}),...(error?.cause?{cause:{message:String(error.cause.message??error.cause).slice(0,4096),code:typeof error.cause.code==='string'?error.cause.code.slice(0,128):null}}:{})}),enumerable:false,writable:false,configurable:false});
    throw refusal;
  }
}

/**
 * The PHP image recipe. A locked Composer project installs exactly its
 * composer.lock in a pinned Composer stage (the only step that may reach the
 * network), with no Composer scripts; the runtime image takes the vendor tree
 * and checks that its own PHP satisfies the packages' platform requirements.
 */
export function phpCapsuleRecipe(capsule) {
  const install = 'composer install --no-dev --no-interaction --no-progress --no-scripts --prefer-dist';
  const composer = capsule.build.filter(item => item.kind === 'php-composer-install-locked');
  if (composer.length > 1 || composer.some(item => item.command !== install)) throw new AdmissionRefusal('UNSUPPORTED_PHP_DECLARATION', 'A PHP build installs one locked Composer project with its reviewed install command');
  const others = capsule.build.filter(item => item.kind !== 'php-composer-install-locked');
  const start = `CMD ["/bin/sh", "-lc", ${JSON.stringify(capsule.start.command)}]`;
  if (!composer.length) return [`FROM ${PHP_RUNTIME_IMAGE}`, 'WORKDIR /app', 'COPY . .', ...others.map(item => `RUN ${item.command}`), start, ''].join('\n');
  return [`FROM ${PHP_COMPOSER_IMAGE} AS composer`, 'WORKDIR /app', 'COPY composer.json composer.lock ./', `RUN ${install} --no-autoloader --ignore-platform-reqs`, 'COPY . .', 'RUN composer dump-autoload --no-dev --no-scripts',
    `FROM ${PHP_RUNTIME_IMAGE}`, 'WORKDIR /app', 'COPY . .', 'COPY --from=composer /app/vendor ./vendor', 'COPY --from=composer /usr/bin/composer /usr/local/bin/composer', 'RUN composer check-platform-reqs --no-dev && rm /usr/local/bin/composer',
    ...others.map(item => `RUN ${item.command}`), start, ''].join('\n');
}
