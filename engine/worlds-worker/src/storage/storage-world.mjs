import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmod, copyFile, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, posix } from 'node:path';
import { tmpdir } from 'node:os';
import { assuranceDigest, canonicalAssuranceJson } from '@thewrkr/worlds-contracts/assurance-json';
import { sealBoundaryInventory, validateBoundaryInventory } from '@thewrkr/worlds-contracts/boundary-inventory';
import { sealWorldExecutionReceipt } from '@thewrkr/worlds-contracts/world-receipt';
import {
  STORAGE_DATASET_KINDS, STORAGE_ENGINE_CLOCK, STORAGE_TOOL_IMAGES, STORAGE_WORLD_MECHANISMS, admitStorageWorld, selectStorageEngineProfile, storageProfileBasis, validateDatasetAgainstSchema, validateStorageSchema,
} from '@thewrkr/worlds-contracts/storage-world';
import { PROCESS_CONTROL_STATE, initialProcessControlState, parseProcessControlState, processControlEnvironment } from '@thewrkr/worlds-contracts/process-controls';
import { STORAGE_BOUNDARY_ADAPTER, discoverStorageBoundaryCandidates } from '@thewrkr/worlds-intake/storage/storage-boundary-discovery';
import { STORAGE_CREDENTIALS, SQLITE_MOUNT, datasetFromDump, engineExec, migrationSql, storageEngineDriver } from '@thewrkr/worlds-worker/storage/storage-engines';

/**
 * The storage tier of a controlled world: owned engine containers of pinned
 * images, on the world's private network, migrated by the repository's own
 * migrations, seeded with an admitted synthetic dataset checked against the
 * schema the engine reports, snapshotted once seeded and reset to that
 * snapshot before every run, observed while the program runs, and torn down.
 *
 * Nothing here chooses a fidelity. The receipt records which pinned engine
 * ran; the contract maps a real engine of the declared product to `engine`
 * (calibrated) and another product's stand-in to `emulator` (simulated).
 */
export const STORAGE_WORLD_LABEL = 'dev.worlds.storage-world';
export const STORAGE_WORLD_OWNER_LABEL = 'dev.worlds.storage-world-owner';
/** Where an engine container holds the clock guest and its state file. */
const ENGINE_CLOCK_ROOT = '/worlds-engine';

/**
 * Remove the engines, volumes and networks of storage worlds whose owning
 * process no longer runs (a worker that was killed mid-proof), so an orphaned
 * engine never outlives its world. Resources of a live owner are kept.
 */
export async function recoverStorageWorlds({ backend, alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error?.code === 'EPERM'; } } } = {}) {
  const removed = [];
  for (const [kind, list, remove] of [['container', ['ps', '-a'], ['rm', '-f']], ['volume', ['volume', 'ls'], ['volume', 'rm', '-f']], ['network', ['network', 'ls'], ['network', 'rm']]]) {
    const ids = (await backend.run([...list, '-q', '--filter', `label=${STORAGE_WORLD_OWNER_LABEL}`])).split('\n').map(item => item.trim()).filter(Boolean);
    for (const id of ids) {
      const owner = Number((await backend.run([kind === 'container' ? 'inspect' : kind, ...(kind === 'container' ? [] : ['inspect']), '--format', `{{index .${kind === 'container' ? 'Config.' : ''}Labels "${STORAGE_WORLD_OWNER_LABEL}"}}`, id]).catch(() => '')).trim());
      if (Number.isSafeInteger(owner) && owner > 0 && alive(owner)) continue;
      try { await backend.run([...remove, id]); removed.push({ kind, id }); } catch (error) { if (!/No such|not found/iu.test(error?.message ?? '')) throw error; }
    }
  }
  return removed;
}
const plain = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
const short = id => id.slice(4, 12).toLowerCase();
/**
 * The distinct commands a run sent, independent of how often and in what order
 * concurrent connections sent them: a connection pool opens a timing-dependent
 * number of sessions, each repeating the same setup. Two runs that sent
 * different commands, or left different data, still disagree.
 */
export const commandSetDigest = commands => assuranceDigest([...new Set(commands)].sort());
/** Anchors as a set, independent of the order discovery and sealing list them in. */
const anchorSet = anchors => assuranceDigest(anchors.map(anchor => canonicalAssuranceJson(anchor)).sort());

/** The canonical name an engine answers to on the world's network, next to the names its source declares. */
export function storageAlias(engine, candidateId) { return `${engine}-${short(candidateId)}`; }

/** The variables that bind one engine, with the role each plays, from discovery facts and the engine's own companions. */
export function storageBindingRoles(facts, profile) {
  const driver = storageEngineDriver(profile);
  const roles = facts.roles.filter(item => item.role !== 'other');
  for (const [env, role] of Object.entries(driver.companions ?? {})) if (!roles.some(item => item.env === env)) roles.push({ env, role });
  return roles.sort((left, right) => left.env < right.env ? -1 : 1);
}

