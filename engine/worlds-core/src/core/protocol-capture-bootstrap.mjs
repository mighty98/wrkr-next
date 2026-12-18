import {createHash} from 'node:crypto';
import {readFile, rm} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import {compileWorkloadPack} from '@thewrkr/worlds-core/core/workload';
import {createOwnedTlsMaterial} from '@thewrkr/worlds-boundary/core/owned-tls';
import {verifyOwnedProtocolRuntime, ownedProtocolRuntimeCommand} from '@thewrkr/worlds-worker/core/protocol-runtime';
import {admitPrivateProtocolCapture} from '@thewrkr/worlds-intake/core/protocol-capture-learning';
import {GRPC_REPLAY_ADMISSION_KEY_PURPOSE} from '@thewrkr/worlds-boundary/grpc/grpc-replay-gateway';
import {OPAQUE_TLS_REPLAY_ADMISSION_KEY_PURPOSE} from '@thewrkr/worlds-boundary/core/opaque-tls-replay';

const canonical = value => JSON.stringify(value, (_, item) => item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
const sha = value => `sha256:${createHash('sha256').update(canonical(value)).digest('hex')}`;
const hash = value => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/i.test(value);
const plain = value => value && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
const id = value => typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_.:-]{0,127}$/.test(value);
const boundaryId = value => typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_.:@/-]{0,511}$/.test(value) && !value.split('/').includes('..');
const image = value => typeof value === 'string' && /^(?:[A-Za-z0-9._:/-]+@)?sha256:[a-f0-9]{64}$/i.test(value);
const hostname = value => typeof value === 'string' && /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(value);
const base64 = value => typeof value === 'string' && value.length > 0 && value.length <= 4 * 1024 * 1024 && Buffer.from(value, 'base64').toString('base64') === value;
const command = value => Array.isArray(value) && value.length && value.length <= 64 && value.every(item => typeof item === 'string' && item && !item.includes('\0') && Buffer.byteLength(item) <= 4096);
const envName = value => typeof value === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(value);

/** Select one literal Node start command from the pinned discovery record.
 * Ambiguous scripts and shell syntax remain explicit scheduling work. */
export function deriveDiscoveredProtocolExecution({discovery, plan} = {}) {
  if (!plain(discovery) || discovery.kind !== 'RepositoryDiscovery' || discovery.status !== 'proposed' || !Array.isArray(discovery.startCandidates) || !plain(plan) || plan.kind !== 'WorldsUniversalDependencyFabricPlan' || typeof plan?.target?.runtimeId !== 'string') throw new Error('Pinned discovery and fabric plan are required for execution derivation');
  const dockerfile = /^container:(.+)$/.exec(plan.target.runtimeId)?.[1], root = dockerfile?.includes('/') ? dockerfile.slice(0, dockerfile.lastIndexOf('/')) : '';
  // Source-language targets execute from the repository root; Dockerfile
  // targets execute relative to the Dockerfile directory. Both are pinned
  // discovery coordinates, so neither requires a caller-supplied command.
  const candidates = discovery.startCandidates.filter(candidate => candidate?.kind === 'npm-script' && typeof candidate.value === 'string' && (candidate.evidence ?? []).some(entry => {
    const path = entry?.path; return typeof path === 'string' && root !== null && (root === '' ? !path.includes('/') : path.startsWith(`${root}/`));
  })).map(candidate => {
    const match = /^node\s+([A-Za-z0-9._/-]+\.(?:mjs|cjs|js))((?:\s+--[A-Za-z][A-Za-z0-9-]*(?:=[A-Za-z0-9._/-]+)?)*)$/.exec(candidate.value);
    const flags = match?.[2]?.trim() ? match[2].trim().split(/\s+/) : [];
    return match && !match[1].split('/').includes('..') ? {candidate, command: ['node', match[1], ...flags]} : null;
  }).filter(Boolean);
  if (candidates.length !== 1) throw new Error('Exactly one literal source-discovered Node start command is required');
  return Object.freeze({command: candidates[0].command, timeoutMs: 30000, startCandidateId: candidates[0].candidate.id, source: 'pinned-discovery'});
}

