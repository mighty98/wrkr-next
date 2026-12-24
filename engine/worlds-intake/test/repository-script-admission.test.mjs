import {fileURLToPath} from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {compileRepositoryDiscovery} from '../src/repository/repository-discovery.mjs';
import {deriveAutonomousAdmission, deriveRepositoryScriptAdmission} from '../src/repository/repository-admission.mjs';
import {processWorldDiscovery} from '../src/core/process-boundary-discovery.mjs';

const fixtures = fileURLToPath(new URL('../../worlds-worker/test/fixtures/process-world/', import.meta.url));
function repository(language, extra = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), `pw-script-${language}-`));
  fs.cpSync(path.join(fixtures, language), directory, {recursive: true});
  for (const [file, content] of Object.entries(extra)) { if (content === null) { fs.rmSync(path.join(directory, file)); continue; } fs.mkdirSync(path.dirname(path.join(directory, file)), {recursive: true}); fs.writeFileSync(path.join(directory, file), content); }
  const git = (...args) => execFileSync('git', ['-C', directory, ...args], {encoding: 'utf8'});
  git('init', '-q'); git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'probe');
  return {repository: directory, revision: git('rev-parse', 'HEAD').trim()};
}

const expected = {
  python: ['probe/__main__.py', 'python-script:probe/__main__.py', 'source-bound-python-entry'],
  go: ['main.go', 'go-main:go.mod:root', 'source-bound-go-entry'],
  rust: ['src/main.rs', 'rust-package-bin:Cargo.toml:probe', 'source-bound-rust-entry'],
  jvm: ['src/main/java/Main.java', 'jvm:plain-main:start', 'source-bound-jvm-entry'],
  node: ['cli.js', 'npm:package.json:start', 'source-bound-node-entry'],
  ruby: ['app.rb', 'ruby-app:Gemfile', 'source-bound-ruby-entry'],
  dotnet: ['Program.cs', 'dotnet-start:probe.csproj', 'source-bound-dotnet-entry'],
};
for (const [language, [entry, start, mode]] of Object.entries(expected)) {
  test(`a ${language} CLI entry is admitted through the start command that runs it`, () => {
    const {repository: directory, revision} = repository(language);
    const admission = deriveRepositoryScriptAdmission(compileRepositoryDiscovery({repository: directory, commit: revision}), {sourcePath: entry});
    assert.equal(admission.kind, 'RepositoryScriptAdmission');
    assert.equal(admission.mode, mode);
    assert.equal(admission.declaration.startCandidateId, start);
  });
}

test('a Maven application is admitted through java -jar of the one jar it packages, Spring Boot and Kotlin included', () => {
  const moduleFixtures = fileURLToPath(new URL('./fixtures/module-world/jvm/', import.meta.url));
  const cases = {cli: ['src/main/java/com/acme/shop/Main.java', 'target/shop-cli-1.0.0.jar'], spring: ['src/main/java/com/acme/shop/ShopApplication.java', 'target/shop-1.0.0.jar'], kotlin: ['src/main/kotlin/com/acme/shop/Main.kt', 'target/shop-kotlin-1.0.0.jar']};
  for (const [fixture, [entry, jar]] of Object.entries(cases)) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), `pw-script-maven-${fixture}-`));
    fs.cpSync(path.join(moduleFixtures, fixture), directory, {recursive: true});
    const git = (...args) => execFileSync('git', ['-C', directory, ...args], {encoding: 'utf8'});
    git('init', '-q'); git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'maven');
    const discovery = compileRepositoryDiscovery({repository: directory, commit: git('rev-parse', 'HEAD').trim()});
    assert.deepEqual(discovery.startCandidates.map(item => [item.kind, item.command]), [['jvm-maven-jar', `java -jar ${jar}`]], fixture);
    assert.deepEqual(discovery.buildCandidates.map(item => item.command), ['mvn -B -q -DskipTests package'], fixture);
    const admission = deriveRepositoryScriptAdmission(discovery, {sourcePath: entry});
    assert.equal(admission.mode, 'source-bound-jvm-entry', fixture);
    assert.equal(admission.declaration.startCandidateId, 'jvm:maven:start');
  }
  // A library pom (no executable plugin, dependencies) proposes no command.
  const {repository: library, revision} = repository('jvm', {'pom.xml': '<project><modelVersion>4.0.0</modelVersion><groupId>a</groupId><artifactId>lib</artifactId><version>1</version><dependencies><dependency><groupId>x</groupId><artifactId>y</artifactId><version>1</version></dependency></dependencies></project>\n', 'src/main/java/Main.java': null});
  const proposed = compileRepositoryDiscovery({repository: library, commit: revision});
  assert.deepEqual(proposed.startCandidates.map(item => item.kind), []);
});

