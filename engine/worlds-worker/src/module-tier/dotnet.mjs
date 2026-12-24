import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {embeddedFileBuildCommands} from '@thewrkr/worlds-worker/build/embedded-file-build-commands';

/**
 * The .NET module adapter's installer: the startup-hook guest
 * (instrumentation/dotnet-module-guest.cs with the guest control runtime
 * dotnet-module-controls.cs), built with the program's own SDK image, no
 * NuGet packages. After `dotnet publish` the same assembly runs once as a
 * build step (dotnet-module-rewriter.cs) that re-finds every anchored call in
 * the compiled IL through the portable PDB: a cut whose anchors register its
 * service interface in the generic host is left to the hook, which replaces
 * the registration with a DispatchProxy when the host is built (di-override);
 * every other cut has its call instructions redirected to static bridges
 * (call-site-redirect). The runtime image carries the hook
 * (DOTNET_STARTUP_HOOKS) and the rewrite manifest; the world adds the plan.
 * Discovery is intake's module-tier/dotnet.mjs.
 */
export const DOTNET_MODULE_SOURCES = Object.freeze({
  controls: new URL('../instrumentation/dotnet-module-controls.cs', import.meta.url),
  guest: new URL('../instrumentation/dotnet-module-guest.cs', import.meta.url),
  rewriter: new URL('../instrumentation/dotnet-module-rewriter.cs', import.meta.url),
  vectors: new URL('../instrumentation/dotnet-module-vectors.cs', import.meta.url),
});
export const DOTNET_MODULE_TIER_LABEL = 'dev.worlds.dotnet-module-tier';
export const DOTNET_MODULE_GUEST_ASSEMBLY = 'Worlds.ModuleGuest';
const GUEST_ROOT = '/tmp/pw-dotnet-module-guest';

/** The guest project: the startup hook, the build-time rewriter and the control runtime, for one target framework. */
export function dotnetModuleGuestProject(framework = 'net8.0') {
  if (!/^net[1-9][0-9]*\.[0-9]+$/u.test(framework)) throw new Error('The .NET module guest needs a literal target framework');
  return [
    {name: `${DOTNET_MODULE_GUEST_ASSEMBLY}.csproj`, content: project({framework, assembly: DOTNET_MODULE_GUEST_ASSEMBLY, aspnet: true, startup: 'Worlds.ModuleGuest.Program'})},
    {name: 'dotnet-module-controls.cs', content: readFileSync(DOTNET_MODULE_SOURCES.controls)},
    {name: 'dotnet-module-guest.cs', content: readFileSync(DOTNET_MODULE_SOURCES.guest)},
    {name: 'dotnet-module-rewriter.cs', content: readFileSync(DOTNET_MODULE_SOURCES.rewriter)},
  ];
}

/** The conformance runner: the control runtime and the vector interpreter. */
export function dotnetModuleVectorProject(framework = 'net8.0') {
  return [
    {name: 'Worlds.ModuleVectors.csproj', content: project({framework, assembly: 'Worlds.ModuleVectors', aspnet: false, startup: 'Worlds.ModuleGuest.Vectors.Program'})},
    {name: 'dotnet-module-controls.cs', content: readFileSync(DOTNET_MODULE_SOURCES.controls)},
    {name: 'dotnet-module-vectors.cs', content: readFileSync(DOTNET_MODULE_SOURCES.vectors)},
  ];
}

function project({framework, assembly, aspnet, startup}) {
  return ['<Project Sdk="Microsoft.NET.Sdk">', '  <PropertyGroup>', '    <OutputType>Exe</OutputType>', `    <TargetFramework>${framework}</TargetFramework>`, `    <AssemblyName>${assembly}</AssemblyName>`,
    '    <Nullable>enable</Nullable>', '    <LangVersion>10</LangVersion>', '    <ImplicitUsings>disable</ImplicitUsings>', '    <UseAppHost>false</UseAppHost>', '    <TreatWarningsAsErrors>true</TreatWarningsAsErrors>',
    '    <Deterministic>true</Deterministic>', `    <StartupObject>${startup}</StartupObject>`, '  </PropertyGroup>',
    ...(aspnet ? ['  <ItemGroup>', '    <FrameworkReference Include="Microsoft.AspNetCore.App" />', '  </ItemGroup>'] : []), '</Project>', ''].join('\n');
}

const cutBody = cuts => cuts.map(cut => ({candidateId: cut.candidateId, controlId: cut.controlId, operations: cut.operations, coordinate: cut.coordinate, anchors: cut.anchors.map(item => ({path: item.path, startLine: item.startLine, endLine: item.endLine}))}));

