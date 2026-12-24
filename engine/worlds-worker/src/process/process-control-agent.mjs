import {writeProtectedMode,ownedByCurrentUser} from '@thewrkr/worlds-core/core/host-platform';
import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';

/**
 * Builds the process control guests that a managed runtime loads as code of
 * its own, each in its toolchain's image without the network, and caches
 * them by source, builder and build script:
 * - the JVM java agent (instrumentation/WorldsAgent.java), a jar that
 *   puts itself on the boot class path so java.util.Random can call into it;
 * - the .NET startup hook (instrumentation/WorldsStartupHook.cs), an
 *   assembly compiled against netstandard 2.1 so every .NET from Core 3.0 on
 *   runs it.
 */
export const PROCESS_CONTROL_AGENT_SOURCE = new URL('../instrumentation/WorldsAgent.java', import.meta.url);
export const PROCESS_CONTROL_AGENT_BUILDER = 'eclipse-temurin:21-jdk-alpine@sha256:6ea5548706b60ac0a602eaf48af74792cbab012d90e811ca8db6184b16b5c3d6';
/** Where a process world places the jar; the manifest names this path for the boot class path. */
export const PROCESS_CONTROL_AGENT_PATH = '/worlds-world/jvm-agent.jar';
const MANIFEST = `Premain-Class: worlds.agent.WorldsAgent\nCan-Retransform-Classes: true\nBoot-Class-Path: ${PROCESS_CONTROL_AGENT_PATH}\n`;
export const PROCESS_CONTROL_STARTUP_HOOK_SOURCE = new URL('../instrumentation/WorldsStartupHook.cs', import.meta.url);
export const PROCESS_CONTROL_STARTUP_HOOK_BUILDER = 'mcr.microsoft.com/dotnet/sdk:8.0-alpine@sha256:3111b113abec80b4a8a3d4b5cebebf61a4cdab019b7e56ca3e6389e6ac4e1c8d';

export async function buildProcessControlAgent({backend, cacheDirectory, builderImage = PROCESS_CONTROL_AGENT_BUILDER, allowNetwork = false, inspectOnly = false, buildResources, signal}) {
  const source = await fs.readFile(PROCESS_CONTROL_AGENT_SOURCE);
  return buildInImage({backend, cacheDirectory, builderImage, allowNetwork, inspectOnly, buildResources, signal, name: 'agent', suffix: 'agent.jar', source, files: {'WorldsAgent.java': source, 'manifest.txt': MANIFEST},
    script: 'set -e; mkdir -p /work/classes; javac --release 11 -Xlint:all -Werror -d /work/classes /work/WorldsAgent.java; jar --create --file /work/out --manifest /work/manifest.txt -C /work/classes .'});
}

export async function buildProcessControlStartupHook({backend, cacheDirectory, builderImage = PROCESS_CONTROL_STARTUP_HOOK_BUILDER, allowNetwork = false, inspectOnly = false, buildResources, signal}) {
  const source = await fs.readFile(PROCESS_CONTROL_STARTUP_HOOK_SOURCE);
  return buildInImage({backend, cacheDirectory, builderImage, allowNetwork, inspectOnly, buildResources, signal, name: 'startup hook', suffix: 'startup-hook.dll', source, files: {'WorldsStartupHook.cs': source},
    script: 'set -e; csc=$(ls /usr/share/dotnet/sdk/*/Roslyn/bincore/csc.dll | head -n 1); reference=$(ls /usr/share/dotnet/packs/NETStandard.Library.Ref/*/ref/netstandard2.1/netstandard.dll | head -n 1); dotnet "$csc" -nologo -noconfig -nostdlib -deterministic -optimize -warnaserror -target:library -reference:"$reference" -out:/work/out /work/WorldsStartupHook.cs'});
}

/**
 * Runs `script` over `files` (relative paths under /work) in `builderImage`
 * without the network and caches the /work/out it leaves by builder, script
 * and files. Shared by the process control guests and the JVM module guest.
 */
