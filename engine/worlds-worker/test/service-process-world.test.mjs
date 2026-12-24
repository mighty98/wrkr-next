import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {sealBoundaryInventory} from '@thewrkr/worlds-contracts/boundary-inventory';
import {admitServiceProcessWorldPlan} from '@thewrkr/worlds-contracts/service-world';
import {PROCESS_CONTROL_STATE, initialProcessControlState, processWallClockReading, readProcessWallShift} from '@thewrkr/worlds-contracts/process-controls';
import {openServiceProcessWorld, prepareServiceProcessWorld} from '@thewrkr/worlds-worker/service/service-process-world';
import {withRuntimeGuestOptions} from '@thewrkr/worlds-worker/process/process-world-runtime';
import {createRepositoryServiceAssuranceAdapter} from '@thewrkr/worlds-worker/assurance/repository-service-assurance-adapter';

const adapter = {id: 'process-world', version: '1.0.0', implementationDigest: `sha256:${'1'.repeat(64)}`, conformanceDigest: `sha256:${'2'.repeat(64)}`};
const anchor = line => ({path: 'server.js', startLine: line, endLine: line, sourceDigest: `sha256:${'a'.repeat(64)}`});
const candidate = (coordinate, line, operations, capabilities) => ({tier: coordinate.kind === 'filesystem' ? 'filesystem' : 'process', coordinate, anchors: [anchor(line)], operations, capabilities, completeness: 'exact', openFindings: []});
const inventory = sealBoundaryInventory({source: {repository: 'fixture', revision: 'b'.repeat(40)}, entry: {path: 'server.js', symbol: null}, adapter, gaps: [], candidates: [
  candidate({kind: 'process', channel: 'env', name: 'GREETING'}, 2, ['process.env'], ['supply']),
  candidate({kind: 'filesystem', path: 'config.json', access: 'read'}, 3, ['readFileSync'], ['supply']),
  candidate({kind: 'clock', source: 'wall'}, 4, ['Date.now'], ['time']),
  candidate({kind: 'random', source: 'secure'}, 5, ['randomUUID'], ['seed']),
]});
const mechanisms = {process: 'process-input', filesystem: 'filesystem-overlay', clock: 'preload-clock', random: 'preload-random'};
const cut = (test, operations, capabilities) => ({candidateId: inventory.candidates.find(item => test(item.coordinate)).id, operations, capabilities, controlId: null});
const plan = {kind: 'WorldsWorldPlan', version: 1, inventoryDigest: inventory.digest, inputs: {arguments: [], argv: [], env: {GREETING: 'hi'}, stdin: null, files: [{path: 'config.json', content: '{"a":1}'}]},
  cuts: [cut(c => c.channel === 'env', ['process.env'], ['supply']), cut(c => c.path === 'config.json', ['readFileSync'], ['supply']), cut(c => c.kind === 'clock', ['Date.now'], ['time']), cut(c => c.kind === 'random', ['randomUUID'], ['seed'])],
  controls: null, networkModels: [], clock: {start: '2024-01-01T00:00:00.000Z', stepMs: 0}, randomSeed: 11};
const admission = admitServiceProcessWorldPlan(plan, inventory, mechanisms);

test('runtime guest options go after the launcher, inside a shell script that starts with it, and are refused without one', () => {
  assert.equal(withRuntimeGuestOptions({language: 'python', command: ['uvicorn', 'app:app'], randomSeed: 3}), null, 'the preloaded guest needs no launcher option');
  assert.deepEqual(withRuntimeGuestOptions({language: 'ecmascript', command: ['node', '/app/server.mjs'], randomSeed: 3}), ['node', '--random-seed=4', '/app/server.mjs']);
  assert.equal(withRuntimeGuestOptions({language: 'ecmascript', command: ['node', 'server.mjs'], randomSeed: null}), null);
  assert.deepEqual(withRuntimeGuestOptions({language: 'ecmascript', command: ['/bin/sh', '-lc', 'exec node dist/main.js --port 80'], randomSeed: 3}), ['/bin/sh', '-lc', 'exec node --random-seed=4 dist/main.js --port 80']);
  const agent = ['-javaagent:/worlds-world/jvm-agent.jar', '-Djava.util.secureRandomSeed=true'];
  assert.deepEqual(withRuntimeGuestOptions({language: 'jvm', command: ['/opt/java/bin/java', '-jar', 'app.jar'], runtimeArguments: agent}), ['/opt/java/bin/java', ...agent, '-jar', 'app.jar']);
  assert.deepEqual(withRuntimeGuestOptions({language: 'jvm', command: ['sh', '-c', 'java -jar app.jar'], runtimeArguments: agent}), ['sh', '-c', 'java -javaagent:/worlds-world/jvm-agent.jar -Djava.util.secureRandomSeed=true -jar app.jar']);
  assert.throws(() => withRuntimeGuestOptions({language: 'jvm', command: ['./gradlew', 'bootRun'], runtimeArguments: agent}), error => error.code === 'PROCESS_WORLD_GUEST_UNINSTALLABLE' && /java launcher/.test(error.message));
  assert.throws(() => withRuntimeGuestOptions({language: 'ecmascript', command: ['npm', 'start'], randomSeed: 1}), /node launcher/);
});

