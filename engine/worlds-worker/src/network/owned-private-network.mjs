import { randomUUID } from 'node:crypto';

const NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u;
const SCOPE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u;
const LABEL = 'dev.worlds.private-network';
const wait = async milliseconds => await new Promise(resolve => setTimeout(resolve, milliseconds));

/**
 * Provider-neutral ownership protocol for one Docker bridge. The caller owns
 * workload topology; the wrkr owns the exact resource identity, lifecycle,
 * no-masquerade admission, and stable-absence cleanup proof.
 */
export async function openOwnedPrivateDockerNetwork({ execute, scope, name = `pwnet-${randomUUID()}`, timeoutSeconds = 30 } = {}) {
  validateExecutor(execute); validateName(name); validateScope(scope); validateTimeout(timeoutSeconds);
  const lease = Object.freeze({ kind: 'WorldsOwnedPrivateDockerNetworkLease', version: 1, name, scope, label: { key: LABEL, value: scope }, internal: true, noMasquerade: true });
  let failure;
  try {
    const result = await execute(['network', 'create', '--internal', '--label', `${LABEL}=${scope}`, '--opt', 'com.docker.network.bridge.enable_ip_masquerade=false', name], timeoutSeconds);
    if (result.exitCode === 0) {
      const observed = await execute(['network', 'inspect', '--format', `{{index .Labels "${LABEL}"}} {{.Driver}} {{.Internal}}`, name], timeoutSeconds);
      if (observed.exitCode === 0 && observed.stdout.trim() === `${scope} bridge true`) return lease;
      failure = `created network did not retain its exact Worlds ownership label, bridge, and internal identity: ${describe(observed)}`;
    } else failure = describe(result);
  } catch (error) { failure = message(error); }
  try { await closeOwnedPrivateDockerNetwork({ execute, lease }); }
  catch (cleanupError) { throw new Error(`Could not create owned private network '${name}': ${failure}. Exact-name cleanup also failed: ${message(cleanupError)}`); }
  throw new Error(`Could not create owned private network '${name}': ${failure}`);
}

export async function closeOwnedPrivateDockerNetwork({ execute, lease, timeoutMs = 120_000, stableAbsenceMs = 250, pollMs = 50 } = {}) {
  validateExecutor(execute); validateLease(lease); validateBounded(timeoutMs, 50, 300_000, 'timeout'); validateBounded(stableAbsenceMs, 1, timeoutMs, 'stable absence'); validateBounded(pollMs, 1, timeoutMs, 'poll');
  const deadline = Date.now() + timeoutMs;
  let absentSince = null, lastRemoval = 'not attempted', lastInspection = 'not attempted';
  while (Date.now() < deadline) {
    const seconds = Math.max(1, Math.ceil((deadline - Date.now()) / 1000));
    let owned = false;
    try {
      const result = await execute(['network', 'inspect', '--format', `{{index .Labels "${LABEL}"}} {{.Driver}} {{.Internal}}`, lease.name], seconds);
      lastInspection = describe(result);
      if (result.exitCode === 0) {
        if (result.stdout.trim() !== `${lease.scope} bridge true`) throw new Error(`the wrkr private-network cleanup refuses '${lease.name}': its ownership label, bridge, or internal identity changed (${lastInspection}).`);
        owned = true;
      } else if (accessDenied(result)) throw new Error(`the wrkr private-network cleanup could not inspect '${lease.name}': Docker control access denied (${lastInspection}).`);
      else if (!missing(result)) throw new Error(`the wrkr private-network cleanup could not determine '${lease.name}' ownership (${lastInspection}).`);
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('Worlds private-network cleanup')) throw error;
      lastInspection = `threw ${message(error)}`;
      throw new Error(`the wrkr private-network cleanup could not inspect '${lease.name}' (${lastInspection}).`);
    }
    const observedAt = Date.now();
    if (!owned) {
      absentSince ??= observedAt;
      if (observedAt - absentSince >= stableAbsenceMs) return Object.freeze({ ...lease, status: 'destroyed', cleanup: { stableAbsenceMs } });
    } else {
      absentSince = null;
      try {
        const result = await execute(['network', 'rm', lease.name], seconds);
        lastRemoval = describe(result);
        if (accessDenied(result)) throw new Error(`the wrkr private-network cleanup could not remove '${lease.name}': Docker control access denied (${lastRemoval}).`);
      } catch (error) {
        if (error instanceof Error && error.message.startsWith('Worlds private-network cleanup')) throw error;
        lastRemoval = `threw ${message(error)}`;
      }
    }
    const remaining = deadline - Date.now();
    if (remaining > 0) await wait(Math.min(pollMs, remaining));
  }
  throw new Error(`the wrkr private-network cleanup could not prove exact-name absence for '${lease.name}' within ${timeoutMs}ms (remove: ${lastRemoval}; inspect: ${lastInspection}).`);
}

function validateExecutor(value) { if (typeof value !== 'function') throw new Error('Owned private network requires a Docker control executor'); }
function validateName(value) { if (typeof value !== 'string' || !NAME.test(value)) throw new Error('Owned private network name is invalid'); }
function validateScope(value) { if (typeof value !== 'string' || !SCOPE.test(value)) throw new Error('Owned private network scope is invalid'); }
function validateTimeout(value) { if (!Number.isSafeInteger(value) || value < 1 || value > 300) throw new Error('Owned private network create timeout is invalid'); }
function validateBounded(value, min, max, label) { if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`Owned private network ${label} is invalid`); }
function validateLease(value) { if (!value || value.kind !== 'WorldsOwnedPrivateDockerNetworkLease' || value.version !== 1 || value.internal !== true || value.noMasquerade !== true || !value.label || value.label.key !== LABEL || value.label.value !== value.scope) throw new Error('Owned private network lease is invalid'); validateName(value.name); validateScope(value.scope); }
function accessDenied(result) { return result?.exitCode !== 0 && /permission denied while trying to connect to the docker (?:API|daemon)/iu.test(result.stderr ?? ''); }
function missing(result) { return /(?:no such network|network\s+\S+\s+not found)/iu.test(`${result?.stderr ?? ''}\n${result?.stdout ?? ''}`); }
function describe(result) { return `exit=${String(result?.exitCode)} ${result?.stderr || result?.stdout || 'no output'}`; }
function message(value) { return value instanceof Error ? value.message : String(value); }
