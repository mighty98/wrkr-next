import {fileURLToPath} from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {validateProcessWorldEvidence} from '@thewrkr/worlds-contracts/process-world';
import {cutFidelity} from '@thewrkr/worlds-contracts/world-fidelity';
import {DockerBackend} from '@thewrkr/worlds-worker/container/oci';
import {createRepositoryRuntimeAssuranceAdapter} from '@thewrkr/worlds-intake/repository/repository-assurance-adapter';
import {processWorldDiscovery} from '@thewrkr/worlds-intake/core/process-boundary-discovery';
import {initialProcessControlState, parseProcessControlState, processWallShift} from '@thewrkr/worlds-contracts/process-controls';
import {buildProcessControlShim} from '@thewrkr/worlds-worker/process/process-control-shim';
import {materializeRepositoryAssuranceRuntime} from '@thewrkr/worlds-worker/repository/repository-assurance-materialization';
import {compileRepositoryDiscovery} from '@thewrkr/worlds-intake/repository/repository-discovery';
import {deriveAutonomousAdmission, deriveDockerfileTargetAdmissions, deriveRepositoryScriptAdmission} from '@thewrkr/worlds-intake/repository/repository-admission';
import {materializeRepositoryCapsule} from '@thewrkr/worlds-intake/repository/repository-materializer';
import {buildProcessControlAgent} from '@thewrkr/worlds-worker/process/process-control-agent';
import {admitProcessWorldPlan} from '@thewrkr/worlds-contracts/process-world';
import {ecmascriptRuntimeGuest, jvmRuntimeGuest, opensslRuntimeGuest, processInvocation, runProcessWorld} from '@thewrkr/worlds-worker/process/process-world-runtime';
import {GO_DOCKERFILE_OVERLAY_MECHANISM, GO_PROCESS_CONTROL_DIGEST, GO_PROCESS_CONTROL_SOURCE} from '@thewrkr/worlds-worker/go/go-process-control';

/**
 * Real worlds for the probe fixtures. Opt in with WORLDS_PROCESS_WORLD_E2E=1
 * (and optionally WORLDS_PROCESS_WORLD_LANGUAGES=python,go,...); it needs
 * Docker and network access to pull base images and install toolchains.
 */
const enabled = process.env.WORLDS_PROCESS_WORLD_E2E === '1';
const selected = new Set((process.env.WORLDS_PROCESS_WORLD_LANGUAGES ?? 'python,go,rust,jvm,node').split(',').filter(Boolean));
const fixtures = fileURLToPath(new URL('./fixtures/process-world/', import.meta.url));
const entries = {python: 'probe/__main__.py', go: 'main.go', rust: 'src/main.rs', jvm: 'src/main/java/Main.java', node: 'cli.js', ruby: 'app.rb', php: 'probe.php', dotnet: 'Program.cs'};
const start = '2024-01-01T00:00:00.000Z';
// A shifted clock vector: the harness writes the host's wall shift into the state file before the named read.
const shiftArguments = vector => vector.shifts?.length ? ` ${vector.shifts[0].beforeRead} ${processWallShift(vector.clock, vector.shifts[0].beforeRead, vector.shifts[0].to)}` : '';

function repository(language, root = fixtures) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), `pw-process-${language}-`));
  fs.cpSync(path.join(root, language), directory, {recursive: true});
  const git = (...args) => execFileSync('git', ['-C', directory, ...args], {encoding: 'utf8'});
  git('init', '-q'); git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'probe');
  const cacheDirectory = fs.mkdtempSync(path.join(process.env.WORLDS_PROCESS_WORLD_CACHE ?? os.tmpdir(), `pw-process-cache-`));
  return {repository: directory, revision: git('rev-parse', 'HEAD').trim(), repositoryId: `fixture-${language}`, cacheDirectory};
}
function plan(discovery, {argv = ['a', 'b'], seed = 7, clock = true} = {}) {
  const {inventory, mechanisms} = discovery;
  const exact = inventory.candidates.filter(candidate => candidate.completeness === 'exact' && Object.hasOwn(mechanisms, candidate.coordinate.kind));
  const cut = candidate => ({candidateId: candidate.id, operations: candidate.operations, capabilities: candidate.capabilities, controlId: null});
  const cuts = exact.filter(candidate => clock || !['clock', 'random'].includes(candidate.coordinate.kind)).map(cut);
  const has = kind => cuts.some(item => exact.find(candidate => candidate.id === item.candidateId).coordinate.kind === kind);
  return {kind: 'WorldsWorldPlan', version: 1, inventoryDigest: inventory.digest,
    inputs: {arguments: [], argv, env: {PW_NAME: 'Ada'}, stdin: 'hello world\n', files: [{path: 'input.txt', content: 'from-input\n'}]},
    cuts, controls: null, networkModels: [], clock: has('clock') ? {start, stepMs: 0} : null, randomSeed: has('random') ? seed : null};
}