test('the service world installs env, guest settings and the preload at create, and refuses world env the world reserves', () => {
  const shim = {path: '/nonexistent/control.so', digest: `sha256:${'3'.repeat(64)}`, openssl: {path: '/nonexistent/openssl.so', digest: `sha256:${'4'.repeat(64)}`}};
  const world = prepareServiceProcessWorld({inventory, admission, language: 'python', shim, runtimeGuest: {kind: 'openssl-rand-provider', digest: `sha256:${'5'.repeat(64)}`, preloaded: true, monotonic: false, env: {OPENSSL_CONF: '/worlds-world/openssl.cnf'}, files: []}, imageCommand: ['python', 'app.py']});
  assert.equal(world.environment.GREETING, 'hi');
  assert.equal(world.environment.LD_PRELOAD, '/worlds-world/control.so');
  assert.equal(world.environment.WORLDS_CLOCK_WALL, String(BigInt(Date.parse('2024-01-01T00:00:00.000Z')) * 1_000_000n));
  assert.equal(world.environment.WORLDS_RANDOM_SEED, '11');
  assert.equal(world.environment.OPENSSL_CONF, '/worlds-world/openssl.cnf');
  assert.equal(world.command, null);
  assert.equal(Object.hasOwn(world.environment, 'HOME'), false, 'a service keeps its image HOME');
  const reserved = admitServiceProcessWorldPlan({...plan, inputs: {...plan.inputs, env: {}}, cuts: plan.cuts.filter(item => item.candidateId !== plan.cuts[0].candidateId)}, inventory, mechanisms);
  assert.equal(prepareServiceProcessWorld({inventory, admission: reserved, language: 'python', shim, imageCommand: []}).environment.GREETING, undefined);
});

test('the host reads the guests\' counters and moves the wall clock through the world sidecar, and removes only owned resources', async () => {
  const cacheDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-service-world-'));
  const state = initialProcessControlState();
  state.writeBigUInt64LE(5n, PROCESS_CONTROL_STATE.fields.wallSequence);
  state.writeBigUInt64LE(5n, PROCESS_CONTROL_STATE.fields.wallReads);
  const calls = [], removed = [];
  const backend = {helperImage: 'sha256:helper', async run(args) {
    calls.push(args);
    if (args[0] === 'exec') {
      // The sidecar's node: emulate the two programs it runs against the state file.
      const program = args[4];
      if (program.includes('readFileSync')) return state.toString('base64');
      const [instantNs, startNs, stepNs] = args.slice(5).map(BigInt);
      const sequence = state.readBigUInt64LE(PROCESS_CONTROL_STATE.fields.wallSequence), shift = instantNs - (startNs + sequence * stepNs);
      state.writeBigInt64LE(shift, PROCESS_CONTROL_STATE.fields.wallShift);
      return JSON.stringify({sequence: String(sequence), shift: String(shift)});
    }
    return '';
  }};
  const shim = {path: path.join(cacheDirectory, 'control.so'), digest: `sha256:${'3'.repeat(64)}`};
  fs.writeFileSync(shim.path, 'elf');
  const world = prepareServiceProcessWorld({inventory, admission, language: 'python', shim, imageCommand: ['python', 'app.py']});
  const opened = await openServiceProcessWorld({backend, world, id: 'session-1', cacheDirectory, remove: async (kind, name) => { removed.push([kind, name]); }});
  assert.ok(calls.some(args => args[0] === 'volume' && args.at(-1) === 'pw-session-1-world'));
  const sidecar = calls.find(args => args[0] === 'create');
  assert.ok(sidecar.includes('none') && sidecar.includes('--read-only') && sidecar.includes('type=volume,src=pw-session-1-world,dst=/w'), 'the sidecar has no network and only the world volume');
  assert.ok(opened.createArguments.includes('type=volume,src=pw-session-1-world,dst=/worlds-world'));
  assert.ok(opened.createArguments.includes('GREETING=hi'));
  assert.equal((await opened.counters()).wallAnswers, 5);
  const moved = await opened.moveClock('2024-02-29T12:00:00.000Z');
  assert.equal(moved.sequence, '5');
  // The next (sixth) frozen read now returns exactly the request's instant.
  assert.equal(processWallClockReading(plan.clock, 5, readProcessWallShift(state)), BigInt(Date.parse('2024-02-29T12:00:00.000Z')) * 1_000_000n);
  await opened.close();
  assert.deepEqual(removed, [['container', 'pw-session-1-world-control'], ['volume', 'pw-session-1-world']]);
  fs.rmSync(cacheDirectory, {recursive: true, force: true});
});

