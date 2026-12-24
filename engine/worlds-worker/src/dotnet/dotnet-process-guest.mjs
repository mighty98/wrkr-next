import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';
import {assuranceDigest} from '@thewrkr/worlds-contracts/assurance-json';
import {buildInImage, PROCESS_CONTROL_STARTUP_HOOK_BUILDER} from '@thewrkr/worlds-worker/process/process-control-agent';
import {createAssuranceContainerLease} from '@thewrkr/worlds-worker/assurance/assurance-container-lease';
import {readContainerFile, WORLD_ROOT} from '@thewrkr/worlds-worker/process/process-world-runtime';

const assembly = 'Worlds.ProcessGuest.dll';
const manifestName = 'dotnet-process-rewrite.json';
const moduleManifestName = 'worlds-module-rewrite.json';
const sources = ['dotnet-process-guest.cs', 'dotnet-module-rewriter.cs', 'dotnet-module-controls.cs'];
const digest = bytes => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
const refusal = message => Object.assign(new Error(message), {code: 'DOTNET_PROCESS_GUEST_UNAVAILABLE'});

export async function dotnetGuidRuntimeGuest({backend, cacheDirectory, image, imageConfig, invocation, inventory, admission, runtimeGuest, allowNetwork, inspectOnly = false, buildResources = {cpus:1,memoryMiB:1024}, signal}) {
  const selected = new Set(admission?.plan.cuts.map(cut => cut.candidateId) ?? []);
  const candidates = inventory?.candidates.filter(candidate => selected.has(candidate.id) && candidate.coordinate.kind === 'random' && candidate.operations.includes('Guid.NewGuid')) ?? [];
  if (!candidates.length) return runtimeGuest;
  // Until mixed-operation anchors can be individually authenticated, refuse
  // them rather than claiming a partially installed randomness cut.
  if (candidates.some(candidate => candidate.operations.some(operation => operation !== 'Guid.NewGuid')))
    throw refusal('A GUID process cut mixed with other random APIs needs separately anchored operations');
  const command = invocation ?? [];
  if (!/^(?:.*\/)?dotnet$/u.test(command[0] ?? '') || !command[1]?.endsWith('.dll'))
    throw refusal('The GUID guest requires an explicit dotnet assembly launcher');
  const main = path.posix.resolve(imageConfig?.WorkingDir || '/', command[1]);
  const applicationDirectory = path.posix.dirname(main);
  if (applicationDirectory === '/' || applicationDirectory === WORLD_ROOT || applicationDirectory.startsWith(`${WORLD_ROOT}/`))
    throw refusal('The GUID guest requires a separate application assembly directory');
  const cuts = candidates.map(candidate => ({candidateId: candidate.id, coordinate: {specifier: 'System.Guid'}, operations: ['NewGuid'], anchors: candidate.anchors}));
  const guest = await buildDotnetProcessGuest({backend,cacheDirectory,allowNetwork,inspectOnly,buildResources,signal});
  const inherited = runtimeGuest?.env?.DOTNET_STARTUP_HOOKS ?? imageConfig?.Env?.find(entry => entry.startsWith('DOTNET_STARTUP_HOOKS='))?.slice(21);
  const hooks = [inherited, `${WORLD_ROOT}/${assembly}`].filter(Boolean).join(':');
  return Object.freeze({...runtimeGuest, kind: 'dotnet-guid-call-sites', preloaded: true, monotonic: false,
    digest: assuranceDigest({guest: guest.digest, base: runtimeGuest?.digest ?? null, image, cuts, main, hooks}),
    env: Object.freeze({...runtimeGuest?.env, DOTNET_STARTUP_HOOKS: hooks}),
    files: Object.freeze([...(runtimeGuest?.files ?? []), {name: assembly, path: guest.path}]),
    async prepare({name, directory, signal}) {
      if(!Number.isFinite(buildResources.cpus)||buildResources.cpus<=0||!Number.isSafeInteger(buildResources.memoryMiB)||buildResources.memoryMiB<256)throw refusal('GUID rewrite resources are invalid');
      const stage = await fs.mkdtemp(path.join(directory, 'dotnet-process-'));
      const builder = `pw-assurance-dotnet-process-${randomUUID()}`;
      let lease;
      try {
        const app = path.join(stage, 'app'); await fs.mkdir(app); await fs.chmod(app, 0o777);
        const runtimeConfiguration = await readContainerFile(backend, name, main.replace(/\.dll$/u, '.runtimeconfig.json'), signal);
        const framework = runtimeConfiguration && JSON.parse(runtimeConfiguration.toString('utf8')).runtimeOptions?.tfm;
        if (!/^net(?:[89]|[1-9][0-9]+)\.0$/u.test(framework ?? '')) throw refusal('The GUID guest requires an application targeting .NET 8 or newer');
        const dependencies = await readContainerFile(backend, name, main.replace(/\.dll$/u, '.deps.json'), signal);
        if (!dependencies) throw refusal('The application dependency manifest is missing');
        const deps = JSON.parse(dependencies.toString('utf8'));
        const target = deps.targets?.[deps.runtimeTarget?.name];
        if (!target || typeof target !== 'object') throw refusal('The application dependency manifest has no runtime target');
        const names = new Set([path.posix.basename(main)]);
        for (const [library, value] of Object.entries(target)) if (deps.libraries?.[library]?.type === 'project')
          for (const filename of Object.keys(value.runtime ?? {})) {
            if (!/^[A-Za-z0-9_.-]+\.dll$/u.test(filename)) throw refusal('A project assembly has an unsupported runtime path');
            names.add(filename);
          }
        if (names.size > 64) throw refusal('The application has more than 64 project assemblies');
        if (names.has(assembly)) throw refusal('The application already defines the owned process guest assembly name');
        let total = 0;
        const original = new Map();
        for (const filename of names) {
          for (const suffix of ['.dll', '.pdb']) {
            const selectedName = filename.replace(/\.dll$/u, suffix);
            const bytes = await readContainerFile(backend, name, path.posix.join(applicationDirectory, selectedName), signal);
            if (!bytes && suffix === '.dll') throw refusal('A project assembly is missing');
            if (!bytes) continue;
            total += bytes.length;
            if (total > 64 * 1024 * 1024) throw refusal('The application assembly rewrite exceeds 64 MiB');
            await fs.writeFile(path.join(app, selectedName), bytes);
            await fs.chmod(path.join(app, selectedName), 0o666);
            if (suffix === '.dll') original.set(filename, digest(bytes));
          }
        }
        const moduleManifest = await readContainerFile(backend, name, path.posix.join(applicationDirectory, moduleManifestName), signal);
        if (moduleManifest) {
          await fs.writeFile(path.join(app, moduleManifestName), moduleManifest, {mode: 0o666});
          await fs.chmod(path.join(app, moduleManifestName), 0o666);
          original.set(moduleManifestName, digest(moduleManifest));
        }
        await fs.copyFile(guest.path, path.join(stage, assembly));
        await fs.writeFile(path.join(stage, 'cuts.json'), JSON.stringify(cuts));
        await fs.writeFile(path.join(stage, 'runtime.json'), JSON.stringify({runtimeOptions: {tfm: 'net8.0', framework: {name: 'Microsoft.NETCore.App', version: '8.0.0'}}}));
        lease = await createAssuranceContainerLease({backend, source: {cacheDirectory, repositoryId: inventory.source.repository, revision: inventory.source.revision}, name: builder});
        await backend.run(['create', '--name', builder, ...lease.createArguments, '--network', 'none', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--memory', `${buildResources.memoryMiB}m`, '--memory-swap', `${buildResources.memoryMiB}m`, '--cpus', String(buildResources.cpus), '--pids-limit', '128', '--workdir', '/work', PROCESS_CONTROL_STARTUP_HOOK_BUILDER,
          'dotnet', 'exec', '--runtimeconfig', '/work/runtime.json', `/work/${assembly}`, 'rewrite', '/work/cuts.json', '/work/app'], {signal});
        await backend.run(['cp', `${stage}/.`, `${builder}:/work`], {signal});
        await backend.run(['start', '-a', builder], {signal, timeout: 120000});
        await backend.run(['cp', `${builder}:/work/app/.`, app], {signal});
        const manifest = JSON.parse(await fs.readFile(path.join(app, manifestName), 'utf8'));
        manifest.applicationDirectory = applicationDirectory;
        const changed = [];
        for (const filename of original.keys()) {
          const bytes = await fs.readFile(path.join(app, filename));
          if (digest(bytes) === original.get(filename)) continue;
          await fs.chmod(path.join(app, filename), 0o644);
          const destination = path.posix.join(applicationDirectory, filename);
          await backend.run(['cp', path.join(app, filename), `${name}:${destination}`], {signal});
          changed.push({path: destination, digest: digest(bytes)});
        }
        if (!changed.length) throw refusal('No application GUID call sites were rewritten');
        await fs.writeFile(path.join(stage, 'dotnet-guid-state'), Buffer.alloc(8), {mode: 0o666});
        await fs.chmod(path.join(stage, 'dotnet-guid-state'), 0o666);
        await backend.run(['cp', path.join(stage, 'dotnet-guid-state'), `${name}:${WORLD_ROOT}/dotnet-guid-state`], {signal});
        await fs.writeFile(path.join(stage, manifestName), JSON.stringify(manifest));
        await backend.run(['cp', path.join(stage, manifestName), `${name}:${WORLD_ROOT}/${manifestName}`], {signal});
        return {files: changed, receipt: {kind: 'WorldsDotnetGuidPreparation', guestDigest: guest.digest, manifestDigest: assuranceDigest(manifest), assemblies: changed.filter(file => file.path.endsWith('.dll')), ...(manifest.modulePreparation ? {modulePreparation: manifest.modulePreparation} : {})}};
      } finally {
        await lease?.close();
        await fs.rm(stage, {recursive: true, force: true});
      }
    },
  });
}