/** Derive an endpoint/CA injection only from unique source discovery evidence. */
export function deriveDiscoveredProtocolRuntimeBinding({request, mountPath = '/worlds/protocol-ca'} = {}) {
  const evidence = request?.evidence, runtimeBinding = evidence?.runtimeBinding;
  let authority = evidence?.authority;
  if (authority === undefined && typeof evidence?.origin === 'string') try { authority = new URL(evidence.origin).hostname; } catch { authority = undefined; }
  if (!plain(request) || request.kind !== 'WorldsDependencyClassificationRequest' || request.version !== 1 || !boundaryId(request.boundaryId) || !plain(evidence) || !hostname(authority) || !plain(runtimeBinding) || Object.keys(runtimeBinding).sort().join(',') !== 'confidence,configurationKey,trustKey' || runtimeBinding.confidence !== 'source-literal-unique' || !envName(runtimeBinding.configurationKey) || !envName(runtimeBinding.trustKey) || runtimeBinding.configurationKey === runtimeBinding.trustKey || typeof mountPath !== 'string' || !mountPath.startsWith('/') || mountPath.includes('..')) throw new Error('A unique source-discovered endpoint and trust binding is required');
  return Object.freeze({boundaryId: request.boundaryId, hostname: authority.toLowerCase(), configuration: {key: runtimeBinding.configurationKey, value: `https://${authority.toLowerCase()}`}, trust: {key: runtimeBinding.trustKey, mountPath}});
}

/**
 * Derive a first private response from one immutable source blob only when the
 * program has exactly one bounded literal response expectation. This is an
 * owned bootstrap aid, not a protocol guesser: ambiguous or dynamic programs
 * must proceed through the bounded observation/synthesis lane instead.
 */