test('a service process world must schedule each request and cannot be combined with Go coverage or embedded-state restarts', async () => {
  const service = createRepositoryServiceAssuranceAdapter();
  const source = {repository: '/nonexistent', revision: 'a'.repeat(40)};
  const request = {revision: source.revision, sourcePath: 'server.js', method: 'GET', path: '/', headers: {}, processWorld: {plan, requestClock: [null]}};
  await assert.rejects(service.execute({source, input: {...request, processWorld: {plan, requestClock: [null, null]}}}), /exactly each request/);
  await assert.rejects(service.execute({source, input: {...request, processWorld: {plan}}}), /plan and its request clock/);
  await assert.rejects(service.execute({source, input: {...request, sourcePath: 'main.go', entrypointPath: 'main.go', goCoverage: true}}), /Go coverage/);
  await assert.rejects(service.execute({source, input: {...request, workflow: [{method: 'GET', path: '/', headers: {}}, {kind: 'restart'}], processWorld: {plan, requestClock: [null]}}}), /embedded-state restarts/);
});

test('a missing runtime guest is refused with the reason its Dockerfile injection recorded', async () => {
  const {requireRuntimeGuest} = await import('@thewrkr/worlds-worker/process/process-world-runtime');
  const runtimeAdmission = admitServiceProcessWorldPlan(plan, inventory, {...mechanisms, clock: 'runtime-clock', random: 'runtime-random'});
  const goProcessControl = {kind: 'GoDockerfileOverlayInjection', version: 1, status: 'not-injected', mechanism: 'stage-goflags-overlay', guestDigest: `sha256:${'6'.repeat(64)}`, reason: {code: 'GO_DOCKERFILE_BUILD_UNDETECTED', message: 'The Dockerfile copies a prebuilt binary.'}};
  assert.throws(() => requireRuntimeGuest({inventory, admission: runtimeAdmission, runtimeGuest: null, goProcessControl}), error => error.code === 'GO_DOCKERFILE_BUILD_UNDETECTED' && /prebuilt binary/.test(error.message));
  assert.throws(() => requireRuntimeGuest({inventory, admission: runtimeAdmission, runtimeGuest: null}), error => error.code === 'PROCESS_WORLD_GUEST_UNINSTALLABLE');
  requireRuntimeGuest({inventory, admission, runtimeGuest: null, goProcessControl});
});

test('a service world joins the module guest to the process guest, so one JVM or .NET process takes both', async () => {
  const {joinModuleGuest} = await import('@thewrkr/worlds-worker/service/service-world-execution');
  const run = {language: 'jvm', env: {WORLDS_MODULE_PLAN: '/worlds-world/module-plan.json'}, arguments: ['-javaagent:/worlds-world/module-agent.jar'], files: []};
  const launcher = joinModuleGuest({kind: 'java-agent', attach: 'launcher-arguments', env: {}, arguments: ['-javaagent:/worlds-world/jvm-agent.jar']}, run);
  assert.deepEqual(launcher.runtimeGuest.arguments, ['-javaagent:/worlds-world/jvm-agent.jar', '-javaagent:/worlds-world/module-agent.jar']);
  assert.deepEqual(launcher.moduleRun.arguments, []);
  const tool = joinModuleGuest({kind: 'java-agent', attach: 'java-tool-options', env: {JAVA_TOOL_OPTIONS: '-Xmx1g -javaagent:/worlds-world/jvm-agent.jar'}, stderrNotices: ['Picked up JAVA_TOOL_OPTIONS: -Xmx1g -javaagent:/worlds-world/jvm-agent.jar']}, run);
  assert.equal(tool.runtimeGuest.env.JAVA_TOOL_OPTIONS, '-Xmx1g -javaagent:/worlds-world/jvm-agent.jar -javaagent:/worlds-world/module-agent.jar');
  assert.equal(tool.runtimeGuest.stderrNotices[0], `Picked up JAVA_TOOL_OPTIONS: ${tool.runtimeGuest.env.JAVA_TOOL_OPTIONS}`);
  assert.equal(Object.hasOwn(tool.moduleRun.env, 'JAVA_TOOL_OPTIONS'), false, 'the module guest no longer sets it on its own');
  const dotnet = joinModuleGuest({kind: 'openssl-rand-provider', env: {DOTNET_STARTUP_HOOKS: '/worlds-world/WorldsStartupHook.dll'}}, {language: 'dotnet', env: {DOTNET_STARTUP_HOOKS: '/worlds-world/ModuleHook.dll'}, arguments: [], files: []});
  assert.equal(dotnet.runtimeGuest.env.DOTNET_STARTUP_HOOKS, '/worlds-world/WorldsStartupHook.dll:/worlds-world/ModuleHook.dll');
  assert.deepEqual(joinModuleGuest(null, null), {runtimeGuest: null, moduleRun: null});
});
