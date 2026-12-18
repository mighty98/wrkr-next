import {createHash} from 'node:crypto';
import {composeUniversalDependencyWorld, prepareUniversalDependencyProtocolSecrets} from '@thewrkr/worlds-core/universal/universal-world-composition';
import {deriveUniversalDependencyRuntimeBindings, verifyUniversalDependencyFabricResolution} from '@thewrkr/worlds-intake/core/universal-dependency-fabric';

const canonical = value => JSON.stringify(value, (_, item) => item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
const sha = value => `sha256:${createHash('sha256').update(canonical(value)).digest('hex')}`;
const plain = value => value && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
const id = value => typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_.:-]{0,127}$/.test(value);
const command = value => Array.isArray(value) && value.length && value.length <= 64 && value.every(item => typeof item === 'string' && item && !item.includes('\0') && Buffer.byteLength(item) <= 4096);

function secretRefs(value) {
  if (!plain(value)) return [];
  return Object.values(value).flatMap(item => plain(item) ? Object.values(item).filter(ref => typeof ref === 'string' && ref.startsWith('pwsecret:v1:')) : []);
}

/**
 * Execute a learned dependency fabric against an independently admitted
 * product capsule. Bootstrap images cannot enter this path. Checkpoints and
 * TLS keys remain worker-private; the returned receipt contains identities,
 * output digest, exit status, and verified cleanup only.
 */
export async function executeUniversalDependencyReplayWorld({fabric, target, simulatorRuntime, bindingObservations, runtime, backend, secretStore, checkpointDirectory, tlsDirectory, metadata, revisions, claims, execution, requestKey, isolationClass} = {}) {
  fabric = verifyUniversalDependencyFabricResolution(fabric);
  const inputChecks = {fabric: fabric.status === 'resolved' && !fabric.pending.length, runtime: Boolean(runtime && typeof runtime.create === 'function' && typeof runtime.destroy === 'function'), backend: Boolean(backend && typeof backend.exec === 'function'), secretStore: Boolean(secretStore && typeof secretStore.remove === 'function'), metadata: Boolean(plain(metadata) && id(metadata.name)), revisions: Boolean(plain(revisions) && revisions.baseline && revisions.candidate), claims: Array.isArray(claims) && claims.length > 0, productCapsule: Boolean(plain(target?.sourceBuild?.executionCapsule) && target.sourceBuild.executionCapsule.kind === 'ExecutionCapsule'), execution: Boolean(command(execution?.command) && Number.isInteger(execution.timeoutMs) && execution.timeoutMs >= 100 && execution.timeoutMs <= 120000), requestKey: id(requestKey)};
  const invalidInput = Object.entries(inputChecks).filter(([, valid]) => !valid).map(([name]) => name);
  if (invalidInput.length) throw Object.assign(new Error(`Owned replay input is invalid: ${invalidInput.join(', ')}`), {code: 'OWNED_REPLAY_INPUT_INVALID', invalidInput});
  const bindings = deriveUniversalDependencyRuntimeBindings({fabric, observations: bindingObservations});
  // Prefer the strongest declared backend boundary, but keep Docker usable
  // locally: its capability contract intentionally exposes trusted-product
  // only.  This derives from the runtime adapter rather than guessing from a
  // host name or silently retrying with a weaker policy after failure.
  if (isolationClass === undefined) {
    const classes = runtime?.backend?.capabilities?.().isolationClasses;
    isolationClass = Array.isArray(classes) && classes.includes('untrusted-build') ? 'untrusted-build' : 'trusted-product';
  }
  let world, protocolSecrets = {};
  try {
    protocolSecrets = await prepareUniversalDependencyProtocolSecrets({fabric, bindingObservations, checkpointDirectory, secretStore, secretScope: {namespace: metadata.name}, tlsDirectory, worldId: metadata.name});
    // Source images normally start their admitted command as PID 1.  That
    // races the executor: a short-lived command can finish before `exec`, and
    // a failed first invocation is no longer attributable to this replay
    // attempt.  The worker instead keeps the already-materialized image alive
    // and performs exactly the reviewed command once through the owned exec
    // path.  Supported worker recipes use a POSIX shell; a recipe without it
    // is a materializer capability frontier, never a second untracked launch.
    const replayTarget = {...structuredClone(target), command: ['/bin/sh', '-c', 'while :; do sleep 3600; done']};
    const composed = composeUniversalDependencyWorld({fabric, target: replayTarget, simulatorRuntime, bindingObservations, protocolSecrets, metadata, revisions, claims, isolationClass});
    world = await runtime.create(composed.plan, {ttlMs: Math.min(300000, execution.timeoutMs + 120000), requestKey});
    const container = runtime.get(world.id)?.containers?.[target.id];
    if (typeof container !== 'string' || !container) throw new Error('Composed world lacks its product target container');
    const result = await backend.exec(container, execution.command, {timeoutMs: execution.timeoutMs});
    const cleanup = await runtime.destroy(world.id); world = null;
    if (cleanup?.cleanup?.verified !== true) throw new Error('Product replay world cleanup was not verified');
    const body = {kind: 'WorldsUniversalDependencyReplayExecution', version: 1, status: result.exitCode === 0 ? 'passed' : 'failed', source: fabric.source, fabricDigest: fabric.digest, worldDigest: composed.digest, planDigest: composed.plan.digest, target: {id: target.id, executionCapsuleDigest: target.sourceBuild.executionCapsule.digest}, bindings: bindings.map(binding => ({boundaryId: binding.boundaryId, observationDigest: binding.observationDigest})).sort((a,b) => a.boundaryId.localeCompare(b.boundaryId)), execution: {commandDigest: sha(execution.command), stdoutDigest: sha(String(result.stdout ?? '')), stderrDigest: sha(String(result.stderr ?? '')), exitCode: result.exitCode}, privateEgress: true, cleanup: true};
    const receipt = {...body, digest: sha(body)};
    // Failure text can include application data, so it is deliberately not
    // portable receipt material.  Keep a bounded, worker-private handoff for
    // the recovery controller; without it a failed replay is diagnosable only
    // by a digest and the engine cannot choose a corrective next action.
    Object.defineProperty(receipt, 'privateExecution', {value: Object.freeze({exitCode: result.exitCode, stdout: String(result.stdout ?? '').slice(0, 8192), stderr: String(result.stderr ?? '').slice(0, 8192)}), enumerable: false, writable: false, configurable: false});
    return Object.freeze(receipt);
  } finally {
    if (world) try { await runtime.destroy(world.id); } catch {}
    for (const ref of secretRefs(protocolSecrets)) try { secretStore.remove(ref, {scope: {namespace: metadata?.name}}); } catch {}
  }
}