export const dotnetModuleAdapter = Object.freeze({
  manifest: Object.freeze({
    kind: 'WorldsModuleAdapterManifest', version: 1, id: 'dotnet-module', adapterVersion: '1.0.0', language: 'dotnet', mechanism: 'startup-hook',
    sourceExtensions: Object.freeze(['.cs']), entryHooks: Object.freeze(['dotnet-startup-hooks']),
    bindingForms: Object.freeze([
      Object.freeze({code: 'container-service', detail: 'A service interface registered in the generic host (Add{Singleton,Scoped,Transient}<IService, ...>, TryAdd*, typeof) and called from one importer on receivers the container injects; the hook replaces the registration with a proxy when the host is built.'}),
      Object.freeze({code: 'extension-method-call', detail: 'A call x.Method(...) of an extension method declared by a repository static class; its compiled call is redirected to a bridge.'}),
      Object.freeze({code: 'static-method-call', detail: 'A call Type.Method(...) (or through using static) of a static method of a repository type; its compiled call is redirected to a bridge.'}),
      Object.freeze({code: 'typed-receiver-method-call', detail: 'A call x.Method(...) on a field, property, parameter or local declared with a repository class or interface, or on new Type(...); its compiled call/callvirt is redirected to a bridge.'}),
    ]),
    operationModes: Object.freeze(['async', 'sync']), portKinds: Object.freeze(['boundary', 'clock', 'identity', 'queue', 'state']),
    openFindings: Object.freeze([
      Object.freeze({code: 'dotnet-anchor-limit', detail: 'The type is called on more lines of the importer than a cut can name.'}),
      Object.freeze({code: 'dotnet-byref-parameter', detail: 'The method takes a ref, out or in parameter, which a controlled answer cannot write through.'}),
      Object.freeze({code: 'dotnet-delegate-value', detail: 'A method group used as a delegate value is not a redirectable call site.'}),
      Object.freeze({code: 'dotnet-generic-method', detail: 'Generic method instantiations are not redirected.'}),
      Object.freeze({code: 'dotnet-generic-type', detail: 'Calls on generic type instances are not redirected.'}),
      Object.freeze({code: 'dotnet-inherited-member', detail: 'The method is declared by a base type, so the compiled call names that type rather than the one called.'}),
      Object.freeze({code: 'dotnet-reflection', detail: 'The method is reached through reflection, which is not a redirectable call site.'}),
      Object.freeze({code: 'dotnet-value-type-receiver', detail: 'Instance calls on a value-type receiver are not redirected.'}),
    ]),
    conformance: Object.freeze(['control-runtime']),
  }),
  implementationFiles: Object.freeze([new URL(import.meta.url), DOTNET_MODULE_SOURCES.controls, DOTNET_MODULE_SOURCES.guest, DOTNET_MODULE_SOURCES.rewriter]),
  /**
   * The SDK build stage: publish `project` to /out, build the guest for the
   * same framework, install the cuts into /out and add the hook assembly.
   */
  buildStages({cuts, sdkImage, project, restore, framework}) {
    if (typeof sdkImage !== 'string' || !/^mcr\.microsoft\.com\/dotnet\/sdk:[1-9][0-9]*\.0-alpine$/u.test(sdkImage) || typeof project !== 'string' || !/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*\.csproj$/u.test(project)
      || typeof restore !== 'string' || !restore.startsWith('dotnet restore ') || !Array.isArray(cuts) || !cuts.length)
      throw new Error('.NET module tier build needs the SDK image, the project, its restore command and at least one cut');
    const files = [...dotnetModuleGuestProject(framework), {name: 'cuts.json', content: JSON.stringify(cutBody(cuts))}];
    return [
      `FROM ${sdkImage} AS build`, 'WORKDIR /src', 'COPY . .',
      `RUN ${restore} && dotnet publish --no-restore -c Release -o /out ${project}`,
      `RUN mkdir -p ${GUEST_ROOT}`,
      ...files.flatMap(file => embeddedFileBuildCommands({file: `${GUEST_ROOT}/${file.name}`, content: file.content})),
      `RUN dotnet publish -c Release -o ${GUEST_ROOT}/out ${GUEST_ROOT}/${DOTNET_MODULE_GUEST_ASSEMBLY}.csproj && dotnet ${GUEST_ROOT}/out/${DOTNET_MODULE_GUEST_ASSEMBLY}.dll rewrite ${GUEST_ROOT}/cuts.json /out && cp ${GUEST_ROOT}/out/${DOTNET_MODULE_GUEST_ASSEMBLY}.dll /out/`,
    ];
  },
  /** Runtime-stage lines: the startup hook and the label naming the installer and the exact cuts built in. */
  runtimeStage(cuts, appDirectory = '/app') { return [`ENV DOTNET_STARTUP_HOOKS=${appDirectory}/${DOTNET_MODULE_GUEST_ASSEMBLY}.dll`, this.buildLabel(cuts)]; },
  buildLabel(cuts) { return `LABEL ${DOTNET_MODULE_TIER_LABEL}="${dotnetModuleBuildDigest(cuts)}"`; },
  buildDigest: cuts => dotnetModuleBuildDigest(cuts),
  label: DOTNET_MODULE_TIER_LABEL,
});

function dotnetModuleBuildDigest(cuts) {
  const hash = createHash('sha256');
  for (const file of [DOTNET_MODULE_SOURCES.controls, DOTNET_MODULE_SOURCES.guest, DOTNET_MODULE_SOURCES.rewriter]) hash.update(readFileSync(file)).update('\0');
  hash.update(JSON.stringify(cuts.map(cut => [cut.candidateId, cut.controlId, cut.operations, cut.coordinate, cut.anchors.map(item => [item.path, item.startLine, item.endLine])])));
  return `sha256:${hash.digest('hex')}`;
}