/**
 * The /v1/assurance/boundaries/discover storage answer for one pinned entry:
 * the storage inventory the source proves and, for every exact candidate, the
 * pinned engine a world would run, how it would bind it, the dataset shape it
 * seeds and a static preview of the schema the repository's migrations build.
 */
export function storageWorldDiscovery({ source, entryPath, repositoryName }) {
  const { candidates, gaps, facts } = discoverStorageBoundaryCandidates({ repository: source.repository, revision: source.revision });
  const inventory = sealBoundaryInventory({ source: { repository: repositoryName ?? source.repositoryId ?? 'repository', revision: source.revision }, entry: { path: entryPath, symbol: null }, adapter: STORAGE_BOUNDARY_ADAPTER, candidates, gaps });
  const engines = inventory.candidates.filter(candidate => candidate.completeness === 'exact').flatMap(candidate => {
    const { engine, dsnEnv } = candidate.coordinate;
    const fact = facts[`${engine} ${dsnEnv}`];
    const selected = fact ? selectStorageEngineProfile(engine, fact.declared) : null;
    if (!selected) return [];
    const roles = storageBindingRoles(fact, selected.profile);
    return [{
      candidateId: candidate.id, engine, dsnEnv, profile: { ...selected.profile }, declared: fact.declared, match: selected.match, basis: storageProfileBasis(selected.profile, fact.declared?.product ?? null),
      dataset: STORAGE_DATASET_KINDS[engine], binding: { env: roles.map(item => item.env), hosts: [...new Set([...fact.hosts, storageAlias(engine, candidate.id)])].sort() },
      schema: { tool: fact.migrations?.tool ?? null, applier: fact.migrations?.applier ?? null, files: fact.migrations?.files.length ?? 0, preview: fact.preview ?? null },
    }];
  });
  return Object.freeze({ kind: 'WorldsStorageWorldDiscovery', version: 1, inventory, mechanisms: STORAGE_WORLD_MECHANISMS, engines });
}

/**
 * Admit the storage part of a world for one pinned source. Nothing starts.
 * Every cut must be a candidate the trusted storage discovery reproduces from
 * the pinned source byte for byte, so a caller cannot invent a store; the
 * engine, its version, its binding and its migrations are re-derived here
 * from the same source, never taken from the request.
 */
export function admitStorageWorldForSource({ source, storageWorld, repositoryIntake } = {}) {
  if (!plain(storageWorld) || Object.keys(storageWorld).sort().join() !== 'datasets,inventory,plan') throw new Error('A storage world is { inventory, plan, datasets }');
  if (typeof repositoryIntake?.discoverStorageBoundaryCandidates !== 'function') throw new Error('Storage worlds need the intake storage discovery capability');
  const inventory = validateBoundaryInventory(storageWorld.inventory);
  if (inventory.source.revision !== source?.revision) throw new Error('The storage inventory was discovered at a different revision');
  if (canonicalAssuranceJson(inventory.adapter) !== canonicalAssuranceJson(STORAGE_BOUNDARY_ADAPTER)) throw new Error('The storage inventory was not produced by this host\'s storage discovery');
  const world = admitStorageWorld(storageWorld);
  const rediscovered = repositoryIntake.discoverStorageBoundaryCandidates({ repository: source.repository, revision: source.revision });
  const proven = new Map(rediscovered.candidates.map(candidate => [`${candidate.coordinate.engine} ${candidate.coordinate.dsnEnv}`, candidate]));
  const engines = world.datasets.map(item => {
    const candidate = inventory.candidates.find(entry => entry.id === item.candidateId);
    const key = `${item.engine} ${item.dsnEnv}`, again = proven.get(key), facts = rediscovered.facts[key];
    if (!again || !facts || anchorSet(again.anchors) !== anchorSet(candidate.anchors) || again.completeness !== 'exact') throw new Error(`Storage cut ${item.candidateId} is not reproduced by discovery on the pinned source`);
    const selected = selectStorageEngineProfile(item.engine, facts.declared);
    if (!selected) throw new Error(`Storage cut ${item.candidateId} has no pinned engine`);
    const alias = storageAlias(item.engine, item.candidateId);
    return Object.freeze({ cutId: item.candidateId, engine: item.engine, dsnEnv: item.dsnEnv, profile: selected.profile, match: selected.match, declared: facts.declared, basis: storageProfileBasis(selected.profile, facts.declared?.product ?? null),
      facts, dataset: item.dataset, datasetDigest: item.digest, records: item.records, alias, hosts: [...new Set([...facts.hosts, alias])].sort(), host: facts.hosts[0] ?? alias, roles: storageBindingRoles(facts, selected.profile), short: short(item.candidateId) });
  });
  const aliases = engines.flatMap(engine => engine.hosts);
  if (new Set(aliases).size !== aliases.length) throw new Error('Two storage engines of one world would answer to the same host name');
  return Object.freeze({ kind: 'WorldsAdmittedStorageWorld', version: 1, revision: source.revision, digest: world.digest, world, engines });
}