export function deriveSourceBoundProvisionalResponse({repository, request} = {}) {
  const path = request?.evidence?.path;
  if (typeof repository !== 'string' || !repository || !plain(request) || !plain(request.source) || !/^[a-f0-9]{40,64}$/i.test(request.source.commit) || typeof path !== 'string' || !path || path.startsWith('/') || path.split('/').includes('..')) throw new Error('Pinned repository and source evidence path are required for provisional response derivation');
  let source;
  try { source = execFileSync('git', ['-C', repository, 'show', `${request.source.commit}:${path}`], {encoding: 'utf8', maxBuffer: 1024 * 1024 + 4096, stdio: ['ignore', 'pipe', 'pipe']}); }
  catch { throw new Error('Pinned source evidence blob is unavailable for provisional response derivation'); }
  if (Buffer.byteLength(source) > 1024 * 1024) throw new Error('Pinned source evidence exceeds provisional response bound');
  const candidates = [];
  for (const match of source.matchAll(/\b(?:expected|response)\s*=\s*Buffer\.from\(\s*\[([0-9\s,]+)\]\s*\)/g)) {
    const values = match[1].split(',').map(value => value.trim()).filter(Boolean).map(Number);
    if (values.length && values.length <= 1024 * 1024 && values.every(value => Number.isInteger(value) && value >= 0 && value <= 255)) candidates.push(Buffer.from(values));
  }
  for (const match of source.matchAll(/\bresponse\s*!=\s*b(['"])([^\\\r\n]*?)\1/g)) candidates.push(Buffer.from(match[2], 'utf8'));
  for (const match of source.matchAll(/\bstring\s*\(\s*(?:reply|response)\s*\)\s*!=\s*(['"])([^\\\r\n]*?)\1/g)) candidates.push(Buffer.from(match[2], 'utf8'));
  // HTTP clients consume a framed response.  A unique literal body assertion
  // in the pinned source is enough to construct only that deterministic
  // success frame; status, headers, and dynamic payloads remain observation
  // work rather than fabricated behavior.
  for (const match of source.matchAll(/\b(?:body|text)\s*!==?\s*(['"])([^\\\r\n]*?)\1/g)) {
    const body = Buffer.from(match[2], 'utf8');
    candidates.push(Buffer.concat([Buffer.from(`HTTP/1.1 200 OK\r\ncontent-type: text/plain; charset=utf-8\r\ncontent-length: ${body.length}\r\nconnection: close\r\n\r\n`, 'utf8'), body]));
  }
  // Inline fetch assertions are as deterministic as an assigned body check.
  for (const match of source.matchAll(/\bawait\s+[^;\r\n]*?\.(?:text|json)\s*\(\s*\)\s*!==?\s*(['"])([^\\\r\n]*?)\1/g)) {
    const body = Buffer.from(match[2], 'utf8');
    candidates.push(Buffer.concat([Buffer.from(`HTTP/1.1 200 OK\r\ncontent-type: text/plain; charset=utf-8\r\ncontent-length: ${body.length}\r\nconnection: close\r\n\r\n`, 'utf8'), body]));
  }
  const values = [...new Map(candidates.filter(value => value.length && value.length <= 1024 * 1024).map(value => [value.toString('base64'), value])).values()];
  if (values.length !== 1) throw new Error('Pinned source does not contain one unambiguous bounded response expectation');
  return values[0].toString('base64');
}

/**
 * Run a source target once against an owned opaque-TLS recorder and return an
 * admitted capture. The recorder is a provisional private simulator: it has
 * no public route, no provider credential, and no repository-supplied image.
 * Its response is a bounded candidate supplied by the simulation planner.
 */
async function bootstrapPrivateProtocolCapture({protocol, grpcMethod, runtime, backend, secretStore, simulatorRuntime, target, source, binding, transport = 'binary', responseBase64, execution, metadata, revisions, requestKey, tlsDirectory, isolationClass = 'trusted-product', bootstrap} = {}) {
  const grpc = protocol === 'grpc';
  const inputChecks = {
    runtime: Boolean(runtime && typeof runtime.create === 'function' && typeof runtime.destroy === 'function'), backend: Boolean(backend && typeof backend.exec === 'function' && typeof backend.readStdoutBytes === 'function'), secretStore: Boolean(secretStore && typeof secretStore.put === 'function' && typeof secretStore.remove === 'function' && typeof secretStore.admissionKey === 'function'), target: Boolean(plain(target) && id(target?.id) && image(target?.image)), source: Boolean(plain(source) && /^[a-f0-9]{40,64}$/i.test(source.commit) && /^[a-f0-9]{40,64}$/i.test(source.tree)), binding: Boolean(plain(binding) && boundaryId(binding.boundaryId) && hostname(binding.hostname) && plain(binding.configuration) && /^[A-Za-z_][A-Za-z0-9_]*$/.test(binding.configuration.key) && binding.configuration.value === `https://${binding.hostname}` && plain(binding.trust) && /^[A-Za-z_][A-Za-z0-9_]*$/.test(binding.trust.key) && typeof binding.trust.mountPath === 'string' && binding.trust.mountPath.startsWith('/') && !binding.trust.mountPath.includes('..')), transport: Boolean((!grpc && ['http','binary','queue','streaming'].includes(transport)) || (grpc && /^\/[A-Za-z][A-Za-z0-9_.]*\/[A-Za-z][A-Za-z0-9_]*$/.test(grpcMethod ?? '') && transport === 'grpc')), response: base64(responseBase64), execution: Boolean(plain(execution) && command(execution.command) && Number.isInteger(execution.timeoutMs) && execution.timeoutMs >= 100 && execution.timeoutMs <= 120000), metadata: Boolean(plain(metadata) && id(metadata.name)), revisions: Boolean(plain(revisions) && revisions.baseline && revisions.candidate), requestKey: id(requestKey), tlsDirectory: typeof tlsDirectory === 'string' && Boolean(tlsDirectory),
  };
  const invalidInput = Object.entries(inputChecks).filter(([, valid]) => !valid).map(([name]) => name);
  if (invalidInput.length) throw Object.assign(new Error(`Owned bootstrap input is invalid: ${invalidInput.join(', ')}`), {code: 'OWNED_PROTOCOL_BOOTSTRAP_INPUT_INVALID', invalidInput});
  const ownedRuntime = verifyOwnedProtocolRuntime(simulatorRuntime);
  if (isolationClass !== 'trusted-product') throw new Error('The Docker recorder bootstrap currently requires trusted-product isolation');
  const scope = {namespace: metadata.name};
  const tls = await createOwnedTlsMaterial({directory: tlsDirectory, worldId: metadata.name, hostnames: [binding.hostname]});
  let world, capture, executionResult, cleanup, secretRefs = [];
  try {
    const [certificate, privateKey, ca] = await Promise.all([readFile(tls.certPath), readFile(tls.keyPath), readFile(tls.caPath)]);
    const put = (name, value) => { const ref = secretStore.put({name, value, scope}); secretRefs.push(ref); return ref; };
    const suffix = sha({source, boundaryId: binding.boundaryId, targetImage: target.image}).slice(7, 19);
    const recorderId = `recorder-${suffix}`, caVolume = `capture-ca-${suffix}`, captureVolume = `capture-data-${suffix}`;
    const executionDigest = sha({kind: 'WorldsOpaqueCaptureExecution', version: 1, source, targetImage: target.image, boundaryId: binding.boundaryId, command: execution.command});
    const secrets = {
      response: put(`capture-response-${suffix}`, responseBase64),
      certificate: put(`capture-certificate-${suffix}`, certificate.toString('base64')),
      privateKey: put(`capture-private-key-${suffix}`, privateKey.toString('base64')),
      ca: put(`capture-ca-${suffix}`, ca.toString('base64')),
    };
    const tlsPrefix = grpc ? 'WORLDS_GRPC_TLS' : 'WORLDS_OPAQUE_TLS';
    const recorderCell = grpc ? 'grpc-recorder' : 'opaque-tls-recorder';
    const recorder = {id: recorderId, image: ownedRuntime.image, workerOwnedRuntime: {sourceDigest: ownedRuntime.sourceDigest, dockerfileDigest: ownedRuntime.dockerfileDigest, receiptDigest: ownedRuntime.digest}, command: ownedProtocolRuntimeCommand(ownedRuntime, recorderCell), provides: [`private-service:${binding.boundaryId}`], networkAliases: [binding.hostname], secretEnv: {WORLDS_RECORDER_RESPONSE_BASE64: secrets.response, [`${tlsPrefix}_CERTIFICATE_BASE64`]: secrets.certificate, [`${tlsPrefix}_PRIVATE_KEY_BASE64`]: secrets.privateKey, [`${tlsPrefix}_CA_BASE64`]: secrets.ca}, env: {...(grpc ? {WORLDS_GRPC_CAPTURE_METHOD: grpcMethod, WORLDS_GRPC_TLS_PORT: '443', WORLDS_GRPC_CA_OUTPUT_FILE: '/ca/provider-ca.pem'} : {WORLDS_OPAQUE_TLS_PORT: '443', WORLDS_OPAQUE_CA_OUTPUT_FILE: '/ca/provider-ca.pem'}), WORLDS_RECORDER_CAPTURE_FILE: '/capture/capture.json', WORLDS_CAPTURE_SOURCE_COMMIT: source.commit, WORLDS_CAPTURE_SOURCE_TREE: source.tree, WORLDS_DEPENDENCY_BOUNDARY_ID: binding.boundaryId, WORLDS_CAPTURE_AUTHORITY: binding.hostname, ...(grpc ? {} : {WORLDS_CAPTURE_TRANSPORT: transport}), WORLDS_CAPTURE_COLLECTOR_IMPLEMENTATION_DIGEST: sha({cell: recorderCell, runtime: ownedRuntime.sourceDigest}), WORLDS_CAPTURE_EXECUTION_DIGEST: executionDigest}, volumes: [{name: caVolume, mountPath: '/ca', readOnly: false}, {name: captureVolume, mountPath: '/capture', readOnly: false}], resources: {memoryMb: 128, cpus: 0.25, pids: 64, tmpfsMb: 32}, health: {command: ['node', '-e', "const n=require('net').connect(443,'127.0.0.1');n.on('connect',()=>{n.end();process.exit(0)});n.on('error',()=>process.exit(1))"], timeoutMs: 30000, probeTimeoutMs: 5000}};
    const sourceTarget = {...structuredClone(target), command: ['/bin/sh', '-c', 'while :; do sleep 3600; done'], provides: [...new Set([...(target.provides ?? []), `target:${target.id}`])], requiresCapabilities: [...new Set([...(target.requiresCapabilities ?? []), `private-service:${binding.boundaryId}`])], env: {...(target.env ?? {}), [binding.configuration.key]: binding.configuration.value, [binding.trust.key]: `${binding.trust.mountPath}/provider-ca.pem`}, volumes: [...(target.volumes ?? []), {name: caVolume, mountPath: binding.trust.mountPath, readOnly: true}]};
    const plan = compileWorkloadPack({kind: 'WorkloadPack', apiVersion: 'worlds.dev/v1alpha1', metadata, revisions, isolationClass, publicEgress: false, egress: {mode: 'deny'}, components: [recorder, sourceTarget], boundaries: [{id: binding.boundaryId, componentId: recorderId, provides: [`capture:${binding.boundaryId}`], fidelity: 'record-replay', artifactDigest: executionDigest, destination: {hostname: binding.hostname}}], claims: [{id: `capture-${suffix}`, requiresCapabilities: [`target:${target.id}`]}]});
    try { world = await runtime.create(plan, {ttlMs: Math.min(300000, execution.timeoutMs + 120000), requestKey}); }
    catch (error) { const containerId = error?.readiness?.containerId; let logs = ''; if (containerId) try { logs = await backend.logs(containerId); } catch {} throw new Error(`Recorder bootstrap allocation failed: ${error instanceof Error ? error.message : String(error)}${logs ? ` recorder=${logs.slice(0, 2048)}` : ''}`); }
    const targetContainer = runtime.get(world.id).containers[target.id], recorderContainer = runtime.get(world.id).containers[recorderId];
    executionResult = await backend.exec(targetContainer, execution.command, {timeoutMs: execution.timeoutMs});
    if (executionResult.exitCode !== 0) {
      let recorderLogs = '';
      try { recorderLogs = await backend.logs(recorderContainer); } catch {}
      throw new Error(`Source target did not complete against the private recorder: ${String(executionResult.stderr ?? executionResult.stdout ?? '').slice(0, 4096)} recorder=${recorderLogs.slice(0, 1024)}`);
    }
    let bytes;
    try { bytes = await backend.readStdoutBytes(['exec', recorderContainer, '/bin/cat', '/capture/capture.json'], {maxBytes: 2 * 1024 * 1024}); }
    catch (error) { let recorderLogs = ''; try { recorderLogs = await backend.logs(recorderContainer); } catch {} throw new Error(`Recorder capture artifact unavailable after source execution: ${String(error.message).slice(0, 1024)} recorder=${recorderLogs.slice(0, 2048)}`); }
    capture = JSON.parse(bytes.toString('utf8'));
    // The host key, not the recorder container, seals the replay checkpoint.
    const admitted = admitPrivateProtocolCapture(capture, grpc ? {key: secretStore.admissionKey(GRPC_REPLAY_ADMISSION_KEY_PURPOSE)} : {opaqueKey: secretStore.admissionKey(OPAQUE_TLS_REPLAY_ADMISSION_KEY_PURPOSE)});
    if (admitted.boundaryId !== binding.boundaryId || admitted.transport !== transport || capture.collector.executionDigest !== executionDigest) throw new Error('Recorder capture does not bind the admitted bootstrap execution');
    cleanup = await runtime.destroy(world.id);
    world = null;
    const body = {kind: grpc ? 'WorldsGrpcCaptureBootstrapReceipt' : 'WorldsOpaqueTlsCaptureBootstrapReceipt', version: 1, status: 'passed', source, targetImage: target.image, boundaryId: binding.boundaryId, binding: {hostname: binding.hostname, configuration: binding.configuration, trust: binding.trust}, captureDigest: capture.digest, checkpointDigest: admitted.checkpoint.digest, modelAdmissionDigest: admitted.digest, execution: {commandDigest: sha(execution.command), stdoutDigest: sha(executionResult.stdout ?? ''), exitCode: executionResult.exitCode}, privateEgress: true, cleanup: cleanup?.cleanup?.verified === true, simulatorRuntime: {image: ownedRuntime.image, sourceDigest: ownedRuntime.sourceDigest, dockerfileDigest: ownedRuntime.dockerfileDigest, digest: ownedRuntime.digest}, ...(bootstrap ? {bootstrap} : {})};
    if (!body.cleanup) throw new Error('Bootstrap world cleanup was not verified');
    const receipt = {...body, digest: sha(body), capture: admitted};
    Object.defineProperty(receipt, 'executionOutput', {value: String(executionResult.stdout ?? ''), enumerable: false, writable: false, configurable: false});
    // Capture bytes never enter a portable receipt. This private, non-enumerable
    // handoff lets the owned scheduler learn a replay checkpoint immediately.
    Object.defineProperty(receipt, 'privateCapture', {value: capture, enumerable: false, writable: false, configurable: false});
    return Object.freeze(receipt);
  } finally {
    if (world) try { await runtime.destroy(world.id); } catch {}
    for (const ref of secretRefs) try { secretStore.remove(ref, {scope}); } catch {}
    await rm(tls.directory, {recursive: true, force: true});
  }
}

export function bootstrapOpaqueTlsProtocolCapture(options = {}) {
  return bootstrapPrivateProtocolCapture({...options, protocol: 'opaque'});
}

/** Run a source target once against an owned unary-gRPC recorder. */
export function bootstrapGrpcProtocolCapture({method, ...options} = {}) {
  return bootstrapPrivateProtocolCapture({...options, protocol: 'grpc', transport: 'grpc', grpcMethod: method});
}

/**
 * Select an owned private collector from a sealed discovery request. This is
 * intentionally transport-driven: it never branches on a vendor, SDK, or
 * repository name. A gRPC method is accepted only when discovery retained the
 * exact literal coordinate that the recorder will enforce.
 */
export function bootstrapDiscoveredProtocolCapture({request, binding, discovery, plan, ...options} = {}) {
  const bindingDerived = binding === undefined;
  const responseDerived = options.responseBase64 === undefined;
  binding ??= deriveDiscoveredProtocolRuntimeBinding({request});
  options.responseBase64 ??= deriveSourceBoundProvisionalResponse({repository: options.repository, request});
  options.execution ??= deriveDiscoveredProtocolExecution({discovery, plan});
  let discoveredHostname = request?.evidence?.authority;
  if (discoveredHostname === undefined && typeof request?.evidence?.origin === 'string') try { discoveredHostname = new URL(request.evidence.origin).hostname; } catch { discoveredHostname = undefined; }
  if (!plain(request) || request.kind !== 'WorldsDependencyClassificationRequest' || request.version !== 1 || !boundaryId(request.boundaryId) || !plain(request.evidence) || !plain(binding) || binding.boundaryId !== request.boundaryId || binding.hostname !== String(discoveredHostname ?? '').toLowerCase()) throw new Error('A source-bound discovery request and matching private runtime binding are required');
  const bootstrap = Object.freeze({collector: request.transport === 'grpc' ? 'owned-grpc-recorder' : 'owned-opaque-tls-recorder', binding: bindingDerived ? 'source-derived' : 'supplied', provisionalResponse: responseDerived ? 'pinned-source-derived' : 'supplied'});
  if (request.transport === 'grpc') {
    if (typeof request.evidence.method !== 'string' || !/^\/[A-Za-z][A-Za-z0-9_.]*\/[A-Za-z][A-Za-z0-9_]*$/.test(request.evidence.method)) throw new Error('gRPC bootstrap requires a statically discovered method coordinate');
    return bootstrapGrpcProtocolCapture({...options, binding, method: request.evidence.method, bootstrap});
  }
  if (['http', 'binary', 'queue', 'streaming'].includes(request.transport)) return bootstrapOpaqueTlsProtocolCapture({...options, binding, transport: request.transport, bootstrap});
  throw new Error(`No owned protocol collector is available for ${String(request.transport)}`);
}

/**
 * Dispatch every currently observable protocol request in a fabric plan. The
 * caller supplies only execution coordinates for each target; collector
 * selection, endpoint/trust binding, response derivation, admission, and
 * source binding remain owned by the wrkr.
 */
export async function bootstrapDiscoveredProtocolCaptures({plan, discovery, jobs = []} = {}) {
  if (!plain(plan) || plan.kind !== 'WorldsUniversalDependencyFabricPlan' || plan.version !== 1 || plan.status !== 'classification-required' || !plain(plan.source) || !Array.isArray(plan.requests) || !Array.isArray(jobs)) throw new Error('A universal dependency fabric plan and bootstrap jobs are required');
  const requests = new Map(plan.requests.map(request => [request?.boundaryId, request]));
  if (requests.size !== plan.requests.length) throw new Error('Fabric plan has duplicate boundary requests');
  const seen = new Set(), receipts = [];
  for (const job of jobs) {
    if (!plain(job) || !boundaryId(job.boundaryId) || seen.has(job.boundaryId)) throw new Error('Every bootstrap job needs one unique boundary id');
    seen.add(job.boundaryId);
    const request = requests.get(job.boundaryId);
    if (!request || !['grpc', 'http', 'binary', 'queue', 'streaming'].includes(request.transport)) throw new Error('Bootstrap job does not select an observable protocol request');
    const {boundaryId: ignored, ...options} = job;
    options.execution ??= deriveDiscoveredProtocolExecution({discovery, plan});
    const receipt = await bootstrapDiscoveredProtocolCapture({request, source: plan.source, discovery, plan, ...options});
    if (receipt.boundaryId !== request.boundaryId || receipt.capture?.transport !== request.transport) throw new Error('Bootstrap receipt is not bound to its fabric request');
    receipts.push(receipt);
  }
  return Object.freeze(receipts.sort((left, right) => left.boundaryId.localeCompare(right.boundaryId)));
}
