import fs from 'node:fs/promises';
import {buildInImage, PROCESS_CONTROL_AGENT_BUILDER} from '@thewrkr/worlds-worker/process/process-control-agent';
import {WORLD_ROOT} from '@thewrkr/worlds-worker/process/process-world-runtime';

/**
 * The JVM module adapter's installer: a java agent (mechanism
 * bytecode-redirect, instrumentation/jvm-module/) that rewrites exactly the
 * admitted call sites as their classes load and, in a Spring Boot
 * application, replaces the bean of a cut interface (instrumentation/
 * jvm-module-spring/, compiled against stand-ins of the Spring interfaces
 * it uses, so the guest carries no Spring jar). It answers from the guest
 * control runtime (Controls.java, the reference runtime in Java). Every
 * other call of a cut operation in an application class it counts as an
 * escape and performs unchanged (see ModuleAgent). Discovery
 * is intake's module-tier/jvm.mjs, whose open-finding codes this manifest declares.
 */
const guest = name => new URL(`../instrumentation/${name}`, import.meta.url);
/** The guest control runtime, which the conformance vectors run against. */
export const JVM_MODULE_RUNTIME_SOURCES = Object.freeze(['Json.java', 'Controls.java'].map(name => guest(`jvm-module/${name}`)));
const AGENT_SOURCES = Object.freeze([...JVM_MODULE_RUNTIME_SOURCES, ...['ClassFile.java', 'Convert.java', 'ModuleAgent.java'].map(name => guest(`jvm-module/${name}`))]);
const SPRING_SOURCE = guest('jvm-module-spring/WorldsBeanOverride.java');
const SPRING_STUBS = Object.freeze([
  'BeanFactoryPostProcessor.java', 'ConfigurableListableBeanFactory.java',
  'BeanDefinitionRegistry.java', 'ApplicationContextInitializer.java',
  'ConfigurableApplicationContext.java', 'ConfigurableEnvironment.java',
  'MutablePropertySources.java', 'PropertySource.java', 'PropertySources.java',
].map(name => guest(`jvm-module-spring/stubs/${name}`)));
export const JVM_MODULE_AGENT_BUILDER = PROCESS_CONTROL_AGENT_BUILDER;
/** The jar's name in the world directory; its manifest puts itself on the boot class path by this relative name. */
export const JVM_MODULE_AGENT_FILE = 'jvm-module-agent.jar';
export const JVM_MODULE_AGENT_MANIFEST = `Premain-Class: worlds.module.ModuleAgent\nBoot-Class-Path: ${JVM_MODULE_AGENT_FILE}\n`;
/** Compiles the agent in the build directory (the sources at their instrumentation/ paths): classes/ and resources/ make the jar. */
export const JVM_MODULE_AGENT_SCRIPT = [
  'mkdir -p classes stubs spring resources/worlds/spring',
  'javac --release 11 -Xlint:all -Werror -d classes jvm-module/*.java',
  'javac --release 11 -d stubs jvm-module-spring/stubs/*.java',
  'javac --release 11 -Xlint:all -Werror -cp classes:stubs -d spring jvm-module-spring/WorldsBeanOverride.java',
  // Stored under another name so no class loader can load it from the boot class path: the agent defines it into Spring's loader.
  'cp spring/worlds/spring/WorldsBeanOverride.class resources/worlds/spring/WorldsBeanOverride.bytes',
].join('; ');

/** Every guest source with its path under instrumentation/. */
export async function jvmModuleAgentSources() {
  const relative = url => url.pathname.slice(url.pathname.indexOf('/instrumentation/') + '/instrumentation/'.length);
  return Promise.all([...AGENT_SOURCES, SPRING_SOURCE, ...SPRING_STUBS].map(async url => ({path: relative(url), bytes: await fs.readFile(url)})));
}

/** Builds (or reuses) the module agent jar: {path, digest}. */
export async function buildJvmModuleAgent({backend, cacheDirectory, builderImage = JVM_MODULE_AGENT_BUILDER, allowNetwork = false, signal}) {
  const sources = (await jvmModuleAgentSources()).sort((left, right) => left.path < right.path ? -1 : 1);
  return buildInImage({backend, cacheDirectory, builderImage, allowNetwork, signal, name: 'JVM module agent', suffix: 'module-agent.jar',
    source: Buffer.concat(sources.flatMap(item => [Buffer.from(`${item.path}\0`), item.bytes])),
    files: {...Object.fromEntries(sources.map(item => [item.path, item.bytes])), 'manifest.txt': JVM_MODULE_AGENT_MANIFEST},
    script: `set -e; ${JVM_MODULE_AGENT_SCRIPT}; jar --create --file /work/out --manifest /work/manifest.txt -C classes . -C resources .`});
}

