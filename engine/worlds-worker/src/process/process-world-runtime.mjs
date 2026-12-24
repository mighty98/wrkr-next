import fs from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';
import {assuranceDigest} from '@thewrkr/worlds-contracts/assurance-json';
import {initialProcessControlState, parseProcessControlState, processControlEnvironment} from '@thewrkr/worlds-contracts/process-controls';
import {validateProcessObservation} from '@thewrkr/worlds-contracts/process-world';
import {sealWorldExecutionReceipt} from '@thewrkr/worlds-contracts/world-receipt';
import {buildProcessControlShim} from '@thewrkr/worlds-worker/process/process-control-shim';
import {buildProcessControlAgent, buildProcessControlStartupHook} from '@thewrkr/worlds-worker/process/process-control-agent';
import {goProcessControlGuest} from '@thewrkr/worlds-worker/go/go-process-control';
import {dotnetGuidRuntimeGuest} from '@thewrkr/worlds-worker/dotnet/dotnet-process-guest';
import {MODULE_GUEST_AUDIT_PATH} from '@thewrkr/worlds-contracts/module-tier';
import {collectModuleTierRun, writeModuleTierFiles} from '@thewrkr/worlds-worker/module/module-tier-runtime';
import {admitOwnerContainerDelivery, ownerDeliveryExpectedDigests} from '@thewrkr/worlds-contracts/owner-container-delivery';

/**
 * Runs one admitted process world in an owned container: supplies argv, env,
 * stdin and files only as admitted cuts, preloads the clock/random guest,
 * then observes exit status, both output streams and the filesystem
 * write-diff, and seals the execution receipt from what actually happened.
 * The world runs twice; different observations mean something uncontrolled
 * reached the result, and the world is refused rather than certified.
 *
 * A composed world also has a network tier: `openNetwork(name)` opens a fresh
 * network world for each run, the process joins the world's network
 * namespace with the CA trust it hands back (and `prepare`, when given, runs
 * on the created container before it starts), and what its gateway saw is
 * collected after the process ends. Runs whose outside calls differ are
 * refused too.
 *
 * A module tier (`moduleTier`, from prepareModuleTierRun) adds its guest
 * plan, env and files to the world; after the process ends the receipt is
 * sealed from the audit its guest wrote. Runs whose module receipts differ
 * are refused as well.
 *
 * A storage world (`storage`) is opened once and seeded; before each run its
 * engines are reset to the seeded snapshot (and join the run's network world
 * when there is one), the process gets their bindings, and after the run the
 * commands they served and the state they ended in are collected. Runs whose
 * data stores saw different commands or ended differently are refused.
 */
export const WORLD_ROOT = '/worlds-world';
const RESERVED_ENV = /^(?:LD_|DYLD_|WORLDS_)/u;
const CONTENT_LIMIT = 64 * 1024;
const FILE_LIMIT = 4 * 1024 * 1024;
/** Paths a language runtime itself writes on every run; excluded from the write-diff and listed in the evidence. */
const RUNTIME_WRITES = Object.freeze({jvm: [/^\/tmp\/hsperfdata_[^/]+(?:\/\d+)?$/u], dotnet: [/^\/tmp\/(?:clr-debug-pipe|dotnet-diagnostic)-[^/]+$/u, /^\/tmp\/\.dotnet(?:\/.*)?$/u]});
const RUNTIME_ENV = Object.freeze({python: {PYTHONDONTWRITEBYTECODE: '1'}, dotnet: {DOTNET_CLI_TELEMETRY_OPTOUT: '1', DOTNET_EnableDiagnostics: '0'}});

/**
 * The OpenSSL RAND provider guest, for runtimes whose cryptographic
 * randomness comes from an OpenSSL DRBG (Node's bundled OpenSSL 3, .NET's
 * system one). OPENSSL_CONF loads it as the library's DRBG; it draws from the
 * preloaded guest's getrandom and records itself when it loads. .NET loads
 * OpenSSL only on first use, so its guest also carries the startup hook that
 * loads OpenSSL before the program runs (`eagerLoad`).
 */
export function opensslRuntimeGuest(shim, {startupHook = null, imageEnv = []} = {}) {
  if (!shim?.openssl) return null;
  const config = ['openssl_conf = worlds_init', 'nodejs_conf = worlds_init', '', '[worlds_init]', 'providers = worlds_providers', 'random = worlds_random', '',
    '[worlds_providers]', 'default = worlds_default', 'worlds = worlds_provider', '', '[worlds_default]', 'activate = 1', '',
    '[worlds_provider]', `module = ${WORLD_ROOT}/openssl-rand.so`, 'activate = 1', '', '[worlds_random]', 'random = WORLDS', 'properties = provider=worlds', ''].join('\n');
  const hooks = startupHook ? imageOption(imageEnv, 'DOTNET_STARTUP_HOOKS', `${WORLD_ROOT}/WorldsStartupHook.dll`, ':') : null;
  return Object.freeze({kind: 'openssl-rand-provider', digest: assuranceDigest({provider: shim.openssl.digest, config, ...(startupHook ? {startupHook: startupHook.digest, hooks} : {})}), preloaded: true, monotonic: false,
    eagerLoad: startupHook ? 'dotnet-startup-hook' : null,
    env: Object.freeze({OPENSSL_CONF: `${WORLD_ROOT}/openssl.cnf`, ...(startupHook ? {DOTNET_STARTUP_HOOKS: hooks} : {})}),
    files: Object.freeze([{name: 'openssl-rand.so', path: shim.openssl.path}, {name: 'openssl.cnf', content: config}, ...(startupHook ? [{name: 'WorldsStartupHook.dll', path: startupHook.path}] : [])])});
}

/**
 * The Node crypto guest, for a Node whose OpenSSL predates 3 and so cannot
 * load the provider: a module preloaded through NODE_OPTIONS that answers the
 * JavaScript crypto entry points from the world stream (see
 * instrumentation/process-control-node-crypto.cjs). Key generation,
 * Diffie-Hellman and TLS stay inside OpenSSL's unseeded DRBG, so a random cut
 * whose discovered operations include them is not installed by this guest.
 */
export const NODE_CRYPTO_GUEST_SOURCE = new URL('../instrumentation/process-control-node-crypto.cjs', import.meta.url);
export const NODE_CRYPTO_UNANSWERED = Object.freeze(['createDiffieHellman', 'createECDH', 'diffieHellman', 'generateKey', 'generateKeyPair', 'generateKeyPairSync', 'generateKeySync', 'generatePrime', 'generatePrimeSync', 'getDiffieHellman']);
export async function nodeCryptoRuntimeGuest({imageEnv = []} = {}) {
  const bytes = await fs.readFile(NODE_CRYPTO_GUEST_SOURCE);
  const options = imageOption(imageEnv, 'NODE_OPTIONS', `--require ${WORLD_ROOT}/node-crypto.cjs`, ' ');
  return Object.freeze({kind: 'node-crypto-preload', digest: assuranceDigest({guest: `sha256:${createHash('sha256').update(bytes).digest('hex')}`, options}), preloaded: true, monotonic: false,
    env: Object.freeze({NODE_OPTIONS: options}), files: Object.freeze([{name: 'node-crypto.cjs', path: fileURLToPath(NODE_CRYPTO_GUEST_SOURCE)}]), unanswered: NODE_CRYPTO_UNANSWERED});
}