test('the preloaded guest reproduces every process-control conformance vector in glibc and musl processes', {skip: !enabled, timeout: 1_800_000}, async () => {
  const backend = new DockerBackend({timeoutMs: 900_000});
  const cacheDirectory = fs.mkdtempSync(path.join(process.env.WORLDS_PROCESS_WORLD_CACHE ?? os.tmpdir(), 'pw-guest-'));
  const guest = await buildProcessControlShim({backend, cacheDirectory, allowNetwork: true});
  const vectors = fs.readdirSync(new URL('../../worlds-contracts/conformance/process-controls/', import.meta.url)).filter(name => name.endsWith('.json')).map(name => JSON.parse(fs.readFileSync(new URL(`../../worlds-contracts/conformance/process-controls/${name}`, import.meta.url), 'utf8')));
  const stage = fs.mkdtempSync(path.join(cacheDirectory, 'vectors-'));
  fs.copyFileSync(guest.path, path.join(stage, 'guest.so'));
  fs.copyFileSync(new URL('../src/process/process-control-shim-vectors.c', import.meta.url), path.join(stage, 'vectors.c'));
  vectors.forEach((vector, index) => fs.writeFileSync(path.join(stage, `state-${index}`), initialProcessControlState()));
  const runs = vectors.map((vector, index) => {
    const env = `WORLDS_PROCESS_STATE=/w/state-${index} LD_PRELOAD=/w/guest.so ` + (vector.kind === 'random' ? `WORLDS_RANDOM_SEED=${vector.seed} /w/vectors random ${vector.requests.join(' ')}` : `WORLDS_CLOCK_WALL=${BigInt(Date.parse(vector.clock.start)) * 1_000_000n} WORLDS_CLOCK_STEP=${vector.clock.stepMs * 1_000_000} /w/vectors clock ${vector.reads}${shiftArguments(vector)}`);
    return `echo "== ${index}"; env ${env}`;
  }).join('; ');
  const name = `pw-guest-vectors-${Date.now()}`;
  await backend.run(['create', '--name', name, '--workdir', '/w', 'alpine:3.21', 'sh', '-c', `apk add --no-cache gcc musl-dev >/dev/null && cc -O2 -o /w/vectors /w/vectors.c && ${runs}`]);
  try {
    await backend.run(['cp', `${stage}/.`, `${name}:/w`]);
    const output = await backend.run(['start', '-a', name], {timeout: 600_000});
    const blocks = output.split(/^== \d+$/mu).slice(1).map(block => block.trim().split('\n'));
    vectors.forEach((vector, index) => assert.deepEqual(blocks[index], vector.kind === 'random' ? vector.expected : vector.expectedWallNs, vector.name));
    for (const [index] of vectors.entries()) {
      await backend.run(['cp', `${name}:/w/state-${index}`, path.join(stage, `observed-${index}`)]);
      assert.equal(parseProcessControlState(fs.readFileSync(path.join(stage, `observed-${index}`))).loads, 1, 'the guest loaded and recorded itself');
    }
  } finally { await backend.run(['rm', '-f', name]).catch(() => {}); }
  // The same build loads into a glibc process and fixes its clock and randomness.
  const glibc = `pw-guest-glibc-${Date.now()}`;
  fs.writeFileSync(path.join(stage, 'state-glibc'), initialProcessControlState());
  await backend.run(['create', '--name', glibc, '--workdir', '/w', '-e', 'LD_PRELOAD=/w/guest.so', '-e', 'WORLDS_PROCESS_STATE=/w/state-glibc', '-e', 'WORLDS_RANDOM_SEED=0', '-e', 'WORLDS_CLOCK_WALL=1704067200000000000', '-e', 'WORLDS_CLOCK_STEP=0',
    'python:3.13-slim', 'python3', '-c', 'import os,time; print(int(time.time()), os.urandom(4).hex())']);
  try {
    await backend.run(['cp', `${stage}/.`, `${glibc}:/w`]);
    const [seconds] = (await backend.run(['start', '-a', glibc], {timeout: 300_000})).trim().split(' ');
    assert.equal(seconds, '1704067200');
  } finally { await backend.run(['rm', '-f', glibc]).catch(() => {}); }
});

const world = (language, entry, root, {runtimeId, timeoutMs = 1_700_000, commandTimeoutMs = 900_000} = {}) => {
  const source = repository(language, root);
  const backend = new DockerBackend({timeoutMs: commandTimeoutMs});
  const adapter = createRepositoryRuntimeAssuranceAdapter({backend, allowBuildNetwork: true, timeoutMs: 120_000, memoryMiB: 1024, cpus: 2});
  const discovery = processWorldDiscovery(source, {entryPath: entry});
  const run = (plan, batch) => adapter.execute({source, node: {id: 'execute', role: 'trigger', code: 'executed', fidelity: 'real'}, input: {scriptPath: entry, ...(runtimeId ? {runtimeId} : {}), world: plan, ...(batch ? {batch} : {})}, signal: AbortSignal.timeout(timeoutMs)});
  return {source, backend, discovery, run};
};