export async function buildDotnetProcessGuest({backend,cacheDirectory,allowNetwork=false,inspectOnly=false,buildResources,signal}) {
  const files = Object.fromEntries(await Promise.all(sources.map(async name => [name, await fs.readFile(new URL(`../instrumentation/${name}`, import.meta.url))])));
  const source = Buffer.concat(Object.entries(files).flatMap(([name, bytes]) => [Buffer.from(name + '\0'), bytes]));
  return buildInImage({backend, cacheDirectory, builderImage: PROCESS_CONTROL_STARTUP_HOOK_BUILDER, allowNetwork, inspectOnly, buildResources, signal,
    name: '.NET process guest', suffix: 'process-guest.dll', source, files,
    script: 'set -e; csc=$(ls /usr/share/dotnet/sdk/*/Roslyn/bincore/csc.dll | head -n 1); refs=$(ls -d /usr/share/dotnet/packs/Microsoft.NETCore.App.Ref/8.*/ref/net8.0 | head -n 1); for ref in "$refs"/*.dll; do echo "-reference:$ref"; done > /work/refs.rsp; dotnet "$csc" -nologo -noconfig -nostdlib -deterministic -optimize -warnaserror -unsafe -target:exe -main:Worlds.ProcessGuest.Program @/work/refs.rsp -out:/work/Worlds.ProcessGuest.dll /work/dotnet-process-guest.cs /work/dotnet-module-rewriter.cs /work/dotnet-module-controls.cs; cp /work/Worlds.ProcessGuest.dll /work/out'});
}

export const inspectDotnetProcessGuest = options => buildDotnetProcessGuest({...options,inspectOnly:true,allowNetwork:false});