/**
 * The runtime guest for the Node an image runs: the OpenSSL provider when its
 * OpenSSL loads providers (3 and later), the Node crypto guest otherwise. The
 * image's own `node` says which, once, before the world runs.
 */
export async function ecmascriptRuntimeGuest({backend, image, shim, imageEnv = [], signal}) {
  if (!shim?.openssl) return null;
  const version = (await backend.run(['run', '--rm', '--name', `pw-assurance-node-openssl-${randomUUID()}`, '--network', 'none', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--entrypoint', 'node', image, '-p', 'process.versions.openssl'], {signal})).trim();
  const major = /^(\d+)\./u.exec(version)?.[1];
  return major !== undefined && Number(major) >= 3 ? opensslRuntimeGuest(shim) : nodeCryptoRuntimeGuest({imageEnv});
}

/** The image's own setting of the option variable `name` followed by `value`, so both apply and the world's wins where they conflict. */
function imageOption(imageEnv, name, value, separator) {
  const own = (Array.isArray(imageEnv) ? imageEnv : []).findLast(entry => typeof entry === 'string' && entry.startsWith(`${name}=`))?.slice(name.length + 1);
  return own ? `${own}${separator}${value}` : value;
}

/**
 * The JVM guest: a java agent that redirects the program's System.nanoTime
 * call sites and java.util.Random's seed to the world, next to the preloaded
 * guest that answers the wall clock and /dev/random. ThreadLocalRandom and
 * SplittableRandom seed themselves from SecureRandom when asked to, which
 * reads the seeded random devices. It answers the monotonic cut itself.
 *
 * A command that starts `java` itself takes the agent as launcher arguments.
 * Any other launcher (a wrapper script, mvn, gradle, a native launcher) gets
 * it through JAVA_TOOL_OPTIONS, which every JVM it starts reads; the JVM then
 * announces the option on stderr, and the world removes exactly that notice
 * from what it observes. Either way the cut is installed only when the agent
 * recorded itself.
 */
export function jvmRuntimeGuest(agent, {invocation = null, imageEnv = []} = {}) {
  if (!agent) return null;
  const options = [`-javaagent:${WORLD_ROOT}/jvm-agent.jar`, '-Djava.util.secureRandomSeed=true'];
  const base = {kind: 'java-agent', digest: agent.digest, preloaded: true, monotonic: true, files: Object.freeze([{name: 'jvm-agent.jar', path: agent.path}])};
  if (invocation === null || javaLauncher(invocation) >= 0) return Object.freeze({...base, attach: 'launcher-arguments', env: Object.freeze({}), arguments: Object.freeze(options)});
  const value = imageOption(imageEnv, 'JAVA_TOOL_OPTIONS', options.join(' '), ' ');
  return Object.freeze({...base, attach: 'java-tool-options', env: Object.freeze({JAVA_TOOL_OPTIONS: value}), stderrNotices: Object.freeze([`Picked up JAVA_TOOL_OPTIONS: ${value}`])});
}
/** Index of the `java` launcher in an invocation, or -1. */
export function javaLauncher(invocation) { return invocation.findIndex(item => item === 'java' || item.endsWith('/java')); }

/**
 * The guests a process world of `language` installs into `imageConfig`'s
 * program: the preloaded guest, and the runtime guest of the entry's
 * language (the Go overlay the image was built with, the OpenSSL provider,
 * the java agent). The language is the entry's, so a program built from a
 * repository Dockerfile gets its language's guest too. A guest that cannot
 * be built is fatal only when an admitted clock or random cut needs it.
 * `invocation` is the command the guest attaches to (the java agent takes
 * launcher arguments or JAVA_TOOL_OPTIONS by it).
 */
export async function processWorldGuests({backend, cacheDirectory, language, image, imageConfig, mechanisms, invocation, inventory, admission, needsGuest, allowNetwork, inspectOnly = false, buildResources, signal}) {
  const build = async builder => {
    try { return await builder({backend, cacheDirectory, allowNetwork, inspectOnly, buildResources, signal}); }
    catch (error) { if (needsGuest || error?.code !== 'PROCESS_CONTROL_GUEST_UNAVAILABLE') throw error; return null; }
  };
  const shim = await build(buildProcessControlShim);
  const imageEnv = imageConfig?.Env ?? [];
  let runtimeGuest = language === 'go' ? goProcessControlGuest(imageConfig)
    : language === 'ecmascript' ? await ecmascriptRuntimeGuest({backend, image, shim, imageEnv, signal})
    // .NET eagerly loads its provider for runtime random APIs; the GUID guest additionally isolates application calls.
    : language === 'dotnet' ? opensslRuntimeGuest(shim, {startupHook: mechanisms?.random === 'runtime-random' ? await build(buildProcessControlStartupHook) : null, imageEnv})
    : language === 'jvm' ? jvmRuntimeGuest(await build(buildProcessControlAgent), {invocation, imageEnv}) : null;
  if (language === 'dotnet') runtimeGuest = await dotnetGuidRuntimeGuest({backend, cacheDirectory, image, imageConfig, invocation, inventory, admission, runtimeGuest, allowNetwork, inspectOnly, buildResources, signal});
  return {shim, runtimeGuest};
}

/**
 * A reviewed command (a service's image command, a repository command) with
 * its runtime guest's options: the
 * java agent after the `java` launcher, and Node's seed flag after `node`
 * when the world cuts randomness. A `sh -c` command whose script starts with
 * the launcher (optionally after `exec`) gets them inside its script. Returns
 * null when the image command can stay as it is; refuses when a guest needs
 * a launcher the command does not have.
 */
export function withRuntimeGuestOptions({language, command, runtimeArguments = [], randomSeed = null}) {
  const options = language === 'jvm' ? [...runtimeArguments] : language === 'ecmascript' && randomSeed !== null ? [`--random-seed=${(randomSeed % 0x7fffffff) + 1}`] : [];
  if (!options.length) return null;
  const launcher = language === 'jvm' ? 'java' : 'node';
  if (!Array.isArray(command) || !command.length) throw guestRefusal(`The image has no command to install the ${launcher} runtime guest into`);
  const direct = command.findIndex(item => item === launcher || item.endsWith(`/${launcher}`));
  if (direct >= 0 && !isShell(command[0])) return [...command.slice(0, direct + 1), ...options, ...command.slice(direct + 1)];
  if (command.length >= 3 && isShell(command[0]) && /^-[A-Za-z]*c[A-Za-z]*$/u.test(command[1])) {
    const script = command[2], match = new RegExp(`^(\\s*(?:exec\\s+)?)((?:\\S*/)?${launcher})(\\s)`, 'u').exec(script);
    if (match) return [command[0], command[1], `${match[1]}${match[2]} ${options.map(shellQuote).join(' ')}${script.slice(match[1].length + match[2].length)}`, ...command.slice(3)];
  }
  throw guestRefusal(`The command does not start with a ${launcher} launcher, so the ${language === 'jvm' ? 'java agent' : 'Node random seed'} that installs the world's ${language === 'jvm' ? 'clock and random' : 'random'} cuts cannot be passed to it`);
}

function isShell(executable) { return /^(?:sh|bash|dash|ash|zsh)$/u.test(path.posix.basename(executable)); }
function shellQuote(value) { return /^[A-Za-z0-9_@%+=:,./-]+$/u.test(value) ? value : `'${value.replaceAll("'", "'\"'\"'")}'`; }
function guestRefusal(message) { return Object.assign(new Error(message), {code: 'PROCESS_WORLD_GUEST_UNINSTALLABLE'}); }
function hasNodeSeedLaunch(launch, seed) {
  return Array.isArray(launch) && (launch[0] === 'node' || launch[0]?.endsWith('/node'))
    && launch[1] === `--random-seed=${(seed % 0x7fffffff) + 1}`;
}

/**
 * Refuses a world whose admitted runtime cuts have no runtime guest in the
 * image, naming why: a repository Dockerfile the Go overlay could not be
 * compiled into says so in its injection record.
 */
export function requireRuntimeGuest({inventory, admission, runtimeGuest, goProcessControl = null}) {
  if (runtimeGuest) return;
  const runtimeCut = admission.plan.cuts.some(cut => ['clock', 'random'].includes(inventory.candidates.find(candidate => candidate.id === cut.candidateId)?.coordinate.kind) && admission.mechanisms[cut.candidateId]?.startsWith('runtime-'));
  if (!runtimeCut) return;
  if (goProcessControl?.status === 'not-injected')
    throw Object.assign(new Error(`The Go process control guest could not be compiled into the repository's Dockerfile build, so its runtime clock and random cuts cannot be installed: ${goProcessControl.reason.message}`), {code: goProcessControl.reason.code});
  throw Object.assign(new Error('The program carries no runtime control guest, so its runtime clock and random cuts cannot be installed'), {code: 'PROCESS_WORLD_GUEST_UNINSTALLABLE'});
}

/** The argv that starts `entryPath` for its language inside the materialized image. */
export function processInvocation({language, sourceLanguage = language, entryPath, imageConfig, argv, randomSeed, wrap, runtimeArguments = []}) {
  if (!Array.isArray(argv) || argv.some(item => typeof item !== 'string' || item.includes('\0'))) throw new Error('Process world argv is invalid');
  if (language === 'python') return wrap(argv);
  if (language === 'ecmascript') return ['node', ...(randomSeed === null ? [] : [`--random-seed=${(randomSeed % 0x7fffffff) + 1}`]), entryPath, ...argv];
  if (language === 'ruby') return ['bundle', 'exec', 'ruby', entryPath, ...argv];
  if (language === 'php') return ['php', entryPath, ...argv];
  const entrypoint = Array.isArray(imageConfig?.Entrypoint) ? imageConfig.Entrypoint : [], command = Array.isArray(imageConfig?.Cmd) ? imageConfig.Cmd : [];
  if (language === 'container' && sourceLanguage === 'ecmascript' && randomSeed !== null) {
    // Dockerfile materialization is still a Node script world. The generic
    // container invocation would preserve CMD but silently omit V8's seed flag.
    // Bypass only the standard inherited Node image wrapper; any other wrapper
    // could alter or ignore the reviewed command and cannot prove this cut.
    const node = value => value === 'node' || value.endsWith('/node');
    const standardWrapper = entrypoint.length === 1 && ['docker-entrypoint.sh', '/usr/local/bin/docker-entrypoint.sh'].includes(entrypoint[0]);
    if (!(entrypoint.length === 0 || standardWrapper || entrypoint.length === 1 && node(entrypoint[0])))
      throw guestRefusal('The Dockerfile Node ENTRYPOINT cannot prove delivery of the reviewed random seed');
    const sourceCommand = entrypoint.length === 1 && node(entrypoint[0]) ? [...entrypoint, ...command] : [...command];
    if (!node(sourceCommand[0])) throw guestRefusal('The Dockerfile CMD does not directly launch Node');
    const matching = sourceCommand.flatMap((part, index) => part === entryPath || part.endsWith(`/${entryPath}`) ? [index] : []);
    // The reviewed script must be the command's direct entry, not an argument
    // to another script that happens to mention the same path.
    if (matching.length !== 1 || matching[0] !== 1) throw guestRefusal('The Dockerfile Node CMD does not directly launch the reviewed script');
    const reviewed = argv.length ? sourceCommand.slice(0, matching[0] + 1) : sourceCommand;
    return withRuntimeGuestOptions({language: 'ecmascript', command: [...reviewed, ...argv], randomSeed});
  }
  // A source-bound script proof runs the command retained from its committed
  // image. Reviewed argv follows that command; a separate command-world input
  // owns Docker's CMD-replacement semantics explicitly.
  if (language === 'container') {
    if (entrypoint.length) {
      if (!argv.length) return [...entrypoint, ...command];
      // ENTRYPOINT makes CMD default arguments. Preserve a CMD prefix only
      // when it contains the reviewed script itself (possibly after a runtime
      // launcher); the remaining CMD arguments are defaults replaced by argv.
      const matching = command.flatMap((part, index) => part === entryPath || part.endsWith(`/${entryPath}`) ? [index] : []);
      if (matching.length > 1) throw new Error('The image command contains the reviewed entry more than once');
      return [...entrypoint, ...(matching.length ? command.slice(0, matching[0] + 1) : []), ...argv];
    }
    if (command.length === 3 && ['/bin/sh', 'sh'].includes(command[0]) && ['-c', '-lc'].includes(command[1]) && argv.length)
      return [command[0], command[1], `${command[2]} "$@"`, 'worlds', ...argv];
    const configured = [...command, ...argv];
    if (!configured.length) throw new Error('The materialized image declares no command to run');
    return configured;
  }
  if (!entrypoint.length && !command.length) throw new Error('The materialized image declares no command to run');
  if (command.length === 3 && ['/bin/sh', 'sh'].includes(command[0]) && ['-c', '-lc'].includes(command[1])) return argv.length ? [...entrypoint, command[0], command[1], `${command[2]} "$@"`, 'worlds', ...argv] : [...entrypoint, ...command];
  const invocation = [...entrypoint, ...command, ...argv];
  // Runtime guest options follow the launcher itself; a command without one cannot take them.
  return withRuntimeGuestOptions({language, command: invocation, runtimeArguments}) ?? invocation;
}

/** Runs the world `runs` times and returns the observation, receipt and evidence of a world every run agreed on. */
export async function runProcessWorld(options) {
  if (typeof options.backend?.readStreams !== 'function') throw new Error('Process world requires an OCI backend that separates output streams');
  if (options.terminalPlan && typeof options.backend?.readTerminal !== 'function') throw new Error('Terminal world requires an OCI backend with exact interactive PTY observation');
  const {runs = 2} = options;
  if (!Number.isSafeInteger(runs) || runs < 1 || runs > 3) throw new Error('Process world runs must be 1 to 3');
  const results = [];
  for (let index = 0; index < runs; index += 1) results.push(await runOnce({...options, runIndex: index,
    onRunProgress: phase => options.onRunProgress?.({phase,runIndex:index})}));
  if(options.ownerDelivery){
    const expected=ownerDeliveryExpectedDigests(options.ownerDelivery,options.argv);
    for(const result of results){
      const receipt=result.deliveryReceipt;
      if(!receipt||receipt.caseDigest!==expected.caseDigest||receipt.image!==options.image||receipt.invocationDigest!==expected.invocationDigest
        ||JSON.stringify(receipt.environment)!==JSON.stringify(expected.environment)||JSON.stringify(receipt.files)!==JSON.stringify(expected.files)
        ||receipt.stdinDigest!==expected.stdinDigest||receipt.delivered.entry!==true||receipt.delivered.environment!==true||receipt.delivered.files!==true
        ||receipt.delivered.stdin!==(options.ownerDelivery.stdin===null?'absent':options.ownerDelivery.stdin===''?'zero-byte-stream':'host-write-complete')
        ||receipt.observationDigest!==result.observationDigest||receipt.observedRead!=='unknown'
        ||(options.terminalPlan ? JSON.stringify(receipt.terminalSize)!==JSON.stringify({rows:options.terminalPlan.rows,columns:options.terminalPlan.columns,source:'engine-create'}) : receipt.terminalSize!==undefined))
        throw new Error('An owner-declared input was not delivered to every fresh execution.');
    }
  }
  if (options.nativeContainerRandom) {
    const randomIds = new Set(options.admission.plan.cuts.filter(cut => options.inventory.candidates.find(candidate => candidate.id === cut.candidateId)?.coordinate.kind === 'random').map(cut => cut.candidateId));
    if (randomIds.size) {
      if (results.some(result => result.receipt.cuts.some(cut => randomIds.has(cut.candidateId) && (!cut.installed || cut.calls < 1))
          || result.receipt.escapes.some(escape => escape.coordinate.kind === 'random')))
        throw Object.assign(new Error('The container random cut did not observe an installed, exercised guest without random escapes in every run; native random control is unproven.'), {code: 'PROCESS_WORLD_NATIVE_RANDOM_UNCONTROLLED'});
      if (new Set(results.map(result => `${result.control?.randomCalls}:${result.control?.randomBytes}`)).size !== 1)
        throw Object.assign(new Error('The container random guest answered different draws in identical runs.'), {code: 'PROCESS_WORLD_NONDETERMINISTIC'});
    }
  }
  if (new Set(results.map(result => result.module?.receipt.digest ?? null)).size !== 1)
    throw Object.assign(new Error('The world is not deterministic: two identical runs made different calls to the module cuts. Something outside the admitted cuts reached the result.'), {code: 'PROCESS_WORLD_NONDETERMINISTIC'});
  if (new Set(results.map(result => result.network?.digest ?? null)).size !== 1)
    throw Object.assign(new Error('The world is not deterministic: two identical runs made different calls to outside services. Something outside the admitted cuts reached the result.'), {code: 'PROCESS_WORLD_NONDETERMINISTIC'});
  if (new Set(results.map(result => result.storage?.digest ?? null)).size !== 1)
    throw Object.assign(new Error('The world is not deterministic: two identical runs from the same seeded data stores sent different commands or left different data. Something outside the admitted cuts reached the result (an engine clock the world did not cut, such as DEFAULT now() without a wall clock cut, is one).'), {code: 'PROCESS_WORLD_NONDETERMINISTIC'});
  const digests = new Set(results.map(result => result.observationDigest));
  if (digests.size !== 1) {
    const [first, second] = results;
    throw Object.assign(new Error(`The world is not deterministic: two identical runs observed different results (${describeDifference(first.observation, second.observation)}). Something outside the admitted cuts reached the result.`), {code: 'PROCESS_WORLD_NONDETERMINISTIC', observations: results.map(result => result.observation)});
  }
  const result = results[0];
  return Object.freeze({...result, runs, ...(options.ownerDelivery?{deliveryReceipts:results.map(item=>item.deliveryReceipt)}:{})});
}

/**
 * The environment that installs an admitted process world's cuts: the plan's
 * env, the clock/random guest's settings, the runtime guest's env and the
 * preload. Shared by CLI process worlds and service worlds.
 */
export function processWorldEnvironment({inventory, admission, shim, runtimeGuest = null, moduleTier = null, language, extraEnvironment = {}}) {
  const plan = admission.plan;
  const candidates = new Map(inventory.candidates.map(candidate => [candidate.id, candidate]));
  const cuts = plan.cuts.map(cut => ({...cut, candidate: candidates.get(cut.candidateId)}));
  const coordinateCut = test => cuts.find(cut => test(cut.candidate.coordinate));
  for (const name of Object.keys(plan.inputs.env)) if (RESERVED_ENV.test(name) || Object.hasOwn(runtimeGuest?.env ?? {}, name) || Object.hasOwn(moduleTier?.env ?? {}, name)) throw new Error(`World env ${name} is reserved for the world itself`);
  const wallCut = coordinateCut(c => c.kind === 'clock' && c.source === 'wall'), monotonicCut = coordinateCut(c => c.kind === 'clock' && c.source === 'monotonic');
  const randomCuts = cuts.filter(cut => cut.candidate.coordinate.kind === 'random');
  const runtimeRandom = randomCuts.some(cut => cut.candidate.coordinate.source === 'runtime');
  // A preload-* cut needs the preloaded guest; a runtime-* cut needs the runtime guest, and the preloaded one under it unless the guest stands alone.
  const mechanisms = new Set(cuts.filter(cut => ['clock', 'random'].includes(cut.candidate.coordinate.kind)).map(cut => admission.mechanisms[cut.candidateId]));
  if ([...mechanisms].some(mechanism => mechanism.startsWith('runtime-')) && !runtimeGuest) throw new Error('Runtime clock and random cuts need the runtime control guest');
  if (!shim && ([...mechanisms].some(mechanism => mechanism.startsWith('preload-')) || (mechanisms.size && runtimeGuest?.preloaded))) throw new Error('Clock and random cuts need the process control guest');
  const controlled = Boolean(shim || runtimeGuest);
  const guest = controlled ? processControlEnvironment({statePath: `${WORLD_ROOT}/state`, clock: plan.clock, wall: Boolean(wallCut), monotonic: Boolean(monotonicCut), randomSeed: randomCuts.length ? plan.randomSeed : null, monotonicGuest: runtimeGuest?.monotonic ? 'runtime' : 'preload', runtimeRandom}) : null;
  const environment = {...(RUNTIME_ENV[language] ?? {}), ...extraEnvironment, ...plan.inputs.env, ...(guest ?? {}), ...(runtimeGuest?.env ?? {}), ...(moduleTier?.env ?? {}), ...(shim ? {LD_PRELOAD: `${WORLD_ROOT}/control.so`} : {})};
  return {cuts, environment, controlled, wallCut};
}

/** Writes the world directory a process world mounts at WORLD_ROOT: the guest state, the preloaded guest and the runtime guest's files. */
export async function stageWorldDirectory({directory, shim, runtimeGuest = null, moduleTier = null, controlled}) {
  const world = directory;
  await fs.mkdir(path.join(world, 'home'), {recursive: true});
  await fs.chmod(world, 0o777); await fs.chmod(path.join(world, 'home'), 0o777);
  if (controlled) { await fs.writeFile(path.join(world, 'state'), initialProcessControlState(), {mode: 0o666}); await fs.chmod(path.join(world, 'state'), 0o666); }
  if (shim) { await fs.copyFile(shim.path, path.join(world, 'control.so')); await fs.chmod(path.join(world, 'control.so'), 0o755); }
  if (moduleTier) await writeModuleTierFiles(moduleTier, world);
  for (const file of runtimeGuest?.files ?? []) {
    const target = path.join(world, file.name);
    if (file.path) await fs.copyFile(file.path, target); else await fs.writeFile(target, file.content);
    await fs.chmod(target, 0o644);
  }
}

/**
 * Lays the world's input files over the created container's working
 * directory. An input file supplies what the program reads; it never
 * replaces a file the image already has, and what the program then writes
 * is observed as the write-diff.
 */
export async function placeWorldFiles({backend, name, workdir, files, directory, signal}) {
  if (!files.length) return;
  await fs.mkdir(directory, {mode: 0o755});
  for (const file of files) {
    const target = path.join(directory, ...file.path.split('/'));
    await fs.mkdir(path.dirname(target), {recursive: true, mode: 0o755});
    await fs.writeFile(target, file.content, {flag: 'wx', mode: 0o644}); await fs.chmod(target, 0o644);
  }
  for (const file of files)
    if (await containerPath(backend, name, path.posix.join(workdir, file.path), signal) !== null) throw new Error(`World file ${file.path} would replace a file of the materialized program`);
  await backend.run(['cp', `${directory}/.`, `${name}:${workdir}`], {signal});
}

async function runOnce({backend, image, imageConfig, language, argv, inventory, admission, shim, runtimeGuest = null, workdir, timeoutMs, memoryMiB, cpus, createLease, openNetwork = null, storage = null, runIndex = 0, cacheDirectory, signal, extraEnvironment = {}, extractStreams = streams => streams, verifyEntry = null, moduleTier = null, terminalPlan = null, ownerDelivery = null, sourceBoundNodeSeed = false, onRunProgress}) {
  const report = phase => {try {onRunProgress?.(phase);} catch {/* Diagnostics cannot change process execution. */}};
  report('preparing');
  const plan = admission.plan;
  const {cuts, environment, controlled, wallCut} = processWorldEnvironment({inventory, admission, shim, runtimeGuest, moduleTier, language, extraEnvironment: {HOME: `${WORLD_ROOT}/home`, ...extraEnvironment}});
  const delivered=ownerDelivery===null?null:admitOwnerContainerDelivery(ownerDelivery);
  if(delivered){
    if(language!=='container'||plan.inputs.argv.length||Object.keys(plan.inputs.env).length||plan.inputs.stdin!==null||plan.inputs.files.length||plan.clock!==null||plan.randomSeed!==null)throw new Error('Owner delivery must remain separate from source-read process cuts.');
    if(terminalPlan&&delivered.stdin!==terminalPlan.steps.map(step=>step.send).join(''))throw new Error('Owner terminal sends differ from reviewed delivery.');
    if(workdir===WORLD_ROOT||workdir.startsWith(`${WORLD_ROOT}/`))throw new Error('Image working directory conflicts with the owned world directory.');
    for(const [name,value] of Object.entries(delivered.environment)){
      if(Object.hasOwn(environment,name))throw new Error(`Owner environment ${name} conflicts with an owned runtime setting.`);
      environment[name]=value;
    }
  }
  const suppliedFiles=delivered?.files??plan.inputs.files;
  const suppliedStdin=delivered?.stdin??plan.inputs.stdin;
  if (terminalPlan && Object.hasOwn(environment, 'TERM')) throw new Error('A terminal world owns TERM; the admitted environment cannot replace it');
  if (terminalPlan) environment.TERM = 'xterm-256color';
  const name = `pw-assurance-process-world-${randomUUID()}`;
  const stage = await fs.mkdtemp(path.join(cacheDirectory, 'process-world-'));
  let lease, opened = null, joined = null, preparation = null;
  try {
    const world = path.join(stage, 'world'), inputs = path.join(stage, 'inputs');
    await stageWorldDirectory({directory: world, shim, runtimeGuest, moduleTier, controlled});
    lease = await createLease(name);
    if (openNetwork) opened = await openNetwork(name);
    // A storage world's engines join a composed network world's network for this run, and are reset to their seeded state before it.
    if (storage && opened) { await storage.join(opened.internalNetwork); joined = opened.internalNetwork; }
    await storage?.beforeRun(runIndex);
    const launch = terminalPlan&&!delivered ? ['/bin/sh', '-c', 'stty cols "$1" rows "$2" || exit 97; shift 2; exec "$@"', 'worlds-terminal', String(terminalPlan.columns), String(terminalPlan.rows), ...argv] : argv;
    if (sourceBoundNodeSeed && !hasNodeSeedLaunch(launch, plan.randomSeed))
      throw guestRefusal('The launched Dockerfile Node process does not carry the reviewed random seed flag');
    let createdContainerId=null;
    if(delivered&&terminalPlan){
      if(opened||storage||lease.createArguments.length!==2||lease.createArguments[0]!=='--label'||typeof backend.createOwnedTerminalContainer!=='function')
        throw new Error('Owner terminal execution requires one isolated local Docker container with pre-start console sizing.');
      createdContainerId=await backend.createOwnedTerminalContainer({name,image,entry:launch,environment,workdir,memoryMiB,cpus,leaseLabel:lease.createArguments[1],rows:terminalPlan.rows,columns:terminalPlan.columns,signal});
    }else await backend.run(['create', ...lease.createArguments, ...(opened?.createArguments ?? []), ...(storage?.createArguments ?? []), '--name', name, ...(terminalPlan ? ['--interactive', '--tty'] : suppliedStdin !== null && suppliedStdin !== '' ? ['--interactive'] : []), '--network', opened?.network ?? storage?.network ?? 'none',
      ...Object.entries(environment).flatMap(([key, value]) => ['--env', `${key}=${value}`]), '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
      '--memory', `${memoryMiB}m`, '--memory-swap', `${memoryMiB}m`, '--cpus', String(cpus), '--pids-limit', '256', '--workdir', workdir, '--entrypoint', launch[0], image, ...launch.slice(1)], {signal});
    report('created');
    let deliveryReceipt=null;
    if(delivered){
      const actual=JSON.parse(await backend.run(['inspect','--format','{{json .}}',name],{signal,maxBuffer:1024*1024}));
      const executed=[actual.Path,...(actual.Args??[])];
      if(terminalPlan&&imageConfig?.Env!=null&&(!Array.isArray(imageConfig.Env)||imageConfig.Env.some(item=>typeof item!=='string'||item.indexOf('=')<1)))throw new Error('Image environment is invalid for owner terminal execution.');
      const expectedImageEnvironment=new Map((imageConfig?.Env??[]).map(item=>{const split=item.indexOf('=');return [item.slice(0,split),item.slice(split+1)];}));
      for(const [key,value] of Object.entries(environment))expectedImageEnvironment.set(key,value);
      if(actual.Image!==image||createdContainerId!==null&&actual.Id!==createdContainerId||JSON.stringify(executed)!==JSON.stringify(launch)||!Array.isArray(actual.Config?.Env)
        ||terminalPlan&&(!actual.Config?.Tty||!actual.Config?.OpenStdin||JSON.stringify(actual.HostConfig?.ConsoleSize)!==JSON.stringify([terminalPlan.rows,terminalPlan.columns])
          ||actual.HostConfig?.NetworkMode!=='none'||actual.HostConfig?.Memory!==memoryMiB*1024*1024
          ||actual.HostConfig?.MemorySwap!==memoryMiB*1024*1024||actual.HostConfig?.NanoCpus!==Math.round(cpus*1_000_000_000)||actual.HostConfig?.PidsLimit!==256
          ||[...expectedImageEnvironment].some(([key,value])=>actual.Config.Env.filter(item=>item.startsWith(`${key}=`)).length!==1||!actual.Config.Env.includes(`${key}=${value}`)))
        ||Object.entries(delivered.environment).some(([key,value])=>actual.Config.Env.filter(item=>item.startsWith(`${key}=`)).length!==1||!actual.Config.Env.includes(`${key}=${value}`)))throw new Error('Created container differs from the reviewed owner entry or environment.');
      const expected=ownerDeliveryExpectedDigests(delivered,launch);
      deliveryReceipt={kind:'OwnerContainerDeliveryReceipt',version:1,caseDigest:expected.caseDigest,image,containerId:actual.Id,
        invocationDigest:expected.invocationDigest,environment:expected.environment,files:expected.files,stdinDigest:expected.stdinDigest,
        delivered:{entry:true,environment:true,files:false,stdin:delivered.stdin===null?'absent':delivered.stdin===''?'zero-byte-stream':'pending'},observedRead:'unknown',
        ...(terminalPlan?{terminalSize:{rows:terminalPlan.rows,columns:terminalPlan.columns,source:'engine-create'}}:{})};
    }
    await opened?.prepare?.(name);
    if (verifyEntry) {
      const entry = await containerPath(backend, name, verifyEntry.path, signal);
      if (entry?.type !== 'file' || `sha256:${createHash('sha256').update(entry.bytes).digest('hex')}` !== verifyEntry.digest) throw new Error('Materialized entry differs from pinned source');
    }
    await backend.run(['cp', `${world}/.`, `${name}:${WORLD_ROOT}`], {signal});
    await placeWorldFiles({backend, name, workdir, files: suppliedFiles, directory: inputs, signal});
    if(deliveryReceipt){
      const allowed=new Set(delivered.files.flatMap(file=>{
        const parts=path.posix.join(workdir,file.path).split('/').filter(Boolean);
        return parts.map((_,index)=>`/${parts.slice(0,index+1).join('/')}`);
      }));
      const prestart=(await backend.run(['diff',name],{signal,maxBuffer:4*1024*1024})).split('\n').filter(Boolean);
      if(prestart.some(line=>!/^([ACD]) (\/.*)$/u.test(line)||(!line.slice(2).startsWith(`${WORLD_ROOT}/`)&&line.slice(2)!==WORLD_ROOT&&!allowed.has(line.slice(2)))))
        throw new Error('Owner input placement changed a path outside the reviewed files before the program started.');
      for(const file of delivered.files){
        const bytes=await containerFile(backend,name,path.posix.join(workdir,file.path),signal);
        if(!bytes.equals(Buffer.from(file.content,'utf8')))throw new Error(`Owner input file ${file.path} was not placed exactly.`);
      }
      deliveryReceipt.delivered.files=true;
    }
    preparation = await runtimeGuest?.prepare?.({name, directory: stage, signal});
    report('inputs-ready');
    const deadline = Date.now() + timeoutMs;
    let terminalRun = null;
    try {
      report('execution-requested');
      if (terminalPlan) {
        terminalRun = await backend.readTerminal(['start', '--attach', '--interactive', name], {steps: terminalPlan.steps, timeout: timeoutMs, maxBytes: 1024 * 1024, signal});
        if(deliveryReceipt&&terminalRun.inputWriteCompleted!==true)throw new Error('Owner terminal input was not fully written to the container attachment.');
      }
      else if (suppliedStdin !== null && suppliedStdin !== '') {
        const attached=await backend.readStreams(['start', '--attach', '--interactive', name], {input: Buffer.from(suppliedStdin, 'utf8'), anyExit: true, timeout: timeoutMs, maxBytes: 16 * 1024 * 1024});
        if(deliveryReceipt&&attached.inputWriteCompleted!==true)throw new Error('Owner standard input was not fully written to the container attachment.');
      }
      else { await backend.run(['start', name], {signal}); await backend.run(['wait', name], {signal, timeout: Math.max(1, deadline - Date.now())}); }
      if(deliveryReceipt&&delivered.stdin!==null)deliveryReceipt.delivered.stdin=delivered.stdin===''?'zero-byte-stream':'host-write-complete';
      report('execution-finished');
    } catch (error) {
      signal?.throwIfAborted();
      // A host/daemon timeout alone says nothing about the program. Observe a
      // still-running container after its deadline before classifying it.
      if (Date.now() >= deadline) {
        const terminal = await backend.run(['inspect', '--format', '{{json .State}}', name], {signal}).then(value => JSON.parse(value), () => null);
        if (terminal?.Running) throw Object.assign(new Error('The process exceeded its execution deadline.'), {code: 'PROCESS_WORLD_DEADLINE'});
      }
      throw error;
    }
    const state = JSON.parse(await backend.run(['inspect', '--format', '{{json .State}}', name], {signal}));
    if (state.Running || state.OOMKilled || state.Error || !Number.isSafeInteger(state.ExitCode)) throw Object.assign(new Error(`Process world did not finish cleanly: ${state.OOMKilled ? 'memory limit exceeded' : state.Error || 'invalid terminal state'}`), state.OOMKilled ? {code: 'PROCESS_WORLD_MEMORY'} : {});
    const streams = await backend.readStreams(['logs', name], {timeout: 60000, maxBytes: 1024 * 1024});
    if (terminalPlan && (!terminalRun?.stdout.equals(streams.stdout) || streams.stderr.length)) throw new Error('Retained PTY logs differ from the attached terminal transcript');
    if (terminalPlan && !Buffer.from(streams.stdout.toString('utf8'), 'utf8').equals(streams.stdout)) throw new Error('Terminal transcript is not exact UTF-8 text');
    const control = controlled ? parseProcessControlState(await containerFile(backend, name, `${WORLD_ROOT}/state`, signal)) : null;
    // The network tier checks its certificates covered every wall instant the clock cut answered.
    const network = opened ? await opened.collect({clock: wallCut ? plan.clock : null, wallAnswers: control?.wallAnswers ?? 0}) : null;
    const storageRun = storage ? await storage.afterRun(runIndex) : null;
    const writes = await writeDiff({backend, name, language, workdir, files: suppliedFiles, preparedFiles: preparation?.files ?? [], signal});
    // The notices a runtime prints because the world attached its guest are the world's, not the program's.
    const notices = new Set([...(runtimeGuest?.stderrNotices ?? []), ...(moduleTier?.stderrNotices ?? [])]);
    const stderr = streams.stderr.toString('utf8').split(/(?<=\n)/u).filter(line => !notices.has(line.replace(/\r?\n$/u, ''))).join('');
    const extracted = await extractStreams({stdout: streams.stdout.toString('utf8'), stderr});
    if (terminalPlan && (extracted.stdout !== streams.stdout.toString('utf8') || extracted.stderr !== '')) throw new Error('Terminal transcript was changed by stream extraction');
    const terminal = terminalPlan ? {kind: 'WorldsTerminalObservation', version: 1, planDigest: assuranceDigest(terminalPlan), outputDigest: assuranceDigest(extracted.stdout), steps: terminalRun.steps.map((step, index) => ({...step, sendDigest: assuranceDigest(terminalPlan.steps[index].send)}))} : null;
    const observation = validateProcessObservation({exitCode: state.ExitCode, stdout: extracted.stdout, stderr: extracted.stderr, writes, ...(terminal ? {terminal} : {})});
    const observationDigest = assuranceDigest(observation);
    if(deliveryReceipt)deliveryReceipt.observationDigest=observationDigest;
    const receipt = sealProcessWorldReceipt({inventory, admission, cuts, observation, control, workdir, runtimeGuest, launch, sourceBoundNodeSeed});
    report('observed');
    const counters = control === null ? null : {...control};
    const module = moduleTier ? collectModuleTierRun(moduleTier, (await containerPath(backend, name, MODULE_GUEST_AUDIT_PATH, signal))?.bytes ?? null) : null;
    return {observation, observationDigest, receipt, control: counters, network, storage: storageRun, module, ...(deliveryReceipt?{deliveryReceipt}:{}), ...(preparation ? {preparation: preparation.receipt} : {}), runtimeWrites: (RUNTIME_WRITES[language] ?? []).map(pattern => pattern.source)};
  } finally {
    report('cleanup-started');
    try { if (lease) await lease.close(); else await backend.run(['rm', '-f', name]).catch(() => {}); }
    finally { try { if (joined) await storage.leave(joined); await opened?.close(); } finally { await fs.rm(stage, {recursive: true, force: true}); } }
    report('cleaned');
  }
}

export function sealProcessWorldReceipt({inventory, admission, cuts, observation, control, workdir, runtimeGuest, launch = null, sourceBoundNodeSeed = false}) {
  const preloaded = control !== null && control.loads > 0;
  // A runtime guest is installed only when it recorded itself, and only over the preloaded guest it draws from.
  const runtime = runtimeGuest !== null && control !== null && control.runtimeLoads > 0 && (!runtimeGuest.preloaded || preloaded);
  // The runtime's internal randomness is cut only when the runtime itself recorded taking the world seed.
  const runtimeRandom = runtime && control.runtimeRandomLoads > 0;
  const installedBy = mechanism => mechanism === 'runtime-internal-random' ? runtimeRandom : mechanism.startsWith('runtime-') ? runtime : preloaded;
  const guestDigest = mechanism => mechanism.startsWith('runtime-') ? runtimeGuest?.digest ?? null : null;
  const digest = value => assuranceDigest(value);
  const absolute = file => file.startsWith('/') ? file : path.posix.join(workdir, file);
  const receipts = cuts.map(cut => {
    const coordinate = cut.candidate.coordinate;
    const base = {candidateId: cut.candidateId, mechanism: admission.mechanisms[cut.candidateId], calibration: null, unused: [], unexpected: []};
    if (coordinate.kind === 'process') {
      const value = coordinate.channel === 'argv' ? admission.plan.inputs.argv : coordinate.channel === 'env' ? admission.plan.inputs.env[coordinate.name] : coordinate.channel === 'stdin' ? admission.plan.inputs.stdin
        : coordinate.channel === 'exit' ? observation.exitCode : observation[coordinate.channel];
      const observed = ['stdout', 'stderr', 'exit'].includes(coordinate.channel);
      return {...base, basis: observed ? 'live' : 'synthetic', installed: true, calls: 1, evidenceDigest: digest(value)};
    }
    if (coordinate.kind === 'filesystem') {
      if (coordinate.access === 'write') {
        const write = observation.writes.find(item => item.path === absolute(coordinate.path));
        return {...base, basis: 'live', installed: true, calls: write ? 1 : 0, evidenceDigest: write ? digest(write) : null};
      }
      const file = admission.plan.inputs.files.find(item => item.path === coordinate.path);
      return {...base, basis: 'synthetic', installed: true, calls: 1, evidenceDigest: digest(file.content)};
    }
    // A runtime guest that cannot answer one of the cut's discovered operations does not install it.
    const unanswered = base.mechanism.startsWith('runtime-') && cut.candidate.operations.some(operation => runtimeGuest?.unanswered?.includes(operation));
    const seededNodeLaunch = !sourceBoundNodeSeed || coordinate.kind !== 'random' || coordinate.source !== 'pseudo'
      || hasNodeSeedLaunch(launch, admission.plan.randomSeed);
    const installed = installedBy(base.mechanism) && !unanswered && seededNodeLaunch, guest = guestDigest(base.mechanism);
    if (coordinate.kind === 'clock') {
      // The reads a guest answered from the cut.
      const reads = coordinate.source === 'wall' ? control?.wallAnswers ?? 0 : control?.monotonicAnswers ?? 0;
      return {...base, basis: 'synthetic', installed, calls: installed ? reads : 0, evidenceDigest: installed ? digest({clock: admission.plan.clock, reads, ...(guest ? {guest} : {})}) : null};
    }
    if (coordinate.source === 'runtime') {
      // The draws of program goroutines the runtime answered from their lineage streams.
      const calls = control?.runtimeRandomAnswers ?? 0;
      return {...base, basis: 'synthetic', installed, calls: installed ? calls : 0, evidenceDigest: installed ? digest({seed: admission.plan.randomSeed, source: 'runtime', calls, draws: control.runtimeRandomDraws, guest}) : null};
    }
    // Random counters aggregate the world; the application GUID guest has its own seeded stream.
    const calls = (control?.randomCalls ?? 0);
    return {...base, basis: 'synthetic', installed, calls: installed ? calls : 0, evidenceDigest: installed ? digest({seed: admission.plan.randomSeed, calls, bytes: control.randomBytes, ...(guest ? {guest} : {})}) : null};
  });
  const escapes = [];
  const cut = kind => cuts.some(item => item.candidate.coordinate.kind === kind.kind && (kind.source === undefined || item.candidate.coordinate.source === kind.source));
  if (control !== null) {
    if (control.wallReads && !cut({kind: 'clock', source: 'wall'})) escapes.push({coordinate: {kind: 'clock', source: 'wall'}, disposition: 'uncontrolled', attempts: control.wallReads, evidenceDigest: null});
    // Runtimes read the monotonic clock for their own scheduling; it is an
    // escape only when the program's source reads it.
    const sourceMonotonic = inventory.candidates.some(candidate => candidate.coordinate.kind === 'clock' && candidate.coordinate.source === 'monotonic');
    if (control.monotonicReads && sourceMonotonic && !cut({kind: 'clock', source: 'monotonic'})) escapes.push({coordinate: {kind: 'clock', source: 'monotonic'}, disposition: 'uncontrolled', attempts: control.monotonicReads, evidenceDigest: null});
    if (control.randomCalls && !cut({kind: 'random'})) escapes.push({coordinate: {kind: 'random', source: 'secure'}, disposition: 'uncontrolled', attempts: control.randomCalls, evidenceDigest: null});
    // The runtime draws for its own maps too; its unanswered draws are an escape only when the program's source uses runtime randomness.
    const sourceRuntime = inventory.candidates.some(candidate => candidate.coordinate.kind === 'random' && candidate.coordinate.source === 'runtime');
    const unanswered = control.runtimeRandomDraws - (runtimeRandom && cut({kind: 'random', source: 'runtime'}) ? control.runtimeRandomAnswers : 0);
    if (sourceRuntime && unanswered > 0) escapes.push({coordinate: {kind: 'random', source: 'runtime'}, disposition: 'uncontrolled', attempts: unanswered, evidenceDigest: null});
  }
  const declaredWrites = new Set(cuts.filter(item => item.candidate.coordinate.kind === 'filesystem' && item.candidate.coordinate.access !== 'read').map(item => absolute(item.candidate.coordinate.path)));
  for (const write of observation.writes) if (!declaredWrites.has(write.path)) {
    const relative = write.path.startsWith(`${workdir}/`) ? write.path.slice(workdir.length + 1) : write.path;
    escapes.push({coordinate: {kind: 'filesystem', path: relative, access: 'write'}, disposition: 'uncontrolled', attempts: 1, evidenceDigest: digest(write)});
  }
  return sealWorldExecutionReceipt({planDigest: admission.planDigest, inventoryDigest: inventory.digest, adapter: inventory.adapter, cuts: receipts, escapes}, admission);
}

/** Files the process added, changed or deleted, from the container's own diff against its image. */
export async function writeDiff({backend, name, language, workdir, files, preparedFiles = [], signal}) {
  const diff = (await backend.run(['diff', name], {signal, maxBuffer: 4 * 1024 * 1024})).split('\n').filter(Boolean);
  const supplied = new Map(files.map(file => [path.posix.join(workdir, file.path), `sha256:${createHash('sha256').update(file.content).digest('hex')}`]));
  for (const file of preparedFiles) supplied.set(file.path, file.digest);
  const ignored = RUNTIME_WRITES[language] ?? [];
  const writes = [], entries = diff.map(line => {
    const match = /^([ACD]) (\/.*)$/u.exec(line);
    if (!match) throw new Error('Container diff is not in the expected format');
    return match.slice(1);
  });
  // A directory the diff lists above a changed path is never read: copying it out would copy everything under it.
  const directories = new Set(entries.flatMap(([, file]) => file.split('/').slice(1, -1).map((part, index, parts) => `/${parts.slice(0, index + 1).join('/')}`)));
  for (const [kind, file] of entries) {
    if (directories.has(file)) continue;
    if (file === WORLD_ROOT || file.startsWith(`${WORLD_ROOT}/`) || ignored.some(pattern => pattern.test(file))) continue;
    if (kind === 'D') { writes.push({path: file, change: 'deleted', digest: null, bytes: null, content: null}); continue; }
    const entry = await containerEntry(backend, name, file, signal);
    if (!entry || entry.type === 'directory') continue;
    const digest = `sha256:${createHash('sha256').update(entry.bytes).digest('hex')}`;
    if (supplied.has(file) && supplied.get(file) === digest) continue;
    const text = entry.type === 'file' && entry.bytes.length <= CONTENT_LIMIT ? utf8(entry.bytes) : null;
    writes.push({path: file, change: kind === 'A' && !supplied.has(file) ? 'added' : 'modified', digest, bytes: entry.bytes.length, content: text});
  }
  return writes.sort((left, right) => left.path < right.path ? -1 : 1);
}

/** One regular file of a container, or null when it does not exist. */
export async function readContainerFile(backend, name, file, signal) {
  const entry = await containerPath(backend, name, file, signal);
  return entry?.type === 'file' ? entry.bytes : null;
}
export async function containerPath(backend, name, file, signal) {
  try { return await containerEntry(backend, name, file, signal); }
  catch (error) { if (/No such container:path|Could not find the file|not found/iu.test(String(error?.message))) return null; throw error; }
}
export async function containerFile(backend, name, file, signal) {
  const entry = await containerEntry(backend, name, file, signal);
  if (!entry || entry.type !== 'file') throw new Error(`World file ${file} is missing`);
  return entry.bytes;
}
/** First entry of `docker cp name:file -`: regular file bytes, a symlink target, or a directory marker. */
async function containerEntry(backend, name, file, signal) {
  signal?.throwIfAborted();
  const tar = await backend.readStdoutBytes(['cp', `${name}:${file}`, '-'], {maxBytes: FILE_LIMIT + 64 * 1024});
  let offset = 0;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every(byte => byte === 0)) return null;
    const size = parseInt(header.toString('latin1', 124, 136).replace(/\0.*$/su, '').trim() || '0', 8);
    const type = String.fromCharCode(header[156] || 48);
    const body = tar.subarray(offset + 512, offset + 512 + size);
    offset += 512 + Math.ceil(size / 512) * 512;
    if (type === 'x' || type === 'g' || type === 'L') continue;
    if (type === '5') return {type: 'directory', bytes: Buffer.alloc(0)};
    if (type === '2') return {type: 'symlink', bytes: Buffer.from(header.toString('utf8', 157, 257).replace(/\0.*$/su, ''))};
    if (type === '0' || type === '\0' || type === '7') { if (size > FILE_LIMIT) throw new Error(`World file ${file} exceeds the write-diff size limit`); return {type: 'file', bytes: Buffer.from(body)}; }
    return {type: 'other', bytes: Buffer.alloc(0)};
  }
  return null;
}
function utf8(bytes) {
  const text = bytes.toString('utf8');
  return Buffer.byteLength(text) === bytes.length && !text.includes('�') ? text : null;
}
function describeDifference(left, right) {
  const fields = ['exitCode', 'stdout', 'stderr'].filter(key => left[key] !== right[key]);
  if (JSON.stringify(left.writes) !== JSON.stringify(right.writes)) fields.push('writes');
  return fields.join(', ') || 'observation';
}