test('a Go entry is admitted for its own main package when the module has several commands', () => {
  const tool = 'package main\nimport "fmt"\nfunc main() { fmt.Println("tool") }\n';
  const {repository: directory, revision} = repository('go', {'cmd/tool/main.go': tool});
  const discovery = compileRepositoryDiscovery({repository: directory, commit: revision});
  const root = deriveRepositoryScriptAdmission(discovery, {sourcePath: 'main.go'});
  const other = deriveRepositoryScriptAdmission(discovery, {sourcePath: 'cmd/tool/main.go'});
  assert.equal(root.declaration.startCandidateId, 'go-main:go.mod:root');
  assert.deepEqual(root.declaration.buildCandidateIds, ['go-build:go.mod:root']);
  assert.equal(other.declaration.startCandidateId, 'go-main:go.mod:cmd-tool');
  assert.deepEqual(other.declaration.buildCandidateIds, ['go-build:go.mod:cmd-tool']);
});

test('boundary discovery from a pinned checkout returns the inventory, its mechanisms and the world-author schema', () => {
  const {repository: directory, revision} = repository('python');
  const answer = processWorldDiscovery({repository: directory, revision, repositoryId: 'repo-a'}, {entryPath: 'probe/__main__.py'});
  assert.equal(answer.kind, 'WorldsProcessWorldDiscovery');
  assert.equal(answer.language, 'python');
  assert.equal(answer.inventory.source.repository, 'repo-a');
  assert.equal(answer.inventory.source.revision, revision);
  assert.equal(answer.inventory.adapter.id, 'process-world');
  assert.deepEqual(answer.planSchema.properties.inventoryDigest.enum, [answer.inventory.digest]);
  assert.deepEqual(answer.planSchema.properties.inputs.properties.env.propertyNames, {enum: ['PW_NAME']});
  assert.throws(() => processWorldDiscovery({repository: directory, revision, repositoryId: 'repo-a'}, {entryPath: 'missing.py'}), /not a committed file/);
});

test('a Rust script with registry dependencies is admitted with them resolved as deny-egress observation; a path dependency is source, a protocol dependency still refuses', () => {
  const manifest = dependencies => `[package]\nname = "probe"\nversion = "1.0.0"\nedition = "2021"\n\n[dependencies]\n${dependencies}`;
  const library = {'billing/Cargo.toml': '[package]\nname = "billing"\nversion = "0.1.0"\nedition = "2021"\n', 'billing/src/lib.rs': 'pub fn charge() {}\n'};
  const admitted = repository('rust', {...library, 'Cargo.toml': manifest('billing = { path = "billing" }\nserde = "1"\n')});
  const admission = deriveRepositoryScriptAdmission(compileRepositoryDiscovery({repository: admitted.repository, commit: admitted.revision}), {sourcePath: 'src/main.rs'});
  assert.deepEqual(admission.declaration.boundaryResolutions.map(item => [item.id, item.mode]), [['rust-sdk:Cargo.toml:serde', 'deny-egress-observe']]);
  assert.deepEqual(admission.admission.capsule.boundaries.map(item => item.mode), ['deny-egress-observe']);
  const refused = repository('rust', {'Cargo.toml': manifest('serde = "1"\ntonic = "0.12"\n')});
  assert.throws(() => deriveRepositoryScriptAdmission(compileRepositoryDiscovery({repository: refused.repository, commit: refused.revision}), {sourcePath: 'src/main.rs'}), {code: 'SCRIPT_ENTRY_BOUNDARIES_UNRESOLVED'});
});

