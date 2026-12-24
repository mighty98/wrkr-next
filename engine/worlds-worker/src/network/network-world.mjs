import { randomUUID, createHash } from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { chmod, copyFile, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { assuranceDigest } from '@thewrkr/worlds-core/assurance/assurance-intent';
import { validateBoundaryInventory } from '@thewrkr/worlds-contracts/boundary-inventory';
import { sealWorldExecutionReceipt } from '@thewrkr/worlds-contracts/world-receipt';
import { NETWORK_WORLD_MECHANISMS, NETWORK_MODEL_BASIS, admitNetworkWorldPlan, networkWorldBindings } from '@thewrkr/worlds-contracts/network-world';
import { compileProviderContract, providerPlanUnansweredOperations, verifyProviderPlan } from '@thewrkr/worlds-contracts/provider-contract';
import { loadContractBoundSimulatorCheckpoint } from '@thewrkr/worlds-boundary/provider/provider-simulator-checkpoint';
import { loadGrpcReplayCheckpoint } from '@thewrkr/worlds-boundary/grpc/grpc-replay-checkpoint-store';
import { GRPC_REPLAY_ADMISSION_KEY_PURPOSE } from '@thewrkr/worlds-boundary/grpc/grpc-replay-gateway';
import { loadOpaqueTlsReplayCheckpoint } from '@thewrkr/worlds-boundary/core/opaque-tls-replay-checkpoint-store';
import { OPAQUE_TLS_REPLAY_ADMISSION_KEY_PURPOSE } from '@thewrkr/worlds-boundary/core/opaque-tls-replay';
import { admitDomainPreservingSimulatorGateway, DOMAIN_SIMULATOR_GATEWAY_ADMISSION_KEY_PURPOSE } from '@thewrkr/worlds-boundary/core/domain-preserving-simulator-gateway';
import { createOwnedTlsMaterial } from '@thewrkr/worlds-boundary/core/owned-tls';
import { ensureOwnedProtocolRuntime, ownedProtocolRuntimeCommand } from '@thewrkr/worlds-worker/core/protocol-runtime';
import { JAVA_TRUST_STORE_TYPE, javaTrustStore } from '@thewrkr/worlds-worker/jvm/java-trust-store';
import { currentCalibration, loadNetworkCalibrations, NETWORK_CALIBRATION_KEY_PURPOSE } from '@thewrkr/worlds-worker/network/network-calibration';
import { compiledRootCarriers, planCompiledSubstitutions, subjectOfLength, substituteRoot } from '@thewrkr/worlds-worker/container/compiled-trust';

const execute = promisify(execFile);
const TRUST_MOUNT = '/worlds/network-trust';
const TRUSTSTORE_PASSWORD = 'worlds-network-world';
/** How the world route takes crossings, in order of preference: a transparent
 * proxy, else a userspace router behind a tun device (network-world-route.py). */
export const ROUTE_MECHANISMS = Object.freeze(['tproxy', 'tun']);
/** The world's IPv6 prefix on its own network: the gateway is ::1 and the application namespace ::2. */
const WORLD_IPV6 = Object.freeze({ gateway: 'fd7f:7077:7077::1', application: 'fd7f:7077:7077::2/64' });
const IPV6_ENDPOINT = 'driver-opt=com.docker.network.endpoint.sysctls=net.ipv6.conf.IFNAME.disable_ipv6=0';
/** System trust stores, by distribution family: the directory and its bundle.
 * Whichever the application image has is replaced, inside the world only, by a
 * copy of itself whose bundle also holds the world CA (and whose hashed
 * directory also lists it). Alpine's /etc/ssl/cert.pem and RHEL's extracted
 * bundle link into these directories, so they follow. */
export const SYSTEM_TRUST_STORES = Object.freeze([
  Object.freeze({ directory: '/etc/ssl/certs', bundle: 'ca-certificates.crt' }),
  Object.freeze({ directory: '/etc/pki/tls/certs', bundle: 'ca-bundle.crt' }),
]);
const plain = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
const ADDRESS = /^\d{1,3}(?:\.\d{1,3}){3}$/u;
/** At most this many world copies of programs that carry compiled-in roots are bound into one application container. */
const COMPILED_PROGRAM_LIMIT = 16;
/** A path a --mount argument can carry unquoted: no comma, quote, space or control character. */
const MOUNTABLE_PATH = /^\/[A-Za-z0-9._+@\/-]{1,4095}$/u;

/**
 * Admit the network part of a world for one pinned source. Nothing here starts
 * a process. Every cut must name a candidate that discovery reproduces from
 * the pinned source byte for byte, so a caller cannot invent a boundary; every
 * model must be a contract that compiles to the digest the plan names, a
 * catalogue emulator, or a replay checkpoint this host sealed. The mechanism is
 * chosen here, never by the plan.
 */
export function admitNetworkWorld({ source, networkWorld, repositoryIntake, capabilities = {} } = {}) {
  if (!plain(networkWorld) || Object.keys(networkWorld).some(key => !['inventory', 'plan', 'stateMachines'].includes(key))) throw new Error('A network world is { inventory, plan, stateMachines? }');
  if (typeof repositoryIntake?.discoverNetworkBoundaryCandidates !== 'function') throw new Error('Network worlds need the intake network discovery capability');
  const inventory = validateBoundaryInventory(networkWorld.inventory);
  if (inventory.source.revision !== source?.revision) throw new Error('The network inventory was discovered at a different revision');
  const admission = admitNetworkWorldPlan(networkWorld.plan, inventory);
  const { plan } = admission;
  // A reviewed observation is re-derived too: its caller sites must still be unproven endpoints at the pinned source.
  const observed = inventory.candidates.filter(candidate => candidate.observation).map(candidate => ({ protocol: candidate.coordinate.protocol, authority: candidate.coordinate.authority, ...candidate.observation, callers: candidate.anchors.map(anchor => ({ path: anchor.path, line: anchor.startLine })) }));
  const rediscovered = new Map(repositoryIntake.discoverNetworkBoundaryCandidates({ repository: source.repository, revision: source.revision, ...(observed.length ? { observed } : {}) }).candidates.map(candidate => [`${candidate.coordinate.protocol} ${candidate.coordinate.authority}`, candidate]));
  const stateMachines = networkWorld.stateMachines ?? {};
  if (!plain(stateMachines)) throw new Error('Network world state machines must map digests to provider contracts');
  const models = new Map(plan.networkModels.map(model => [model.id, model]));
  const boundTo = new Map();
  const routes = plan.cuts.map(cut => {
    const candidate = inventory.candidates.find(item => item.id === cut.candidateId);
    const proven = rediscovered.get(`${candidate.coordinate.protocol} ${candidate.coordinate.authority}`);
    // Discovery must reproduce the candidate exactly, including the configuration keys it binds.
    if (!proven || !sameAnchors(proven.anchors, candidate.anchors) || assuranceDigest([...proven.operations].sort()) !== assuranceDigest(candidate.operations) || proven.completeness !== 'exact' || assuranceDigest(proven.bindings ?? []) !== assuranceDigest(candidate.bindings ?? []) || assuranceDigest(proven.observation ?? null) !== assuranceDigest(candidate.observation ?? null))
      throw new Error(`Network cut ${cut.candidateId} is not reproduced by discovery on the pinned source`);
    const [hostname, portText] = splitAuthority(candidate.coordinate.authority);
    const protocol = candidate.coordinate.protocol;
    if (!['grpc', 'http', 'https', 'tls'].includes(protocol)) throw new Error(`A network world cannot install a ${protocol} cut`);
    // An address is answered by the world route, which can only hand plain HTTP to the gateway by its Host.
    if (ADDRESS.test(hostname) && protocol !== 'http') throw new Error(`A network world answers an address only over plain HTTP, not ${protocol}`);
    const model = models.get(cut.controlId);
    boundTo.set(model.id, [...(boundTo.get(model.id) ?? []), cut.candidateId]);
    return { cutId: cut.candidateId, hostname, port: Number(portText), protocol, operations: cut.operations, basis: NETWORK_MODEL_BASIS[model.kind], bindings: (candidate.bindings ?? []).map(binding => ({ ...binding })), model: admitModel({ model, protocol, hostname, port: Number(portText), operations: cut.operations, stateMachines, capabilities }) };
  });
  const bindings = networkWorldBindings(admission, inventory);
  for (const [id, cuts] of boundTo) if (cuts.length > 1 && models.get(id).kind !== 'replay') throw new Error(`Network model ${id} would share one provider model across ${cuts.length} authorities`);
  // A cut's stand-in is calibrated only by a current receipt this host sealed for exactly that stand-in.
  const calibrations = typeof capabilities.calibrationDirectory === 'string' && typeof capabilities.secretStore?.admissionKey === 'function'
    ? loadNetworkCalibrations({ directory: capabilities.calibrationDirectory, key: capabilities.secretStore.admissionKey(NETWORK_CALIBRATION_KEY_PURPOSE) }) : [];
  const now = typeof capabilities.now === 'function' ? capabilities.now() : Date.now();
  for (const route of routes) route.calibration = calibrations.length ? currentCalibration({ receipts: calibrations, route: { authority: `${route.hostname}:${route.port}`, protocol: route.protocol, model: route.model.kind, artifactDigest: route.model.artifactDigest, operations: route.operations }, now }) : null;
  const hostnames = [...new Set(routes.map(route => route.hostname))];
  if (hostnames.length > 32) throw new Error('A network world can impersonate at most 32 hostnames');
  const tree = execFileSync('git', ['-C', source.repository, 'rev-parse', `${source.revision}^{tree}`], { encoding: 'utf8' }).trim();
  const body = { kind: 'WorldsAdmittedNetworkWorld', version: 1, revision: source.revision, tree, planDigest: admission.planDigest, inventoryDigest: admission.inventoryDigest, routes: routes.map(route => ({ cutId: route.cutId, authority: `${route.hostname}:${route.port}`, protocol: route.protocol, model: route.model.kind, basis: route.basis, artifactDigest: route.model.artifactDigest, calibration: route.calibration?.digest ?? null, ...(route.bindings.length ? { bindings: route.bindings } : {}) })) };
  return Object.freeze({ ...body, digest: assuranceDigest(body), admission, routes, bindings });
}

const STAND_IN_LIMITS = Object.freeze({ files: 256, offers: 16 });
const REPLAY_FILES = Object.freeze({ http: /^provider-simulator-([a-f0-9]{64})\.json$/u, https: /^provider-simulator-([a-f0-9]{64})\.json$/u, grpc: /^grpc-replay-([a-f0-9]{64})\.json$/u, tls: /^opaque-tls-replay-([a-f0-9]{64})\.json$/u });

/**
 * What a world author may stand in for each exact network candidate: whether a
 * model-authored state machine can answer it (HTTP and HTTPS), and which
 * catalogue emulators and sealed replays on this host the worker would admit
 * for it. Each offer is tried through the same admission a plan meets, so
 * nothing is offered that the worker would refuse; the offer is still
 * re-admitted when a plan names it.
 */
export function networkWorldDiscovery({ inventory: value, capabilities = {} } = {}) {
  const inventory = validateBoundaryInventory(value);
  const directory = typeof capabilities.checkpointDirectory === 'string' && capabilities.checkpointDirectory ? capabilities.checkpointDirectory : null;
  let names = [];
  if (directory) try { names = readdirSync(directory).sort().slice(0, STAND_IN_LIMITS.files); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const emulatorIds = typeof capabilities.emulatorCatalog?.list === 'function' ? [...capabilities.emulatorCatalog.list()].sort().slice(0, STAND_IN_LIMITS.files) : [];
  const offer = attempt => { try { return attempt(); } catch { return null; } };
  const standIns = inventory.candidates.filter(candidate => candidate.tier === 'network' && candidate.completeness === 'exact').map(candidate => {
    const { protocol, authority } = candidate.coordinate;
    const [hostname, portText] = splitAuthority(authority);
    const admit = (kind, reference) => admitModel({ model: { id: 'offer', kind, reference }, protocol, hostname, port: Number(portText), operations: candidate.operations, stateMachines: {}, capabilities });
    const http = ['http', 'https'].includes(protocol);
    const emulators = http ? emulatorIds.map(reference => offer(() => {
      const admitted = admit('emulator', reference);
      return { reference, name: admitted.contract.name, operations: admitted.contract.providers[0].operations.map(item => `${item.method} ${item.path}`) };
    })).filter(Boolean).slice(0, STAND_IN_LIMITS.offers) : [];
    const pattern = REPLAY_FILES[protocol];
    const replays = pattern ? names.map(name => pattern.exec(name)?.[1]).filter(Boolean).map(hex => offer(() => {
      const admitted = admit('replay', `sha256:${hex}`);
      const checkpoint = admitted.checkpoint;
      const operation = admitted.transport === 'http' ? `${checkpoint.request.method} ${new URL(checkpoint.request.path, 'http://replay.invalid').pathname}` : admitted.transport === 'grpc' ? checkpoint.method : null;
      return { reference: admitted.artifactDigest, transport: admitted.transport, operation };
    })).filter(Boolean).slice(0, STAND_IN_LIMITS.offers) : [];
    return { candidateId: candidate.id, protocol, authority, operations: [...candidate.operations], stateMachine: http, emulators, replays, ...(candidate.bindings ? { bindings: candidate.bindings.map(binding => ({ ...binding })) } : {}) };
  });
  return Object.freeze({ kind: 'WorldsNetworkWorldDiscovery', version: 1, inventory, mechanisms: NETWORK_WORLD_MECHANISMS, standIns });
}

/** Admit one network stand-in exactly as a network world admits the model of a cut (for calibration). */
export function admitNetworkStandIn({ kind, reference, protocol, authority, operations, stateMachines = {}, capabilities = {} }) {
  const [hostname, portText] = splitAuthority(authority);
  return admitModel({ model: { id: 'calibration', kind, reference }, protocol, hostname, port: Number(portText), operations, stateMachines, capabilities });
}

function admitModel({ model, protocol, hostname, port, operations, stateMachines, capabilities }) {
  if (model.kind === 'state-machine' || model.kind === 'emulator') {
    if (!['http', 'https'].includes(protocol)) throw new Error(`A ${model.kind} model serves HTTP and HTTPS cuts only; ${protocol} needs a replay`);
    let contract;
    if (model.kind === 'state-machine') {
      const input = stateMachines[model.reference];
      if (!plain(input)) throw new Error(`State machine ${model.id} has no contract for ${model.reference}`);
      contract = input.kind === 'ProviderPlan' ? verifyProviderPlan(input) : compileProviderContract(input);
      if (contract.digest !== model.reference) throw new Error(`State machine ${model.id} does not compile to the digest its plan names`);
    } else {
      if (typeof capabilities.emulatorCatalog?.get !== 'function') throw new Error('Emulator cuts need the worker emulator catalogue');
      contract = verifyProviderPlan(capabilities.emulatorCatalog.get(model.reference).contract);
    }
    if (contract.providers.length !== 1) throw new Error(`Model ${model.id} must describe exactly one provider for one authority`);
    const [unanswered] = providerPlanUnansweredOperations(contract, operations);
    if (unanswered !== undefined) throw new Error(`Model ${model.id} does not answer cut operation ${unanswered}`);
    return { kind: model.kind, contract, providerId: contract.providers[0].id, artifactDigest: contract.digest };
  }
  const directory = capabilities.checkpointDirectory;
  if (typeof directory !== 'string' || !directory) throw new Error('Replay cuts need the worker replay checkpoint store');
  if (protocol === 'https' || protocol === 'http') {
    const { path: _path, ...checkpoint } = loadContractBoundSimulatorCheckpoint({ directory, checkpointDigest: model.reference });
    if (!replayOrigins(protocol, hostname, port).includes(checkpoint.operation?.origin)) throw new Error(`Replay ${model.id} was recorded for another origin`);
    const recorded = new URL(checkpoint.request.path, 'https://replay.invalid').pathname;
    if (!operations.includes('/*') && !operations.includes(recorded)) throw new Error(`Replay ${model.id} recorded ${recorded}, which the cut does not admit`);
    return { kind: 'replay', transport: 'http', checkpoint, artifactDigest: checkpoint.digest };
  }
  if (protocol === 'grpc') {
    const key = admissionKey(capabilities, GRPC_REPLAY_ADMISSION_KEY_PURPOSE);
    try {
      const { checkpoint } = loadGrpcReplayCheckpoint({ directory, checkpointDigest: model.reference, key });
      if (checkpoint.authority.toLowerCase() !== hostname || !operations.includes(checkpoint.method)) throw new Error(`gRPC replay ${model.id} does not answer this authority and method`);
      return { kind: 'replay', transport: 'grpc', checkpoint, artifactDigest: checkpoint.digest };
    } finally { key.fill(0); }
  }
  if (protocol === 'tls') {
    const key = admissionKey(capabilities, OPAQUE_TLS_REPLAY_ADMISSION_KEY_PURPOSE);
    try {
      const { checkpoint } = loadOpaqueTlsReplayCheckpoint({ directory, checkpointDigest: model.reference, key });
      if (checkpoint.authority.toLowerCase() !== hostname) throw new Error(`Opaque replay ${model.id} was recorded for another authority`);
      return { kind: 'replay', transport: 'tls', checkpoint, artifactDigest: checkpoint.digest };
    } finally { key.fill(0); }
  }
  throw new Error(`A ${protocol} cut cannot be replayed`);
}

/** The recorded origins a replay may answer a cut with: HTTPS by its DNS name,
 * plain HTTP by its Host, with the port spelled out when it is not the default. */
function replayOrigins(protocol, hostname, port) {
  if (protocol === 'https') return [`https://${hostname}`];
  return port === 80 ? [`http://${hostname}`, `http://${hostname}:80`] : [`http://${hostname}:${port}`];
}

/**
 * The gateway configuration for one admitted world: its routes, fresh TLS
 * identity and, for recorded HTTPS, a domain-preserving gateway admission
 * sealed now with the host key (over TLS for HTTPS cuts, plain for HTTP cuts). `files` are the checkpoint files the gateway
 * replays, relative to its configuration directory. `keys` are the host keys
 * the gateway re-verifies its replays with; the caller owns and zeroes them.
 */
export function prepareNetworkWorldGateway({ admitted, tls, network, worldId, keys: keyCapabilities = {}, checkpointDirectory = '/worlds-network/checkpoints' } = {}) {
  if (admitted?.kind !== 'WorldsAdmittedNetworkWorld' || !plain(tls) || typeof network !== 'string' || typeof worldId !== 'string') throw new Error('Gateway preparation needs an admitted world, its TLS identity, network and world id');
  const keys = {}, files = {}, routes = [];
  for (const route of admitted.routes) {
    const { artifactDigest: _artifact, ...model } = route.model;
    if (model.kind === 'replay' && model.transport === 'http') {
      keys.domain ??= admissionKey(keyCapabilities, DOMAIN_SIMULATOR_GATEWAY_ADMISSION_KEY_PURPOSE);
      const checkpoint = model.checkpoint, secure = route.protocol === 'https';
      const sourceBinding = sealed({ kind: 'SourceAuthorizedDomainBinding', version: 1, source: { commit: admitted.revision, tree: admitted.tree }, boundaryId: checkpoint.boundaryId, hostname: route.hostname, transport: secure ? 'dns-tls-simulator-v1' : 'dns-http-simulator-v1', contractDigest: checkpoint.contractDigest, evidencePlanDigest: checkpoint.evidencePlanDigest });
      const credential = sealed({ kind: 'WorldsSimulatorCredential', version: 1, subjectDigest: assuranceDigest({ world: worldId, cut: route.cutId }), sourceBindingDigest: sourceBinding.digest, scope: 'simulator-only', customer: false });
      const admission = admitDomainPreservingSimulatorGateway({ privateWorld: { networkId: network, internal: true }, sourceBinding, checkpoint: { ...checkpoint, path: 'gateway' }, credential, ...(secure ? { tls } : {}), key: keys.domain });
      files[`checkpoints/provider-simulator-${checkpoint.digest.slice(7)}.json`] = JSON.stringify(checkpoint);
      routes.push({ cutId: route.cutId, hostname: route.hostname, port: route.port, protocol: route.protocol, operations: route.operations, model: { kind: 'replay', transport: 'http', admission, sourceBinding, credential, checkpointDirectory } });
      continue;
    }
    if (model.kind === 'replay' && model.transport === 'grpc') keys.grpc ??= admissionKey(keyCapabilities, GRPC_REPLAY_ADMISSION_KEY_PURPOSE);
    if (model.kind === 'replay' && model.transport === 'tls') keys.opaque ??= admissionKey(keyCapabilities, OPAQUE_TLS_REPLAY_ADMISSION_KEY_PURPOSE);
    routes.push({ cutId: route.cutId, hostname: route.hostname, port: route.port, protocol: route.protocol, operations: route.operations, model });
  }
  return { config: { kind: 'WorldsNetworkWorldGatewayConfig', version: 1, worldId, tls, routes }, files, keys };
}

/**
 * CA trust for one runtime family. Every family gets the world CA through the
 * system trust store it already reads (the image's own bundle is replaced, in
 * the world only, by itself plus the world CA) and through the environment
 * switches its standard TLS stacks honour. What a family cannot be made to
 * trust from outside is an open finding, never a silent pass.
 */
export function networkTrustInjection({ runtime, imageEnv = [], stores = [], cargoLock = null, volume, route = { state: 'gateway-only-route', mechanism: 'tproxy', icmp: true, ipv6: true }, compiledRoots = null, programSource = null, certificateWindow = null } = {}) {
  const families = ['container', 'dotnet', 'go', 'jvm', 'node', 'php', 'python', 'ruby', 'rust'];
  if (!families.includes(runtime)) throw new Error(`Unknown runtime family ${String(runtime)}`);
  if (typeof volume !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u.test(volume)) throw new Error('Network trust needs its owned volume');
  const bundle = `${TRUST_MOUNT}/bundle.pem`, ca = `${TRUST_MOUNT}/ca.pem`;
  const environment = {
    SSL_CERT_FILE: bundle, // OpenSSL default paths: Go, Ruby, Python ssl, .NET on Linux, Rust native-tls/rustls-native-certs, PHP streams
    NODE_EXTRA_CA_CERTS: ca, // Node keeps its bundled roots and adds these
    REQUESTS_CA_BUNDLE: bundle, // Python requests, which otherwise reads certifi
    CURL_CA_BUNDLE: bundle,
    GRPC_DEFAULT_SSL_ROOTS_FILE_PATH: bundle, // gRPC core: Python, Ruby, PHP, C++
  };
  const findings = [];
  // Every JVM reads the world CA from a JKS trust store the worker writes itself.
  const inherited = imageEnv.find(value => value.startsWith('JAVA_TOOL_OPTIONS='))?.slice('JAVA_TOOL_OPTIONS='.length);
  environment.JAVA_TOOL_OPTIONS = [inherited, `-Djavax.net.ssl.trustStore=${TRUST_MOUNT}/truststore.jks`, `-Djavax.net.ssl.trustStoreType=${JAVA_TRUST_STORE_TYPE}`, `-Djavax.net.ssl.trustStorePassword=${TRUSTSTORE_PASSWORD}`].filter(Boolean).join(' ');
  // Roots compiled into the program, a helper it execs or a library it loads
  // (Rust webpki-roots) are reached by substituting one of them in the world's
  // copy of each such file, bound read-only over the file in the application
  // container; a file the world could not reach cannot trust the world CA and
  // the gap is named.
  const substituted = compiledRoots?.programs ?? [], unreached = compiledRoots?.unreached ?? [];
  if (!Array.isArray(substituted) || substituted.length > COMPILED_PROGRAM_LIMIT || substituted.some(program => !plain(program) || !MOUNTABLE_PATH.test(program.path ?? '') || program.path.split('/').includes('..') || !['entry', 'executable', 'shared-object'].includes(program.role) || typeof program.displaced !== 'string' || !/^sha256:[a-f0-9]{64}$/u.test(program.before ?? '') || !/^sha256:[a-f0-9]{64}$/u.test(program.after ?? ''))) throw new Error('Compiled root substitutions are invalid');
  if (!Array.isArray(unreached) || unreached.some(item => !plain(item) || typeof item.path !== 'string' || typeof item.reason !== 'string')) throw new Error('Unreached compiled roots are invalid');
  if (substituted.length && (typeof programSource !== 'string' || !MOUNTABLE_PATH.test(programSource))) throw new Error('Compiled root substitutions need the host directory of the world volume');
  const compiledGaps = [...(compiledRoots?.status === 'failed' ? [`the world could not read the image for them (${String(compiledRoots.reason)})`] : []), ...unreached.slice(0, 8).map(item => `${item.path}: ${item.reason}`), ...(unreached.length > 8 ? [`and ${unreached.length - 8} more files`] : [])];
  if (!compiledGaps.length && !substituted.length && compiledLinksWebpkiRoots(runtime, cargoLock)) compiledGaps.push('the Rust build links webpki-roots, but no file of the image carries a public root the world could substitute');
  if (compiledGaps.length) findings.push({ code: 'trust-compiled-in', detail: `Public roots compiled into the image's programs are not reached, so those programs cannot trust the world CA: ${compiledGaps.join('; ')}.`.slice(0, 2000) });
  if (!Array.isArray(stores) || stores.some(store => !SYSTEM_TRUST_STORES.some(known => known.directory === store.directory) || !/^stores\/[0-9]$/u.test(store.subpath))) throw new Error('Network trust stores must be known system stores in the trust volume');
  if (!stores.length) findings.push({ code: 'system-trust-store-absent', detail: 'The image has no system CA bundle; only programs that read SSL_CERT_FILE or a runtime switch trust the world CA.' });
  if (!plain(route) || !['gateway-only-route', 'unavailable'].includes(route.state) || (route.state === 'gateway-only-route' && (!ROUTE_MECHANISMS.includes(route.mechanism) || typeof route.icmp !== 'boolean' || typeof route.ipv6 !== 'boolean'))) throw new Error('Network world route state is invalid');
  if (route.state === 'unavailable') findings.push({ code: 'address-egress-unobserved', detail: `The host could not make the gateway the world's only route (${String(route.reason ?? 'unknown')}): names still resolve only to the gateway, but a connection to an address literal fails without being observed.` });
  if (route.state === 'gateway-only-route' && !route.icmp) findings.push({ code: 'icmp-egress-unobserved', detail: 'The host gave the world route no tun device: TCP and UDP to any address are observed, but an ICMP message such as a ping to an address literal is dropped without being observed.' });
  if (route.state === 'gateway-only-route' && !route.ipv6) findings.push({ code: 'ipv6-egress-unobserved', detail: 'The host could not give the world an IPv6 route through the gateway: a connection to an IPv6 address literal fails inside the application namespace without being observed.' });
  if (certificateWindow !== null && (!plain(certificateWindow) || Object.keys(certificateWindow).sort().join() !== 'notAfter,notBefore' || ![certificateWindow.notBefore, certificateWindow.notAfter].every(instant => typeof instant === 'string' && Number.isFinite(Date.parse(instant))))) throw new Error('The certificate window is invalid');
  const mounts = [`type=volume,src=${volume},dst=${TRUST_MOUNT},volume-subpath=world,readonly`, ...stores.map(store => `type=volume,src=${volume},dst=${store.directory},volume-subpath=${store.subpath},readonly`),
    // A volume subpath must be a directory, so each world copy is bound from the volume's own directory on the engine host.
    ...substituted.map((program, index) => `type=bind,src=${programSource}/${index},dst=${program.path},readonly`)];
  const profile = { kind: 'WorldsNetworkTrustInjection', version: 1, runtime, route: route.state, ...(route.state === 'gateway-only-route' ? { routeMechanism: route.mechanism } : {}), mechanisms: [...(stores.length ? ['system-store'] : []), ...(substituted.length ? ['compiled-root-substitution'] : []), ...Object.keys(environment).sort()], systemStores: stores.map(store => store.directory),
    ...(certificateWindow ? { certificateWindow: { ...certificateWindow } } : {}),
    ...(substituted.length ? { compiledRoots: substituted.map(({ path, role, displaced, occurrences, before, after }) => ({ path, role, displaced, occurrences, before, after })) } : {}), findings };
  return Object.freeze({ environment, mounts, profile: { ...profile, digest: assuranceDigest(profile) }, createArguments: [...Object.entries(environment).flatMap(([key, value]) => ['--env', `${key}=${value}`]), ...mounts.flatMap(mount => ['--mount', mount])] });
}

/**
 * The trust profile once the composed process world has run: the world's
 * certificates verify only inside their window, so a controlled wall clock
 * that answered an instant outside it (a stepping clock that ran past the
 * declared range) is a named gap. `wallAnswers` is the number of wall reads
 * the clock cut answered.
 */
export function networkTrustAfterRun(trust, { clock = null, wallAnswers = 0 } = {}) {
  if (!Number.isSafeInteger(wallAnswers) || wallAnswers < 0) throw new Error('Wall clock answers must be a non-negative count');
  if (clock === null || wallAnswers === 0 || !trust.certificateWindow) return trust;
  const last = Date.parse(clock.start) + (wallAnswers - 1) * clock.stepMs, { notBefore, notAfter } = trust.certificateWindow;
  if (last >= Date.parse(notBefore) && last <= Date.parse(notAfter)) return trust;
  const { digest: _digest, ...profile } = trust;
  const instant = new Date(last).toISOString();
  profile.findings = [...profile.findings, { code: 'clock-outside-certificate-window', detail: `The world's clock answered ${wallAnswers} wall reads, the last at ${instant}, outside the window its certificates are valid in (${notBefore} to ${notAfter}); TLS verified at that instant fails.` }];
  return { ...profile, digest: assuranceDigest(profile) };
}

/**
 * Start the admitted world's gateway on `network` (an owned internal network)
 * and prepare CA trust for `applicationImage`. The application joins the
 * world's own network namespace (`networkMode`), whose only route is the
 * gateway: names resolve to it, and a connection or datagram to any other
 * address reaches the world route, which records it as an escape and refuses
 * it. `aliases` are the names the application answers to on `network`.
 * Returns the network mode and container-create arguments the application
 * needs (trust env and mounts), `prepare(container)` to run on the created
 * application container before it starts, a log collector and an owned cleanup.
 */
export async function openNetworkWorld({ backend, admitted, network, owner, name, runtime: simulatorRuntime, applicationImage, applicationRuntime, imageEnv = [], cargoLock = null, keys: keyCapabilities = {}, aliases = [], validAt = [], workDirectory, signal, readyTimeoutMs = 60000, routeMechanisms = ROUTE_MECHANISMS } = {}) {
  if (admitted?.kind !== 'WorldsAdmittedNetworkWorld' || typeof backend?.run !== 'function' || typeof network !== 'string' || !plain(owner) || typeof owner.label !== 'string' || typeof owner.value !== 'string' || typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u.test(name)) throw new Error('Opening a network world needs its admission, an owned network, owner label and name');
  if (!Array.isArray(routeMechanisms) || routeMechanisms.some(item => !ROUTE_MECHANISMS.includes(item))) throw new Error('Network world route mechanisms are tproxy and tun');
  if (!Array.isArray(aliases) || aliases.length > 4 || aliases.some(alias => typeof alias !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u.test(alias))) throw new Error('Network world application aliases are container names');
  const command = ownedProtocolRuntimeCommand(simulatorRuntime, 'network-world'), routeCommand = ownedProtocolRuntimeCommand(simulatorRuntime, 'network-world-route');
  const routeName = `${name}-route`, namespace = `${name}-app`;
  const staging = await mkdtemp(join(workDirectory ?? tmpdir(), 'worlds-network-world-'));
  const volume = `${name}-trust`, labels = ['--label', `${owner.label}=${owner.value}`, '--label', 'dev.worlds.network-world=gateway'];
  let volumeCreated = false, closing;
  const keys = {};
  const close = () => closing ??= (async () => {
    const failures = [];
    for (const [kind, resource] of [['container', namespace], ['container', routeName], ['container', name], ...(volumeCreated ? [['volume', volume]] : [])]) {
      try { await backend.run(kind === 'volume' ? ['volume', 'rm', '-f', resource] : ['rm', '-f', resource], { signal: undefined }); }
      catch (error) { if (!/No such|not found/iu.test(error?.message ?? '')) failures.push(error); }
    }
    for (const key of Object.values(keys)) key.fill(0);
    await rm(staging, { recursive: true, force: true });
    if (failures.length) throw Object.assign(new AggregateError(failures, 'Network world cleanup failed'), { code: 'CLEANUP_UNCONFIRMED' });
    return { kind: 'WorldsNetworkWorldCleanup', version: 1, gateway: name, volume, status: 'closed' };
  })();
  try {
    // Programs with compiled-in roots get a world CA shaped like the root they displace.
    const label = assuranceDigest(name).slice(7, 23);
    const compiled = await readCompiledRoots({ backend, image: applicationImage, owner, signal });
    const plan = compiled.carriers?.length ? planCompiledSubstitutions(compiled.carriers) : null;
    const shape = plan ? { subject: subjectOfLength(plan.shape.anchor.subject.length, label), key: plan.shape.key } : undefined;
    // The CA's common name is bounded (64 bytes); name it by a short digest of the gateway.
    // `validAt` names the instants a composed process world's clock cut verifies TLS at.
    // Addresses are answered over plain HTTP only, so the certificate names host names alone.
    const names = [...new Set(admitted.routes.map(route => route.hostname).filter(hostname => !ADDRESS.test(hostname)))];
    const material = await createOwnedTlsMaterial({ directory: staging, worldId: `network-${label}`, hostnames: names.length ? names : ['gateway.worlds.invalid'], validAt, ...(shape ? { ca: shape } : {}) });
    const tls = { certificatePem: await readFile(material.certPath, 'utf8'), privateKeyPem: await readFile(material.keyPath, 'utf8') };
    const configDirectory = join(staging, 'gateway');
    const prepared = prepareNetworkWorldGateway({ admitted, tls, network, worldId: name, keys: keyCapabilities });
    Object.assign(keys, prepared.keys);
    await mkdir(join(configDirectory, 'checkpoints'), { recursive: true, mode: 0o755 });
    for (const [file, content] of Object.entries(prepared.files)) await writeFile(join(configDirectory, file), content, { mode: 0o644 });
    await writeFile(join(configDirectory, 'config.json'), JSON.stringify(prepared.config), { mode: 0o644 });
    await writeFile(join(configDirectory, 'keys.json'), JSON.stringify(Object.fromEntries(Object.entries(keys).map(([purpose, key]) => [purpose, key.toString('base64')]))), { mode: 0o644 });
    const trust = join(staging, 'trust'), world = join(trust, 'world');
    await mkdir(world, { recursive: true, mode: 0o755 });
    await copyFile(material.caPath, join(world, 'ca.pem'));
    await chmod(join(world, 'ca.pem'), 0o644);
    const caPem = await readFile(material.caPath, 'utf8');
    const stores = await copySystemTrustStores({ backend, image: applicationImage, owner, directory: join(trust, 'stores'), caPem, caPath: material.caPath, signal });
    await writeFile(join(world, 'bundle.pem'), `${stores.text}${stores.text && !stores.text.endsWith('\n') ? '\n' : ''}${caPem}`, { mode: 0o644 });
    // Public trust material: a JVM running as root without CAP_DAC_OVERRIDE
    // must still be able to read it, or it silently trusts nothing.
    await writeFile(join(world, 'truststore.jks'), javaTrustStore({ certificates: [caPem], password: TRUSTSTORE_PASSWORD }), { mode: 0o644 });
    let compiledRoots = await substituteCompiledRoots({ compiled, plan, caPem, directory: join(trust, 'programs') });
    await backend.run(['volume', 'create', ...labels, volume], { signal }); volumeCreated = true;
    const programSource = compiledRoots.programs.length ? await volumeHostDirectory({ backend, volume, signal }) : null;
    if (compiledRoots.programs.length && !programSource) {
      compiledRoots = { ...compiledRoots, programs: [], unreached: [...compiledRoots.unreached, ...compiledRoots.programs.map(program => ({ path: program.path, reason: 'the engine gives the world volume no host directory to bind its copy from' }))] };
      await rm(join(trust, 'programs'), { recursive: true, force: true });
    }
    // The gateway namespace forwards what the route diverts to its tun device,
    // and takes back the refusals the route writes there from foreign addresses.
    await backend.run(['create', '--name', name, '--network', `name=${network},${IPV6_ENDPOINT}`, '--sysctl', 'net.ipv4.ip_forward=1', '--sysctl', 'net.ipv6.conf.all.forwarding=1', '--sysctl', 'net.ipv4.conf.all.rp_filter=0', '--sysctl', 'net.ipv4.conf.default.rp_filter=0', ...labels, '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--memory', '256m', '--memory-swap', '256m', '--cpus', '0.5', '--pids-limit', '128', '--mount', `type=volume,src=${volume},dst=/trust`, '--env', 'WORLDS_NETWORK_WORLD_DIRECTORY=/worlds-network', '--entrypoint', command[0], simulatorRuntime.image, ...command.slice(1)], { signal });
    await backend.run(['cp', `${configDirectory}/.`, `${name}:/worlds-network`], { signal });
    await backend.run(['cp', `${trust}/.`, `${name}:/trust`], { signal });
    await rm(join(configDirectory, 'keys.json'), { force: true });
    await backend.run(['start', name], { signal });
    const ready = await waitForReady({ backend, name, signal, timeoutMs: readyTimeoutMs });
    const addressRoutes = admitted.routes.filter(route => ADDRESS.test(route.hostname)).map(route => `${route.hostname}:${route.port}`);
    const route = await openWorldRoute({ backend, gateway: name, routeName, namespace, network, address: ready.address, image: simulatorRuntime.image, routeCommand, routeMechanisms, labels, aliases, addressRoutes, signal, timeoutMs: readyTimeoutMs });
    const injection = networkTrustInjection({ runtime: applicationRuntime, imageEnv, stores: stores.stores, cargoLock, volume, route: route.status, compiledRoots, programSource: programSource && `${programSource}/programs`, certificateWindow: { notBefore: new Date(material.validFrom).toISOString(), notAfter: new Date(material.validTo).toISOString() } });
    // The configuration keys the world binds: set on the application, then read back from the created container.
    const bindings = admitted.bindings ?? [];
    let observedBindings = null;
    return Object.freeze({
      gateway: name, address: ready.address, trust: injection.profile, networkMode: `container:${route.namespaceId}`,
      createArguments: [...injection.createArguments, ...bindings.flatMap(binding => ['--env', `${binding.key}=${binding.value}`])],
      bindings,
      // After the application container is created and before it starts: read
      // back the environment the container was created with.
      prepare: async container => {
        if (bindings.length) observedBindings = observeBindings(JSON.parse(await backend.run(['inspect', '--format', '{{json .Config.Env}}', container], { signal })), bindings);
      },
      collect: async () => [
        ...parseGatewayLog(await backend.run(['logs', name], { signal: undefined, maxBuffer: 16 * 1024 * 1024 })),
        ...parseGatewayLog(await backend.run(['logs', routeName], { signal: undefined, maxBuffer: 16 * 1024 * 1024 })).filter(event => event.event === 'escape' || event.event === 'route-ready'),
        ...(observedBindings ?? []).map(binding => ({ pwnet: 1, event: 'binding', ...binding })),
      ],
      close,
    });
  } catch (error) {
    try { await close(); } catch (cleanup) { throw Object.assign(new AggregateError([error, cleanup], 'Network world start and cleanup failed'), { code: 'CLEANUP_UNCONFIRMED' }); }
    throw error;
  }
}

/**
 * An admitted network world on its own internal network, for one process
 * container named `name`: creates the network, opens the world on it and
 * returns what the process needs to join it (`network`, the network mode of
 * the world's application namespace, and `createArguments`),
 * a collector that turns the gateway log into the world's evidence, and a
 * cleanup that closes the world and removes the network.
 */
export async function openOwnedNetworkWorld({ backend, admitted, name, source, applicationImage, applicationRuntime, imageEnv = [], keys = {}, validAt = [], signal }) {
  const network = `pw-netw-${randomUUID()}`, owner = { label: 'dev.worlds.network-world-owner', value: name };
  await backend.run(['network', 'create', '--internal', '--label', `${owner.label}=${owner.value}`, network], { signal });
  const removeNetwork = async () => { try { await backend.run(['network', 'rm', network]); } catch (error) { if (!/No such|not found/iu.test(error?.message ?? '')) throw error; } };
  let world;
  try {
    world = await openNetworkWorld({ backend, admitted, network, owner, name: `${name}-networld`, runtime: await ensureOwnedProtocolRuntime({ backend }), applicationImage, applicationRuntime, imageEnv, cargoLock: committedCargoLock(source), keys, validAt, signal });
  } catch (error) { await removeNetwork(); throw error; }
  return Object.freeze({
    network: world.networkMode, internalNetwork: network, createArguments: world.createArguments, prepare: world.prepare, trust: world.trust,
    // `run`, from a composed process world, says what its clock answered.
    collect: async (run = {}) => networkWorldEvidence({ admitted, events: await world.collect(), trust: networkTrustAfterRun(world.trust, run) }),
    close: async () => { try { await world.close(); } finally { await removeNetwork(); } },
  });
}

/** The committed Cargo.lock, if any: it says whether a Rust build compiled its trust roots in. */
export function committedCargoLock(source) {
  try { return execFileSync('git', ['-C', source.repository, 'show', `${source.revision}:Cargo.lock`], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return null; }
}

/** The evidence an adapter returns for its network world: the routes it
 * installed, the CA trust it injected, the receipt read from the gateway log
 * and the calibration receipts its cuts claim.
 * Consumers re-admit it with validateNetworkWorldEvidence. */
export function networkWorldEvidence({ admitted, events, trust }) {
  const receipt = networkWorldReceipt({ admitted, events });
  const claimed = new Set(receipt.cuts.map(cut => cut.calibration?.receiptDigest).filter(Boolean));
  const calibrations = [...new Map(admitted.routes.filter(route => claimed.has(route.calibration?.digest)).map(route => [route.calibration.digest, route.calibration])).values()];
  return { kind: 'WorldsNetworkWorldEvidence', version: 1, admittedDigest: admitted.digest, planDigest: admitted.planDigest, inventoryDigest: admitted.inventoryDigest,
    routes: admitted.routes.map(route => ({ cutId: route.cutId, authority: `${route.hostname}:${route.port}`, protocol: route.protocol, model: route.model.kind, artifactDigest: route.model.artifactDigest, ...(route.bindings?.length ? { bindings: route.bindings.map(binding => ({ ...binding })) } : {}) })),
    trust, receipt, gatewayLogDigest: assuranceDigest(events), ...(calibrations.length ? { calibrations } : {}) };
}

/** Parse the gateway's JSON lines; anything else in its output is ignored. */
export function parseGatewayLog(text) {
  const events = [];
  for (const line of String(text).split('\n')) {
    if (!line.startsWith('{"pwnet":1')) continue;
    try { events.push(JSON.parse(line)); } catch {}
  }
  return events;
}

/**
 * Turn the gateway log into the world execution receipt. Each admitted cut gets
 * one receipt: installed when the gateway reported its route ready, its calls,
 * the operations it never answered (unused) and the exchanges it refused or
 * could not answer (unexpected). Every crossing the world did not model is an
 * escape with disposition denied, because the gateway refused it.
 */
export function networkWorldReceipt({ admitted, events }) {
  if (admitted?.kind !== 'WorldsAdmittedNetworkWorld' || !Array.isArray(events)) throw new Error('A network world receipt needs its admission and gateway log');
  const ready = events.find(event => event.event === 'ready');
  // A route is installed when the gateway serves it, an address route when the world route also hands it to
  // the gateway, and a bound route when the application was created with every key it binds.
  const routeReady = events.find(event => event.event === 'route-ready');
  const addressed = new Set(Array.isArray(routeReady?.addressRoutes) ? routeReady.addressRoutes : []);
  const bound = new Map(events.filter(event => event.event === 'binding' && event.observed === true).map(event => [event.key, event.value]));
  const served = new Set((ready?.routes ?? []).map(route => route.cutId));
  const installed = new Set(admitted.routes.filter(route => served.has(route.cutId)
    && (!ADDRESS.test(route.hostname) || addressed.has(`${route.hostname}:${route.port}`))
    && (route.bindings ?? []).every(binding => bound.get(binding.key) === binding.value)).map(route => route.cutId));
  const cuts = admitted.routes.map(route => {
    const exchanges = events.filter(event => event.event === 'exchange' && event.cutId === route.cutId);
    const answered = new Set(exchanges.filter(event => event.matched).map(event => event.operation));
    const anyAnswered = answered.size > 0;
    const unused = route.operations.filter(operation => (operation === '/*' || operation === '*') ? !anyAnswered : !answered.has(operation)).map(operation => ({ operation, remaining: 1 }));
    const refused = new Map();
    for (const event of exchanges.filter(item => !item.matched)) {
      const key = JSON.stringify([event.operation, event.reason ?? 'refused']);
      refused.set(key, (refused.get(key) ?? 0) + 1);
    }
    const isInstalled = installed.has(route.cutId);
    // A calibration holds for this run only when every exchange the stand-in
    // answered was one the calibration probed: an HTTP request by method and
    // path, a gRPC call by method, an opaque-TLS exchange (a replay answers
    // only the recorded call or bytes, which are what the calibration sent).
    const http = ['http', 'https'].includes(route.protocol);
    const probedKey = (method, operation) => http ? `${method} ${operation}` : operation;
    const probed = route.calibration ? new Set(route.calibration.cases.map(item => probedKey(item.method, route.protocol === 'tls' ? '*' : route.protocol === 'grpc' ? item.path : new URL(item.path, 'http://calibration.invalid').pathname))) : null;
    const calibrated = probed && isInstalled && exchanges.every(event => !event.matched || probed.has(probedKey(event.method, event.operation)));
    return {
      candidateId: route.cutId, mechanism: NETWORK_WORLD_MECHANISMS.network, basis: route.basis, calibration: calibrated ? { receiptDigest: route.calibration.digest, validUntil: route.calibration.validUntil } : null, installed: isInstalled,
      calls: isInstalled ? exchanges.length : 0, unused: isInstalled ? unused : [],
      unexpected: isInstalled ? [...refused].map(([key, count]) => { const [operation, reason] = JSON.parse(key); return { operation: String(operation).slice(0, 128) || '/', reason, count }; }) : [],
      evidenceDigest: exchanges.length ? assuranceDigest(exchanges.map(({ at: _at, ...event }) => event)) : null,
    };
  });
  const routed = new Set(admitted.routes.map(route => route.hostname));
  const attempted = new Set();
  const groups = new Map();
  const escape = (coordinate, event) => {
    const key = JSON.stringify([coordinate.protocol, coordinate.authority]);
    const group = groups.get(key) ?? { coordinate, events: [] };
    group.events.push(event); groups.set(key, group);
  };
  for (const event of events.filter(item => item.event === 'escape')) {
    const authority = typeof event.authority === 'string' && authorityValid(event.authority) ? event.authority : `unattributed.invalid:${Number.isSafeInteger(event.port) ? event.port : 1}`;
    attempted.add(authority.replace(/:\d+$/u, ''));
    escape({ kind: 'network', protocol: ['http', 'tls', 'tcp', 'udp', 'icmp'].includes(event.protocol) ? event.protocol : 'tcp', authority }, event);
  }
  for (const event of events.filter(item => item.event === 'dns')) {
    if (routed.has(event.name) || attempted.has(event.name) || !authorityValid(`${event.name}:53`)) continue;
    escape({ kind: 'network', protocol: 'dns', authority: `${event.name}:53` }, event);
  }
  const escapes = [...groups.values()].slice(0, 256).map(group => ({ coordinate: group.coordinate, disposition: 'denied', attempts: group.events.length, evidenceDigest: assuranceDigest(group.events.map(({ at: _at, ...event }) => event)) }));
  return sealWorldExecutionReceipt({ planDigest: admitted.admission.planDigest, inventoryDigest: admitted.admission.inventoryDigest, adapter: admitted.admission.adapter, cuts, escapes }, admitted.admission);
}

/**
 * Which bindings the created application container really carries: its
 * environment (image and create arguments merged) must hold each key with
 * exactly the bound value.
 */
export function observeBindings(environment, bindings) {
  const values = new Map();
  for (const entry of Array.isArray(environment) ? environment : []) { const at = String(entry).indexOf('='); if (at > 0) values.set(String(entry).slice(0, at), String(entry).slice(at + 1)); }
  return bindings.map(binding => ({ key: binding.key, value: binding.value, observed: values.get(binding.key) === binding.value }));
}

async function waitForReady({ backend, name, signal, timeoutMs }) {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    signal?.throwIfAborted();
    const logs = await backend.run(['logs', name], { signal, includeStderr: true, maxBuffer: 1024 * 1024 });
    const ready = parseGatewayLog(logs).find(event => event.event === 'ready');
    if (ready) {
      if (typeof ready.address !== 'string' || !/^\d{1,3}(?:\.\d{1,3}){3}$/u.test(ready.address)) throw new Error('Network world gateway reported no private address');
      return ready;
    }
    const state = JSON.parse(await backend.run(['inspect', '--format', '{{json .State}}', name], { signal }));
    if (!state.Running) throw new Error(`Network world gateway exited before readiness: ${logs.slice(-2000)}`);
    if (Date.now() >= deadline) throw new Error('Network world gateway did not become ready');
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

/**
 * The world's only route. The route container shares the gateway's network
 * namespace and takes every diverted crossing there (it alone holds
 * CAP_NET_ADMIN, never the application): by transparent proxy, else through a
 * tun device when the host has one, whichever of `routeMechanisms` the host
 * supports first. The application namespace is a holder container on the
 * world network whose default IPv4 and IPv6 routes are the gateway, set by a
 * one-shot container that exits before the application starts. When no
 * mechanism installs, the route is `unavailable`: names still resolve only to
 * the gateway, and the trust profile names the gap that address-literal
 * crossings fail without being observed.
 */
async function openWorldRoute({ backend, gateway, routeName, namespace, network, address, image, routeCommand, routeMechanisms, labels, aliases, addressRoutes = [], signal, timeoutMs }) {
  const create = device => backend.run(['create', '--name', routeName, '--network', `container:${gateway}`, ...labels, '--user', '0', '--cap-drop', 'ALL', '--cap-add', 'NET_ADMIN', '--cap-add', 'NET_RAW', ...(device ? ['--device', '/dev/net/tun'] : []), '--security-opt', 'no-new-privileges', '--read-only', '--tmpfs', '/run:rw,nosuid,nodev,size=1m', '--memory', '64m', '--memory-swap', '64m', '--cpus', '0.25', '--pids-limit', '64', '--entrypoint', routeCommand[0], image, ...routeCommand.slice(1), address, routeMechanisms.join(','), ...(addressRoutes.length ? [addressRoutes.join(',')] : [])], { signal });
  const tun = routeMechanisms.includes('tun');
  try { await create(tun); await backend.run(['start', routeName], { signal }); }
  catch (error) {
    // A host without /dev/net/tun refuses the device; the route then tries the rest of its mechanisms.
    if (!tun || !/\/dev\/net\/tun/u.test(error?.message ?? '')) throw error;
    await backend.run(['rm', '-f', routeName], { signal });
    await create(false); await backend.run(['start', routeName], { signal });
  }
  const deadline = Date.now() + timeoutMs;
  let status;
  while (!status) {
    signal?.throwIfAborted();
    const events = parseGatewayLog(await backend.run(['logs', routeName], { signal, includeStderr: true, maxBuffer: 1024 * 1024 }));
    const ready = events.find(event => event.event === 'route-ready'), unavailable = events.find(event => event.event === 'route-unavailable');
    if (ready) {
      if (!ROUTE_MECHANISMS.includes(ready.mechanism)) throw new Error('Network world route reported an unknown mechanism');
      status = { state: 'gateway-only-route', mechanism: ready.mechanism, icmp: ready.icmp === true, ipv6: ready.ipv6 === WORLD_IPV6.gateway };
    } else if (unavailable) status = { state: 'unavailable', reason: String(unavailable.reason ?? 'unknown').slice(0, 64) };
    else {
      const state = JSON.parse(await backend.run(['inspect', '--format', '{{json .State}}', routeName], { signal }));
      if (!state.Running) status = { state: 'unavailable', reason: 'route-exited' };
      else if (Date.now() >= deadline) throw new Error('Network world route did not become ready');
      else await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
  await backend.run(['create', '--name', namespace, '--network', `name=${network},${IPV6_ENDPOINT}`, ...aliases.flatMap(alias => ['--network-alias', alias]), '--dns', address, ...labels, '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--read-only', '--memory', '32m', '--memory-swap', '32m', '--cpus', '0.1', '--pids-limit', '8', '--entrypoint', 'node', image, '-e', 'setInterval(() => {}, 2 ** 30)'], { signal });
  await backend.run(['start', namespace], { signal });
  if (status.state === 'gateway-only-route') {
    // IPv6 is routed only when both the gateway and the application namespace have it.
    const ipv6 = status.ipv6 ? `device=$(ip -o -4 route get ${address} | sed -n 's/.* dev \\([^ ]*\\).*/\\1/p') && [ "$(cat /proc/sys/net/ipv6/conf/$device/disable_ipv6)" = 0 ] && ip -6 addr add ${WORLD_IPV6.application} dev "$device" nodad && ip -6 route replace default via ${WORLD_IPV6.gateway} && echo PW-IPV6-ROUTED; ` : '';
    const output = await backend.run(['run', '--rm', '--network', `container:${namespace}`, ...labels, '--user', '0', '--cap-drop', 'ALL', '--cap-add', 'NET_ADMIN', '--security-opt', 'no-new-privileges', '--read-only', '--memory', '32m', '--pids-limit', '8', '--entrypoint', 'sh', image, '-c', `ip route replace default via ${address} && { ${ipv6}true; }`], { signal });
    status = { ...status, ipv6: status.ipv6 && /PW-IPV6-ROUTED/u.test(output) };
  }
  const namespaceId = (await backend.run(['inspect', '--format', '{{.Id}}', namespace], { signal })).trim();
  if (!/^[a-f0-9]{64}$/u.test(namespaceId)) throw new Error('Network world application namespace has no container id');
  return { status, namespaceId };
}

function compiledLinksWebpkiRoots(runtime, cargoLock) { return runtime === 'rust' && typeof cargoLock === 'string' && /\bname = "webpki-roots"/u.test(cargoLock); }

/** Images, by content-addressed id, whose file system carries no compiled-in public root: each is read once per worker. */
const IMAGES_WITHOUT_COMPILED_ROOTS = new Set();
/** Every ELF executable and shared object of the image that carries a
 * public root, read from the image's file system without starting it (the
 * entry is its absolute entrypoint, else its absolute command). */
async function readCompiledRoots({ backend, image, owner, signal }) {
  if (typeof backend.readContainerExport !== 'function') return { status: 'failed', reason: 'the engine cannot export the image file system' };
  const { id, config: inspected } = JSON.parse(await backend.run(['image', 'inspect', '--format', '{"id":{{json .Id}},"config":{{json .Config}}}', image], { signal }));
  const config = inspected ?? {};
  if (IMAGES_WITHOUT_COMPILED_ROOTS.has(id)) return { status: 'scanned', carriers: [], unreached: [], scanned: null, entry: null };
  const first = list => Array.isArray(list) && typeof list[0] === 'string' && list[0].startsWith('/') && !list[0].includes('..') && list[0].length <= 256 ? list[0] : null;
  const entry = first(config.Entrypoint) ?? first(config.Cmd);
  const reader = `pw-program-read-${randomUUID()}`;
  try {
    // Never started: the entrypoint only lets an image without a command be created.
    await backend.run(['create', '--name', reader, '--network', 'none', '--label', `${owner.label}=${owner.value}`, '--entrypoint', '/worlds-image-reader', image], { signal });
    const scan = await backend.readContainerExport(reader, stream => compiledRootCarriers(stream, { entry }), { signal });
    if (/^sha256:[a-f0-9]{64}$/u.test(id ?? '') && !scan.carriers.length && !scan.unreached.length) { if (IMAGES_WITHOUT_COMPILED_ROOTS.size >= 256) IMAGES_WITHOUT_COMPILED_ROOTS.clear(); IMAGES_WITHOUT_COMPILED_ROOTS.add(id); }
    return { status: 'scanned', ...scan };
  } catch (error) { return { status: 'failed', reason: String(error?.message ?? error).slice(0, 200) }; }
  finally { try { await backend.run(['rm', '-f', reader]); } catch {} }
}

/** Write the world's copy of each carrier with its displaced root substituted
 * by the world CA, readable (and, for an executable, executable) by any user. */
async function substituteCompiledRoots({ compiled, plan, caPem, directory }) {
  if (compiled.status === 'failed') return { status: 'failed', reason: compiled.reason, programs: [], unreached: [] };
  const programs = [], unreached = [...compiled.unreached, ...(plan?.unreached ?? [])];
  for (const carrier of plan?.planned ?? []) {
    if (!MOUNTABLE_PATH.test(carrier.path) || carrier.path.split('/').includes('..')) { unreached.push({ path: carrier.path.slice(0, 256), reason: 'its path cannot be bound into a container' }); continue; }
    if (programs.length >= COMPILED_PROGRAM_LIMIT) { unreached.push({ path: carrier.path, reason: `the world binds at most ${COMPILED_PROGRAM_LIMIT} program copies` }); continue; }
    try {
      const { patched, occurrences, before, after } = substituteRoot(carrier.binary, carrier.displaced, caPem);
      const file = join(directory, String(programs.length)), mode = carrier.mode & 0o111 ? 0o555 : 0o444;
      await mkdir(directory, { recursive: true, mode: 0o755 });
      await writeFile(file, patched, { mode });
      await chmod(file, mode);
      programs.push({ path: carrier.path, role: carrier.role, displaced: carrier.displaced.subject, occurrences, before, after });
    } catch (error) { unreached.push({ path: carrier.path, reason: String(error?.message ?? error).slice(0, 200) }); }
  }
  return { status: programs.length ? 'substituted' : 'none', programs, unreached };
}

/** The directory a local volume keeps its files in on the engine host, which a
 * bind mount can take a single file from; null for any other volume driver. */
async function volumeHostDirectory({ backend, volume, signal }) {
  try {
    const inspected = JSON.parse(await backend.run(['volume', 'inspect', '--format', '{{json .}}', volume], { signal }));
    const options = inspected?.Options ?? {};
    return inspected?.Driver === 'local' && plain(options) && !Object.keys(options).length && typeof inspected.Mountpoint === 'string' && MOUNTABLE_PATH.test(inspected.Mountpoint) && !inspected.Mountpoint.split('/').includes('..') ? inspected.Mountpoint : null;
  } catch { return null; }
}

/** Copy the application image's own system trust stores, without starting it,
 * and add the world CA to each copy: to its bundle and as a hashed entry. */
async function copySystemTrustStores({ backend, image, owner, directory, caPem, caPath, signal }) {
  const reader = `pw-trust-read-${randomUUID()}`;
  const scratch = await mkdtemp(join(tmpdir(), 'worlds-trust-read-'));
  try {
    await backend.run(['create', '--name', reader, '--network', 'none', '--label', `${owner.label}=${owner.value}`, image], { signal });
    const stores = [];
    let text = '';
    for (const store of SYSTEM_TRUST_STORES) {
      const bundleCopy = join(scratch, `bundle-${stores.length}.pem`);
      try { await backend.run(['cp', '-L', `${reader}:${store.directory}/${store.bundle}`, bundleCopy], { signal }); } catch { continue; }
      const bundle = await readFile(bundleCopy, 'utf8');
      if (!bundle.includes('-----BEGIN CERTIFICATE-----')) continue;
      const subpath = `stores/${stores.length}`, target = join(directory, String(stores.length));
      await mkdir(target, { recursive: true, mode: 0o755 });
      await backend.run(['cp', `${reader}:${store.directory}/.`, target], { signal });
      await rm(join(target, store.bundle), { force: true });
      await writeFile(join(target, store.bundle), `${bundle}${bundle.endsWith('\n') ? '' : '\n'}${caPem}`, { mode: 0o644 });
      await writeFile(join(target, 'worlds-network-world.pem'), caPem, { mode: 0o644 });
      const hash = await subjectHash(caPath);
      if (hash) for (let index = 0; index < 10; index++) { const name = join(target, `${hash}.${index}`); try { await writeFile(name, caPem, { flag: 'wx', mode: 0o644 }); break; } catch (error) { if (error.code !== 'EEXIST') throw error; } }
      stores.push({ directory: store.directory, subpath });
      if (!text) text = bundle;
    }
    return { stores, text };
  } finally {
    try { await backend.run(['rm', '-f', reader]); } catch {}
    await rm(scratch, { recursive: true, force: true });
  }
}
async function subjectHash(caPath, openssl = 'openssl') {
  try { return (await execute(openssl, ['x509', '-subject_hash', '-noout', '-in', caPath], { timeout: 15000 })).stdout.trim(); } catch { return null; }
}

function admissionKey(capabilities, purpose) {
  if (typeof capabilities.secretStore?.admissionKey !== 'function') throw new Error(`Replay cuts need the host SecretStore admission key (${purpose})`);
  return capabilities.secretStore.admissionKey(purpose);
}
/** The same source anchors, whatever their order (an inventory keeps them in canonical order, discovery by path and line). */
function sameAnchors(left, right) {
  const key = anchors => anchors.map(anchor => JSON.stringify([anchor.path, anchor.startLine, anchor.endLine, anchor.sourceDigest])).sort().join('\n');
  return left.length === right.length && key(left) === key(right);
}
function sealed(body) { return { ...body, digest: `sha256:${createHash('sha256').update(JSON.stringify(body)).digest('hex')}` }; }
function splitAuthority(authority) { const index = authority.lastIndexOf(':'); return [authority.slice(0, index), authority.slice(index + 1)]; }
function authorityValid(authority) { return /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*|\[[0-9a-f:.]{2,45}\]):([0-9]{1,5})$/u.test(authority) && authority.length <= 260; }