/**
 * What an admitted storage world tells repository admission: the engines it
 * runs, the compose services that declare them, and whether it cuts every
 * store storage discovery proved, bound to its admission digest.
 */
export function storageAdmissionResolution(admitted) {
  const cut = new Set(admitted.engines.map(engine => engine.cutId));
  return Object.freeze({ digest: admitted.digest, complete: admitted.world.inventory.candidates.every(candidate => cut.has(candidate.id)),
    engines: admitted.engines.map(engine => ({ engine: engine.engine, services: [...new Set(engine.facts.declarations.map(item => item.service).filter(Boolean))] })) });
}

/** The environment one admitted world binds into the program: every variable of every engine, by its role. */
export function storageBindingEnvironment(admitted) {
  const environment = {};
  for (const engine of admitted.engines) {
    const driver = storageEngineDriver(engine.profile);
    for (const { env, role } of engine.roles) {
      const value = driver.bind(role, engine.facts.template, { host: engine.host, port: driver.port, database: engine.facts.database });
      if (value === null || value === undefined) throw new Error(`Storage engine ${engine.profile.product} cannot bind ${env} (${role})`);
      if (Object.hasOwn(environment, env) && environment[env] !== value) throw new Error(`Two storage engines bind ${env}`);
      environment[env] = value;
    }
  }
  return environment;
}

/**
 * Open an admitted storage world: create its private network and engines,
 * migrate, check and seed them, and snapshot the seeded state. Returns what the
 * program needs to reach them (`network`, `createArguments`, `environment`),
 * `join`/`leave` for a composed network world's network, `beforeRun`/`afterRun`
 * around each determinism run, `moveClock` for a service world's requests,
 * `evidence` for the runs made, and `close`.
 *
 * With the world's wall clock (`clock`, the start of the process tier's wall
 * cut) and the process control guest (`clockGuest`), every engine whose
 * clock can be cut (STORAGE_ENGINE_CLOCK) takes the guest as a preload and
 * reads the world's instant on every wall read: `DEFAULT now()` and server
 * time are then the same in every run. Without them the engines keep the
 * host's clock, and the outcomes name it.
 */