test('a service a caller runs without egress admits unclassified registry dependencies as deny-egress observation; without that promise it enters measured discovery', () => {
  const manifest = dependencies => `[package]\nname = "probe"\nversion = "1.0.0"\nedition = "2021"\n\n[dependencies]\n${dependencies}`;
  const service = repository('rust', {'Cargo.toml': manifest('serde = "1"\n')});
  const discovery = compileRepositoryDiscovery({repository: service.repository, commit: service.revision});
  assert.throws(() => deriveAutonomousAdmission(discovery), {code: 'AUTONOMOUS_ADMISSION_AMBIGUOUS'});
  const admission = deriveAutonomousAdmission(discovery, {denyEgressRuntime: true});
  assert.deepEqual(admission.declaration.boundaryResolutions.map(item => [item.id, item.mode]), [['rust-sdk:Cargo.toml:serde', 'deny-egress-observe']]);
  const protocol = repository('rust', {'Cargo.toml': manifest('serde = "1"\ntonic = "0.12"\n')});
  assert.throws(() => deriveAutonomousAdmission(compileRepositoryDiscovery({repository: protocol.repository, commit: protocol.revision}), {denyEgressRuntime: true}), {code: 'AUTONOMOUS_ADMISSION_AMBIGUOUS'});
});

test('a storage world resolves exactly the data clients and compose engines it runs, and nothing else', () => {
  const extra = {
    'go.mod': 'module example.com/probe\n\ngo 1.22\n\nrequire (\n\tgithub.com/lib/pq v1.10.9\n\tgithub.com/redis/go-redis v9.0.0\n)\n',
    'compose.yaml': 'services:\n  db:\n    image: postgres:16\n',
  };
  const {repository: directory, revision} = repository('go', extra);
  const discovery = compileRepositoryDiscovery({repository: directory, commit: revision});
  assert.throws(() => deriveRepositoryScriptAdmission(discovery, {sourcePath: 'main.go'}), error => error.code === 'SCRIPT_ENTRY_BOUNDARIES_UNRESOLVED');
  const digest = `sha256:${'a'.repeat(64)}`;
  // Postgres alone leaves the redis client unresolved, so the entry stays refused.
  assert.throws(() => deriveRepositoryScriptAdmission(discovery, {sourcePath: 'main.go', storageWorld: {digest, complete: false, engines: [{engine: 'postgres', services: ['db']}]}}), error => error.code === 'SCRIPT_ENTRY_BOUNDARIES_UNRESOLVED');
  const admission = deriveRepositoryScriptAdmission(discovery, {sourcePath: 'main.go', storageWorld: {digest, complete: true, engines: [{engine: 'postgres', services: ['db']}, {engine: 'redis', services: []}]}});
  const resolved = [...admission.declaration.stateResolutions, ...admission.declaration.boundaryResolutions];
  assert.ok(resolved.length > 0 && resolved.every(item => item.mode === 'storage-engine' && item.contractDigest === digest));
  assert.ok(resolved.some(item => item.id === 'compose-state:compose.yaml:db') && resolved.some(item => item.id === 'go-state:go.mod:postgres') && resolved.some(item => item.id === 'go-data-boundary:go.mod:redis'));
  assert.deepEqual(admission.admission.capsule.state.map(item => item.mode), admission.declaration.stateResolutions.map(() => 'storage-engine'));
});