test('the Go build overlay guest reproduces every process-control conformance vector', {skip: !enabled || !selected.has('go'), timeout: 1_800_000}, async () => {
  const backend = new DockerBackend({timeoutMs: 900_000});
  const vectors = fs.readdirSync(new URL('../../worlds-contracts/conformance/process-controls/', import.meta.url)).filter(name => name.endsWith('.json')).map(name => JSON.parse(fs.readFileSync(new URL(`../../worlds-contracts/conformance/process-controls/${name}`, import.meta.url), 'utf8')));
  const stage = fs.mkdtempSync(path.join(process.env.WORLDS_PROCESS_WORLD_CACHE ?? os.tmpdir(), 'pw-go-vectors-'));
  fs.copyFileSync(GO_PROCESS_CONTROL_SOURCE, path.join(stage, 'guest.go'));
  fs.mkdirSync(path.join(stage, 'vectors'));
  fs.writeFileSync(path.join(stage, 'vectors', 'go.mod'), 'module example.com/vectors\n\ngo 1.22\n');
  // What a Go program observes through crypto/rand.Read and time.Now, one line per request or read.
  fs.writeFileSync(path.join(stage, 'vectors', 'main.go'), [
    'package main', '', 'import (', '\t"crypto/rand"', '\t"encoding/binary"', '\t"encoding/hex"', '\t"fmt"', '\t"os"', '\t"strconv"', '\t"time"', ')', '',
    'func main() {', '\tif os.Args[1] == "random" {', '\t\tfor _, size := range os.Args[2:] {', '\t\t\tn, _ := strconv.Atoi(size)', '\t\t\tb := make([]byte, n)', '\t\t\trand.Read(b)', '\t\t\tfmt.Println(hex.EncodeToString(b))', '\t\t}', '\t\treturn', '\t}',
    '\treads, _ := strconv.Atoi(os.Args[2])', '\tat := -1', '\tvar shift int64', '\tif len(os.Args) == 5 {', '\t\tat, _ = strconv.Atoi(os.Args[3])', '\t\tshift, _ = strconv.ParseInt(os.Args[4], 10, 64)', '\t}',
    '\tfor i := 0; i < reads; i++ {', '\t\tif i == at {', '\t\t\tb := make([]byte, 8)', '\t\t\tbinary.LittleEndian.PutUint64(b, uint64(shift))', '\t\t\tf, _ := os.OpenFile(os.Getenv("WORLDS_PROCESS_STATE"), os.O_RDWR, 0)', '\t\t\tf.WriteAt(b, 128)', '\t\t\tf.Close()', '\t\t}', '\t\tfmt.Println(time.Now().UnixNano())', '\t}', '}', ''].join('\n'));
  vectors.forEach((vector, index) => fs.writeFileSync(path.join(stage, `state-${index}`), initialProcessControlState()));
  const runs = vectors.map((vector, index) => {
    const env = `WORLDS_PROCESS_STATE=/w/state-${index} ` + (vector.kind === 'random' ? `WORLDS_RANDOM_SEED=${vector.seed} /w/harness random ${vector.requests.join(' ')}` : `WORLDS_CLOCK_WALL=${BigInt(Date.parse(vector.clock.start)) * 1_000_000n} WORLDS_CLOCK_STEP=${vector.clock.stepMs * 1_000_000} /w/harness clock ${vector.reads}${shiftArguments(vector)}`);
    return `echo "== ${index}"; env ${env}`;
  }).join('; ');
  const name = `pw-go-vectors-${Date.now()}`;
  await backend.run(['create', '--name', name, '--workdir', '/w/vectors', 'golang:1.22-alpine', 'sh', '-c', `set -e; go run /w/guest.go /w/overlay && CGO_ENABLED=0 go build -overlay=/w/overlay/overlay.json -o /w/harness . && ${runs}`]);
  try {
    await backend.run(['cp', `${stage}/.`, `${name}:/w`]);
    const output = await backend.run(['start', '-a', name], {timeout: 900_000});
    const blocks = output.split(/^== \d+$/mu).slice(1).map(block => block.trim().split('\n'));
    vectors.forEach((vector, index) => assert.deepEqual(blocks[index], vector.kind === 'random' ? vector.expected : vector.expectedWallNs, vector.name));
    for (const [index, vector] of vectors.entries()) {
      await backend.run(['cp', `${name}:/w/state-${index}`, path.join(stage, `observed-${index}`)]);
      const observed = parseProcessControlState(fs.readFileSync(path.join(stage, `observed-${index}`)));
      assert.equal(observed.runtimeLoads, 1, 'the overlay installed itself');
      assert.equal(observed.loads, 0, 'a static Go binary never loads the preloaded guest');
      if (vector.kind === 'random') assert.equal(observed.randomCalls, vector.requests.length);
      else assert.equal(observed.wallAnswers, vector.reads);
    }
  } finally { await backend.run(['rm', '-f', name]).catch(() => {}); }
});