export async function openStorageWorld({ backend, admitted, name, source, applicationImage = null, imageConfig = null, signal, readyTimeoutMs = 600000, workDirectory, clock = null, clockGuest = null } = {}) {
  if (admitted?.kind !== 'WorldsAdmittedStorageWorld' || typeof backend?.run !== 'function' || typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,100}$/u.test(name)) throw new Error('Opening a storage world needs its admission, an OCI backend and a name');
  const network = `pw-stw-${randomUUID()}`, label = ['--label', `${STORAGE_WORLD_LABEL}=${name}`, '--label', `${STORAGE_WORLD_OWNER_LABEL}=${process.pid}`];
  const resources = [];
  const staging = await mkdtemp(join(workDirectory ?? tmpdir(), 'worlds-storage-world-'));
  const environment = storageBindingEnvironment(admitted);
  if (clock !== null && (typeof clock?.start !== 'string' || Number.isNaN(Date.parse(clock.start)) || typeof clockGuest?.path !== 'string')) throw new Error('An engine clock needs the world clock start and the process control guest');
  const cutsClock = engine => clock !== null && STORAGE_ENGINE_CLOCK.products.includes(engine.profile.product);
  const engines = admitted.engines.map(engine => ({ ...engine, driver: storageEngineDriver(engine.profile), container: `${name}-st-${engine.short}`, volume: `${name}-st-${engine.short}-data`, snapshot: `${name}-st-${engine.short}-snap`, sidecar: null, logOffset: 0, runs: [], joined: [],
    clock: cutsClock(engine) ? { instants: [new Date(Date.parse(clock.start)).toISOString()], installed: null } : null }));
  // The guest answers the engine's wall reads with the world clock's start, frozen (step 0); a service world moves it per request.
  const clockEnvironment = clock === null ? {} : { ...processControlEnvironment({ statePath: `${ENGINE_CLOCK_ROOT}/state`, clock: { start: clock.start, stepMs: 0 }, wall: true, monotonic: false, randomSeed: null }), LD_PRELOAD: `${ENGINE_CLOCK_ROOT}/clock.so` };
  const ctx = engine => ({ backend, container: engine.container, database: engine.facts.database, profile: engine.profile, signal, firstStart: engine.firstStart === true });
  let closing;
  const close = () => closing ??= (async () => {
    const failures = [];
    for (const [kind, resource] of [...resources].reverse()) {
      try { await backend.run(kind === 'volume' ? ['volume', 'rm', '-f', resource] : kind === 'network' ? ['network', 'rm', resource] : ['rm', '-f', resource], { signal: undefined }); }
      catch (error) { if (!/No such|not found/iu.test(error?.message ?? '')) failures.push(error); }
    }
    await rm(staging, { recursive: true, force: true });
    if (failures.length) throw Object.assign(new AggregateError(failures, 'Storage world cleanup failed'), { code: 'CLEANUP_UNCONFIRMED' });
    return { kind: 'WorldsStorageWorldCleanup', version: 1, network, engines: engines.map(engine => engine.container), status: 'closed' };
  })();
  const ready = async engine => {
    const deadline = Date.now() + readyTimeoutMs;
    while (true) {
      signal?.throwIfAborted();
      if (await engine.driver.ready(ctx(engine)).catch(() => false)) { engine.firstStart = false; return; }
      const state = JSON.parse(await backend.run(['inspect', '--format', '{{json .State}}', engine.container], { signal }));
      if (!state.Running) throw Object.assign(new Error(`Storage engine ${engine.profile.product} exited before it was ready: ${(await backend.run(['logs', engine.container], { includeStderr: true, maxBuffer: 16 * 1024 * 1024 }).catch(() => '')).slice(-2000)}`), { code: 'STORAGE_ENGINE_FAILED' });
      if (Date.now() >= deadline) throw Object.assign(new Error(`Storage engine ${engine.profile.product} did not become ready`), { code: 'STORAGE_ENGINE_FAILED' });
      await new Promise(resolve => setTimeout(resolve, 500));
    }
  };
  const copyVolume = async (from, to) => {
    await backend.run(['run', '--rm', '--network', 'none', ...label, '--cap-drop', 'ALL', '--cap-add', 'CHOWN', '--cap-add', 'DAC_OVERRIDE', '--cap-add', 'FOWNER', '--cap-add', 'FSETID', '--security-opt', 'no-new-privileges',
      '--mount', `type=volume,src=${from},dst=/from,readonly`, '--mount', `type=volume,src=${to},dst=/to`, '--entrypoint', 'sh', STORAGE_TOOL_IMAGES.helper, '-c', 'find /to -mindepth 1 -delete && cp -a /from/. /to/'], { signal, timeout: 600000 });
  };
  const stop = async engine => { await engine.driver.beforeStop?.(ctx(engine)); await backend.run(['stop', '-t', '60', engine.container], { signal, timeout: 120000 }); };
  const start = async engine => { await backend.run(['start', engine.container], { signal }); await ready(engine); };
  const dump = async engine => {
    const groups = await engine.driver.dump(ctx(engine));
    return new Map([...groups].sort(([left], [right]) => left < right ? -1 : 1));
  };
  const stateDigest = groups => assuranceDigest([...groups].map(([group, records]) => [group, records]));
  try {
    await backend.run(['network', 'create', '--internal', ...label, network], { signal }); resources.push(['network', network]);
    for (const engine of engines) {
      const spec = engine.driver.container({ database: engine.facts.database, host: engine.host });
      // The engine's data lives where its image declares its volume (postgres 18 moved it up a level); mount the world's volume exactly there.
      if (engine.driver.dataDirectory) {
        await ensureImage(backend, engine.profile.image, signal);
        const declared = Object.keys(JSON.parse(await backend.run(['image', 'inspect', '--format', '{{json .Config.Volumes}}', engine.profile.image], { signal })) ?? {});
        engine.dataPath = declared.find(path => path === engine.driver.dataDirectory || path.startsWith(`${engine.driver.dataDirectory}/`)) ?? engine.driver.dataDirectory;
      }
      if (engine.driver.dataDirectory) { await backend.run(['volume', 'create', ...label, engine.volume], { signal }); resources.push(['volume', engine.volume]); await backend.run(['volume', 'create', ...label, engine.snapshot], { signal }); resources.push(['volume', engine.snapshot]); }
      await backend.run(['create', '--name', engine.container, '--network', network, ...engine.hosts.flatMap(host => ['--network-alias', host]), ...label, ...(engine.driver.hostname ? ['--hostname', engine.driver.hostname] : []), ...(spec.user ? ['--user', spec.user] : []),
        '--security-opt', 'no-new-privileges', '--memory', engine.engine === 'kafka' ? '1536m' : '1024m', '--pids-limit', '1024', ...(engine.driver.dataDirectory ? ['--mount', `type=volume,src=${engine.volume},dst=${engine.dataPath}`] : []),
        ...Object.entries({ ...spec.env, ...(engine.clock ? clockEnvironment : {}) }).flatMap(([key, value]) => ['--env', `${key}=${value}`]), ...(spec.entrypoint ? ['--entrypoint', spec.entrypoint] : []), engine.profile.image, ...(spec.entrypoint ? spec.command.slice(1) : spec.command ?? [])], { signal, timeout: 900000 });
      resources.push(['container', engine.container]);
      if (engine.clock) {
        const directory = join(staging, engine.short, 'clock');
        await mkdir(directory, { recursive: true });
        await copyFile(clockGuest.path, join(directory, 'clock.so')); await chmod(join(directory, 'clock.so'), 0o644);
        // Every engine process (its server, workers and the clients the world execs) maps one shared state file.
        await writeFile(join(directory, 'state'), initialProcessControlState()); await chmod(join(directory, 'state'), 0o666); await chmod(directory, 0o755);
        await backend.run(['cp', `${directory}/.`, `${engine.container}:${ENGINE_CLOCK_ROOT}`], { signal });
      }
      if (engine.driver.preload) {
        const directory = join(staging, engine.short, 'preload');
        await mkdir(directory, { recursive: true });
        for (const file of engine.driver.preloadFiles(engine.dataset)) { const target = join(directory, ...file.path.split('/')); await mkdir(dirname(target), { recursive: true }); await writeFile(target, file.content); }
        await backend.run(['cp', `${directory}/.`, `${engine.container}:${engine.driver.preload}`], { signal });
      }
      engine.firstStart = true;
      await start(engine);
      engine.schema = await migrate({ backend, engine, ctx: ctx(engine), network, label, source, applicationImage, imageConfig, environment, staging, signal });
      engine.definition = validateStorageSchema(await engine.driver.introspect(ctx(engine)));
      try { validateDatasetAgainstSchema(engine.dataset, engine.definition); }
      catch (error) { throw Object.assign(new Error(`The seed for ${engine.dsnEnv} does not fit the schema the migrations built: ${error.message}`), { code: 'STORAGE_SEED_REFUSED' }); }
      try { await engine.driver.seed(ctx(engine), engine.dataset, engine.definition); }
      catch (error) { throw Object.assign(new Error(`The engine refused the seed for ${engine.dsnEnv}: ${error.message}`), { code: 'STORAGE_SEED_REFUSED' }); }
      engine.seeded = await dump(engine);
      engine.seededDigest = stateDigest(engine.seeded);
      // The between-case reset reseeds through the client (no restart), so it must restore the WHOLE seeded state,
      // including rows the repository's own migrations inserted: not only the model's seed dataset. Capture the seeded
      // dump as a dataset the client can replay; a relational engine only (a schemaless one keeps its native dataset).
      if (Array.isArray(engine.definition?.tables)) engine.seededDataset = datasetFromDump(engine.seeded, engine.definition);
      // The seeded state is the snapshot every run starts from.
      if (engine.driver.dataDirectory && engine.driver.port !== null) { await stop(engine); await copyVolume(engine.volume, engine.snapshot); await start(engine); }
      else if (engine.driver.dataDirectory) await copyVolume(engine.volume, engine.snapshot);
    }
  } catch (error) {
    try { await close(); } catch (cleanup) { throw Object.assign(new AggregateError([error, cleanup], 'Storage world start and cleanup failed'), { code: 'CLEANUP_UNCONFIRMED' }); }
    throw error;
  }
  const sqliteMounts = engines.filter(engine => engine.engine === 'sqlite').map(engine => `type=volume,src=${engine.volume},dst=${SQLITE_MOUNT}`);
  if (sqliteMounts.length > 1) throw new Error('A storage world binds at most one SQLite database');
  const beforeRun = async index => {
    for (const engine of engines) {
      if (index > 0) {
        if (engine.driver.preload) { await backend.run(['restart', '-t', '30', engine.container], { signal }); await ready(engine); }
        else if (engine.driver.port === null) await copyVolume(engine.snapshot, engine.volume);
        else { await stop(engine); await copyVolume(engine.snapshot, engine.volume); await start(engine); }
      }
      engine.start = await dump(engine);
      if (stateDigest(engine.start) !== engine.seededDigest) throw Object.assign(new Error(`Storage engine ${engine.profile.product} did not return to its seeded state before run ${index + 1}`), { code: 'STORAGE_RESET_FAILED' });
      if (engine.driver.observer === 'log') engine.logOffset = (await backend.readStreams(['logs', engine.container], { timeout: 60000, maxBytes: 16 * 1024 * 1024 })).stderr.length;
      if (engine.driver.observer === 'log-file') await engineExec(backend, engine.container, ['sh', '-c', `: > ${engine.driver.logFile}`]);
      if (engine.driver.observer === 'sidecar') engine.sidecar = await openSidecar({ backend, engine, label, signal });
    }
  };
  const afterRun = async index => {
    for (const engine of engines) {
      let commands = null;
      if (engine.driver.observer === 'log') commands = engine.driver.commands((await backend.readStreams(['logs', engine.container], { timeout: 60000, maxBytes: 16 * 1024 * 1024 })).stderr.subarray(engine.logOffset).toString('utf8'));
      else if (engine.driver.observer === 'log-file') commands = engine.driver.commands(await engineExec(backend, engine.container, ['cat', engine.driver.logFile]));
      else if (engine.driver.observer === 'sidecar') { commands = engine.driver.commands(await engine.sidecar.collect()); engine.sidecar = null; }
      else if (engine.driver.observer === 'profile') commands = await engine.driver.commandsFrom(ctx(engine));
      const final = await dump(engine);
      engine.runs[index] = { startDigest: stateDigest(engine.start), finalDigest: stateDigest(final), commands: commands === null ? null : commands.length, commandsDigest: commands === null ? null : commandSetDigest(commands), diff: stateDiff(engine.start, final) };
    }
    return { digest: assuranceDigest(engines.map(engine => [engine.cutId, engine.runs[index].finalDigest, engine.runs[index].commandsDigest])) };
  };
  /**
   * Between the cases of a service batch: puts every engine that can be
   * emptied back to its seeded state through its own client, with the
   * service still connected, and checks the state equals the seed. An
   * engine that cannot be emptied is left as the previous case left it, and
   * the result says so. Either way the next case's diff starts here.
   */
  const resetSegment = async () => {
    let reset = true;
    for (const engine of engines) {
      if (typeof engine.driver.clear === 'function') {
        await engine.driver.clear(ctx(engine), engine.definition);
        await engine.driver.seed(ctx(engine), engine.seededDataset ?? engine.dataset, engine.definition);
        engine.segmentStart = await dump(engine);
        if (stateDigest(engine.segmentStart) !== engine.seededDigest) throw Object.assign(new Error(`Storage engine ${engine.profile.product} did not return to its seeded state between cases`), { code: 'STORAGE_RESET_FAILED' });
      } else { reset = false; engine.segmentStart = await dump(engine); }
    }
    return reset;
  };
  /** The rows each engine gained and lost since the last segment reset, by engine and group. */
  const segmentDiff = async () => {
    const groups = [];
    for (const engine of engines) for (const group of stateSampleDiff(engine.segmentStart ?? engine.seeded, await dump(engine))) groups.push({ name: `${engine.engine}:${group.name}`, added: group.added, removed: group.removed, digest: group.digest, sample: group.sample });
    return groups;
  };
  const joinNetwork = async target => {
    for (const engine of engines) { await backend.run(['network', 'connect', ...engine.hosts.flatMap(host => ['--alias', host]), target, engine.container], { signal }); engine.joined.push(target); }
  };
  const leaveNetwork = async target => {
    for (const engine of engines) if (engine.joined.includes(target)) { await backend.run(['network', 'disconnect', '-f', target, engine.container]).catch(() => {}); engine.joined = engine.joined.filter(item => item !== target); }
  };
  /** Moves every cut engine clock to `instant`: the next wall read of each engine returns it, and so does every read until the next move. */
  const moveClock = async instant => {
    if (typeof instant !== 'string' || Number.isNaN(Date.parse(instant))) throw new Error('An engine clock moves to an ISO instant');
    const shift = Buffer.alloc(8);
    shift.writeBigInt64LE((BigInt(Date.parse(instant)) - BigInt(Date.parse(clock?.start ?? instant))) * 1_000_000n);
    const octal = [...shift].map(byte => `\\${byte.toString(8).padStart(3, '0')}`).join('');
    for (const engine of engines.filter(item => item.clock)) {
      await engineExec(backend, engine.container, ['sh', '-c', `printf "$1" | dd of=${ENGINE_CLOCK_ROOT}/state bs=1 seek=${PROCESS_CONTROL_STATE.fields.wallShift} count=8 conv=notrunc 2>/dev/null`, 'sh', octal]);
      engine.clock.instants.push(new Date(Date.parse(instant)).toISOString());
    }
  };
  /** Whether the guest loaded into the engine: its state file counts every process that mapped it. */
  const clockLoaded = async engine => {
    const file = join(staging, engine.short, 'clock-state');
    await backend.run(['cp', `${engine.container}:${ENGINE_CLOCK_ROOT}/state`, file], { signal });
    return parseProcessControlState(await readFile(file)).loads > 0;
  };
  const evidence = async () => {
    for (const engine of engines) if (engine.clock && engine.clock.installed === null) engine.clock.installed = await clockLoaded(engine);
    const entries = engines.map(engine => ({
      cutId: engine.cutId, engine: engine.engine, profile: { ...engine.profile }, declared: engine.declared, match: engine.match,
      binding: { env: engine.roles.map(item => item.env).sort(), hosts: [...engine.hosts] },
      schema: { ...engine.schema, digest: assuranceDigest(engine.definition), definition: engine.definition }, seed: { datasetDigest: engine.datasetDigest, records: engine.records },
      runs: engine.runs.filter(Boolean), observation: engine.profile.observation,
      clock: engine.clock ? { mechanism: STORAGE_ENGINE_CLOCK.mechanism, wall: 'frozen', instants: [...engine.clock.instants], guestDigest: clockGuest.digest, installed: engine.clock.installed } : null,
    }));
    const receipt = sealWorldExecutionReceipt({ planDigest: admitted.world.admission.planDigest, inventoryDigest: admitted.world.admission.inventoryDigest, adapter: admitted.world.admission.adapter,
      cuts: entries.map(entry => {
        const run = entry.runs[0];
        const calls = entry.observation === 'commands' ? run.commands : run.diff.added + run.diff.removed;
        return { candidateId: entry.cutId, mechanism: STORAGE_WORLD_MECHANISMS.storage, basis: storageProfileBasis(entry.profile, entry.declared?.product ?? null), calibration: null, installed: true, calls,
          unused: entry.observation === 'commands' && calls === 0 ? [{ operation: '*', remaining: 1 }] : [], unexpected: [], evidenceDigest: assuranceDigest(entry) };
      }), escapes: [] }, admitted.world.admission);
    const logs = [];
    for (const engine of engines) logs.push(await backend.run(['logs', engine.container], { includeStderr: true, maxBuffer: 16 * 1024 * 1024 }).catch(() => ''));
    return { kind: 'WorldsStorageWorldEvidence', version: 1, admittedDigest: admitted.digest, planDigest: admitted.world.admission.planDigest, inventoryDigest: admitted.world.admission.inventoryDigest, engines: entries, receipt, logDigest: assuranceDigest(logs.map(text => text.length)) };
  };
  return Object.freeze({
    network, environment: { ...environment },
    createArguments: [...Object.entries(environment).flatMap(([key, value]) => ['--env', `${key}=${value}`]), ...sqliteMounts.flatMap(mount => ['--mount', mount])],
    join: joinNetwork, leave: leaveNetwork, beforeRun, afterRun, resetSegment, segmentDiff, moveClock, evidence, close,
  });
}

