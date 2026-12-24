import fs from 'node:fs/promises';
import path from 'node:path';
import {PROCESS_CONTROL_STATE, parseProcessControlState} from '@thewrkr/worlds-contracts/process-controls';
import {ensureHelperImage} from '@thewrkr/worlds-worker/container/helper-image';
import {WORLD_ROOT, placeWorldFiles, processWorldEnvironment, stageWorldDirectory, withRuntimeGuestOptions, writeDiff} from '@thewrkr/worlds-worker/process/process-world-runtime';

/**
 * The process tier of a service world, installed into a long-running service
 * container. The world directory (guest state, preloaded guest, runtime guest
 * files) lives on an owned volume mounted at WORLD_ROOT, so the host can read
 * the guests' counters and move the wall clock while the service runs: a
 * small sidecar from the trusted helper image mounts the same volume and is
 * the only process the host execs into. The service itself is never exec'd
 * into, so this works for scratch and distroless images.
 *
 * Env, the clock/random guest settings and the preload are passed at create;
 * input files are laid over the working directory before start and never
 * replace image files; the write-diff is read from the container at the end.
 */
export const SERVICE_WORLD_LABEL = 'dev.worlds.assurance-service';

/**
 * Everything a service session needs to install one admitted process tier:
 * the create environment, the world directory to stage and the command.
 */
export function prepareServiceProcessWorld({inventory, admission, language, shim, runtimeGuest = null, imageCommand}) {
  const {cuts, environment, controlled} = processWorldEnvironment({inventory, admission, shim, runtimeGuest, language});
  const random = cuts.some(cut => cut.candidate.coordinate.kind === 'random');
  const command = withRuntimeGuestOptions({language, command: imageCommand, runtimeArguments: runtimeGuest?.arguments ?? [], randomSeed: random ? admission.plan.randomSeed : null});
  return Object.freeze({kind: 'WorldsServiceProcessWorld', inventory, admission, language, shim, runtimeGuest, environment: Object.freeze(environment), controlled, command, files: admission.plan.inputs.files, clock: admission.plan.clock});
}

/**
 * Opens the world volume and its sidecar for one service session; `id` is the
 * session's owner id and `remove(kind, name)` the session's owned-resource removal.
 */
export async function openServiceProcessWorld({backend, world, id, cacheDirectory, remove, signal}) {
  if (world?.kind !== 'WorldsServiceProcessWorld') throw new Error('A service process world must be prepared from its admission');
  const volume = `pw-${id}-world`, sidecar = `pw-${id}-world-control`;
  const helperImage = backend.helperImage ??= await ensureHelperImage(backend);
  const stage = await fs.mkdtemp(path.join(cacheDirectory, 'service-world-'));
  let opened = false, preparation = null;
  const close = async () => {
    const failures = [];
    for (const [kind, name] of [['container', sidecar], ['volume', volume]]) {
      try { await remove(kind, name); } catch (error) { failures.push(error); }
    }
    await fs.rm(stage, {recursive: true, force: true});
    if (failures.length) throw Object.assign(new AggregateError(failures, 'Service world cleanup failed'), {code: 'CLEANUP_UNCONFIRMED'});
  };
  try {
    await stageWorldDirectory({directory: path.join(stage, 'world'), shim: world.shim, runtimeGuest: world.runtimeGuest, controlled: world.controlled});
    await backend.run(['volume', 'create', '--label', `${SERVICE_WORLD_LABEL}=${id}`, volume], {signal});
    // The sidecar only holds the volume open for the host's reads and clock moves; it has no network.
    await backend.run(['create', '--name', sidecar, '--label', `${SERVICE_WORLD_LABEL}=${id}`, '--network', 'none', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--read-only',
      '--memory', '128m', '--memory-swap', '128m', '--cpus', '0.25', '--pids-limit', '32', '--mount', `type=volume,src=${volume},dst=/w`, '--entrypoint', 'node', helperImage, '-e', 'setInterval(() => {}, 1 << 30)'], {signal});
    await backend.run(['cp', `${path.join(stage, 'world')}/.`, `${sidecar}:/w`], {signal});
    await backend.run(['start', sidecar], {signal});
    opened = true;
  } catch (error) {
    try { await close(); } catch (cleanup) { throw Object.assign(new AggregateError([error, cleanup], 'Service world open and cleanup failed'), {code: 'CLEANUP_UNCONFIRMED'}); }
    throw error;
  }
  // A busy shared engine can queue an exec; the budget bounds a stuck engine, not a busy one.
  const exec = (program, args = []) => backend.run(['exec', sidecar, 'node', '-e', program, ...args], {signal, timeout: 120000});
  const readState = async () => {
    if (!world.controlled) return null;
    return Buffer.from((await exec("process.stdout.write(require('node:fs').readFileSync('/w/state').toString('base64'))")).trim(), 'base64');
  };
  return Object.freeze({
    volume, sidecar,
    createArguments: Object.freeze(['--mount', `type=volume,src=${volume},dst=${WORLD_ROOT}`, ...Object.entries(world.environment).flatMap(([key, value]) => ['--env', `${key}=${value}`])]),
    command: world.command,
    /** Lays the input files over the created service's working directory. */
    async place({name, workdir}) {
      await placeWorldFiles({backend, name, workdir, files: world.files, directory: path.join(stage, 'inputs'), signal});
      preparation = await world.runtimeGuest?.prepare?.({name, directory: stage, signal});
      return preparation?.receipt ?? null;
    },
    /** The guests' counters now; null when no guest is installed. */
    async counters() { const state = await readState(); return state && parseProcessControlState(state); },
    /**
     * Moves the wall clock so that its next read returns `instant`: one exec
     * reads the wall sequence and writes the shift that maps it to the instant.
     */
    async moveClock(instant) {
      if (!world.clock || !world.controlled) throw new Error('Only a world with a wall clock cut can move its clock');
      const program = `const fs=require('node:fs');const fd=fs.openSync('/w/state','r+');const b=Buffer.alloc(${PROCESS_CONTROL_STATE.bytes});fs.readSync(fd,b,0,b.length,0);
const sequence=b.readBigUInt64LE(${PROCESS_CONTROL_STATE.fields.wallSequence});const shift=BigInt(process.argv[1])-(BigInt(process.argv[2])+sequence*BigInt(process.argv[3]));
const s=Buffer.alloc(8);s.writeBigInt64LE(shift);fs.writeSync(fd,s,0,8,${PROCESS_CONTROL_STATE.fields.wallShift});fs.closeSync(fd);process.stdout.write(JSON.stringify({sequence:String(sequence),shift:String(shift)}));`;
      const ns = value => String(BigInt(Date.parse(value)) * 1_000_000n);
      return JSON.parse(await exec(program, [ns(instant), ns(world.clock.start), String(BigInt(world.clock.stepMs) * 1_000_000n)]));
    },
    /** The files the service added, changed or deleted, from its container's diff. */
    writes({name, workdir}) { return writeDiff({backend, name, language: world.language, workdir, files: world.files, preparedFiles: preparation?.files ?? [], signal}); },
    close: async () => { if (opened) { opened = false; await close(); } },
  });
}