for (const [language, entry] of Object.entries(entries)) {
  test(`a ${language} entry runs in a controlled process world`, {skip: !enabled || !selected.has(language), timeout: 1_800_000}, async () => {
    const {discovery, run} = world(language, entry);
    const result = await run(plan(discovery));
    const lines = Object.fromEntries(result.output.stdout.trim().split('\n').map(line => line.split(/=(.*)/su).slice(0, 2)));
    assert.equal(result.output.exitCode, 0, result.output.stderr);
    assert.equal(lines.args, 'a,b');
    assert.equal(lines.name, 'Ada');
    assert.equal(lines.stdin, 'hello world');
    assert.equal(lines.file, 'from-input');
    assert.match(lines.random, /^[a-f0-9]{16}$/u);
    assert.equal(result.output.stderr.trim(), 'probe done');
    assert.deepEqual(result.output.writes, [{path: 'result.txt', change: 'added', content: 'Ada:from-input'}]);
    const verified = validateProcessWorldEvidence(result.evidence.processWorld);
    assert.equal(result.evidence.determinismRuns, 2, 'two identical runs agreed');
    const coordinates = new Map(verified.admission.plan.cuts.map(cut => [cut.candidateId, discovery.inventory.candidates.find(candidate => candidate.id === cut.candidateId).coordinate]));
    for (const cut of verified.receipt.cuts) {
      assert.equal(cut.installed, true, `${JSON.stringify(coordinates.get(cut.candidateId))} installed`);
      assert.deepEqual(cut.unexpected, []);
    }
    const fidelity = Object.fromEntries(verified.receipt.cuts.map(cut => [JSON.stringify(coordinates.get(cut.candidateId)), cutFidelity(cut, Date.now()).label]));
    assert.equal(fidelity['{"kind":"process","channel":"stdout","name":null}'], 'live');
    assert.equal(fidelity['{"kind":"process","channel":"env","name":"PW_NAME"}'], 'simulated');
    assert.equal(lines.now, String(Date.parse(start)), 'the wall clock is the plan start');
    const clockCut = verified.receipt.cuts.find(cut => coordinates.get(cut.candidateId).kind === 'clock');
    assert.ok(clockCut.calls >= 1, 'the clock cut answered the program');
    if (language === 'go') assert.equal(verified.control.loads, 0, 'a static Go binary never loads the preloaded guest; the overlay answers it');
    const reseeded = await run(plan(discovery, {seed: 8}));
    const other = Object.fromEntries(reseeded.output.stdout.trim().split('\n').map(line => line.split(/=(.*)/su).slice(0, 2)));
    assert.notEqual(other.random, lines.random, 'another seed gives another stream');
    assert.equal(other.now, lines.now);
    const failing = await run(plan(discovery, {argv: ['fail']}));
    assert.equal(failing.output.exitCode, 3);
    assert.match(failing.output.stdout, /^args=fail$/mu);
  });
}

/**
 * Clock and randomness a runtime reads around the preloaded guest (Go's vDSO
 * clock and getrandom, Node and .NET OpenSSL DRBGs, JVM monotonic clock and
 * java.util.Random) are cut by runtime guests. The fixtures print only such
 * values; two runs must agree, another seed must change every random value,
 * and every clock and random cut must be installed by the adapter's mechanism.
 */
const runtimeFixtures = fileURLToPath(new URL('./fixtures/runtime-determinism/', import.meta.url));
/** Fixture directory: its language and entry. */
const runtimeEntries = {node: ['node', 'cli.js'], dotnet: ['dotnet', 'Program.cs'], 'dotnet-unreached': ['dotnet', 'Program.cs'], go: ['go', 'main.go'], jvm: ['jvm', 'src/main/java/Main.java'], 'jvm-scheduling': ['jvm', 'src/main/java/Main.java']};
/** Lines the fixtures derive from the clock or from neither clock nor seed; every other line is random. */
const CLOCK_VALUES = new Set(['now', 'date', 'elapsed', 'monotonic', 'scheduled', 'polled', 'timeout']);
function runtimePlan(discovery, seed) {
  const {inventory, mechanisms} = discovery;
  // Nothing is supplied: only the observed channels and the runtime-owned clock and randomness are cut.
  const cuts = inventory.candidates.filter(candidate => candidate.completeness === 'exact' && Object.hasOwn(mechanisms, candidate.coordinate.kind) && !candidate.capabilities.includes('supply'))
    .map(candidate => ({candidateId: candidate.id, operations: candidate.operations, capabilities: candidate.capabilities, controlId: null}));
  return {kind: 'WorldsWorldPlan', version: 1, inventoryDigest: inventory.digest, inputs: {arguments: [], argv: [], env: {}, stdin: null, files: []},
    cuts, controls: null, networkModels: [], clock: {start, stepMs: 1}, randomSeed: seed};
}

/** Runs a runtime-determinism fixture: two runs agree, every cut is installed by its mechanism, and another seed changes every random line. */
async function ownedRuntime(fixture, entry, root, options) {
  const {discovery, run} = world(fixture, entry, root, options);
  const owned = discovery.inventory.candidates.filter(candidate => ['clock', 'random'].includes(candidate.coordinate.kind));
  assert.ok(owned.some(candidate => candidate.coordinate.kind === 'random') && owned.some(candidate => candidate.coordinate.kind === 'clock'));
  assert.deepEqual(owned.flatMap(candidate => candidate.openFindings.map(finding => finding.code)), [], 'no runtime-owned boundary is left open');
  const result = await run(runtimePlan(discovery, 7));
  assert.equal(result.output.exitCode, 0, result.output.stderr);
  assert.equal(result.evidence.determinismRuns, 2, 'two identical runs agreed');
  const lines = Object.fromEntries(result.output.stdout.trim().split('\n').map(line => line.split(/=(.*)/su).slice(0, 2)));
  const now = Number(lines.now);
  assert.ok(now >= Date.parse(start) && now < Date.parse(start) + 10_000, `the wall clock is the plan's (${lines.now})`);
  const verified = validateProcessWorldEvidence(result.evidence.processWorld);
  const coordinates = new Map(discovery.inventory.candidates.map(candidate => [candidate.id, candidate.coordinate]));
  for (const cut of verified.receipt.cuts.filter(item => ['clock', 'random'].includes(coordinates.get(item.candidateId).kind))) {
    const coordinate = coordinates.get(cut.candidateId);
    assert.equal(cut.mechanism, discovery.mechanisms[`${coordinate.kind}:${coordinate.source}`] ?? discovery.mechanisms[coordinate.kind]);
    assert.equal(cut.installed, true, `${JSON.stringify(coordinate)} installed by ${cut.mechanism}`);
    assert.ok(cut.calls >= 1, `${JSON.stringify(coordinate)} answered the program`);
  }
  assert.deepEqual(verified.receipt.escapes, []);
  if (Object.values(verified.admission.mechanisms).some(mechanism => mechanism.startsWith('runtime-'))) {
    assert.match(result.evidence.runtimeGuest?.digest ?? '', /^sha256:[a-f0-9]{64}$/u, 'the runtime guest is named by digest');
    assert.ok(verified.control.runtimeLoads >= 1, 'the runtime guest recorded itself');
  }
  // A RandomNumberGenerator read the run never reaches: the startup hook loaded OpenSSL, and with it the provider, anyway.
  if (fixture === 'dotnet-unreached') {
    assert.equal(result.evidence.runtimeGuest.eagerLoad, 'dotnet-startup-hook');
    assert.ok(!('bytes' in lines), 'the program never drew from RandomNumberGenerator');
  }
  if (fixture === 'jvm-scheduling') assert.deepEqual([lines.scheduled, lines.polled, lines.timeout, lines.monotonic], ['done', 'null', 'on-time', '1000000'], 'the JDK\'s timed waits keep working; the program\'s clock is the world\'s');
  const reseeded = Object.fromEntries((await run(runtimePlan(discovery, 8))).output.stdout.trim().split('\n').map(line => line.split(/=(.*)/su).slice(0, 2)));
  for (const [key, value] of Object.entries(lines)) {
    if (CLOCK_VALUES.has(key)) assert.equal(reseeded[key], value, `${key} follows the clock, not the seed`);
    else assert.notEqual(reseeded[key], value, `${key} follows the world seed`);
  }
  return {discovery, run, lines, verified};
}
for (const [fixture, [language, entry]] of Object.entries(runtimeEntries)) {
  if (language === 'go') continue;
  test(`the clock and randomness a ${language} runtime owns are cut exactly (${fixture})`, {skip: !enabled || !(selected.has(fixture) || selected.has(language)), timeout: 1_800_000}, () => ownedRuntime(fixture, entry, runtimeFixtures));
}