export async function buildInImage({backend, cacheDirectory, builderImage, allowNetwork, inspectOnly = false, buildResources = {cpus:1,memoryMiB:1024}, signal, name, suffix, source, files, script}) {
  if (!backend || typeof backend.run !== 'function') throw new Error(`Process control ${name} build requires an owned OCI backend`);
  if (typeof cacheDirectory !== 'string' || !path.isAbsolute(cacheDirectory)) throw new Error(`Process control ${name} build requires an absolute cache directory`);
  signal=AbortSignal.any([AbortSignal.timeout(600000),...(signal?[signal]:[])]);
  signal.throwIfAborted();
  const architecture=(await backend.run(['version','--format','{{.Server.Arch}}'],{signal})).trim();
  if(!['amd64','arm64'].includes(architecture))throw Error('Process guest engine architecture is unsupported');
  const sha = bytes => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
  const hash = createHash('sha256').update(JSON.stringify({builderImage, architecture, script}));
  for (const [file, bytes] of Object.entries(files).sort(([left], [right]) => left < right ? -1 : 1)) hash.update('\0').update(file).update('\0').update(bytes);
  const directory = path.join(cacheDirectory, 'process-control-guest');
  const key=hash.digest('hex');
  const file = path.join(directory, `${key}-${suffix}`);
  const cached=await readProcessGuestCache({out:file},`${file}.receipt.json`,key);
  if(cached){
    const bytes=cached.out;
    return Object.freeze({path: file, digest: sha(bytes), sourceDigest: sha(source), buildKey:key});
  }
  if (inspectOnly) throw Object.assign(new Error(`The process control ${name} is not installed for this engine`), {code:'PROCESS_CONTROL_GUEST_UNAVAILABLE'});
  if (!allowNetwork) {
    // Without the network the guest can still be built from a builder image already on the engine.
    try { await backend.run(['image', 'inspect', builderImage], {signal}); }
    catch { throw Object.assign(new Error(`The process control ${name} is not built and its builder image is not on this engine`), {code: 'PROCESS_CONTROL_GUEST_UNAVAILABLE'}); }
  }
  if (!Number.isFinite(buildResources.cpus) || buildResources.cpus <= 0 || !Number.isSafeInteger(buildResources.memoryMiB) || buildResources.memoryMiB < 256) throw Error('Process guest build resources are invalid');
  const container = `pw-process-guest-build-${randomUUID()}`;
  let compiled;
  try {
    await backend.run(['create', '--name', container, '--cpus', String(buildResources.cpus), '--memory', `${buildResources.memoryMiB}m`, '--memory-swap', `${buildResources.memoryMiB}m`, '--pids-limit', '128', '--network', 'none', '--workdir', '/work', builderImage, 'sh', '-c', script], {signal});
    const stage = await fs.mkdtemp(path.join(cacheDirectory, 'process-guest-'));
    try {
      for (const [entry, bytes] of Object.entries(files)) {
        await fs.mkdir(path.dirname(path.join(stage, entry)), {recursive: true});
        await fs.writeFile(path.join(stage, entry), bytes);
      }
      await backend.run(['cp', `${stage}/.`, `${container}:/work`], {signal});
      await backend.run(['start', '-a', container], {signal, timeout: 600000});
      await backend.run(['cp', `${container}:/work/out`, path.join(stage, 'out')], {signal});
      compiled=await fs.readFile(path.join(stage,'out'));
    } finally { await fs.rm(stage, {recursive: true, force: true}); }
  } finally { await backend.run(['rm', '-f', container],{timeout:30000}); }
  signal?.throwIfAborted();
  await publishProcessGuestCache({out:file},{out:compiled},`${file}.receipt.json`,key);
  return buildInImage({backend, cacheDirectory, builderImage, allowNetwork: false, inspectOnly:true, signal, name, suffix, source, files, script});
}

/** Inspection follows the same source/compiler/engine key and cannot create a container. */
export const inspectProcessControlAgent = options => buildProcessControlAgent({...options,inspectOnly:true,allowNetwork:false});
export const inspectProcessControlStartupHook = options => buildProcessControlStartupHook({...options,inspectOnly:true,allowNetwork:false});

const cacheSha=bytes=>`sha256:${createHash('sha256').update(bytes).digest('hex')}`;
async function regularOwned(pathname) {
  const info=await fs.lstat(pathname);
  return info.isFile()&&!info.isSymbolicLink()&&info.nlink===1&&ownedByCurrentUser(info)&&writeProtectedMode(info)&&info.size<=64*1024*1024;
}
async function ownedDirectory(directory) {
  const info=await fs.lstat(directory);
  return info.isDirectory()&&!info.isSymbolicLink()&&ownedByCurrentUser(info)&&writeProtectedMode(info);
}
export async function readProcessGuestCache(files,receiptPath,buildKey) {
  try {
    if(!await ownedDirectory(path.dirname(receiptPath))||!await ownedDirectory(path.dirname(path.dirname(receiptPath)))||!await regularOwned(receiptPath))return null;
    const receipt=JSON.parse(await fs.readFile(receiptPath,'utf8'));
    if(!receipt||Object.keys(receipt).sort().join(',')!=='buildKey,files,kind,version'||receipt.kind!=='ProcessGuestBuildCache'||receipt.version!==1||receipt.buildKey!==buildKey
      ||!receipt.files||Object.keys(receipt.files).sort().join(',')!==Object.keys(files).sort().join(','))return null;
    const bytes={};
    for(const [name,file] of Object.entries(files)) {
      if(!await regularOwned(file))return null;
      bytes[name]=await fs.readFile(file);
      if(cacheSha(bytes[name])!==receipt.files[name])return null;
    }
    return bytes;
  }catch(error){if(error?.code==='ENOENT'||error instanceof SyntaxError)return null;throw error;}
}
export async function publishProcessGuestCache(files,contents,receiptPath,buildKey) {
  await fs.mkdir(path.dirname(receiptPath),{recursive:true,mode:0o700});
  if(!await ownedDirectory(path.dirname(receiptPath))||!await ownedDirectory(path.dirname(path.dirname(receiptPath))))throw Error('Process guest cache is not exclusively owned');
  const hashes={};
  for(const [name,file] of Object.entries(files)) {
    const temporary=`${file}.${randomUUID()}`;
    try {await fs.writeFile(temporary,contents[name],{flag:'wx',mode:0o600});await fs.rename(temporary,file);}
    finally {await fs.rm(temporary,{force:true});}
    hashes[name]=cacheSha(contents[name]);
  }
  const temporary=`${receiptPath}.${randomUUID()}`;
  try {await fs.writeFile(temporary,JSON.stringify({kind:'ProcessGuestBuildCache',version:1,buildKey,files:hashes}),{flag:'wx',mode:0o600});await fs.rename(temporary,receiptPath);}
  finally {await fs.rm(temporary,{force:true});}
}
