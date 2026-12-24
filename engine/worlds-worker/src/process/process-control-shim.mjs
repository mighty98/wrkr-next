import {readProcessGuestCache,publishProcessGuestCache} from '@thewrkr/worlds-worker/process/process-control-agent';
import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';

/**
 * Builds the process control guests written in C for the Docker engine's
 * architecture and caches them by source, builder and architecture:
 * the preloaded guest (process-control-shim.c) and the OpenSSL RAND provider
 * (process-control-openssl-rand.c). Neither links against a libc, so one
 * build serves glibc and musl images.
 */
export const PROCESS_CONTROL_SHIM_SOURCE = new URL('./process-control-shim.c', import.meta.url);
export const PROCESS_CONTROL_OPENSSL_SOURCE = new URL('./process-control-openssl-rand.c', import.meta.url);
export const PROCESS_CONTROL_SHIM_BUILDER = 'alpine:3.24@sha256:28bd5fe8b56d1bd048e5babf5b10710ebe0bae67db86916198a6eec434943f8b';
const FLAGS = '-std=gnu11 -O2 -shared -fPIC -nostdlib -fno-stack-protector -fno-builtin -ffreestanding -fvisibility=hidden -Wall -Wextra -Werror -Wno-unused-parameter';
const ALLOWED_IMPORTS = Object.freeze({guest: new Set(['__errno_location', 'dlsym', 'fdopen', 'memset', 'memcpy']), openssl: new Set(['getrandom', 'dlsym', 'memset', 'memcpy'])});

/** Returns the preloaded guest, with the OpenSSL RAND provider as `openssl`. */
export async function buildProcessControlShim({backend, cacheDirectory, builderImage = PROCESS_CONTROL_SHIM_BUILDER, allowNetwork = false, inspectOnly = false, buildResources = {cpus:1,memoryMiB:1024}, signal}) {
  if (!backend || typeof backend.run !== 'function' || typeof backend.readStdoutBytes !== 'function') throw new Error('Process control guest build requires an owned OCI backend');
  if (typeof cacheDirectory !== 'string' || !path.isAbsolute(cacheDirectory)) throw new Error('Process control guest build requires an absolute cache directory');
  signal=AbortSignal.any([AbortSignal.timeout(600000),...(signal?[signal]:[])]);
  signal.throwIfAborted();
  const sources = {guest: await fs.readFile(PROCESS_CONTROL_SHIM_SOURCE), openssl: await fs.readFile(PROCESS_CONTROL_OPENSSL_SOURCE)};
  const architecture = (await backend.run(['version', '--format', '{{.Server.Arch}}'], {signal})).trim();
  if (!['amd64', 'arm64'].includes(architecture)) throw new Error(`Process control guest supports amd64 and arm64 engines, not ${architecture}`);
  const flags = architecture === 'arm64' ? `${FLAGS} -mno-outline-atomics` : FLAGS;
  const script = `set -e; apk add --no-cache gcc musl-dev binutils openssl-dev >/dev/null; for guest in guest openssl; do cc ${flags} -o /work/$guest.so /work/$guest.c; nm -D --undefined-only /work/$guest.so | awk '{print $2}' > /work/$guest.imports; done`;
  const key = createHash('sha256').update(JSON.stringify({builderImage, architecture, flags, script, allowedImports:Object.fromEntries(Object.entries(ALLOWED_IMPORTS).map(([k,v])=>[k,[...v]]))})).update('\0').update(sources.guest).update('\0').update(sources.openssl).digest('hex');
  const directory = path.join(cacheDirectory, 'process-control-guest');
  const files = {guest: path.join(directory, `${key}.so`), openssl: path.join(directory, `${key}-openssl-rand.so`)};
  const sha = bytes => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
  const cached=await readProcessGuestCache(files,path.join(directory,`${key}.receipt.json`),key);
  if(cached){
    const {guest,openssl}=cached;
    return Object.freeze({path: files.guest, digest: sha(guest), architecture, buildKey:key, sourceDigest: sha(sources.guest),
      openssl: Object.freeze({path: files.openssl, digest: sha(openssl), buildKey:key, sourceDigest: sha(sources.openssl)})});
  }
  if (inspectOnly || !allowNetwork) throw Object.assign(new Error('The process control guest is not built for this engine and building it needs the network to install a compiler'), {code: 'PROCESS_CONTROL_GUEST_UNAVAILABLE'});
  if (!Number.isFinite(buildResources.cpus) || buildResources.cpus <= 0 || !Number.isSafeInteger(buildResources.memoryMiB) || buildResources.memoryMiB < 256) throw Error('Process guest build resources are invalid');
  const name = `pw-process-guest-build-${randomUUID()}`;
  const compiled={};
  // OpenSSL headers give the provider its dispatch-table ABI only; nothing links against libcrypto.
  try {
    await backend.run(['create', '--name', name, '--cpus', String(buildResources.cpus), '--memory', `${buildResources.memoryMiB}m`, '--memory-swap', `${buildResources.memoryMiB}m`, '--pids-limit', '128', '--workdir', '/work', builderImage, 'sh', '-c', script], {signal});
    const stage = await fs.mkdtemp(path.join(cacheDirectory, 'process-guest-'));
    try {
      for (const [guest, source] of Object.entries(sources)) await fs.writeFile(path.join(stage, `${guest}.c`), source);
      await backend.run(['cp', `${stage}/.`, `${name}:/work`], {signal});
      await backend.run(['start', '-a', name], {signal, timeout: 600000});
      await fs.mkdir(directory, {recursive: true, mode: 0o700});
      for (const guest of ['openssl', 'guest']) {
        await backend.run(['cp', `${name}:/work/${guest}.so`, path.join(stage, `${guest}.so`)], {signal});
        await backend.run(['cp', `${name}:/work/${guest}.imports`, path.join(stage, `${guest}.imports`)], {signal});
        const imports = (await fs.readFile(path.join(stage, `${guest}.imports`), 'utf8')).split('\n').filter(Boolean);
        const foreign = imports.filter(symbol => !ALLOWED_IMPORTS[guest].has(symbol));
        if (foreign.length) throw new Error(`Process control guest imports unexpected symbols: ${foreign.join(', ')}`);
        compiled[guest]=await fs.readFile(path.join(stage,`${guest}.so`));
      }
    } finally { await fs.rm(stage, {recursive: true, force: true}); }
  } finally { await backend.run(['rm', '-f', name],{timeout:30000}); }
  signal?.throwIfAborted();
  await publishProcessGuestCache(files,compiled,path.join(directory,`${key}.receipt.json`),key);
  return buildProcessControlShim({backend, cacheDirectory, builderImage, allowNetwork: false, signal});
}

export const inspectProcessControlShim = options => buildProcessControlShim({...options,inspectOnly:true,allowNetwork:false});
