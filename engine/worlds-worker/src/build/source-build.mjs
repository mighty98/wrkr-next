import {hostTar,privateMode,syncDirectoryAsync} from '@thewrkr/worlds-core/core/host-platform';
import {prepareGeneratedBuildContext,verifyGeneratedBuildContext,GENERATED_CONTEXT_NAME} from '@thewrkr/worlds-worker/build/generated-build-context';
import {MAX_GENERATED_RECIPE_BYTES} from '@thewrkr/worlds-store/core/source-build-limits';
export {MAX_GENERATED_RECIPE_BYTES} from '@thewrkr/worlds-store/core/source-build-limits';
import {createSourceImageCustody,recoverSourceImageCustody} from '@thewrkr/worlds-worker/assurance/assurance-image-lease';
import {consumeRuntimeToolArtifact} from '@thewrkr/worlds-worker/build/runtime-tool-artifact';
import {runOwnedImageWrite,isMissingDockerImageError} from '@thewrkr/worlds-worker/container/image-write-operation';
import {registerAssuranceResource} from '@thewrkr/worlds-worker/assurance/assurance-request-scope';
import {removeOwnedDirectory} from '@thewrkr/worlds-worker/container/owned-directory-cleanup';
import {lstatIdentityAsync} from '@thewrkr/worlds-store/core/file-identity';
import {createAssuranceSourceLease} from '@thewrkr/worlds-worker/assurance/assurance-source-lease';
import {refreshSourceTransferMetadata} from '@thewrkr/worlds-worker/build/source-transfer-metadata';
import {isolatePnpmMetadataCache} from '@thewrkr/worlds-worker/node/pnpm-metadata-cache';
import fs from "node:fs/promises";
import {constants as fsConstants} from "node:fs";
import path from "node:path";
import os from "node:os";
import {randomUUID,createHash} from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {BuildStagingBudget,DEFAULT_BUILD_STAGING_MAX_BYTES,BUILD_STAGING_CONTROL_BYTES} from "@thewrkr/worlds-store/build/build-staging";
import {archivePinnedSource,DEFAULT_SOURCE_ARCHIVE_MAX_BYTES} from "@thewrkr/worlds-worker/build/source-archive";
import { digest, atomicWrite } from "@thewrkr/worlds-store/core/persistence";
const exec = promisify(execFile);
import { materializeBuildArtifact } from "@thewrkr/worlds-worker/build/build-artifacts";
import { compileBuildResources, runResourceBoundBuild } from "@thewrkr/worlds-worker/build/build-resources";
import {DEFAULT_SOURCE_IMAGE_ARTIFACT_MAX_BYTES,MAX_SOURCE_IMAGE_ARTIFACT_MAX_BYTES,retainSourceBuildImage,sanitizeRetainedSourceImage,auditSourceBuildImageArchive} from '@thewrkr/worlds-worker/build/source-build-artifact';
// Owned recipes include compiler instrumentation and bounded acquisition inputs.
// Count these bytes against staging and physical storage, not control headroom.
export async function publishGeneratedRecipe({file,recipe,staging,physicalFence}={}) {
  if(typeof file!=='string'||!path.isAbsolute(file)||typeof recipe!=='string'||!recipe||Buffer.byteLength(recipe)>MAX_GENERATED_RECIPE_BYTES||!staging?.containsFile(file))throw new Error('Invalid generated Dockerfile');
  if(physicalFence!==undefined&&typeof physicalFence.withAdmissionAsync!=='function')throw new Error('Generated recipe physical fence must support async admission');
  const bytes=Buffer.byteLength(recipe);
  await staging.admit(bytes);
  const publish=()=>fs.writeFile(file,recipe,{encoding:'utf8',mode:0o600,flag:'wx'});
  if(physicalFence)return (await physicalFence.withAdmissionAsync({writer:'generated-build-recipe',maximumWriteBytes:bytes},publish)).result;
  return publish();
}
/** BuildKit keys ordinary layers by their actual recipe and consumed inputs.
 * Secret/SSH contents are deliberately absent from those keys, so only their
 * consuming stage (and its dependent stages) must refresh on every build. */
