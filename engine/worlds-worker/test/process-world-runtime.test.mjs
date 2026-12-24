import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {sealBoundaryInventory} from '@thewrkr/worlds-contracts/boundary-inventory';
import {admitProcessWorldPlan} from '@thewrkr/worlds-contracts/process-world';
import {PROCESS_CONTROL_STATE} from '@thewrkr/worlds-contracts/process-controls';
import {cutFidelity} from '@thewrkr/worlds-contracts/world-fidelity';
import {NODE_CRYPTO_UNANSWERED, ecmascriptRuntimeGuest, jvmRuntimeGuest, opensslRuntimeGuest, processInvocation, runProcessWorld} from '@thewrkr/worlds-worker/process/process-world-runtime';
import {admitModuleTierPlan} from '@thewrkr/worlds-contracts/module-tier';
import {createModuleAdapterRegistry} from '@thewrkr/worlds-contracts/module-adapter';
import {goModuleAdapter} from '../src/module-tier/go.mjs';
import {createControls} from '@thewrkr/worlds-contracts/controls';
import {prepareModuleTierRun} from '@thewrkr/worlds-worker/module/module-tier-runtime';

const adapter = {id: 'process-world', version: '1.0.0', implementationDigest: `sha256:${'1'.repeat(64)}`, conformanceDigest: `sha256:${'2'.repeat(64)}`};
const anchor = line => ({path: 'cli.py', startLine: line, endLine: line, sourceDigest: `sha256:${'a'.repeat(64)}`});
const candidate = (coordinate, line, operations, capabilities) => ({tier: coordinate.kind === 'filesystem' ? 'filesystem' : 'process', coordinate, anchors: [anchor(line)], operations, capabilities, completeness: 'exact', openFindings: []});
const inventory = sealBoundaryInventory({source: {repository: 'fixture', revision: 'b'.repeat(40)}, entry: {path: 'cli.py', symbol: null}, adapter, gaps: [], candidates: [
  candidate({kind: 'process', channel: 'argv', name: null}, 1, ['read'], ['supply']),
  candidate({kind: 'process', channel: 'env', name: 'PW_NAME'}, 2, ['read'], ['supply']),
  candidate({kind: 'process', channel: 'stdin', name: null}, 3, ['read'], ['supply']),
  candidate({kind: 'process', channel: 'stdout', name: null}, 4, ['write'], ['observe']),
  candidate({kind: 'filesystem', path: 'input.txt', access: 'read'}, 5, ['read'], ['supply']),
  candidate({kind: 'filesystem', path: 'result.txt', access: 'write'}, 6, ['write'], ['observe']),
  candidate({kind: 'clock', source: 'wall'}, 7, ['time.time'], ['time']),
  candidate({kind: 'random', source: 'secure'}, 8, ['os.urandom'], ['seed']),
]});
const mechanisms = {process: 'process-input', filesystem: 'filesystem-overlay', clock: 'preload-clock', random: 'preload-random'};
const id = test => inventory.candidates.find(item => test(item.coordinate)).id;
const cut = (test, operations, capabilities) => ({candidateId: id(test), operations, capabilities, controlId: null});
const basePlan = ({clock = true, stdin = 'hello'} = {}) => ({kind: 'WorldsWorldPlan', version: 1, inventoryDigest: inventory.digest,
  inputs: {arguments: [], argv: ['a'], env: {PW_NAME: 'Ada'}, stdin, files: [{path: 'input.txt', content: 'x'}]},
  cuts: [cut(c => c.channel === 'argv', ['read'], ['supply']), cut(c => c.name === 'PW_NAME', ['read'], ['supply']), ...(stdin === null ? [] : [cut(c => c.channel === 'stdin', ['read'], ['supply'])]),
    cut(c => c.channel === 'stdout', ['write'], ['observe']), cut(c => c.path === 'input.txt', ['read'], ['supply']), cut(c => c.path === 'result.txt', ['write'], ['observe']),
    ...(clock ? [cut(c => c.kind === 'clock', ['time.time'], ['time']), cut(c => c.kind === 'random', ['os.urandom'], ['seed'])] : [])],
  controls: null, networkModels: [], clock: clock ? {start: '2024-01-01T00:00:00.000Z', stepMs: 0} : null, randomSeed: clock ? 3 : null});