/** Every open-finding code discovery can give a candidate (intake's module-tier/jvm.mjs); the manifest declares exactly these. */
export const JVM_OPEN_FINDINGS = Object.freeze({
  'jvm-method-reference': 'A method reference compiles to an invokedynamic the guest does not answer: a call through it runs the real code and is counted as an escape (a serializable one is not observed), never a proven call site.',
  'kotlin-extension-call': 'The repository declares an extension function of this type with this name; an extension call compiles to a static call of its declaring file, not of the type.',
  'kotlin-suspend-call': 'A Kotlin suspend function is called; the guest cannot answer a coroutine call.',
  'kotlin-scope-function': 'The receiver is used with with/apply/run, whose implicit calls are not proven call sites.',
  'kotlin-property-access': 'A property of the type is read; a Kotlin property read compiles to a getter call the guest does not redirect.',
  'jvm-spring-unproven-bean': 'The repository registers several Spring beans of this type; which one is injected depends on qualifiers discovery does not resolve.',
  'jvm-package-directory': 'The importer\'s package is not its directory, so the guest cannot tie its classes to this source file.',
  'jvm-anchor-limit': 'The importer calls this boundary at more lines than an inventory anchors; the lines over the limit are not anchored.',
});

export const jvmModuleAdapter = Object.freeze({
  manifest: Object.freeze({
    kind: 'WorldsModuleAdapterManifest', version: 1, id: 'jvm-module', adapterVersion: '1.0.0', language: 'jvm', mechanism: 'bytecode-redirect',
    sourceExtensions: Object.freeze(['.java', '.kt']), entryHooks: Object.freeze(['javaagent']),
    bindingForms: Object.freeze([
      Object.freeze({code: 'typed-receiver-method-call', detail: 'A call v.m(...) on a field, constructor or method parameter, typed local, Java var or Kotlin val initialised by a constructor, or Kotlin constructor property declared with a repository or library type.'}),
      Object.freeze({code: 'static-method-call', detail: 'A call Type.m(...) of a static method, a Kotlin object or companion member, or a Java static import, of a repository or library type.'}),
      Object.freeze({code: 'kotlin-top-level-function-call', detail: 'A call f(...) of a Kotlin top-level function another repository file declares.'}),
      Object.freeze({code: 'spring-bean', detail: 'The one Spring bean of a cut interface (a stereotyped implementation or a @Bean method) is replaced as a whole before the context creates it.'}),
    ]),
    operationModes: Object.freeze(['async', 'sync']), portKinds: Object.freeze(['boundary', 'clock', 'identity', 'queue', 'state']),
    openFindings: Object.freeze(Object.entries(JVM_OPEN_FINDINGS).map(([code, detail]) => Object.freeze({code, detail}))),
    conformance: Object.freeze(['control-runtime']),
  }),
  implementationFiles: Object.freeze([new URL(import.meta.url), new URL('../process/process-control-agent.mjs', import.meta.url), new URL('../jvm/jvm-source-authority.mjs', import.meta.url), new URL('../jvm/jvm-module-selectors.mjs', import.meta.url), guest('WorldsJavaSource.java'), guest('jvm-module/CompiledCalls.java'), ...AGENT_SOURCES, SPRING_SOURCE, ...SPRING_STUBS]),
  /** The files and launcher arguments a run adds: the agent jar in the world directory and its -javaagent option. */
  async runtimeGuest({backend, cacheDirectory, allowNetwork = false, signal}) {
    const agent = await buildJvmModuleAgent({backend, cacheDirectory, allowNetwork, signal});
    return Object.freeze({kind: 'java-agent', digest: agent.digest, env: Object.freeze({}),
      files: Object.freeze([Object.freeze({name: JVM_MODULE_AGENT_FILE, path: agent.path})]), arguments: Object.freeze([`-javaagent:${WORLD_ROOT}/${JVM_MODULE_AGENT_FILE}`])});
  },
});