/**
 * Runtimes the worker's materializers do not produce, run as images built
 * here: a Node before OpenSSL 3, and JVMs started by a wrapper script or by
 * Maven. Each world is the process-world runtime itself, with the real
 * guests, the fixture's discovered inventory and two determinism runs.
 */
async function fixtureImage(backend, {base, fixture, script = null, changes}) {
  const name = `pw-process-image-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  await backend.run(['create', '--name', name, '--workdir', '/app', base, 'sh', '-c', script ?? 'true']);
  try {
    await backend.run(['cp', `${path.join(runtimeFixtures, fixture)}/.`, `${name}:/app`]);
    await backend.run(['start', '-a', name], {timeout: 900_000});
    const image = `${name}:latest`;
    await backend.run(['commit', ...changes.flatMap(change => ['--change', change]), name, image]);
    const imageConfig = JSON.parse(await backend.run(['image', 'inspect', '--format', '{{json .Config}}', image]));
    return {image, imageConfig, remove: () => backend.run(['image', 'rm', '-f', image]).catch(() => {})};
  } finally { await backend.run(['rm', '-f', name]).catch(() => {}); }
}
function imageWorld({backend, image, imageConfig, language, argv, discovery, shim, runtimeGuest, cacheDirectory}) {
  return (plan, runs = 2) => runProcessWorld({backend, image, imageConfig, language, argv, inventory: discovery.inventory, admission: admitProcessWorldPlan(plan, discovery.inventory, discovery.mechanisms), shim, runtimeGuest,
    workdir: imageConfig.WorkingDir || '/', timeoutMs: 300_000, memoryMiB: 1024, cpus: 2, cacheDirectory, runs, createLease: async name => ({createArguments: [], close: () => backend.run(['rm', '-f', name])})});
}
const lineValues = output => Object.fromEntries(output.trim().split('\n').map(line => line.split(/=(.*)/su).slice(0, 2)));
const coordinateOf = discovery => id => discovery.inventory.candidates.find(candidate => candidate.id === id).coordinate;

test('a Node before OpenSSL 3 takes the Node crypto guest, which answers its crypto functions and refuses key generation', {skip: !enabled || !selected.has('node'), timeout: 1_800_000}, async () => {
  const backend = new DockerBackend({timeoutMs: 900_000});
  const cacheDirectory = fs.mkdtempSync(path.join(process.env.WORLDS_PROCESS_WORLD_CACHE ?? os.tmpdir(), 'pw-node16-'));
  const shim = await buildProcessControlShim({backend, cacheDirectory, allowNetwork: true});
  const built = await fixtureImage(backend, {base: 'node:16-alpine', fixture: 'node-legacy', changes: ['WORKDIR /app']});
  try {
    const runtimeGuest = await ecmascriptRuntimeGuest({backend, image: built.image, shim, imageEnv: built.imageConfig.Env});
    assert.equal(runtimeGuest.kind, 'node-crypto-preload', 'Node 16 bundles OpenSSL 1.1.1, which cannot load the provider');
    const source = repository('node-legacy', runtimeFixtures);
    const entry = file => {
      const discovery = processWorldDiscovery(source, {entryPath: file});
      const argv = seed => processInvocation({language: 'ecmascript', entryPath: file, imageConfig: built.imageConfig, argv: [], randomSeed: seed, wrap: item => item});
      return {discovery, run: (seed, runs, guest = runtimeGuest) => imageWorld({backend, ...built, language: 'ecmascript', argv: argv(seed), discovery, shim, runtimeGuest: guest, cacheDirectory})(runtimePlan(discovery, seed), runs)};
    };
    const cli = entry('cli.js');
    assert.ok(cli.discovery.inventory.gaps.some(gap => gap.code === 'node-legacy-openssl-randomness'));
    const result = await cli.run(7);
    assert.equal(result.observation.exitCode, 0, result.observation.stderr);
    assert.equal(result.runs, 2, 'two identical runs agreed');
    const coordinate = coordinateOf(cli.discovery);
    for (const cut of result.receipt.cuts.filter(item => ['clock', 'random'].includes(coordinate(item.candidateId).kind))) {
      assert.equal(cut.installed, true, `${JSON.stringify(coordinate(cut.candidateId))} installed by ${cut.mechanism}`);
      assert.ok(cut.calls >= 1);
    }
    assert.deepEqual(result.receipt.escapes, []);
    assert.ok(result.control.runtimeLoads >= 1, 'the Node crypto guest recorded itself');
    const lines = lineValues(result.observation.stdout), reseeded = lineValues((await cli.run(8)).observation.stdout);
    for (const [key, value] of Object.entries(lines)) {
      if (CLOCK_VALUES.has(key)) assert.equal(reseeded[key], value, `${key} follows the clock`);
      else assert.notEqual(reseeded[key], value, `${key} follows the world seed`);
    }
    // Negative control: the OpenSSL provider, the only guest before this one, never loads into Node 16.
    const provider = await cli.run(7, 1, opensslRuntimeGuest(shim));
    assert.equal(provider.control.runtimeLoads, 0);
    assert.ok(provider.receipt.cuts.filter(item => item.mechanism === 'runtime-random').every(item => !item.installed), 'without the Node crypto guest the cut is not installed');
    // Key generation draws from OpenSSL's own DRBG, which the guest does not reach: the cut is not installed.
    const keys = entry('keys.js');
    const single = await keys.run(7, 1);
    const secure = single.receipt.cuts.find(item => coordinateOf(keys.discovery)(item.candidateId).source === 'secure');
    assert.deepEqual([secure.installed, secure.calls, secure.evidenceDigest], [false, 0, null], 'a cut that needs key generation is refused');
  } finally { await built.remove(); }
});

for (const [launcher, setup] of Object.entries({
  'a wrapper script': {base: 'eclipse-temurin:21-jdk-alpine', script: 'set -e; javac -d /app/.worlds-out src/main/java/Main.java; printf \'#!/bin/sh\\nexec java -cp /app/.worlds-out Main "$@"\\n\' > /app/run.sh; chmod 755 /app/run.sh', changes: ['WORKDIR /app', 'CMD ["/app/run.sh"]']},
  'Maven': {base: 'maven:3.9-eclipse-temurin-21-alpine', script: 'set -e; mvn -q -B -Dmaven.compiler.release=21 compile org.codehaus.mojo:exec-maven-plugin:3.5.0:java -Dexec.mainClass=Main >/dev/null', changes: ['WORKDIR /app', 'ENTRYPOINT []', 'CMD ["mvn", "-o", "-q", "-B", "-Dmaven.repo.local=/root/.m2/repository", "org.codehaus.mojo:exec-maven-plugin:3.5.0:java", "-Dexec.mainClass=Main"]']},
})) {
  test(`a JVM started by ${launcher} takes the java agent through JAVA_TOOL_OPTIONS`, {skip: !enabled || !selected.has('jvm'), timeout: 1_800_000}, async () => {
    const backend = new DockerBackend({timeoutMs: 900_000});
    const cacheDirectory = fs.mkdtempSync(path.join(process.env.WORLDS_PROCESS_WORLD_CACHE ?? os.tmpdir(), 'pw-jvm-launcher-'));
    const shim = await buildProcessControlShim({backend, cacheDirectory, allowNetwork: true});
    const agent = await buildProcessControlAgent({backend, cacheDirectory, allowNetwork: true});
    const built = await fixtureImage(backend, {...setup, fixture: 'jvm'});
    try {
      const argv = processInvocation({language: 'jvm', imageConfig: built.imageConfig, argv: [], randomSeed: null, wrap: item => item});
      assert.ok(!argv.some(item => item === 'java' || item.endsWith('/java')), 'the command has no java launcher');
      const runtimeGuest = jvmRuntimeGuest(agent, {invocation: argv, imageEnv: built.imageConfig.Env});
      assert.equal(runtimeGuest.attach, 'java-tool-options');
      const discovery = processWorldDiscovery(repository('jvm', runtimeFixtures), {entryPath: 'src/main/java/Main.java'});
      const run = (guest, seed, runs) => imageWorld({backend, ...built, language: 'jvm', argv, discovery, shim, runtimeGuest: guest, cacheDirectory})(runtimePlan(discovery, seed), runs);
      const result = await run(runtimeGuest, 7);
      assert.equal(result.observation.exitCode, 0, result.observation.stderr);
      assert.equal(result.observation.stderr, '', 'the JVM notice about the attached agent is not the program\'s output');
      const coordinate = coordinateOf(discovery);
      for (const cut of result.receipt.cuts.filter(item => ['clock', 'random'].includes(coordinate(item.candidateId).kind))) {
        assert.equal(cut.installed, true, `${JSON.stringify(coordinate(cut.candidateId))} installed by ${cut.mechanism}`);
        assert.ok(cut.calls >= 1);
      }
      assert.ok(result.control.runtimeLoads >= 1, 'the agent recorded itself');
      const lines = lineValues(result.observation.stdout), reseeded = lineValues((await run(runtimeGuest, 8)).observation.stdout);
      assert.equal(lines.monotonic, '1000000', 'the program\'s monotonic clock is the world\'s');
      for (const [key, value] of Object.entries(lines)) {
        if (CLOCK_VALUES.has(key)) assert.equal(reseeded[key], value, `${key} follows the clock`);
        else assert.notEqual(reseeded[key], value, `${key} follows the world seed`);
      }
      // Negative control: without JAVA_TOOL_OPTIONS the launcher's JVM never takes the agent, and its cuts are not installed.
      const bare = await run({...runtimeGuest, env: {}, stderrNotices: []}, 7, 1);
      assert.equal(bare.control.runtimeLoads, 0);
      assert.ok(bare.receipt.cuts.filter(item => item.mechanism.startsWith('runtime-')).every(item => !item.installed));
    } finally { await built.remove(); }
  });
}

/**
 * A Go repository built by its own multi-stage Dockerfile (golang builder,
 * scratch runtime): the guest is compiled into the Dockerfile's build, so its
 * clock and random cuts are installed exactly as for a generated Go runtime.
 */
test('a Go repository built by its own Dockerfile gets the clock and random cuts compiled into its build', {skip: !enabled || !selected.has('go'), timeout: 3_600_000}, async () => {
  const {source, backend, discovery, run} = world('go', 'main.go', fileURLToPath(new URL('./fixtures/go-dockerfile-world/', import.meta.url)), {runtimeId: 'container:Dockerfile', commandTimeoutMs: 3_000_000, timeoutMs: 3_000_000});
  let image;
  try {
    const result = await run(runtimePlan(discovery, 7));
    image = result.evidence.image;
    assert.equal(result.output.exitCode, 0, result.output.stderr);
    assert.equal(result.evidence.runtimeId, 'container:Dockerfile', 'the repository Dockerfile built the program');
    assert.equal(result.evidence.determinismRuns, 2, 'two identical runs agreed');
    const lines = Object.fromEntries(result.output.stdout.trim().split('\n').map(line => line.split(/=(.*)/su).slice(0, 2)));
    assert.equal(lines.now, String(Date.parse(start)), 'the wall clock is the plan start');
    assert.match(lines.bytes, /^[a-f0-9]{16}$/u);
    const verified = validateProcessWorldEvidence(result.evidence.processWorld);
    const coordinates = new Map(discovery.inventory.candidates.map(candidate => [candidate.id, candidate.coordinate]));
    const owned = verified.receipt.cuts.filter(cut => ['clock', 'random'].includes(coordinates.get(cut.candidateId).kind));
    assert.deepEqual([...new Set(owned.map(cut => coordinates.get(cut.candidateId).kind))].sort(), ['clock', 'random']);
    for (const cut of owned) {
      assert.equal(cut.installed, true, `${JSON.stringify(coordinates.get(cut.candidateId))} installed by ${cut.mechanism}`);
      assert.ok(cut.calls >= 1, `${JSON.stringify(coordinates.get(cut.candidateId))} answered the program`);
    }
    assert.equal(result.evidence.runtimeGuest?.digest, GO_PROCESS_CONTROL_DIGEST, 'the image names the guest');
    assert.ok(verified.control.runtimeLoads >= 1, 'the runtime guest recorded itself');
    const reseeded = Object.fromEntries((await run(runtimePlan(discovery, 8))).output.stdout.trim().split('\n').map(line => line.split(/=(.*)/su).slice(0, 2)));
    assert.equal(reseeded.now, lines.now);
    assert.notEqual(reseeded.bytes, lines.bytes, 'another seed gives other bytes');
    assert.notEqual(reseeded.pseudo, lines.pseudo, 'another seed gives another math/rand stream');
    // The materialization (reused from the cache) names how the guest reached the build.
    const repositoryIntake = {compileRepositoryDiscovery, deriveDockerfileTargetAdmissions, deriveAutonomousAdmission, deriveRepositoryScriptAdmission, materializeRepositoryCapsule};
    const runtime = await materializeRepositoryAssuranceRuntime({source, repositoryIntake, backend, runtimeId: 'container:Dockerfile', sourcePath: 'main.go', scriptMode: true, goProcessControl: true, allowBuildNetwork: true});
    try {
      assert.equal(runtime.materialized.materialization.cache.status, 'reused');
      assert.equal(runtime.goProcessControl.status, 'injected');
      assert.equal(runtime.goProcessControl.mechanism, GO_DOCKERFILE_OVERLAY_MECHANISM);
      assert.deepEqual(runtime.goProcessControl.stages.map(stage => [stage.index, stage.name, stage.baseImage, stage.role]), [[0, 'build', 'golang:1.22-alpine', 'builder'], [1, null, 'scratch', 'runtime']]);
      assert.equal(runtime.image, result.evidence.image);
    } finally { await runtime.releaseImage(); }
  } finally {
    if (image) await backend.run(['image', 'rm', '-f', image]).catch(() => {});
    for (const directory of [source.repository, source.cacheDirectory]) fs.rmSync(directory, {recursive: true, force: true});
  }
});

/** A Go fixture built by one toolchain: its go.mod names the version the world builds with. */
const goVersions = (process.env.WORLDS_GO_VERSIONS ?? '1.22,1.23,1.24,1.25').split(',').filter(Boolean);
function goFixture(root, version) {
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), `pw-go-${version}-`));
  fs.cpSync(path.join(root, 'go'), path.join(copy, 'go'), {recursive: true});
  const mod = path.join(copy, 'go', 'go.mod');
  fs.writeFileSync(mod, fs.readFileSync(mod, 'utf8').replace(/^go 1\.[0-9]+$/mu, `go ${version}`));
  return copy;
}
const lineOf = (stdout, key) => stdout.split('\n').find(line => line.startsWith(`${key}=`));
for (const version of goVersions) {
  test(`Go ${version}: the runtime's map order, select, maphash and sync.Map seeds and key generation repeat in a world, and differ without its cuts`, {skip: !enabled || !selected.has('go'), timeout: 10_800_000}, async () => {
    const {discovery, run, lines, verified} = await ownedRuntime('go', runtimeEntries.go[1], goFixture(runtimeFixtures, version), {timeoutMs: 5_400_000, commandTimeoutMs: 5_000_000});
    const internalKeys = Number(version.split('.')[1]) >= 24 ? ['mlkem'] : [];
    for (const key of ['map', 'select', 'maphash', 'syncmap', 'goroutines', 'ecdsa', 'ed25519', 'rsa', ...internalKeys]) assert.ok(Object.hasOwn(lines, key), `${key} is printed`);
    const runtime = discovery.inventory.candidates.find(candidate => candidate.coordinate.kind === 'random' && candidate.coordinate.source === 'runtime');
    const receipt = verified.receipt.cuts.find(cut => cut.candidateId === runtime.id);
    assert.equal(receipt.mechanism, 'runtime-internal-random');
    assert.ok(verified.control.runtimeRandomLoads >= 1, 'the runtime recorded taking the world seed');
    assert.equal(verified.control.runtimeRandomAnswers, verified.control.runtimeRandomDraws, 'every draw of a program goroutine was answered');
    // Negative controls: without the runtime randomness cut the runtime's draws are its own, and without any random cut key generation is too.
    const withoutRuntime = runtimePlan(discovery, 7);
    withoutRuntime.cuts = withoutRuntime.cuts.filter(cut => cut.candidateId !== runtime.id);
    await assert.rejects(run(withoutRuntime), error => error.code === 'PROCESS_WORLD_NONDETERMINISTIC' && lineOf(error.observations[0].stdout, 'map') !== lineOf(error.observations[1].stdout, 'map'));
    const withoutRandom = runtimePlan(discovery, 7);
    withoutRandom.cuts = withoutRandom.cuts.filter(cut => discovery.inventory.candidates.find(candidate => candidate.id === cut.candidateId).coordinate.kind !== 'random');
    withoutRandom.randomSeed = null;
    await assert.rejects(run(withoutRandom), error => error.code === 'PROCESS_WORLD_NONDETERMINISTIC'
      && ['ecdsa', 'ed25519', 'rsa', ...internalKeys].every(key => lineOf(error.observations[0].stdout, key) !== lineOf(error.observations[1].stdout, key)));
  });
}