/** Builds a one-entry ustar archive, as `docker cp name:path -` returns. */
function tar(name, bytes, type = '0') {
  const header = Buffer.alloc(512);
  header.write(name.slice(0, 99), 0); header.write('0000644\0', 100); header.write('0000000\0', 108); header.write('0000000\0', 116);
  header.write(bytes.length.toString(8).padStart(11, '0') + '\0', 124); header.write('00000000000\0', 136); header.write(type, 156); header.write('ustar\0', 257); header.write('00', 263);
  header.fill(' ', 148, 156);
  header.write(header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0') + '\0 ', 148);
  return Buffer.concat([header, bytes, Buffer.alloc((512 - bytes.length % 512) % 512), Buffer.alloc(1024)]);
}

/** A Docker engine in memory; `program` plays the process for each container. */
function engine(program, {image = {}, ...options} = {}) {
  const containers = new Map(), calls = [];
  const read = directory => Object.fromEntries(fs.readdirSync(directory, {recursive: true, withFileTypes: true}).filter(entry => entry.isFile()).map(entry => { const full = path.join(entry.parentPath ?? entry.path, entry.name); return [path.relative(directory, full), fs.readFileSync(full)]; }));
  const backend = {
    calls,
    async run(args) {
      calls.push(args);
      const [command] = args;
      if (command === 'create') {
        const name = args[args.indexOf('--name') + 1], env = {}, workdir = args[args.indexOf('--workdir') + 1];
        args.forEach((value, index) => { if (value === '--env') { const [key, ...rest] = args[index + 1].split('='); env[key] = rest.join('='); } });
        const imageIndex = args.indexOf('--entrypoint') + 2;
        containers.set(name, {env, workdir, argv: [args[args.indexOf('--entrypoint') + 1], ...args.slice(imageIndex + 1)], files: new Map(Object.entries(image)), added: new Set(), state: null, stdout: '', stderr: ''});
        return '';
      }
      if (command === 'cp') {
        const [from, to] = args.slice(1);
        const [name, target] = to.split(':');
        const container = containers.get(name);
        for (const [file, bytes] of Object.entries(read(from.replace(/\/\.$/u, '')))) { const full = path.posix.join(target, file); container.files.set(full, bytes); container.added.add(full); }
        return '';
      }
      if (command === 'start') { const container = containers.get(args.at(-1)); Object.assign(container, program(container)); return ''; }
      if (command === 'wait') return '0';
      if (command === 'inspect') return JSON.stringify({Running: false, OOMKilled: false, Error: '', ExitCode: containers.get(args.at(-1)).exitCode ?? 0});
      if (command === 'diff') { const container = containers.get(args.at(-1)); return [...(options.diff ?? []), ...[...container.added].map(file => `A ${file}`)].join('\n'); }
      if (command === 'rm') { containers.delete(args.at(-1)); return ''; }
      if (command === 'version') return 'arm64';
      if (command === 'run') return options.run?.(args) ?? '';
      throw new Error(`unexpected engine command ${args.join(' ')}`);
    },
    async readStreams(args, options = {}) {
      calls.push(args);
      if (args[0] === 'start') { const container = containers.get(args.at(-1)); container.stdin = options.input.toString('utf8'); Object.assign(container, program(container)); return {stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), code: 0}; }
      if (args[0] === 'logs') { const container = containers.get(args.at(-1)); return {stdout: Buffer.from(container.stdout), stderr: Buffer.from(container.stderr), code: 0}; }
      throw new Error(`unexpected stream command ${args.join(' ')}`);
    },
    async readStdoutBytes(args) {
      const [name, file] = args[1].split(':');
      const bytes = containers.get(name).files.get(file);
      if (!bytes) throw new Error(`Error response from daemon: Could not find the file ${file} in container ${name}`);
      return tar(path.posix.basename(file), bytes);
    },
  };
  return backend;
}
/** A probe whose guest reads the wall clock and randomness as the preloaded shim would count them. */
function probe({noise = () => 'n', extraWrite = null, runtimeLoads = 1, stderr = ''} = {}) {
  return container => {
    if (container.env.LD_PRELOAD) {
      const state = Buffer.from(container.files.get('/worlds-world/state'));
      const bump = (field, by = 1) => state.writeBigUInt64LE(state.readBigUInt64LE(PROCESS_CONTROL_STATE.fields[field]) + BigInt(by), PROCESS_CONTROL_STATE.fields[field]);
      bump('loads'); bump('wallReads', 2); bump('randomCalls'); bump('randomBytes', 8);
      if (container.env.WORLDS_CLOCK_WALL) bump('wallSequence', 2);
      // A runtime guest the world configured records itself when the runtime loads it.
      if (container.env.OPENSSL_CONF && container.files.has(container.env.OPENSSL_CONF)) bump('runtimeLoads', runtimeLoads);
      const preloaded = /--require (\S+)/u.exec(container.env.NODE_OPTIONS ?? '')?.[1];
      if (preloaded && container.files.has(preloaded)) bump('runtimeLoads', runtimeLoads);
      const agent = /-javaagent:(\S+)/u.exec(container.env.JAVA_TOOL_OPTIONS ?? '')?.[1];
      if (agent && container.files.has(agent)) bump('runtimeLoads', runtimeLoads);
      container.files.set('/worlds-world/state', state);
    }
    const input = container.files.get(`${container.workdir}/input.txt`)?.toString() ?? '-';
    container.files.set(`${container.workdir}/result.txt`, Buffer.from(`${container.env.PW_NAME}:${input}`)); container.added.add(`${container.workdir}/result.txt`);
    if (extraWrite) { container.files.set(extraWrite, Buffer.from('tmp')); container.added.add(extraWrite); }
    return {exitCode: 0, stdout: `args=${container.argv.slice(2).join(',')}\nstdin=${container.stdin ?? ''}\nnoise=${noise()}\n`, stderr: typeof stderr === 'function' ? stderr(container) : stderr};
  };
}
const shim = {path: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pw-shim-')), 'control.so'), digest: `sha256:${'c'.repeat(64)}`};
fs.writeFileSync(shim.path, 'guest');
const options = (backend, overrides = {}) => ({backend, image: `sha256:${'d'.repeat(64)}`, imageConfig: {WorkingDir: '/app'}, language: 'python', argv: ['python3', 'cli.py', 'a'], inventory, admission: admitProcessWorldPlan(overrides.plan ?? basePlan(), inventory, mechanisms), shim, workdir: '/app', timeoutMs: 10000, memoryMiB: 256, cpus: 1,
  cacheDirectory: fs.mkdtempSync(path.join(os.tmpdir(), 'pw-world-')), createLease: async name => ({createArguments: [], close: async () => backend.run(['rm', '-f', name])}), ...overrides});

test('a process world supplies its cuts, observes the write-diff and seals a receipt from what happened', async () => {
  const backend = engine(probe());
  const result = await runProcessWorld(options(backend));
  assert.equal(result.runs, 2);
  assert.equal(result.observation.stdout, 'args=a\nstdin=hello\nnoise=n\n');
  assert.deepEqual(result.observation.writes.map(write => [write.path, write.change, write.content]), [['/app/result.txt', 'added', 'Ada:x']], 'the supplied, unchanged input file is not a write');
  const create = backend.calls.find(args => args[0] === 'create');
  assert.ok(create.includes('--interactive') && create.includes('PW_NAME=Ada') && create.includes('LD_PRELOAD=/worlds-world/control.so') && create.includes('WORLDS_CLOCK_WALL=1704067200000000000') && create.includes('WORLDS_RANDOM_SEED=3'));
  assert.ok(create.includes('--network') && create[create.indexOf('--network') + 1] === 'none');
  const byCoordinate = Object.fromEntries(result.receipt.cuts.map(item => [JSON.stringify(inventory.candidates.find(candidate => candidate.id === item.candidateId).coordinate), item]));
  assert.equal(byCoordinate['{"kind":"clock","source":"wall"}'].calls, 2);
  assert.equal(byCoordinate['{"kind":"clock","source":"wall"}'].installed, true);
  assert.equal(byCoordinate['{"kind":"filesystem","path":"result.txt","access":"write"}'].calls, 1);
  assert.equal(cutFidelity(byCoordinate['{"kind":"process","channel":"stdout","name":null}'], Date.now()).label, 'live');
  assert.equal(cutFidelity(byCoordinate['{"kind":"process","channel":"env","name":"PW_NAME"}'], Date.now()).label, 'simulated');
  assert.deepEqual(result.receipt.escapes, []);
  assert.deepEqual(result.control, {loads: 1, wallReads: 2, monotonicReads: 0, randomCalls: 1, randomBytes: 8, randomDeviceOpens: 0, runtimeLoads: 0, wallAnswers: 2, monotonicAnswers: 0, runtimeRandomLoads: 0, runtimeRandomDraws: 0, runtimeRandomAnswers: 0});
});

test('uncut clock and random reads and undeclared writes are escapes, never silent', async () => {
  const backend = engine(probe({extraWrite: '/tmp/cache.db'}));
  const result = await runProcessWorld(options(backend, {plan: basePlan({clock: false})}));
  const escapes = result.receipt.escapes.map(escape => JSON.stringify([escape.coordinate, escape.disposition, escape.attempts])).sort();
  assert.deepEqual(escapes, [
    [{kind: 'clock', source: 'wall'}, 'uncontrolled', 2], [{kind: 'filesystem', path: '/tmp/cache.db', access: 'write'}, 'uncontrolled', 1], [{kind: 'random', source: 'secure'}, 'uncontrolled', 1],
  ].map(item => JSON.stringify(item)).sort());
  assert.ok(!backend.calls.find(args => args[0] === 'create').some(value => value.startsWith('WORLDS_CLOCK_WALL=')), 'no clock is installed without a cut');
});

test('a directory above a changed path is never copied out of the container', async () => {
  const backend = engine(probe({extraWrite: '/root/.m2/written.log'}), {diff: ['C /root', 'C /root/.m2']});
  const result = await runProcessWorld(options(backend, {plan: basePlan({clock: false})}));
  assert.ok(result.observation.writes.some(write => write.path === '/root/.m2/written.log'));
  assert.ok(!result.observation.writes.some(write => ['/root', '/root/.m2'].includes(write.path)));
});

test('two runs that observe different results refuse the world', async () => {
  let draw = 0;
  await assert.rejects(runProcessWorld(options(engine(probe({noise: () => String(draw++)})))), error => error.code === 'PROCESS_WORLD_NONDETERMINISTIC' && /stdout/u.test(error.message));
});

test('a world never replaces program files, takes reserved env or installs clock cuts without its guest', async () => {
  await assert.rejects(runProcessWorld(options(engine(probe(), {image: {'/app/input.txt': Buffer.from('shipped')}}))), /would replace a file of the materialized program/u);
  await assert.rejects(runProcessWorld({...options(engine(probe())), shim: null}), /need the process control guest/u);
  const noGuest = await runProcessWorld({...options(engine(probe()), {plan: basePlan({clock: false})}), shim: null});
  assert.equal(noGuest.control, null);
  assert.deepEqual(noGuest.receipt.escapes, []);
});

test('a runtime random cut is installed by its runtime guest over the preloaded one, and only when the guest loaded', async () => {
  const provider = path.join(path.dirname(shim.path), 'openssl-rand.so');
  fs.writeFileSync(provider, 'provider');
  const guest = opensslRuntimeGuest({...shim, openssl: {path: provider, digest: `sha256:${'e'.repeat(64)}`}});
  assert.equal(guest.kind, 'openssl-rand-provider');
  assert.match(guest.files.find(file => file.name === 'openssl.cnf').content, /random = WORLDS\nproperties = provider=worlds/u, 'the provider replaces the DRBG');
  const runtimeMechanisms = {...mechanisms, random: 'runtime-random'};
  const run = (backend, overrides = {}) => runProcessWorld({...options(backend), language: 'ecmascript', admission: admitProcessWorldPlan(basePlan(), inventory, runtimeMechanisms), runtimeGuest: guest, ...overrides});
  const backend = engine(probe());
  const result = await run(backend);
  const create = backend.calls.find(args => args[0] === 'create');
  assert.ok(create.includes('OPENSSL_CONF=/worlds-world/openssl.cnf') && create.includes('LD_PRELOAD=/worlds-world/control.so'));
  const random = result.receipt.cuts.find(item => item.candidateId === id(c => c.kind === 'random'));
  assert.deepEqual([random.mechanism, random.installed, random.calls], ['runtime-random', true, 1]);
  assert.equal(result.control.runtimeLoads, 1);
  // The guest's digest is bound into the cut's evidence, so another guest is another receipt.
  const other = await run(engine(probe()), {runtimeGuest: {...guest, digest: `sha256:${'f'.repeat(64)}`}});
  assert.notEqual(other.receipt.cuts.find(item => item.candidateId === random.candidateId).evidenceDigest, random.evidenceDigest);
  const unloaded = await run(engine(probe({runtimeLoads: 0})));
  assert.deepEqual(unloaded.receipt.cuts.filter(item => item.mechanism === 'runtime-random').map(item => [item.installed, item.calls, item.evidenceDigest]), [[false, 0, null]], 'a runtime that never loaded the guest is not controlled');
  assert.equal(unloaded.receipt.cuts.find(item => item.mechanism === 'preload-clock').installed, true);
  await assert.rejects(run(engine(probe()), {runtimeGuest: null}), /runtime control guest/u);
  await assert.rejects(run(engine(probe()), {shim: null}), /process control guest/u, 'the provider draws from the preloaded guest');
});

test('the Go runtime randomness cut is its own mechanism, installed only when the runtime recorded itself, and unanswered draws are escapes', async () => {
  const goInventory = sealBoundaryInventory({source: {repository: 'fixture', revision: 'b'.repeat(40)}, entry: {path: 'main.go', symbol: null}, adapter, gaps: [], candidates: [
    candidate({kind: 'process', channel: 'stdout', name: null}, 1, ['write'], ['observe']),
    candidate({kind: 'random', source: 'secure'}, 2, ['rand.Read'], ['seed']),
    candidate({kind: 'random', source: 'runtime'}, 3, ['map', 'select'], ['seed']),
  ]});
  const goMechanisms = {process: 'process-input', random: 'runtime-random', 'random:runtime': 'runtime-internal-random'};
  const pick = source => goInventory.candidates.find(item => item.coordinate.source === source || item.coordinate.channel === source);
  const goPlan = sources => ({kind: 'WorldsWorldPlan', version: 1, inventoryDigest: goInventory.digest, inputs: {arguments: [], argv: [], env: {}, stdin: null, files: []},
    cuts: [{candidateId: pick('stdout').id, operations: ['write'], capabilities: ['observe'], controlId: null},
      ...sources.map(source => ({candidateId: pick(source).id, operations: pick(source).operations, capabilities: ['seed'], controlId: null}))],
    controls: null, networkModels: [], clock: null, randomSeed: sources.length ? 5 : null});
  // The overlay maps the state itself: the syscall guest records a runtime load, the runtime counts every program draw and answers the lineaged ones.
  const goProgram = ({recorded = true} = {}) => container => {
    const state = Buffer.from(container.files.get('/worlds-world/state'));
    const bump = (field, by = 1) => state.writeBigUInt64LE(state.readBigUInt64LE(PROCESS_CONTROL_STATE.fields[field]) + BigInt(by), PROCESS_CONTROL_STATE.fields[field]);
    bump('runtimeLoads'); bump('randomCalls'); bump('randomBytes', 8); bump('runtimeRandomDraws', 10);
    if (container.env.WORLDS_RANDOM_RUNTIME === '1' && recorded) { bump('runtimeRandomLoads'); bump('runtimeRandomAnswers', 9); }
    container.files.set('/worlds-world/state', state);
    return {exitCode: 0, stdout: 'ok\n', stderr: ''};
  };
  const guest = {kind: 'go-build-overlay', digest: `sha256:${'9'.repeat(64)}`, preloaded: false, monotonic: false, env: {}, files: []};
  const run = (backend, sources, overrides = {}) => runProcessWorld({...options(backend), language: 'go', argv: ['/worlds-app'], inventory: goInventory, admission: admitProcessWorldPlan(goPlan(sources), goInventory, goMechanisms), shim: null, runtimeGuest: guest, ...overrides});
  const runtimeCut = result => result.receipt.cuts.find(item => item.candidateId === pick('runtime').id);
  const escapes = result => result.receipt.escapes.map(escape => [escape.coordinate.source, escape.attempts]);

  const backend = engine(goProgram());
  const cut = await run(backend, ['secure', 'runtime']);
  assert.ok(backend.calls.find(args => args[0] === 'create').includes('WORLDS_RANDOM_RUNTIME=1'), 'the runtime is told to take the world seed');
  assert.deepEqual([runtimeCut(cut).mechanism, runtimeCut(cut).installed, runtimeCut(cut).calls], ['runtime-internal-random', true, 9]);
  assert.equal(cut.receipt.cuts.find(item => item.candidateId === pick('secure').id).mechanism, 'runtime-random');
  assert.deepEqual(escapes(cut), [['runtime', 1]], 'a draw of a goroutine without a lineage is not answered');
  const other = await run(engine(goProgram()), ['secure', 'runtime'], {runtimeGuest: {...guest, digest: `sha256:${'8'.repeat(64)}`}});
  assert.notEqual(runtimeCut(other).evidenceDigest, runtimeCut(cut).evidenceDigest, 'the guest digest is bound into the evidence');

  const unrecorded = await run(engine(goProgram({recorded: false})), ['secure', 'runtime']);
  assert.deepEqual([runtimeCut(unrecorded).installed, runtimeCut(unrecorded).calls, runtimeCut(unrecorded).evidenceDigest], [false, 0, null], 'a runtime that never recorded the cut is not controlled');
  assert.deepEqual(escapes(unrecorded), [['runtime', 10]]);

  const uncut = engine(goProgram());
  const secureOnly = await run(uncut, ['secure']);
  assert.ok(!uncut.calls.find(args => args[0] === 'create').some(value => value.startsWith('WORLDS_RANDOM_RUNTIME=')));
  assert.deepEqual(escapes(secureOnly), [['runtime', 10]], 'uncut runtime randomness the source uses is an escape');

  const plainInventory = sealBoundaryInventory({source: {repository: 'fixture', revision: 'b'.repeat(40)}, entry: {path: 'main.go', symbol: null}, adapter, gaps: [], candidates: [candidate({kind: 'process', channel: 'stdout', name: null}, 1, ['write'], ['observe'])]});
  const plain = await runProcessWorld({...options(engine(goProgram())), language: 'go', argv: ['/worlds-app'], inventory: plainInventory, shim: null, runtimeGuest: guest,
    admission: admitProcessWorldPlan({...goPlan([]), inventoryDigest: plainInventory.digest, cuts: [{candidateId: plainInventory.candidates[0].id, operations: ['write'], capabilities: ['observe'], controlId: null}]}, plainInventory, goMechanisms)});
  assert.deepEqual(plain.receipt.escapes.map(escape => escape.coordinate.source), ['secure'], "the runtime's own draws are an escape only when the source uses runtime randomness");
});

test('empty or absent stdin runs the process with stdin at end of file', async () => {
  const backend = engine(probe());
  await runProcessWorld(options(backend, {plan: basePlan({stdin: null})}));
  assert.ok(!backend.calls.find(args => args[0] === 'create').includes('--interactive'));
  assert.ok(backend.calls.some(args => args[0] === 'wait'));
});

test('each runtime starts its entry the same way the materialized image would', () => {
  const wrap = argv => ['python3', '-c', 'launcher', ...argv];
  assert.deepEqual(processInvocation({language: 'python', entryPath: 'cli.py', argv: ['x'], randomSeed: null, wrap}), ['python3', '-c', 'launcher', 'x']);
  assert.deepEqual(processInvocation({language: 'ecmascript', entryPath: 'cli.js', argv: ['x'], randomSeed: 0, wrap}), ['node', '--random-seed=1', 'cli.js', 'x']);
  assert.deepEqual(processInvocation({language: 'ecmascript', entryPath: 'cli.js', argv: [], randomSeed: null, wrap}), ['node', 'cli.js']);
  assert.deepEqual(processInvocation({language: 'ruby', entryPath: 'app.rb', argv: ['x'], randomSeed: null, wrap}), ['bundle', 'exec', 'ruby', 'app.rb', 'x']);
  assert.deepEqual(processInvocation({language: 'php', entryPath: 'probe.php', argv: [], randomSeed: null, wrap}), ['php', 'probe.php']);
  assert.deepEqual(processInvocation({language: 'go', imageConfig: {Cmd: ['/worlds-app']}, argv: ['x'], randomSeed: null, wrap}), ['/worlds-app', 'x']);
  assert.deepEqual(processInvocation({language: 'jvm', imageConfig: {Cmd: ['java', '-cp', '.worlds-out', 'Main']}, argv: ['x'], randomSeed: null, wrap}), ['java', '-cp', '.worlds-out', 'Main', 'x']);
  assert.deepEqual(processInvocation({language: 'container', imageConfig: {Entrypoint: ['/srv'], Cmd: ['--default']}, argv: ['x'], randomSeed: null, wrap}), ['/srv', 'x']);
  assert.deepEqual(processInvocation({language: 'container', imageConfig: {Entrypoint: ['/srv'], Cmd: ['--default']}, argv: [], randomSeed: null, wrap}), ['/srv', '--default']);
  assert.deepEqual(processInvocation({language: 'dotnet', imageConfig: {Cmd: ['/bin/sh', '-lc', 'dotnet app.dll']}, argv: ['x'], randomSeed: null, wrap}), ['/bin/sh', '-lc', 'dotnet app.dll "$@"', 'worlds', 'x']);
  assert.deepEqual(processInvocation({language: 'jvm', imageConfig: {Entrypoint: ['/__cacert_entrypoint.sh'], Cmd: ['java', '-cp', '.worlds-out', 'Main']}, argv: ['x'], randomSeed: null, wrap}), ['/__cacert_entrypoint.sh', 'java', '-cp', '.worlds-out', 'Main', 'x'], 'a base-image entrypoint wraps the materialized program');
  assert.throws(() => processInvocation({language: 'go', imageConfig: {}, argv: [], randomSeed: null, wrap}), /declares no command/u);
});

test('the JVM guest is a java agent given to the java launcher, which answers the monotonic cut itself', () => {
  const guest = jvmRuntimeGuest({path: '/cache/agent.jar', digest: `sha256:${'a'.repeat(64)}`});
  assert.deepEqual([guest.kind, guest.preloaded, guest.monotonic], ['java-agent', true, true]);
  assert.deepEqual(guest.files, [{name: 'jvm-agent.jar', path: '/cache/agent.jar'}]);
  const wrap = argv => argv;
  assert.deepEqual(processInvocation({language: 'jvm', imageConfig: {Entrypoint: ['/__cacert_entrypoint.sh'], Cmd: ['java', '-cp', '.worlds-out', 'Main']}, argv: ['x'], randomSeed: null, wrap, runtimeArguments: guest.arguments}),
    ['/__cacert_entrypoint.sh', 'java', '-javaagent:/worlds-world/jvm-agent.jar', '-Djava.util.secureRandomSeed=true', '-cp', '.worlds-out', 'Main', 'x']);
  assert.throws(() => processInvocation({language: 'jvm', imageConfig: {Cmd: ['/app/run']}, argv: [], randomSeed: null, wrap, runtimeArguments: guest.arguments}), /does not start with a java launcher/u);
  assert.equal(jvmRuntimeGuest(null), null);
});

test('a composed world opens a fresh network world for every run, attaches the process to it and keeps what the gateway saw', async () => {
  const backend = engine(probe());
  const opened = [], closed = [];
  let answered = 0;
  const openNetwork = async name => {
    const network = `pw-netw-${opened.length}`;
    opened.push(name);
    return {network, createArguments: ['--dns', '10.0.0.2', '--env', 'SSL_CERT_FILE=/worlds/network-trust/bundle.pem'],
      collect: async () => ({evidence: {network, calls: 1}, digest: 'same'}), close: async () => { closed.push(network); answered += 1; }};
  };
  const result = await runProcessWorld(options(backend, {openNetwork}));
  assert.equal(opened.length, 2, 'every run gets its own network world');
  assert.deepEqual(closed, ['pw-netw-0', 'pw-netw-1']);
  const creates = backend.calls.filter(args => args[0] === 'create');
  assert.deepEqual(creates.map(args => args[args.indexOf('--network') + 1]), ['pw-netw-0', 'pw-netw-1']);
  assert.ok(creates.every(args => args.includes('--dns') && args.includes('SSL_CERT_FILE=/worlds/network-trust/bundle.pem')));
  assert.deepEqual(result.network, {evidence: {network: 'pw-netw-0', calls: 1}, digest: 'same'});
  assert.equal(answered, 2);
  // Runs whose outside calls differ are not one world.
  let draw = 0;
  const differing = async () => ({network: 'pw-netw-x', createArguments: [], collect: async () => ({evidence: {}, digest: String(draw++)}), close: async () => {}});
  await assert.rejects(runProcessWorld(options(engine(probe()), {openNetwork: differing})), error => error.code === 'PROCESS_WORLD_NONDETERMINISTIC' && /outside services/u.test(error.message));
});

const moduleAdapterIdentity = {id: 'go-module', version: '1.0.0', implementationDigest: `sha256:${'3'.repeat(64)}`, conformanceDigest: `sha256:${'4'.repeat(64)}`};
const moduleRegistry = createModuleAdapterRegistry([{manifest: goModuleAdapter.manifest, identity: moduleAdapterIdentity}]);
const moduleInventory = sealBoundaryInventory({source: {repository: 'fixture', revision: 'b'.repeat(40)}, entry: {path: 'cli.py', symbol: null}, adapter: moduleAdapterIdentity, gaps: [], candidates: [
  {tier: 'module', coordinate: {kind: 'module', language: 'go', importer: 'cli.py', specifier: 'example.com/pay', exportName: 'Charge'}, anchors: [anchor(9)], operations: ['Charge'], capabilities: ['fail', 'observe', 'respond'], completeness: 'exact', openFindings: []},
]});
const modulePlan = outcomes => ({kind: 'WorldsWorldPlan', version: 1, inventoryDigest: moduleInventory.digest, inputs: {arguments: [], argv: [], env: {}, stdin: null, files: []},
  cuts: [{candidateId: moduleInventory.candidates[0].id, operations: ['Charge'], capabilities: ['respond'], controlId: 'payments'}],
  controls: {schemaVersion: 1, ports: [{id: 'payments', kind: 'boundary', operations: {Charge: {mode: 'sync', outcomes}}}]}, networkModels: [], clock: null, randomSeed: null});
/** A program whose compiled-in guest answers `calls` Charge calls from the plan and writes its audit, as the Go guest does. */
function moduleProgram({calls = 1, load = true} = {}) {
  const base = probe();
  return container => {
    const result = base(container);
    if (!load) return result;
    const plan = JSON.parse(container.files.get(container.env.WORLDS_MODULE_PLAN).toString('utf8'));
    const controls = createControls(plan.controls);
    const port = controls.hydrate({$control: 'payments'});
    for (let index = 0; index < calls; index += 1) { try { port.Charge(index); } catch { /* the program saw the failure */ } }
    container.files.set(container.env.WORLDS_MODULE_AUDIT, Buffer.from(JSON.stringify({kind: 'WorldsModuleGuestAudit', version: 1, planDigest: plan.planDigest,
      guest: {language: 'go', mechanism: plan.mechanism, runtime: 'go1.22'}, installed: plan.cuts.map(cut => ({candidateId: cut.candidateId, sites: 1, method: 'call-site-rewrite'})), refused: [], audit: controls.audit(), escapes: []})));
    return result;
  };
}

test('a module tier hands its guest the plan and seals the module receipt from the guest audit', async () => {
  const admission = admitModuleTierPlan(modulePlan([{kind: 'return', value: {id: 'ch_1'}, committed: true, ticks: 0}]), moduleInventory, moduleRegistry);
  const moduleTier = prepareModuleTierRun({inventory: moduleInventory, admission, language: 'go'});
  const backend = engine(moduleProgram());
  const result = await runProcessWorld(options(backend, {moduleTier}));
  const create = backend.calls.find(args => args[0] === 'create');
  assert.ok(create.includes('WORLDS_MODULE_PLAN=/worlds-world/module-plan.json') && create.includes('WORLDS_MODULE_AUDIT=/worlds-world/module-audit.json'));
  assert.deepEqual(result.module.receipt.cuts.map(item => [item.mechanism, item.installed, item.calls, item.unused, item.unexpected]), [['build-overlay', true, 1, [], []]]);
  assert.equal(cutFidelity(result.module.receipt.cuts[0], Date.now()).label, 'simulated');
  assert.deepEqual(result.observation.writes.map(write => write.path), ['/app/result.txt'], 'the guest audit is the world\'s own file, not a program write');
});

test('a guest that never loaded leaves every module cut uninstalled, and an extra call is unexpected', async () => {
  const admission = admitModuleTierPlan(modulePlan([{kind: 'return', value: {id: 'ch_1'}, committed: true, ticks: 0}]), moduleInventory, moduleRegistry);
  const unloaded = await runProcessWorld(options(engine(moduleProgram({load: false})), {moduleTier: prepareModuleTierRun({inventory: moduleInventory, admission, language: 'go'})}));
  assert.deepEqual(unloaded.module.receipt.cuts.map(item => [item.installed, item.calls]), [[false, 0]]);
  assert.match(unloaded.module.guestAudit.refused[0].reason, /never wrote its audit/);
  const extra = await runProcessWorld(options(engine(moduleProgram({calls: 2})), {moduleTier: prepareModuleTierRun({inventory: moduleInventory, admission, language: 'go'})}));
  assert.deepEqual(extra.module.receipt.cuts[0].unexpected, [{operation: 'Charge', reason: 'control plan exhausted', count: 1}]);
});

test('runs whose module cut calls differ are refused as nondeterministic', async () => {
  const admission = admitModuleTierPlan(modulePlan([{kind: 'return', value: 1, committed: true, ticks: 0}, {kind: 'return', value: 2, committed: true, ticks: 0}]), moduleInventory, moduleRegistry);
  let run = 0;
  const program = container => moduleProgram({calls: ++run})(container);
  await assert.rejects(runProcessWorld(options(engine(program), {moduleTier: prepareModuleTierRun({inventory: moduleInventory, admission, language: 'go'})})), /different calls to the module cuts/);
});

const nodeInventory = operations => sealBoundaryInventory({source: {repository: 'fixture', revision: 'b'.repeat(40)}, entry: {path: 'cli.js', symbol: null}, adapter, gaps: [], candidates: [
  candidate({kind: 'process', channel: 'stdout', name: null}, 1, ['write'], ['observe']),
  candidate({kind: 'random', source: 'secure'}, 2, operations, ['seed']),
]});
const nodePlan = inventory => ({kind: 'WorldsWorldPlan', version: 1, inventoryDigest: inventory.digest, inputs: {arguments: [], argv: [], env: {}, stdin: null, files: []},
  cuts: inventory.candidates.map(item => ({candidateId: item.id, operations: item.operations, capabilities: item.capabilities, controlId: null})), controls: null, networkModels: [], clock: null, randomSeed: 5});
const nodeMechanisms = {process: 'process-input', filesystem: 'filesystem-overlay', clock: 'preload-clock', random: 'runtime-random'};

test('a Node whose OpenSSL cannot load providers takes the Node crypto guest, which installs only the reads it answers', async () => {
  const provider = path.join(path.dirname(shim.path), 'openssl-rand.so');
  fs.writeFileSync(provider, 'provider');
  const withProvider = {...shim, openssl: {path: provider, digest: `sha256:${'e'.repeat(64)}`}};
  const probes = [];
  const versioned = version => engine(probe(), {run: args => { probes.push(args); return `${version}\n`; }});
  assert.equal((await ecmascriptRuntimeGuest({backend: versioned('3.0.13+quic'), image: 'node:22', shim: withProvider})).kind, 'openssl-rand-provider');
  const legacy = await ecmascriptRuntimeGuest({backend: versioned('1.1.1v+quic'), image: 'node:16', shim: withProvider, imageEnv: ['NODE_OPTIONS=--max-old-space-size=256']});
  assert.deepEqual([legacy.kind, legacy.preloaded, legacy.monotonic], ['node-crypto-preload', true, false]);
  assert.equal(legacy.env.NODE_OPTIONS, '--max-old-space-size=256 --require /worlds-world/node-crypto.cjs', 'the image keeps its own Node options');
  assert.deepEqual(legacy.files.map(file => file.name), ['node-crypto.cjs']);
  assert.match(legacy.digest, /^sha256:[a-f0-9]{64}$/u);
  const run = probes.at(-1);
  assert.deepEqual(run.slice(run.indexOf('--entrypoint')), ['--entrypoint', 'node', 'node:16', '-p', 'process.versions.openssl'], 'the image\'s own node says which OpenSSL it has');
  assert.ok(run.includes('--network') && run[run.indexOf('--network') + 1] === 'none');
  assert.equal(await ecmascriptRuntimeGuest({backend: versioned('3.0.13'), image: 'node:22', shim}), null, 'without the provider build there is no Node guest');

  const answered = nodeInventory(['randomBytes', 'randomUUID']);
  const result = await runProcessWorld({...options(engine(probe())), language: 'ecmascript', inventory: answered, admission: admitProcessWorldPlan(nodePlan(answered), answered, nodeMechanisms), runtimeGuest: legacy});
  const random = result.receipt.cuts.find(item => item.mechanism === 'runtime-random');
  assert.deepEqual([random.installed, random.calls], [true, 1]);
  assert.equal(result.control.runtimeLoads, 1, 'the guest recorded itself');
  // Key generation stays inside OpenSSL's own DRBG: a cut that needs it is not installed by this guest.
  const keys = nodeInventory(['generateKeyPairSync', 'randomBytes']);
  const refused = await runProcessWorld({...options(engine(probe())), language: 'ecmascript', inventory: keys, admission: admitProcessWorldPlan(nodePlan(keys), keys, nodeMechanisms), runtimeGuest: legacy});
  assert.deepEqual(refused.receipt.cuts.filter(item => item.mechanism === 'runtime-random').map(item => [item.installed, item.calls, item.evidenceDigest]), [[false, 0, null]]);
  assert.ok(NODE_CRYPTO_UNANSWERED.includes('generateKeyPairSync') && NODE_CRYPTO_UNANSWERED.includes('createECDH'));
  const unloaded = await runProcessWorld({...options(engine(probe({runtimeLoads: 0}))), language: 'ecmascript', inventory: answered, admission: admitProcessWorldPlan(nodePlan(answered), answered, nodeMechanisms), runtimeGuest: legacy});
  assert.equal(unloaded.receipt.cuts.find(item => item.mechanism === 'runtime-random').installed, false, 'a guest that never recorded itself installs nothing');
});

test('the .NET guest carries a startup hook that loads OpenSSL, and with it the provider, before the program runs', () => {
  const provider = {...shim, openssl: {path: '/cache/openssl-rand.so', digest: `sha256:${'e'.repeat(64)}`}};
  const plain = opensslRuntimeGuest(provider);
  const hooked = opensslRuntimeGuest(provider, {startupHook: {path: '/cache/hook.dll', digest: `sha256:${'b'.repeat(64)}`}, imageEnv: ['DOTNET_STARTUP_HOOKS=/app/Their.dll']});
  assert.equal(plain.eagerLoad, null);
  assert.equal(plain.env.DOTNET_STARTUP_HOOKS, undefined);
  assert.equal(hooked.eagerLoad, 'dotnet-startup-hook');
  assert.equal(hooked.env.DOTNET_STARTUP_HOOKS, '/app/Their.dll:/worlds-world/WorldsStartupHook.dll', 'the image keeps its own hooks');
  assert.equal(hooked.env.OPENSSL_CONF, '/worlds-world/openssl.cnf');
  assert.deepEqual(hooked.files.map(file => file.name), ['openssl-rand.so', 'openssl.cnf', 'WorldsStartupHook.dll']);
  assert.notEqual(hooked.digest, plain.digest, 'the hook is part of the guest the cut binds');
});

test('a JVM started by any other launcher takes the agent through JAVA_TOOL_OPTIONS, and the world drops only the JVM notice about it', async () => {
  const agent = {path: path.join(path.dirname(shim.path), 'agent.jar'), digest: `sha256:${'a'.repeat(64)}`};
  fs.writeFileSync(agent.path, 'agent');
  assert.equal(jvmRuntimeGuest(agent, {invocation: ['/__cacert_entrypoint.sh', 'java', '-cp', '.', 'Main']}).attach, 'launcher-arguments');
  const guest = jvmRuntimeGuest(agent, {invocation: ['/app/run.sh'], imageEnv: ['JAVA_TOOL_OPTIONS=-Xmx256m']});
  assert.deepEqual([guest.attach, guest.arguments], ['java-tool-options', undefined]);
  assert.equal(guest.env.JAVA_TOOL_OPTIONS, '-Xmx256m -javaagent:/worlds-world/jvm-agent.jar -Djava.util.secureRandomSeed=true', 'the world\'s options follow the image\'s, so they win');
  const wrap = argv => argv;
  assert.deepEqual(processInvocation({language: 'jvm', imageConfig: {Cmd: ['/app/run.sh']}, argv: ['x'], randomSeed: null, wrap, runtimeArguments: guest.arguments ?? []}), ['/app/run.sh', 'x']);
  const notice = `Picked up JAVA_TOOL_OPTIONS: ${guest.env.JAVA_TOOL_OPTIONS}`;
  const jvmMechanisms = {process: 'process-input', filesystem: 'filesystem-overlay', clock: 'runtime-clock', random: 'runtime-random'};
  const backend = engine(probe({stderr: `${notice}\nprogram said ${notice.slice(0, 9)}\n${notice}\n`}));
  const result = await runProcessWorld({...options(backend), language: 'jvm', argv: ['/app/run.sh'], admission: admitProcessWorldPlan(basePlan(), inventory, jvmMechanisms), runtimeGuest: guest});
  assert.equal(result.observation.stderr, 'program said Picked up\n');
  assert.ok(backend.calls.find(args => args[0] === 'create').includes(`JAVA_TOOL_OPTIONS=${guest.env.JAVA_TOOL_OPTIONS}`));
  assert.ok(result.receipt.cuts.filter(item => item.mechanism.startsWith('runtime-')).every(item => item.installed), 'installed because the agent recorded itself');
  const unloaded = await runProcessWorld({...options(engine(probe({runtimeLoads: 0}))), language: 'jvm', argv: ['/app/run.sh'], admission: admitProcessWorldPlan(basePlan(), inventory, jvmMechanisms), runtimeGuest: guest});
  assert.ok(unloaded.receipt.cuts.filter(item => item.mechanism.startsWith('runtime-')).every(item => !item.installed));
});

test('generated CLI inputs reuse the runtime and each gets two fresh worlds with declared argv, stdin, env and files', async () => {
  const {runProcessBatch} = await import('@thewrkr/worlds-worker/process/process-batch-execution');
  const {processBatchCaseDigest, processBatchInputs, validateProcessBatchEvidence} = await import('@thewrkr/worlds-contracts/process-batch');
  const backend = engine(probe()), main = basePlan();
  const requests = ['one', 'two'].map(value => ({argv: [value], env: {PW_NAME: value}, stdin: value, files: [{path: 'input.txt', content: value}]}));
  const batch = {kind: 'WorldsProcessBatch', version: 1, generator: {id: 'test.generator', version: 1}, cases: requests.map(request => ({digest: processBatchCaseDigest(request), request}))};
  const result = await runProcessBatch({batch, execute: request => runProcessWorld(options(backend, {
    plan: {...main, inputs: processBatchInputs(main, request)}, argv: ['python3', 'cli.py', ...request.argv], runs: 1,
  }))});
  const verified = validateProcessBatchEvidence(result, batch);
  assert.ok(verified.cases.every(item => item.agreed));
  assert.match(verified.cases[0].outcome.stdout.body, /args=one\nstdin=one/);
  assert.notEqual(verified.cases[0].outcome.writes[0].digest, verified.cases[1].outcome.writes[0].digest);
  assert.equal(backend.calls.filter(args => args[0] === 'create').length, 4);
  assert.equal(backend.calls.filter(args => args[0] === 'rm').length, 4, 'every fresh container is cleaned');
  const unavailable = await runProcessBatch({batch, execute: async () => { throw new Error('daemon unavailable'); }});
  assert.equal(unavailable.cases[0].outcomes[0].kind, 'not-run', 'infrastructure failure is never a target crash');
});

test('process limits require observed terminal state and always clean up', async () => {
  for (const kind of ['deadline', 'memory', 'daemon']) {
    const backend = engine(probe());
    const readStreams = backend.readStreams.bind(backend), run = backend.run.bind(backend);
    backend.readStreams = async (args, input) => {
      if (args[0] === 'start' && kind !== 'memory') {
        await new Promise(resolve => setTimeout(resolve, 8));
        throw new Error('container wait failed');
      }
      return readStreams(args, input);
    };
    backend.run = async (args, input) => args[0] === 'inspect'
      ? JSON.stringify({Running: kind === 'deadline', OOMKilled: kind === 'memory', ExitCode: 137, Error: ''})
      : run(args, input);
    await assert.rejects(runProcessWorld(options(backend, {timeoutMs: 1})), error => {
      assert.equal(error.code, kind === 'deadline' ? 'PROCESS_WORLD_DEADLINE' : kind === 'memory' ? 'PROCESS_WORLD_MEMORY' : undefined);
      return true;
    });
    assert.equal(backend.calls.filter(args => args[0] === 'create').length, 1);
    assert.equal(backend.calls.filter(args => args[0] === 'rm').length, 1);
  }
});