export function inputAddressedBuildCachePolicy(recipe,{secretIds=[]}={}) {
  const argument='_WORLDS_BUILD_NONCE';
  if(recipe.includes(argument))throw new Error('Repository recipe conflicts with reserved the wrkr freshness argument');
  const starts=[...recipe.matchAll(/^FROM[ \t]+(?:[^\r\n]*\\\r?\n)*[^\r\n]*(?:\r?\n|$)/gim)];
  if(!starts.length)throw new Error('Retained build cache requires explicit Dockerfile stages');
  const refreshedStages=[],insertions=[];
  const conservative=()=>({version:'input-addressed-layers-v2',semantics:'conservative-fresh-unsupported-secret-syntax',stages:starts.length,refreshedStages:[],disableLayerCache:true,originalRecipeDigest:digest(recipe),recipe});
  if(/<<-?\s*['\"]?[A-Za-z_]/.test(recipe)&&(secretIds.length||/type\s*=\s*(?:secret|ssh)\b/.test(recipe)))return conservative();
  for(let i=0;i<starts.length;i++){
    const offset=starts[i].index,stage=recipe.slice(offset,starts[i+1]?.index??recipe.length);
    for(const instruction of stage.matchAll(/^[ \t]*RUN[ \t]+(?:[^\r\n]*\\\r?\n)*[^\r\n]*(?:\r?\n|$)/gim)){
      if(!/--mount\s*=\s*[^\r\n]*\btype\s*=\s*(?:secret|ssh)\b/i.test(instruction[0].replace(/\\\r?\n/g,' ')))continue;
      refreshedStages.push(i);insertions.push(offset+instruction.index);break;
    }
  }
  if(secretIds.length&&!insertions.length)return conservative();
  let effective=recipe;
  for(const offset of [...insertions].sort((a,b)=>b-a))effective=effective.slice(0,offset)+`ARG ${argument}\n`+effective.slice(offset);
  return {version:'input-addressed-layers-v2',semantics:'buildkit-input-addressed-reuse-with-secret-instruction-freshness',stages:starts.length,refreshedStages,originalRecipeDigest:digest(recipe),recipe:effective,...(insertions.length?{argument,nonce:randomUUID()}: {})};
}
/**
 * Describe, conservatively, whether an adjacent source revision can expect a
 * BuildKit layer hit. This is an observation of the customer's declared build
 * graph, never a recipe rewrite: a wrong cache hit is worse than a rebuild.
 *
 * `COPY . .` before a prune/install/build command makes the whole source tree
 * an input to that command. The result still benefits from BuildKit's normal
 * input-addressed cache, but a changed source digest is expected to invalidate
 * that branch. Recipes we cannot parse remain explicitly unproven.
 */
export function deltaBuildCacheEligibility(recipe) {
  if(typeof recipe!=="string"||!recipe.trim())throw new Error('Build cache eligibility requires a Dockerfile recipe');
  const instructions=[];let stage=-1;
  for(const match of recipe.matchAll(/^[ \t]*(FROM|COPY|ADD|RUN)\b([^\n]*(?:\\\r?\n[^\n]*)*)/gim)){
    const op=match[1].toUpperCase(), body=match[2].replace(/\\\r?\n/g,' ').trim();
    if(op==='FROM')stage++;
    instructions.push({op,body,offset:match.index,stage});
  }
  const stages=instructions.filter(({op})=>op==='FROM').length;
  if(!stages)return {kind:'DeltaBuildCacheEligibility',version:1,decision:'unproven',reason:'no-parseable-build-stages',recipeDigest:digest(recipe)};
  let sourceBeforeDerivedWork=false,sourceCopyOffset=null,sourceStage=null;
  for(const instruction of instructions){
    if((instruction.op==='COPY'||instruction.op==='ADD')&&!/(?:^|\s)--from(?:=|\s)/i.test(instruction.body)&&/(^|\s)\.(?:\s|$)/.test(instruction.body)&&/\s\.\/?$/.test(instruction.body)){
      sourceBeforeDerivedWork=true;sourceCopyOffset=instruction.offset;sourceStage=instruction.stage;continue;
    }
    if(sourceBeforeDerivedWork&&instruction.stage===sourceStage&&instruction.op==='RUN'&&/\b(?:prune|install|fetch|compile|build)\b/i.test(instruction.body)){
      return {kind:'DeltaBuildCacheEligibility',version:1,decision:'rebuild-expected-on-source-change',reason:'repository-wide-source-input-precedes-derived-work',recipeDigest:digest(recipe),stages,sourceCopyOffset,derivedWorkOffset:instruction.offset};
    }
  }
  return {kind:'DeltaBuildCacheEligibility',version:1,decision:'unproven',reason:'requires-buildkit-consumed-input-comparison',recipeDigest:digest(recipe),stages};
}
/** Pinned Git source is archived before build. Product commands run only in OCI build steps. */
export async function allocateBuildStage({stagingDirectory,physicalFence}={}) {
  if (physicalFence !== undefined && typeof physicalFence.withAdmissionAsync !== 'function') throw new Error('Source build physical fence must support async admission');
  if (stagingDirectory === undefined) {
    if (physicalFence) throw new Error('Physical source build requires explicit owned staging directory');
    const stage = await fs.mkdtemp(path.join(os.tmpdir(), "worlds-build-"));
    const metadata = await lstatIdentityAsync(stage);
    try { registerAssuranceResource({kind:"temporary-directory",path:stage,device:metadata.device,inode:metadata.inode}); }
    catch (error) {
      try { removeOwnedDirectory(stage,metadata); }
      catch (cleanup) { throw Object.assign(new AggregateError([error,cleanup],'Build stage registration failed and cleanup remains unverified'),{code:'CLEANUP_UNCONFIRMED'}); }
      throw error;
    }
    return stage;
  }
  if (typeof stagingDirectory !== "string" || !path.isAbsolute(stagingDirectory)) throw new Error("Explicit absolute staging directory required");
  const stage=path.resolve(stagingDirectory),create=()=>fs.mkdir(stage,{mode:0o700});
  if (physicalFence) await physicalFence.withAdmissionAsync({writer:'source-build-stage',maximumWriteBytes:BUILD_STAGING_CONTROL_BYTES},create);
  else await create();
  return stage;
}
export async function allocateSourceContext({contextDirectory,physicalFence}={}) {
  if (typeof contextDirectory !== 'string' || !path.isAbsolute(contextDirectory)) throw new Error('Explicit absolute source context directory required');
  if (physicalFence !== undefined && typeof physicalFence.withAdmissionAsync !== 'function') throw new Error('Source context physical fence must support async admission');
  const context=path.resolve(contextDirectory),create=()=>fs.mkdir(context,{mode:0o700});
  if (physicalFence) await physicalFence.withAdmissionAsync({writer:'source-context-directory',maximumWriteBytes:BUILD_STAGING_CONTROL_BYTES},create);
  else await create();
  return context;
}
export async function extractSourceArchive({archive,destination,maxBytes,run,physicalFence,removeOwnedDestinationOnFailure=false}={}) {
  if(typeof archive!=="string"||!path.isAbsolute(archive)||typeof destination!=="string"||!path.isAbsolute(destination)||!Number.isSafeInteger(maxBytes)||maxBytes<1||typeof run!=="function"||typeof removeOwnedDestinationOnFailure!=="boolean")throw new Error('Invalid source extraction bounds');
  if(physicalFence!==undefined&&typeof physicalFence.withAdmissionAsync!=="function")throw new Error('Source extraction physical fence must support async admission');
  const extract=async()=>{try{return await run(hostTar(),["-xf",archive,"-C",destination]);}catch(error){if(removeOwnedDestinationOnFailure){try{await fs.rm(destination,{recursive:true,force:true});}catch(cleanup){error.cleanupError=cleanup.message;}}throw error;}};
  if(physicalFence)return (await physicalFence.withAdmissionAsync({writer:'source-extraction',maximumWriteBytes:maxBytes},extract)).result;
  return extract();
}
export async function publishSourcePatch({file,replacement,physicalFence}={}) {
  if(typeof file!=="string"||!path.isAbsolute(file)||typeof replacement!=="string")throw new Error('Invalid source patch publication');
  if(physicalFence!==undefined&&typeof physicalFence.withAdmissionAsync!=="function")throw new Error('Source patch physical fence must support async admission');
  const existing=await fs.lstat(file);if(!existing.isFile()||existing.isSymbolicLink())throw new Error('Source patch target must be regular');
  const publish=async()=>{const temporary=file+'.'+randomUUID()+'.patch';let handle;try{handle=await fs.open(temporary,'wx',existing.mode&0o777);await handle.writeFile(replacement);await handle.sync();await handle.close();handle=undefined;await fs.rename(temporary,file);await syncDirectoryAsync(path.dirname(file));}catch(error){try{await handle?.close();}catch{}try{await fs.unlink(temporary);}catch(cleanup){if(cleanup.code!=="ENOENT")error.cleanupError=cleanup.message;}throw error;}};
  const maximumWriteBytes=Buffer.byteLength(replacement)+(existing.size??0);
  if(physicalFence)return (await physicalFence.withAdmissionAsync({writer:'source-patch',maximumWriteBytes},publish)).result;
  return publish();
}
export async function validatePinnedSourceTree({source,revision,run}={}) {
  if(!path.isAbsolute(source??"")||!/^([a-f0-9]{40}|[a-f0-9]{64})$/.test(revision??"")||typeof run!=="function")throw new Error("Invalid pinned source validation identity");
  const tree = (
    await run("git", ["-C", source, "ls-tree", "-rz", revision], {
      maxBuffer: 32 * 1024 * 1024,
    })
  ).stdout;
  const symlinks = new Map();
  for (const entry of tree.split("\0").filter(Boolean)) {
    const separator=entry.indexOf("\t"),header=entry.slice(0,separator),name=entry.slice(separator+1);
    if(separator<0||!name||path.posix.isAbsolute(name)||name.split("/").some(part=>!part||[".","..",".git"].includes(part)))throw new Error("Invalid pinned source path");
    const [mode, , oid] = header.split(" ");
    if (mode === "160000")
      throw new Error(
        "Source contract must vendor pinned submodules explicitly",
      );
    if (mode === "120000") {
      const target = (
        await run("git", ["-C", source, "cat-file", "blob", oid])
      ).stdout;
      if (
        !target ||
        target.length > 4096 ||
        target.includes("\0") ||
        path.posix.isAbsolute(target)
      )
        throw new Error("Source symlink must remain inside pinned source");
      symlinks.set(name, target);
    }
  }
  for (const name of symlinks.keys()) {
    const queue = name.split("/"),
      stack = [];
    let expansions = 0;
    while (queue.length) {
      const part = queue.shift();
      if (!part || part === ".") continue;
      if (part === "..") {
        if (!stack.length) throw new Error("Escaping source symlink");
        stack.pop();
        continue;
      }
      stack.push(part);
      const ref = stack.join("/");
      if (symlinks.has(ref)) {
        if (++expansions > 100) throw new Error("Cyclic source symlink");
        stack.pop();
        queue.unshift(...symlinks.get(ref).split("/"));
      }
    }
  }

}

/** BuildKit secrets are supplied only by a worker-owned plaintext handle
 * materialized from SecretStore. They never enter source archives, Dockerfile
 * arguments, labels, receipts, or build output redaction state. */
async function inspectDockerfileBases(file,{allowLocalImageIds=false,localAliases=new Set()}={}) {
  const source=await fs.readFile(file,'utf8');
  const lines=source.replace(/\\\r?\n/g,' ').split(/\r?\n/);
  const stages=new Set(lines.map(line=>/^\s*FROM\s+(?:--platform=[^\s]+\s+)?[^\s]+\s+AS\s+([A-Za-z0-9_-]+)\s*$/i.exec(line)?.[1]?.toLowerCase()).filter(Boolean));
  const references=[];
  for (const line of lines) {
    const match=/^\s*FROM\s+(?:--platform=[^\s]+\s+)?([^\s]+)/i.exec(line);
    if (match) { if (!stages.has(match[1].toLowerCase())&&!localAliases.has(match[1])) references.push(match[1]); continue; }
    // COPY/ADD can import a second registry image without appearing in a FROM
    // instruction. It is executable build input and therefore must be pinned
    // and retained in the same receipt as ordinary base images.
    const copy=/^\s*(?:COPY|ADD)\s+(?:--[^\s]+\s+)*--from=([^\s]+)/i.exec(line)?.[1];
    if (copy && !stages.has(copy.toLowerCase()) && !/^\d+$/.test(copy) && /[\/:@]/.test(copy)) references.push(copy);
  }
  if (!references.length&&!localAliases.size) throw new Error('Dockerfile has no concrete base image');
  const unique=[...new Set(references)].sort();
  return { references:unique, pinned:unique.every(reference => reference==='scratch'||/@sha256:[a-f0-9]{64}$/i.test(reference)||(allowLocalImageIds&&/^sha256:[a-f0-9]{64}$/i.test(reference))) };
}

function verifySnapshotContext(name,receipt) {
  const {digest:receiptDigest,...body}=receipt??{};
  if(!/^[a-z][a-z0-9_-]{0,63}$/.test(name)||!receipt||receipt.kind!=='WorldsDockerfileCompoundSetupSnapshotReceipt'||receipt.status!=='snapshotted'||!/^sha256:[a-f0-9]{64}$/.test(receiptDigest??'')||digest(body)!==receiptDigest||!/^sha256:[a-f0-9]{64}$/.test(receipt.snapshot?.image??'')||!/^worlds-run-setup:[a-f0-9]{40}$/.test(receipt.snapshot?.tag??'')) throw new Error('Immutable image context needs an exact compound snapshot receipt');
  return {image:receipt.snapshot.image,tag:receipt.snapshot.tag,receiptDigest};
}
const sha256=value=>`sha256:${createHash('sha256').update(value).digest('hex')}`;
async function materializeSnapshotOciLayout({backend,context,directory}) {
  const archive=path.join(directory,'snapshot.docker.tar'), extracted=path.join(directory,'docker-archive'), layout=path.join(directory,'oci-layout');
  await fs.mkdir(extracted,{recursive:true,mode:0o700}); await fs.mkdir(path.join(layout,'blobs','sha256'),{recursive:true,mode:0o700});
  if(await backend.resolve(context.tag)!==context.image)throw new Error('Immutable image context snapshot tag changed before OCI layout export');
  await backend.run(['image','save','--output',archive,context.image],{timeout:180000,discardOutput:true});
  await exec(hostTar(),['-xf',archive,'-C',extracted]);
  const manifest=JSON.parse(await fs.readFile(path.join(extracted,'manifest.json'),'utf8'));
  if(!Array.isArray(manifest)||manifest.length!==1||typeof manifest[0]?.Config!=='string'||!Array.isArray(manifest[0]?.Layers))throw new Error('Snapshot Docker archive manifest is invalid');
  const copyBlob=async relative=>{const bytes=await fs.readFile(path.join(extracted,relative));const digest=sha256(bytes),target=path.join(layout,'blobs','sha256',digest.slice(7));await fs.writeFile(target,bytes,{mode:0o600,flag:'wx'});return {digest,size:bytes.length};};
  const config=await copyBlob(manifest[0].Config),layers=[];for(const layer of manifest[0].Layers)layers.push(await copyBlob(layer));
  // `docker image save` emits compressed rootfs layers. Declaring them as raw
  // tar makes an isolated BuildKit fail only when a later COPY mounts the base.
  const imageManifest={schemaVersion:2,mediaType:'application/vnd.oci.image.manifest.v1+json',config:{mediaType:'application/vnd.oci.image.config.v1+json',...config},layers:layers.map(layer=>({mediaType:'application/vnd.oci.image.layer.v1.tar+gzip',...layer}))};
  const encoded=Buffer.from(JSON.stringify(imageManifest)),manifestDigest=sha256(encoded);await fs.writeFile(path.join(layout,'blobs','sha256',manifestDigest.slice(7)),encoded,{mode:0o600,flag:'wx'});
  const index={schemaVersion:2,manifests:[{mediaType:'application/vnd.oci.image.manifest.v1+json',digest:manifestDigest,size:encoded.length,annotations:{'org.opencontainers.image.ref.name':context.name}}]};
  await fs.writeFile(path.join(layout,'index.json'),JSON.stringify(index),{mode:0o600,flag:'wx'});await fs.writeFile(path.join(layout,'oci-layout'),JSON.stringify({imageLayoutVersion:'1.0.0'}),{mode:0o600,flag:'wx'});
  const proof={image:context.image,receiptDigest:context.receiptDigest,manifestDigest,configDigest:config.digest,layerDigests:layers.map(layer=>layer.digest),layoutDigest:digest({image:context.image,receiptDigest:context.receiptDigest,manifestDigest,configDigest:config.digest,layerDigests:layers.map(layer=>layer.digest)})};
  if(await backend.resolve(context.tag)!==context.image)throw new Error('Immutable image context snapshot tag changed during OCI layout export');
  return {...context,layout,proof};
}

async function validateBuildSecrets(bindings) {
  if (!bindings || typeof bindings !== 'object' || Array.isArray(bindings)) throw new Error('Build secrets must map BuildKit ids to owned secret files');
  const args = [];
  for (const [id, file] of Object.entries(bindings).sort(([left],[right]) => left.localeCompare(right))) {
    if (!/^[A-Za-z][A-Za-z0-9_.-]{0,127}$/.test(id) || typeof file !== 'string' || !path.isAbsolute(file)) throw new Error('Invalid BuildKit secret binding');
    const info = await fs.lstat(file);
    if (!info.isFile() || info.isSymbolicLink() || !privateMode(info) || info.size < 1 || info.size > 1048576) throw new Error('BuildKit secret file must be a private regular file between 1 byte and 1 MiB');
    args.push('--secret', `id=${id},src=${file}`);
  }
  return args;
}
/**
 * A caller may intentionally provide a pruned source tree (for example a
 * monorepo package closure).  Dockerfiles can still name a small number of
 * repository files outside that closure.  Add those literal inputs before
 * archiving so BuildKit never discovers them only after a costly build has
 * begun.  Dynamic COPY expressions deliberately retain the supplied closure:
 * the caller's closure compiler is the authority for `COPY . .`.
 */
async function closeDockerfileLiteralInputs({ source, revision, dockerfile, sourcePaths, run }) {
  if (!sourcePaths || !dockerfile) return sourcePaths;
  let dockerfileText;
  try { dockerfileText = (await run('git', ['-C', source, 'show', `${revision}:${dockerfile}`])).stdout; }
  catch { return sourcePaths; } // Generated or untracked packaging Dockerfiles are already in the worker contract.
  const requested = new Set(sourcePaths);
  const logicalLines = dockerfileText.replace(/\\\r?\n/g, ' ').split(/\r?\n/);
  const literalInputs = new Set([dockerfile]);
  for (const rawLine of logicalLines) {
    const match = /^\s*COPY\s+(.+)$/i.exec(rawLine);
    if (!match) continue;
    let body = match[1].replace(/\s+#.*$/, '').trim();
    if (!body) continue;
    if (body.startsWith('[')) {
      try {
        const fields = JSON.parse(body);
        if (!Array.isArray(fields) || fields.length < 2 || fields.some(value => typeof value !== 'string')) throw new Error('invalid JSON COPY');
        for (const entry of fields.slice(0, -1)) literalInputs.add(entry);
        continue;
      } catch { throw new Error(`Dockerfile COPY JSON form is not statically readable: ${dockerfile}`); }
    }
    const fields = body.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? [];
    const operands = fields.filter(field => !field.startsWith('--'));
    if (operands.length < 2) throw new Error(`Dockerfile COPY operands are not statically readable: ${dockerfile}`);
    for (const entry of operands.slice(0, -1)) literalInputs.add(entry.replace(/^(?:"|')|(?:"|')$/g, ''));
  }
  const tree = (await run('git', ['-C', source, 'ls-tree', '-r', '--name-only', revision], { maxBuffer: 32 * 1024 * 1024 })).stdout.split(/\r?\n/).filter(Boolean);
  for (const entry of literalInputs) {
    if (entry === '.' || entry === './') continue;
    const normalized = entry.replace(/^\.\//, '').replace(/\/$/, '');
    if (!normalized || normalized.includes('$') || normalized.includes('*') || normalized.includes('?') || normalized.includes('[') || path.posix.isAbsolute(normalized) || normalized.split('/').includes('..')) continue;
    const matches = tree.filter(file => file === normalized || file.startsWith(`${normalized}/`));
    if (!matches.length) throw new Error(`Dockerfile COPY source is absent from pinned revision: ${normalized}`);
    for (const file of matches) requested.add(file);
  }
  return [...requested].sort();
}
export async function buildSource(
  contract,
  { backend, allowNetwork = false, receiptFile, scheduler, schedulerOwner, storagePolicy, stagingDirectory, signal, writeSourceReceipt=atomicWrite, writeLeaseReceipt=atomicWrite, physicalFence, artifactDirectory, buildSecrets = {}, buildCacheDirectory, retainLaunchImage, onRetainedSourceReceipt, onArtifactDirectoryCreated, imageLeaseCacheDirectory } = {},
) {
  signal?.throwIfAborted();
  if(storagePolicy&&!contract?.resources)throw new Error('Storage admission requires a resource-bound source build');
  const stagingMaxBytes=contract?.stagingMaxBytes??DEFAULT_BUILD_STAGING_MAX_BYTES;
  if(!Number.isSafeInteger(stagingMaxBytes)||stagingMaxBytes<=BUILD_STAGING_CONTROL_BYTES)throw new Error("Invalid build staging byte ceiling");
  const sourceArchiveMaxBytes=contract?.sourceArchiveMaxBytes??DEFAULT_SOURCE_ARCHIVE_MAX_BYTES;
  const sourcePaths=contract?.sourcePaths;
  if(!Number.isSafeInteger(sourceArchiveMaxBytes)||sourceArchiveMaxBytes<1)throw new Error("Invalid source archive byte ceiling");
  const sourceImageArtifactMaxBytes=contract?.sourceImageArtifactMaxBytes??DEFAULT_SOURCE_IMAGE_ARTIFACT_MAX_BYTES;
  if(!Number.isSafeInteger(sourceImageArtifactMaxBytes)||sourceImageArtifactMaxBytes<1||sourceImageArtifactMaxBytes>MAX_SOURCE_IMAGE_ARTIFACT_MAX_BYTES)throw new Error("Invalid source image artifact byte ceiling");
  const runSourceCommand=(command,args,options={})=>exec(command,args,{...options,signal});
  if (
    !contract ||
    typeof contract.context !== "string" ||
    !/^([a-f0-9]{40}|[a-f0-9]{64})$/.test(contract.revision ?? "")
  )
    throw new Error(
      "Source build needs local Git context and full pinned revision",
    );
  const generatedDockerfile = contract.generatedDockerfile;
  if (generatedDockerfile !== undefined && (typeof generatedDockerfile !== 'string' || !generatedDockerfile || Buffer.byteLength(generatedDockerfile) > MAX_GENERATED_RECIPE_BYTES)) throw new Error('Invalid generated Dockerfile');
  const dockerfile = contract.dockerfile ?? (generatedDockerfile === undefined ? undefined : '.worlds.generated.Dockerfile');
  const compatibilityAdaptation=contract.compatibilityAdaptation;
  if(compatibilityAdaptation!==undefined&&(!compatibilityAdaptation||compatibilityAdaptation.kind!=='WorldsStaticAptDownloaderCompatibility'||compatibilityAdaptation.version!==1||compatibilityAdaptation.preserves!=='repository-signature-verification'||!/^sha256:[a-f0-9]{64}$/.test(compatibilityAdaptation.digest??'')||digest((({digest:ignored,...body})=>body)(compatibilityAdaptation))!==compatibilityAdaptation.digest))throw new Error('Invalid worker compatibility adaptation receipt');
  if (typeof dockerfile !== "string" || path.isAbsolute(dockerfile) || dockerfile.split(/[\\/]/).includes("..")) throw new Error("Dockerfile must be inside source context");
  // A generated recipe never overwrites an archived source Dockerfile. Its
  // separately named source path remains the authority for COPY-input closure.
  // A repository-only lane has no Dockerfile to close over: its worker recipe
  // lives at the private staging path below.  Use the conventional repository
  // Dockerfile only as an optional source-closure hint, never the generated
  // staging file itself. Callers that intentionally derive a recipe from a
  // committed custom Dockerfile still provide that path explicitly.
  const generatedDockerfileSource = contract.generatedDockerfileSource ?? (generatedDockerfile === undefined ? dockerfile : 'Dockerfile');
  if (typeof generatedDockerfileSource !== 'string' || path.isAbsolute(generatedDockerfileSource) || generatedDockerfileSource.split(/[\\/]/).includes('..')) throw new Error('Generated Dockerfile source must be inside pinned source context');
  if (generatedDockerfile !== undefined && generatedDockerfileSource === dockerfile) throw new Error('Generated Dockerfile must use a distinct staging path');
  const immutableImageContexts=contract.immutableImageContexts??{};
  if(!immutableImageContexts||typeof immutableImageContexts!=='object'||Array.isArray(immutableImageContexts)||Object.keys(immutableImageContexts).length>8)throw new Error('Invalid immutable image contexts');
  if(Object.keys(immutableImageContexts).length&&generatedDockerfile===undefined)throw new Error('Immutable image contexts are generated-recipe-only');
  const verifiedImageContexts=Object.entries(immutableImageContexts).map(([name,receipt])=>[name,verifySnapshotContext(name,receipt)]).sort(([a],[b])=>a.localeCompare(b));
  const retainedRuntimeContexts=contract.retainedRuntimeContexts??{}, runtimeToolContexts=contract.runtimeToolContexts??{};
  if([retainedRuntimeContexts,runtimeToolContexts].some(value=>!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).length>4)||((Object.keys(retainedRuntimeContexts).length||Object.keys(runtimeToolContexts).length)&&generatedDockerfile===undefined))throw Error('Typed runtime contexts need bounded generated recipe inputs');
  const {consumeRetainedRepositoryRuntime}=await import('@thewrkr/worlds-worker/repository/repository-assurance-materialization');
  for(const [name,runtime] of Object.entries(retainedRuntimeContexts)){
    if(!/^[a-z][a-z0-9_-]{0,63}$/.test(name)||verifiedImageContexts.some(([other])=>other===name))throw Error('Invalid retained runtime context name');
    const value=consumeRetainedRepositoryRuntime(runtime);
    if(value.capsule.source.commit!==contract.revision||value.sourceBuildReceipt.image!==value.image)throw Error('Retained runtime source binding differs');
    verifiedImageContexts.push([name,{image:value.image,tag:value.image,receiptDigest:digest(value.sourceBuildReceipt)}]);
  }
  const verifiedToolContexts=[];
  for(const [name,handle] of Object.entries(runtimeToolContexts)){
    if(!/^[a-z][a-z0-9_-]{0,63}$/.test(name)||verifiedImageContexts.some(([other])=>other===name)||Object.hasOwn(contract.artifactContexts??{},name)||Object.hasOwn(contract.namedContexts??{},name))throw Error('Invalid runtime tool context name');
    verifiedToolContexts.push({name,...await consumeRuntimeToolArtifact(handle)});
  }
  // A repository-native Dockerfile can name the checked-out repository as a
  // BuildKit context (COPY --from=<repository> ...).  This is not a caller
  // path: every such name is mounted from the one archive extracted from the
  // pinned revision, at that archive's root.  In particular it must not be
  // reinterpreted relative to the final image WORKDIR or contract.contextPath.
  const repositoryNamedContexts=contract.repositoryNamedContexts??[];
  if(!Array.isArray(repositoryNamedContexts)||repositoryNamedContexts.length>16||repositoryNamedContexts.some(name=>typeof name!=='string'||!/^[a-z][a-z0-9_-]{0,63}$/.test(name))||new Set(repositoryNamedContexts).size!==repositoryNamedContexts.length)throw new Error('Invalid repository named build contexts');
  const contextNames=[...Object.keys(contract.namedContexts??{}),...Object.keys(contract.artifactContexts??{}),...verifiedImageContexts.map(([name])=>name),...verifiedToolContexts.map(({name})=>name),...repositoryNamedContexts];
  if(generatedDockerfile!==undefined&&contextNames.includes(GENERATED_CONTEXT_NAME))throw Error('Generated context namespace collision');
  if(new Set(contextNames).size!==contextNames.length)throw Error('Build context namespaces must be disjoint');
  if(repositoryNamedContexts.some(name=>Object.hasOwn(contract.namedContexts??{},name)||Object.hasOwn(contract.artifactContexts??{},name)||verifiedImageContexts.some(([imageName])=>imageName===name)))throw new Error('Repository named build context conflicts with another build context');
  if (contract.resources) { compileBuildResources(contract.resources); if (!receiptFile) throw new Error("Resource-bound source build requires receiptFile"); }
  if(scheduler&&!contract.resources)throw new Error("Scheduled source build requires explicit resource limits");
  const buildSecretArgs = await validateBuildSecrets(buildSecrets);
  const source = path.resolve(contract.context);
  const resolved = (
    await runSourceCommand("git", [
      "-C",
      source,
      "rev-parse",
      `${contract.revision}^{commit}`,
    ])
  ).stdout.trim();
  if (resolved !== contract.revision)
    throw new Error("Source revision mismatch");
  await validatePinnedSourceTree({source,revision:resolved,run:runSourceCommand});

  const closedSourcePaths = await closeDockerfileLiteralInputs({
    source: path.resolve(contract.context), revision: resolved, dockerfile: generatedDockerfile === undefined ? dockerfile : generatedDockerfileSource,
    sourcePaths, run: runSourceCommand,
  });

  if(stagingDirectory===undefined&&physicalFence)throw new Error('Physical source build requires explicit owned staging directory');
  // Default callers need the same durable allocation ownership as materialized
  // runtimes. Explicit staging remains covered by its caller's owned parent.
  const stageLease=stagingDirectory===undefined
    ?await createAssuranceSourceLease({cacheDirectory:path.join(os.tmpdir(),'worlds-build-staging'),revision:resolved})
    :null;
  const stage=stageLease?.directory??await allocateBuildStage({stagingDirectory,physicalFence});
  const stageIdentity=await lstatIdentityAsync(stage);
  let ownedArtifactDirectory, transientArchive, localImageTag, localImage, unadmittedSanitization, loadedImageWasPreexisting=true, createdLocalImageTag=false;
  const localImageAliases=[];
  // A returned receipt is the ownership handoff for the retained image/tag.
  // When a caller requested durable publication, do not leave a cache lease
  // behind if that handoff fails after `image load` or artifact retention.
  // Even when the caller keeps the receipt in memory, source-image retention
  // is the admission boundary.  A failed retention must not leave a cache tag
  // that later builds could mistake for a completed source materialization.
  let receiptPublished=false, sourceBuildFailure, imageCustody, launchRetention;
  try {
    for(const [name,context] of verifiedImageContexts){
      if(!backend?.resolve||!backend?.run)throw new Error('Immutable image context needs an owned Docker backend');
      if(await backend.resolve(context.tag)!==context.image)throw new Error('Immutable image context snapshot tag does not bind its receipt image');
      const alias=`worlds-build-context:${randomUUID().replace(/-/g,'')}`;
      // Retain exact cleanup authority before tag creation, including a tag
      // command that succeeds on the engine but loses its response locally.
      const aliasContext={name,alias,...context};
      localImageAliases.push(aliasContext);
      await backend.run(['image','tag',context.image,alias]);
      if(await backend.resolve(alias)!==context.image)throw new Error('Immutable image context alias did not bind receipt image');
      Object.assign(aliasContext,await materializeSnapshotOciLayout({backend,context:aliasContext,directory:path.join(stage,'immutable-context-'+name)}));
    }
    const staging=new BuildStagingBudget({directory:stage,maxBytes:stagingMaxBytes});
    if(receiptFile&&staging.containsFile(receiptFile))throw new Error('Source receipts must be outside staging directory');
    const archive = path.join(stage, "source.tar");
    const archiveCeiling=Math.min(sourceArchiveMaxBytes,Math.floor((await staging.admit(0)).availableWriteBytes/2));
    if(archiveCeiling<1)throw Object.assign(new Error('Build staging byte quota exhausted'),{code:'BUILD_STAGING_FULL'});
    let sourceArchive;
    try{sourceArchive=await archivePinnedSource({source,revision:resolved,file:archive,paths:closedSourcePaths,maxBytes:archiveCeiling,signal,physicalFence});}
    catch(error){if(error.code==='SOURCE_ARCHIVE_FULL'&&archiveCeiling<sourceArchiveMaxBytes)throw Object.assign(new Error('Build staging cannot contain source archive and extracted context'),{code:'BUILD_STAGING_FULL',cause:error});throw error;}
    sourceArchive.requestedMaxBytes=sourceArchiveMaxBytes; if(closedSourcePaths&&sourceArchive.pathSelection==='explicit') sourceArchive.paths=[...new Set(closedSourcePaths)].sort();
    const sourceDigest=sourceArchive.digest;
    const context = path.join(stage, "context");
    await staging.admit(sourceArchive.bytes);
    await allocateSourceContext({contextDirectory:context,physicalFence});
    await extractSourceArchive({archive,destination:context,maxBytes:(await staging.admit(0)).availableWriteBytes,run:runSourceCommand,physicalFence,removeOwnedDestinationOnFailure:true});
    // Worker recipes are build instructions, not selected repository inputs.
    // Keeping them inside COPY . . would invalidate the application branch for
    // every evidence-only request even when its source and commands are exact.
    const dockerfilePath=generatedDockerfile===undefined?path.join(context,dockerfile):path.join(stage,'generated.Dockerfile');
    let generatedContext;
    if (generatedDockerfile !== undefined) {
      const prepared=prepareGeneratedBuildContext(generatedDockerfile);
      if(prepared.files.length){
        const directory=path.join(stage,'owned-embedded');
        await allocateSourceContext({contextDirectory:directory,physicalFence});
        for(const entry of prepared.files){
          await staging.admit(entry.bytes.length);
          const publish=()=>fs.writeFile(path.join(directory,entry.name),entry.bytes,{mode:0o600,flag:'wx'});
          if(physicalFence)await physicalFence.withAdmissionAsync({writer:'generated-build-context',maximumWriteBytes:entry.bytes.length},publish);else await publish();
        }
        generatedContext={directory,name:GENERATED_CONTEXT_NAME,files:prepared.files.map(entry=>({digest:'sha256:'+entry.name,bytes:entry.bytes.length})),replacements:prepared.replacements};
      }
      await publishGeneratedRecipe({file:dockerfilePath,recipe:prepared.recipe,staging,physicalFence});
    }
    await fs.access(dockerfilePath);
    // A generated recipe may name a locally retained snapshot by immutable image
    // ID. Raw IDs are never accepted from repository-authored Dockerfiles.
    const baseImages=await inspectDockerfileBases(dockerfilePath,{allowLocalImageIds:generatedDockerfile!==undefined,localAliases:new Set(localImageAliases.map(item=>item.name))});
    if (!baseImages.pinned) throw Object.assign(new Error('Dockerfile base images must be immutable digest references before source build'), { code: 'SOURCE_BUILD_UNPINNED_EXTERNAL_IMAGE' });
    const inside = (relative) => {
      if (
        typeof relative !== "string" ||
        path.isAbsolute(relative) ||
        relative.split(/[\\/]/).includes("..")
      )
        throw new Error("Build paths must stay inside pinned source");
      return path.join(context, relative);
    };
    const patches = contract.patches ?? [];
    if (!Array.isArray(patches) || patches.length > 32)
      throw new Error("Invalid packaging patches");
    for (const patch of patches) {
      // Existing contracts can patch their declared generated recipe name.
      // Resolve that name to the owned instruction file, not a source input.
      const sourceFile=inside(patch.path);
      const file = generatedDockerfile!==undefined&&sourceFile===path.join(context,dockerfile)?dockerfilePath:sourceFile;
      if (
        typeof patch.search !== "string" ||
        !patch.search ||
        typeof patch.replace !== "string"
      )
        throw new Error("Invalid exact packaging patch");
      const content = await fs.readFile(file, "utf8");
      if (content.split(patch.search).length !== 2)
        throw new Error("Packaging patch must match exactly once");
      const replacement=content.replace(patch.search,patch.replace);
      // Atomic publication temporarily retains both the original and replacement.
      await staging.admit(Buffer.byteLength(replacement));
      await publishSourcePatch({file,replacement,physicalFence});
    }
    if(generatedDockerfile!==undefined){
      // Preserve Dockerfile-specific ignore precedence for a declared generated
      // recipe path. The ordinary context .dockerignore remains in its original
      // location. Do not follow an archived symlink outside selected source.
      const ignoreSource=path.join(context,dockerfile+'.dockerignore');
      let ignoreStat;
      try{ignoreStat=await fs.lstat(ignoreSource);}catch(error){if(error.code!=='ENOENT')throw error;}
      if(ignoreStat){
        if(!ignoreStat.isFile())throw new Error('Generated Dockerfile ignore file must be regular');
        const ignoreResolved=await fs.realpath(ignoreSource);
        if(!ignoreResolved.startsWith((await fs.realpath(context))+path.sep))throw new Error('Generated Dockerfile ignore file escapes source context');
        await staging.admit(ignoreStat.size);
        const copy=()=>fs.copyFile(ignoreSource,dockerfilePath+'.dockerignore',fsConstants.COPYFILE_EXCL);
        if(physicalFence)await physicalFence.withAdmissionAsync({writer:'generated-build-recipe-ignore',maximumWriteBytes:ignoreStat.size},copy);else await copy();
      }
    }
    const artifactContexts = {}, artifactDirectories = {};
    const declaredArtifacts = Object.entries(contract.artifactContexts ?? {});
    if (declaredArtifacts.length > 16) throw new Error("Too many artifact build contexts");
    for (const [name, reference] of declaredArtifacts.sort(([a],[b])=>a.localeCompare(b))) {
      if (!/^[a-z][a-z0-9_-]*$/.test(name) || Object.hasOwn(contract.namedContexts ?? {}, name) || repositoryNamedContexts.includes(name))
        throw new Error("Invalid or conflicting artifact context name");
      const destination = path.join(stage, 'artifact-' + name);
      artifactContexts[name] = await materializeBuildArtifact(reference, destination, {maxBytes:(await staging.admit(0)).availableWriteBytes,physicalFence});
      artifactDirectories[name] = destination;
    }
    const patchDigest = digest(JSON.stringify(patches));
    // This is the final recipe after worker packaging patches, not merely the
    // caller's original source blob. It is part of the source coordinate even
    // for a generated Dockerfile, whose bytes are not present in the Git tar.
    let buildCachePolicy,metadataCachePolicy,deltaCacheEligibility;
    if (buildCacheDirectory && contract.resources) {
      const originalRecipe=await fs.readFile(dockerfilePath,'utf8');
      const metadata=await isolatePnpmMetadataCache(originalRecipe,{backend,namespace:buildCacheDirectory,signal});metadataCachePolicy=metadata.policy;
      buildCachePolicy=inputAddressedBuildCachePolicy(metadata.recipe,{secretIds:Object.keys(buildSecrets)});
      if(buildCachePolicy.recipe!==originalRecipe){
        if(generatedDockerfile!==undefined&&Buffer.byteLength(buildCachePolicy.recipe)>MAX_GENERATED_RECIPE_BYTES)throw new Error('Generated Dockerfile exceeds limit after cache policy');
        await staging.admit(Buffer.byteLength(buildCachePolicy.recipe));
        await publishSourcePatch({file:dockerfilePath,replacement:buildCachePolicy.recipe,physicalFence});
      }
      deltaCacheEligibility=deltaBuildCacheEligibility(buildCachePolicy.recipe);
    }
    const dockerfileDigest=digest(await fs.readFile(dockerfilePath,'utf8'));
    const effectiveSourceDigest = digest(
      JSON.stringify({ sourceDigest, patchDigest, dockerfileDigest, ...(declaredArtifacts.length ? { artifactContexts } : {}) }),
    );
    // Docker's OCI loader normally prints the config image ID, but some remote
    // contexts omit that status line.  Capture the selected engine's matching
    // source images before build so a completed load can still be bound to its
    // one newly materialized, source-labeled launch image.
    const matchingEngineImages=async()=>Array.from(new Set((await backend.run([
      'image','ls','-aq','--no-trunc','--filter',`label=dev.worlds.source=${effectiveSourceDigest}`
    ])).split(/\s+/).filter(value=>/^sha256:[a-f0-9]{64}$/.test(value))));
    const existingEngineImages=new Set(await matchingEngineImages());
    const allEngineImages=new Set((await backend.run(['image','ls','-aq','--no-trunc'])).split(/\s+/).filter(value=>/^sha256:[a-f0-9]{64}$/.test(value)));
    // A source image can be substantially larger than the bounded source
    // archive/context staging area.  Export it directly to its owned retained
    // artifact directory, never through transient build staging.
    // Source staging is capped to make repository intake predictable. An OCI
    // result is a distinct, potentially much larger writer, so it must never
    // consume that source allowance. With no retained artifact requested, use
    // a sibling path owned by this build and remove it after loading.
    let exportedArchive=stage+'.image.oci.tar';
    transientArchive=exportedArchive;
    if(artifactDirectory){
      artifactDirectory=path.resolve(artifactDirectory);
      try{await fs.mkdir(artifactDirectory,{mode:0o700});}catch(error){if(error.code==='EEXIST')throw new Error('Source image artifact directory must be fresh');throw error;}
      ownedArtifactDirectory=artifactDirectory;
      if(onArtifactDirectoryCreated){const metadata=await lstatIdentityAsync(artifactDirectory);await onArtifactDirectoryCreated({directory:artifactDirectory,device:metadata.device,inode:metadata.inode});}
      exportedArchive=path.join(artifactDirectory,'.build-output.oci.tar');
      transientArchive=undefined;
    }
    const args = [
      "build",
      // Plain progress includes the failing step's diagnostic, unlike quiet
      // mode. DockerBackend retains only its bounded trailing diagnostic, so
      // a large healthy build cannot turn log volume into memory pressure.
      "--progress=plain",
      // `docker build` is an alias for Buildx on modern Docker installations.
      // A BuildKit-cache-only result has no immutable local image identity and
      // therefore cannot satisfy a launch binding.  Load the exact result into
      // the selected engine before reading its iidfile and retaining it.
      // Export the completed image as an OCI archive, then load that exact
      // archive into the selected engine below.  On remote Docker contexts the
      // buildx `--load` shorthand can leave a completed BuildKit record while
      // its client handoff never resolves.  An explicit archive is both the
      // portable launch materialization and a completion boundary we can
      // verify before admitting a world. The docker exporter with OCI media
      // types writes the same OCI layout plus the manifest.json that an engine
      // on the classic (non-containerd) image store needs to load it; a plain
      // `type=oci` archive fails there ("blobs/json: no such file").
      "--output",
      `type=docker,dest=${exportedArchive},oci-mediatypes=true`,
      // Source/context bytes, pinned bases and recipe arguments remain actual
      // BuildKit inputs. Secret-stage freshness covers inputs BuildKit excludes.
      ...(buildCachePolicy ? (buildCachePolicy.disableLayerCache?["--no-cache"]:buildCachePolicy.argument?["--build-arg",`${buildCachePolicy.argument}=${buildCachePolicy.nonce}`]:[]) : ["--no-cache"]),
      "--label",
      `org.opencontainers.image.revision=${resolved}`,
      "--label",
      `dev.worlds.source=${effectiveSourceDigest}`,
      "--network",
      allowNetwork ? "default" : "none",
      "--iidfile",
      path.join(stage, "image.id"),
      ...buildSecretArgs,
      "-f",
      dockerfilePath,
    ];
    if (contract.target !== undefined) {
      if (
        typeof contract.target !== "string" ||
        !/^[a-zA-Z0-9_-]+$/.test(contract.target)
      )
        throw new Error("Invalid build target");
      args.push("--target", contract.target);
    }
    for (const [name, relative] of Object.entries(
      contract.namedContexts ?? {},
    )) {
      if (!/^[a-z][a-z0-9_-]*$/.test(name))
        throw new Error("Invalid named build context");
      args.push("--build-context", `${name}=${inside(relative)}`);
    }
    // BuildKit context roots are filesystem roots, not the image's WORKDIR.
    // Passing the extracted archive root explicitly is therefore required for
    // COPY --from=<repository> . ... to retain repository-root semantics even
    // when the final stage uses WORKDIR /app, /srv, or another directory.
    for (const name of [...repositoryNamedContexts].sort()) args.push("--build-context", `${name}=${context}`);
    for (const context of localImageAliases) args.push('--build-context',`${context.name}=oci-layout://${context.layout}:${context.name}`);
    for (const context of verifiedToolContexts) args.push('--build-context',`${context.name}=oci-layout://${context.layout}:${context.reference}`);
    for (const [name, directory] of Object.entries(artifactDirectories))
      args.push("--build-context", `${name}=${directory}`);
    if(generatedContext)args.push('--build-context',`${generatedContext.name}=${generatedContext.directory}`);
    for (const [key, value] of Object.entries(contract.args ?? {})) {
      if (
        !/^[A-Z][A-Z0-9_]*$/.test(key) ||
        key === '_WORLDS_BUILD_NONCE' ||
        typeof value !== "string" ||
        value.includes("\0")
      )
        throw new Error("Invalid build argument");
      args.push("--build-arg", `${key}=${value}`);
    }
    args.push(inside(contract.contextPath ?? "."));
    await staging.admit(0);
    // BuildKit's local-context transfer can reuse a same-size file whose Git
    // archive mtime matches an earlier build, even with layer caching disabled.
    // A bounded BuildKit worker is optional, but exact source delivery is not.
    const sourceTransfer=await refreshSourceTransferMetadata({
      roots:[context,...Object.values(artifactDirectories),...(generatedContext?[generatedContext.directory]:[])],
      cacheDirectory:buildCacheDirectory??imageLeaseCacheDirectory??path.dirname(stage),signal});
    if(generatedContext)await verifyGeneratedBuildContext(generatedContext);
    const start = performance.now();
    let buildLease;
    if (contract.resources) {
        // BuildKit is one shared, digest-pinned worker tool. Acquire it lazily
        // under the same network authority and owned image-write accounting as
        // source bases; a new repository never needs a prebuilt stack image.
        const toolImage=contract.resources.buildkitImage;
        try { await backend.run(['image','inspect',toolImage],{signal}); }
        catch(error) {
          signal?.throwIfAborted();
          if(!isMissingDockerImageError(error,toolImage))throw error;
          if(!allowNetwork)throw Object.assign(new Error('Pinned BuildKit tool is unavailable offline; explicitly networked build acquisition is required once'),{code:'BUILDKIT_TOOL_NETWORK_REQUIRED'});
          if(storagePolicy)await runOwnedImageWrite({backend,operation:{kind:'pull',reference:toolImage},storagePolicy,scheduler,schedulerOwner,signal});
          else await backend.run(['pull',toolImage],{signal,timeout:1200000,discardOutput:true});
          await backend.run(['image','inspect',toolImage],{signal});
        }
    }
    const runBuild=async()=>{
      if (contract.resources) {
        ({lease:buildLease} = await runResourceBoundBuild({backend,scheduler,schedulerOwner,storagePolicy,signal,args,resources:contract.resources,directory:stage,receiptFile:receiptFile+".lease.json",writeReceipt:writeLeaseReceipt,cacheDirectory:buildCacheDirectory}));
      } else {
        // Keep only the bounded engine diagnostic tail. It is needed to
        // distinguish a bad pinned lock/build contract from a worker outage;
        // the materializer seals a category/digest and never exports the raw
        // text in an admission or portable artifact.
        await backend.run(args, { timeout: 1800000, tailOutput: true, includeStderr: true, signal });
      }
    };
    if(physicalFence)await physicalFence.withAdmissionAsync({writer:'source-build-image-id',maximumWriteBytes:4096},runBuild);else await runBuild();
    signal?.throwIfAborted();
    if(storagePolicy)imageCustody=await createSourceImageCustody({backend,directory:path.join(storagePolicy.leaseDirectory,'source-image-custody'),cacheDirectory:imageLeaseCacheDirectory??storagePolicy.leaseDirectory,sourceDigest:effectiveSourceDigest,storagePolicy,signal});
    const imageWrite=storagePolicy?await runOwnedImageWrite({backend,operation:{kind:'load',archive:exportedArchive},storagePolicy,scheduler,schedulerOwner,signal,onPrepared:operation=>imageCustody.linkOperation(operation)}):null;
    const loadOutput=imageWrite?imageWrite.output:await backend.run(["image", "load", "--input", exportedArchive], { timeout: 1800000, signal, includeStderr:true, tailOutput:true });
    // OCI exporters write an index digest to --iidfile, while Docker launches
    // the config image ID returned by `image load`.  Bind worlds to the latter
    // and keep the archive digest in the retained materialization.
    let image=/Loaded image ID:\s*(sha256:[a-f0-9]{64})/i.exec(loadOutput)?.[1];
    if(!image){
      const newImages=(await matchingEngineImages()).filter(candidate=>!existingEngineImages.has(candidate));
      if(newImages.length===1)image=newImages[0];
    }
    if (!/^sha256:[a-f0-9]{64}$/.test(image))
      throw new Error("OCI archive load did not return a runnable image identity");
    if(await backend.resolve(image)!==image)throw new Error("Loaded OCI image identity is not available on selected engine");
    loadedImageWasPreexisting=(imageCustody?.record.operation?.priorImages??[...allEngineImages]).includes(image);
    // Audit before publication. A real private key in an image filesystem is
    // never a reusable runtime input. If the scanner identifies exact
    // textual members, derive a closed-network image with those members
    // removed, then audit the derived archive again. This is an explicit
    // worker transformation bound into the source receipt, not a source- or
    // provider-specific exception.
    let artifactSanitization,artifactSecretAudit;
    if(artifactDirectory) {
      try { artifactSecretAudit=await auditSourceBuildImageArchive(exportedArchive,{label:'retained source image OCI archive',maxBytes:sourceImageArtifactMaxBytes}); }
      catch(error) {
        if(error?.code!=='OCI_SECRET_AUDIT_PRIVATE_PEM_TEXT'||typeof error.memberPath!=='string')throw error;
        const originalImage=image;
        const sanitized=await sanitizeRetainedSourceImage({backend,image:originalImage,memberPath:error.memberPath,memberPaths:error.memberPaths??[error.memberPath],signal});
        unadmittedSanitization=sanitized;
        if(imageCustody)await imageCustody.adoptSanitized(sanitized);
        image=sanitized.image;artifactSanitization=sanitized;
        await fs.rm(exportedArchive,{force:true});
        await backend.run(['image','save','--output',exportedArchive,image],{timeout:1800000,signal});
        artifactSecretAudit=await auditSourceBuildImageArchive(exportedArchive,{label:'sanitized retained source image OCI archive',maxBytes:sourceImageArtifactMaxBytes});
        if(!loadedImageWasPreexisting&&await backend.resolve(originalImage).then(()=>true).catch(()=>false))await backend.run(['image','rm',originalImage]);
        loadedImageWasPreexisting=(imageCustody?.record.operation?.priorImages??[...allEngineImages]).includes(image);
      }
    }
    // This tag exists only while the worker exports the immutable OCI
    // artifact. Rebuilding the same
    // pinned source may still produce a different OCI config digest (for
    // example a toolchain embeds a creation timestamp).  Source identity
    // alone would then make a valid older materialization collide with the
    // newly loaded immutable image. Bind both coordinates: repeat builds
    // coexist, and a receipt can never mistake another image for its launch
    // materialization.  The full source digest prevents prefix aliasing; the
    // image prefix keeps the Docker tag bounded while the later exact resolve
    // check rejects even that astronomically unlikely collision.
    localImageTag=`worlds-source:${effectiveSourceDigest.slice('sha256:'.length)}-${image.slice('sha256:'.length, 'sha256:'.length + 16)}`;
    localImage=image;
    const priorTag=await backend.resolve(localImageTag).catch(()=>null);
    if(priorTag!==null&&priorTag!==image)throw new Error('the wrkr source image cache tag belongs to another image');
    // Persist tag ownership before the engine command can complete without its caller.
    const needsTag=priorTag!==null||!imageCustody||!loadedImageWasPreexisting;
    if(imageCustody&&needsTag)await imageCustody.tagIntent({tag:localImageTag,image,preexisting:priorTag!==null});
    if(priorTag===null&&needsTag){await backend.run(["image", "tag", image, localImageTag]);createdLocalImageTag=true;}
    if(needsTag&&await backend.resolve(localImageTag)!==image)throw new Error("the wrkr source image cache tag did not bind the loaded image identity");
    const receipt = {
      kind: "SourceBuildReceipt",
      revision: resolved,
      sourceDigest,
      sourceArchive,
      imageWrite:imageWrite?{capability:'configured-unix-engine-terminal-http-v1',receiptFile:imageWrite.receiptFile,receipt:imageWrite.receipt}:{capability:'legacy-unconfigured',storageAdmission:false},
      ...(sourceTransfer?{sourceTransfer}:{}),
      staging:await staging.complete(),
      patchDigest,
      effectiveSourceDigest,
      patches,
      dockerfile,
      dockerfileDigest,
      ...(contract.moduleBuildClosure ? {moduleBuildClosure:contract.moduleBuildClosure} : {}),
      ...(buildCachePolicy ? {buildCachePolicy} : {}),
      ...(metadataCachePolicy ? {metadataCachePolicy} : {}),
      ...(deltaCacheEligibility ? {deltaCacheEligibility} : {}),
      ...(generatedDockerfile !== undefined ? {generatedDockerfileDigest:dockerfileDigest} : {}),
      ...(compatibilityAdaptation ? {compatibilityAdaptation} : {}),
      ...(artifactSanitization ? {artifactSanitization} : {}),
      // What the retention secret audit excluded and why (member identity and
      // public vector names only), so a reviewer can see every admitted PEM.
      ...(artifactSecretAudit?.admittedBinaryPemMembers ? {artifactSecretAudit:{policyVersion:artifactSecretAudit.policyVersion,archiveDigest:artifactSecretAudit.archiveDigest,admittedBinaryPemMembers:artifactSecretAudit.admittedBinaryPemMembers}} : {}),
      contextPath: contract.contextPath ?? ".",
      namedContexts: contract.namedContexts ?? {},
      ...(generatedContext?{generatedContext:{name:generatedContext.name,files:generatedContext.files,replacements:generatedContext.replacements}}:{}),
      ...(repositoryNamedContexts.length ? {repositoryNamedContexts:[...repositoryNamedContexts].sort(),repositoryNamedContextRoot:'pinned-source-archive-root'} : {}),
      ...(localImageAliases.length ? {immutableImageContexts:localImageAliases.map(({name,image,receiptDigest,proof})=>({name,image,receiptDigest,proof}))} : {}),
      ...(declaredArtifacts.length ? { artifactContexts } : {}),
      ...(verifiedToolContexts.length?{runtimeToolContexts:verifiedToolContexts.map(({name,receipt})=>({name,receipt}))}:{}),
      target: contract.target ?? null,
      image,
      // The build-network policy this image was actually built under. Build
      // network exists only to install dependencies and pin bases; runtime
      // containers never inherit it (see @thewrkr/worlds-contracts/isolation).
      network: allowNetwork ? "dependency-install" : "none",
      durationMs: performance.now() - start,
      isolationClass: "trusted-product",
      baseImages: baseImages.references,
      baseImagesPinned: baseImages.pinned,
      buildResources: buildLease ? {enforced:true,limits:buildLease.limits,verifiedHostConfig:buildLease.verifiedHostConfig,cleanup:buildLease.cleanup,leaseFile:receiptFile+".lease.json",...(buildLease.scheduling?{scheduling:buildLease.scheduling}:{})} : {enforced:false},
      ...(Object.keys(buildSecrets).length ? {buildSecrets:{ids:Object.keys(buildSecrets).sort(),materializedBy:'worker-secret-file@1'}} : {}),
    };
    // Repository discovery/build derives an execution capsule. The OCI archive
    // is merely this worker's materialization; external OCI dependencies stay
    // locators and do not become the universal source-build contract.
    if(artifactDirectory){
      receipt.executionCapsule=(await retainSourceBuildImage({backend,receipt,directory:artifactDirectory,maxBytes:sourceImageArtifactMaxBytes,physicalFence,prebuiltArchive:exportedArchive})).executionCapsule;
      // This is the generated launch binding consumed by pack/orchestrator
      // assembly. Callers start from a repository contract, never a manually
      // supplied OCI image; the image field remains present only because the
      // current OCI adapter's immutable launch ABI needs it.
      receipt.launchBinding={image,sourceRevision:resolved,sourceBuild:{executionCapsule:receipt.executionCapsule}};
      receipt.sourceImageArtifactMaxBytes=sourceImageArtifactMaxBytes;
    }
    // A build is not admitted until its durable source receipt exists.  In
    // particular, do not allow a short-lived worker to exit while an async
    // receipt writer is still pending.
    for(const handle of Object.values(runtimeToolContexts))await consumeRuntimeToolArtifact(handle);
    for(const runtime of Object.values(retainedRuntimeContexts))consumeRetainedRepositoryRuntime(runtime);
    for(const context of localImageAliases){if(await backend.resolve(context.alias)!==context.image)throw new Error('Immutable image context alias changed during build');if(digest({image:context.image,receiptDigest:context.receiptDigest,manifestDigest:context.proof.manifestDigest,configDigest:context.proof.configDigest,layerDigests:context.proof.layerDigests})!==context.proof.layoutDigest)throw new Error('Immutable image context OCI layout proof changed during build');}
    // Take the live launch hold before publication; the custody journal still
    // owns failure cleanup until the exact durable source receipt is present.
    const launchRetained=launchRetention=retainLaunchImage?await retainLaunchImage({image,ownedImage:!loadedImageWasPreexisting,ownedTags:[...(createdLocalImageTag?[localImageTag]:[]),...(artifactSanitization?.tag?[artifactSanitization.tag]:[])]}):false;
    if(imageCustody&&receiptFile)imageCustody.publicationIntent({receiptFile,receipt});
    if (receiptFile) {await writeSourceReceipt(receiptFile, receipt);ownedArtifactDirectory=undefined;}
    receiptPublished=true;
    if(onRetainedSourceReceipt){await onRetainedSourceReceipt(receipt);ownedArtifactDirectory=undefined;}
    // The retained OCI archive is the durable launch materialization. Keeping
    // a second Docker image after publication doubled storage for every
    // source build and eventually exhausted a worker even though the exact
    // image can be restored from the verified archive on demand. Remove only
    // the tag and image created by this invocation; never disturb a preexisting
    // image or a container that acquired the exact image concurrently.
    if(createdLocalImageTag&&!loadedImageWasPreexisting&&!launchRetained){
      const bound=await backend.resolve(localImageTag).catch(()=>null);
      if(bound!==null&&bound!==image)throw new Error('Published source image cache tag ownership changed');
      if(bound===image){
        await backend.run(['image','rm',localImageTag]);
        if(await backend.resolve(localImageTag).then(()=>true).catch(()=>false))throw new Error('Published source image cache tag remains');
      }
      if(await backend.resolve(image).then(()=>true).catch(()=>false)){
        const consumers=(await backend.run(['ps','-aq','--filter',`ancestor=${image}`])).trim();
        if(consumers)throw new Error('Published source image gained an external container consumer before worker release');
        await backend.run(['image','rm',image]);
      }
      if(await backend.resolve(image).then(()=>true).catch(()=>false))throw new Error('Published source image remains after durable artifact retention');
    }
    // Only a published receipt may retain this artifact directory. If receipt
    // publication above fails, finally removes it with the unadmitted tag.
    ownedArtifactDirectory=undefined;
    return receipt;
  } catch(error) {
    sourceBuildFailure=error;
    throw error;
  } finally {
    let cleanupFailure;
    // Release this build's own hold before classifying a remaining live holder
    // as a different durable consumer during unpublished cleanup.
    if(!receiptPublished&&launchRetention?.release)try{await launchRetention.release();}catch(error){cleanupFailure=error;}
    if(!imageCustody&&!receiptPublished&&localImage){
      try {
        if(createdLocalImageTag){
          const bound=await backend.resolve(localImageTag).catch(()=>null);
          if(bound!==null&&bound!==localImage)throw new Error('Unpublished source image cache tag ownership changed');
          if(bound===localImage){
            await backend.run(['image','rm',localImageTag]);
            if(await backend.resolve(localImageTag).then(()=>true).catch(()=>false))throw new Error('Unpublished source image cache tag remains');
          }
        }
        if(!loadedImageWasPreexisting){
          // Removing the sole owned tag may already delete its otherwise
          // dangling image. Only issue a second removal if the exact image is
          // still present; Docker treats a redundant image rm as an error.
          if(await backend.resolve(localImage).then(()=>true).catch(()=>false)){
            const consumers=(await backend.run(['ps','-aq','--filter',`ancestor=${localImage}`])).trim();
            if(consumers)throw new Error('Unpublished source image gained an external container consumer');
            await backend.run(['image','rm',localImage]);
          }
          if(await backend.resolve(localImage).then(()=>true).catch(()=>false))throw new Error('Unpublished source image remains');
        }
      } catch(error) { cleanupFailure=error; }
    }
    if(!imageCustody&&!receiptPublished&&unadmittedSanitization) {
      try {
        const bound=await backend.resolve(unadmittedSanitization.tag).catch(()=>null);
        if(bound!==null&&bound!==unadmittedSanitization.image)throw new Error('Unpublished sanitized image tag ownership changed');
        if(bound===unadmittedSanitization.image) {
          const consumers=(await backend.run(['ps','-aq','--filter',`ancestor=${bound}`])).trim();
          if(consumers)throw new Error('Unpublished sanitized image gained an external container consumer');
          await backend.run(['image','rm',unadmittedSanitization.tag]);
          if(await backend.resolve(unadmittedSanitization.tag).then(()=>true).catch(()=>false))throw new Error('Unpublished sanitized image tag remains');
        }
      } catch(error) { cleanupFailure??=error; }
    }
    for(const cleanup of [
      ...localImageAliases.map(context=>async()=>{const bound=await backend.resolve(context.alias).catch(()=>null);if(bound!==null&&bound!==context.image)throw new Error('Immutable image context alias ownership changed');if(bound===context.image){await backend.run(['image','rm',context.alias]);if(await backend.resolve(context.alias).then(()=>true).catch(()=>false))throw new Error('Immutable image context alias remains');}}),
      ()=>stageLease?stageLease.close():removeOwnedDirectory(stage,stageIdentity),
      ()=>transientArchive?fs.rm(transientArchive,{force:true}):undefined,
      ()=>ownedArtifactDirectory?fs.rm(ownedArtifactDirectory,{recursive:true,force:true}):undefined,
    ]) try { await cleanup(); } catch(error) { cleanupFailure??=error; }
    if(imageCustody){imageCustody.close();try{await recoverSourceImageCustody({backend,recordFile:imageCustody.file,storagePolicy,signal});}catch(error){cleanupFailure??=error;}}
    if(cleanupFailure){
      const failureCode=value=>typeof value?.code==='string'&&/^[A-Z][A-Z0-9_]{0,127}$/.test(value.code)?value.code:null;
      // Operator-only bounded reasons; kept out of failureParts, which feeds the public failure digest.
      const failureReason=value=>[value?.message,value?.cause?.message,...(Array.isArray(value?.errors)?value.errors.map(item=>item?.message):[])].filter(Boolean).join(': ').replace(/[\x00-\x1f\x7f]+/g,' ').replace(/\s+/g,' ').trim().slice(0,600)||null;
      if(sourceBuildFailure){
        // Keep the two independently observed failures distinct. The request
        // scope may subsequently finish recovery, so this only describes the
        // state at the source-build return boundary.
        throw Object.assign(new AggregateError([sourceBuildFailure,cleanupFailure],'Source build failed and cleanup remains unverified'),{
          code:'CLEANUP_UNCONFIRMED',
          failureParts:Object.freeze({primaryCode:failureCode(sourceBuildFailure),cleanupCode:failureCode(cleanupFailure),cleanupAtBuildReturn:'unconfirmed'}),
          failureReasons:Object.freeze({primary:failureReason(sourceBuildFailure),cleanup:failureReason(cleanupFailure)}),
        });
      }
      throw Object.assign(new Error('Source build cleanup remains unverified',{cause:cleanupFailure}),{
        code:'CLEANUP_UNCONFIRMED',
        failureParts:Object.freeze({primaryCode:null,cleanupCode:failureCode(cleanupFailure),cleanupAtBuildReturn:'unconfirmed'}),
        failureReasons:Object.freeze({primary:null,cleanup:failureReason(cleanupFailure)}),
      });
    }
  }
}