async function ensureImage(backend, image, signal) {
  try { await backend.run(['image', 'inspect', '--format', '{{.Id}}', image], { signal }); }
  catch {
    // A pinned image is pulled by digest; a transient registry failure is retried, a missing image is not.
    for (let attempt = 1; ; attempt += 1) {
      try { await backend.run(['pull', '--quiet', image], { signal, timeout: 1800000 }); return; }
      catch (error) { if (attempt >= 4 || !/timeout|TLS handshake|connection reset|EOF|503|502|429/iu.test(String(error?.message))) throw error; await new Promise(resolve => setTimeout(resolve, 5000 * attempt)); }
    }
  }
}

/** Watch the commands one engine serves during a run, from a sidecar in the engine's own network namespace. */
async function openSidecar({ backend, engine, label, signal }) {
  const spec = engine.driver.sidecar({ backend, container: engine.container, database: engine.facts.database, profile: engine.profile, signal });
  const name = `${engine.container}-watch-${randomUUID().slice(0, 8)}`;
  await backend.run(['run', '-d', '--name', name, '--network', `container:${engine.container}`, ...label, '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--memory', '128m', '--pids-limit', '64',
    ...Object.entries(spec.env ?? {}).flatMap(([key, value]) => ['--env', `${key}=${value}`]), '--entrypoint', spec.entrypoint, engine.profile.image, ...spec.args], { signal });
  const logs = async () => { const streams = await backend.readStreams(['logs', name], { timeout: 60000, maxBytes: 16 * 1024 * 1024 }); return `${streams.stdout.toString('utf8')}${streams.stderr.toString('utf8')}`; };
  const deadline = Date.now() + 30000;
  while (true) {
    await spec.probe?.();
    if (spec.ready(await logs())) break;
    if (Date.now() >= deadline) { await backend.run(['rm', '-f', name]).catch(() => {}); throw Object.assign(new Error(`The command observer of ${engine.profile.product} did not attach`), { code: 'STORAGE_ENGINE_FAILED' }); }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  const offset = (await logs()).length;
  return { collect: async () => { await new Promise(resolve => setTimeout(resolve, 300)); const text = (await logs()).slice(offset); await backend.run(['rm', '-f', name]).catch(() => {}); return text; } };
}

/** The repository's migrations, applied with their own tool; returns the schema provenance the evidence records. */
async function migrate({ backend, engine, ctx, network, label, source, applicationImage, imageConfig, environment, staging, signal }) {
  const migrations = engine.facts.migrations;
  if (!migrations) return { tool: null, applier: null, migrationsDigest: null };
  const read = path => execFileSync('git', ['-C', source.repository, 'show', `${source.revision}:${path}`], { maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  const fail = (detail) => Object.assign(new Error(`The repository's ${migrations.tool} migrations did not apply: ${detail}`), { code: 'STORAGE_MIGRATION_FAILED' });
  if (migrations.applier === 'engine-client') {
    if (typeof engine.driver.applySql !== 'function') throw fail(`${engine.profile.product} has no SQL client`);
    try { await engine.driver.applySql(ctx, migrationSql(migrations.tool, migrations.files.map(path => ({ path, text: read(path).toString('utf8') })))); }
    catch (error) { throw fail(error.message); }
  } else if (migrations.applier === 'tool-image') {
    const directory = join(staging, engine.short, 'migrations');
    const root = migrations.tool === 'flyway' ? migrations.location : posix.dirname(migrations.location);
    const files = migrations.tool === 'flyway' ? migrations.files : execFileSync('git', ['-C', source.repository, 'ls-tree', '-r', '--name-only', '-z', source.revision, '--', root], { encoding: 'utf8' }).split('\0').filter(Boolean);
    for (const path of files) { const target = join(directory, posix.relative(root, path)); await mkdir(dirname(target), { recursive: true }); await writeFile(target, read(path)); }
    const scheme = engine.engine === 'postgres' ? 'postgresql' : engine.profile.product === 'mariadb' ? 'mariadb' : engine.engine === 'mysql' ? 'mysql' : null;
    if (!scheme) throw fail(`${migrations.tool} does not run against ${engine.engine}`);
    const url = `jdbc:${scheme}://${engine.host}:${engine.driver.port}/${engine.facts.database}${scheme === 'mysql' ? '?allowPublicKeyRetrieval=true&useSSL=false' : ''}`;
    const mount = migrations.tool === 'flyway' ? '/flyway/sql' : '/liquibase/changelog';
    const args = migrations.tool === 'flyway'
      ? [`-url=${url}`, `-user=${STORAGE_CREDENTIALS.user}`, `-password=${STORAGE_CREDENTIALS.password}`, `-locations=filesystem:${mount}`, '-connectRetries=30', 'migrate']
      : ['--url', url, '--username', STORAGE_CREDENTIALS.user, '--password', STORAGE_CREDENTIALS.password, '--search-path', mount, '--changelog-file', posix.basename(migrations.location), 'update'];
    await runTool({ backend, name: `${engine.container}-migrate`, image: STORAGE_TOOL_IMAGES[migrations.tool], network, label, args, copy: [[directory, mount]], signal, fail });
  } else {
    if (!applicationImage) throw fail('the application image is not available to run them');
    const workdir = posix.join(imageConfig?.WorkingDir || '/', migrations.directory === '.' ? '' : migrations.directory);
    await runTool({ backend, name: `${engine.container}-migrate`, image: applicationImage, network, label, entrypoint: migrations.command[0], args: migrations.command.slice(1), workdir, env: environment, signal, fail });
  }
  return { tool: migrations.tool, applier: migrations.applier, migrationsDigest: migrations.digest };
}

async function runTool({ backend, name, image, network, label, entrypoint, args, workdir, env = {}, copy = [], signal, fail }) {
  try {
    await backend.run(['create', '--name', name, '--network', network, ...label, '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--memory', '1024m', '--pids-limit', '512',
      ...(workdir ? ['--workdir', workdir] : []), ...Object.entries(env).flatMap(([key, value]) => ['--env', `${key}=${value}`]), ...(entrypoint ? ['--entrypoint', entrypoint] : []), image, ...args], { signal, timeout: 900000 });
    for (const [from, to] of copy) await backend.run(['cp', `${from}/.`, `${name}:${to}`], { signal });
    await backend.run(['start', name], { signal });
    const code = Number((await backend.run(['wait', name], { signal, timeout: 600000 })).trim());
    if (code !== 0) throw fail(`exit ${code}: ${(await backend.run(['logs', name], { includeStderr: true, maxBuffer: 16 * 1024 * 1024 }).catch(() => '')).slice(-2000)}`);
  } finally { await backend.run(['rm', '-f', name]).catch(() => {}); }
}

/** The most rows one changed group carries verbatim to the oracle. The counts and digest still cover every change;
 * the sample is only the corpus the invariant oracle mines (a value-level relation needs several rows, not all of them). */
export const STATE_SAMPLE_LIMIT = 24;

/** The exact records each changed group gained and lost (multiset difference), with the record strings retained. */
function recordDiff(before, after) {
  const groups = [];
  for (const name of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    const counts = new Map();
    for (const record of before.get(name) ?? []) counts.set(record, (counts.get(record) ?? 0) - 1);
    for (const record of after.get(name) ?? []) counts.set(record, (counts.get(record) ?? 0) + 1);
    let added = 0, removed = 0;
    const addedRecords = [], removedRecords = [];
    for (const [record, count] of counts) {
      if (count > 0) { added += count; for (let i = 0; i < count; i++) addedRecords.push(record); }
      else if (count < 0) { removed -= count; for (let i = 0; i < -count; i++) removedRecords.push(record); }
    }
    if (added + removed) { addedRecords.sort(); removedRecords.sort(); groups.push({ name, added, removed, addedRecords, removedRecords }); }
  }
  return groups;
}

/** Records added and removed between two states, per group: the counts only. This is the evidence shape a storage run
 * receipt carries (exact-keyed name/added/removed); the row values travel on the service-batch outcome via stateSampleDiff. */
export function stateDiff(before, after) {
  const groups = recordDiff(before, after).map(({ name, added, removed }) => ({ name, added, removed }));
  return { added: groups.reduce((sum, group) => sum + group.added, 0), removed: groups.reduce((sum, group) => sum + group.removed, 0), groups };
}

/** Each changed group plus a content digest over exactly the records it gained and lost (so a case that writes the
 * right NUMBER of rows with the wrong VALUES still diverges between base and head) and a bounded sample of the added
 * rows verbatim (canonical row strings, as the engine dumps them) for the oracle to mine internal-state relations the
 * way it mines a response body. Only the per-case service-batch outcome carries these; the run receipt stays counts-only. */
export function stateSampleDiff(before, after) {
  return recordDiff(before, after).map(({ name, added, removed, addedRecords, removedRecords }) =>
    ({ name, added, removed, digest: assuranceDigest([addedRecords, removedRecords]), sample: addedRecords.slice(0, STATE_SAMPLE_LIMIT) }));
}