test('a stepping clock read by concurrent Go goroutines is refused, never certified', {skip: !enabled || !selected.has('go'), timeout: 1_800_000}, async () => {
  const {discovery, run} = world('go', 'main.go', fileURLToPath(new URL('./fixtures/concurrent-clock/', import.meta.url)));
  const plan = runtimePlan(discovery, 7);
  plan.randomSeed = null;
  await assert.rejects(run(plan), error => error.code === 'PROCESS_WORLD_NONDETERMINISTIC');
  // Frozen, the same clock gives both goroutines the same readings in every run.
  const frozen = await run({...plan, clock: {start, stepMs: 0}});
  assert.equal(frozen.evidence.determinismRuns, 2);
});

test('a real CLI batch executes argv, stdin, env and file mutations beside the unchanged main result', {skip: !enabled, timeout: 1_800_000}, async t => {
  const {processBatchCaseDigest, validateProcessBatchEvidence} = await import('@thewrkr/worlds-contracts/process-batch');
  const fixture = world('node', entries.node, fixtures);
  t.after(() => { fs.rmSync(fixture.source.repository, {recursive: true, force: true}); });
  const main = plan(fixture.discovery);
  const requests = ['first', 'second'].map(value => ({argv: [value], stdin: value, env: {PW_NAME: value}, files: [{path: 'input.txt', content: value}]}));
  const batch = {kind: 'WorldsProcessBatch', version: 1, generator: {id: 'test.generator', version: 1}, cases: requests.map(request => ({digest: processBatchCaseDigest(request), request}))};
  const result = await fixture.run(main, batch);
  assert.match(result.output.stdout, /args=a,b/);
  assert.match(result.output.stdout, /name=Ada/);
  const evidence = validateProcessBatchEvidence(result.evidence.processBatch, batch);
  assert.ok(evidence.cases.every(item => item.agreed));
  for (const [index, value] of ['first', 'second'].entries()) {
    assert.match(evidence.cases[index].outcome.stdout.body, new RegExp(`args=${value}`));
    assert.match(evidence.cases[index].outcome.stdout.body, new RegExp(`name=${value}`));
    assert.match(evidence.cases[index].outcome.stdout.body, new RegExp(`stdin=${value}`));
    assert.match(evidence.cases[index].outcome.stdout.body, new RegExp(`file=${value}`));
  }
});
