import {fileURLToPath} from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {compileRepositoryDiscovery} from '../src/repository/repository-discovery.mjs';
import {deriveAutonomousAdmission} from '../src/repository/repository-admission.mjs';

const fixtures = fileURLToPath(new URL('../../worlds-worker/test/fixtures/service-world/', import.meta.url));
async function discover(name) {
  const repository = fs.mkdtempSync(path.join(os.tmpdir(), `pw-source-lane-${name}-`));
  fs.cpSync(path.join(fixtures, name), repository, {recursive: true});
  const git = (...args) => execFileSync('git', ['-C', repository, ...args], {encoding: 'utf8'});
  git('init', '-q'); git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', name);
  try { return await compileRepositoryDiscovery({repository, commit: git('rev-parse', 'HEAD').trim()}); } finally { fs.rmSync(repository, {recursive: true, force: true}); }
}
const storageWorld = {digest: `sha256:${'a'.repeat(64)}`, complete: true, engines: [{engine: 'redis', services: ['cache']}]};

for (const [name, runtime] of [['aspnet-world', 'dotnet:Storefront.csproj'], ['axum-world', 'rust:Cargo.toml']]) {
  test(`a generated ${runtime.split(':')[0]} service whose cache a storage world runs is admitted with that state resolved, and refused without it`, async () => {
    const discovery = await discover(name);
    assert.throws(() => deriveAutonomousAdmission(discovery, {denyEgressRuntime: true}), error => error.code === 'AUTONOMOUS_ADMISSION_AMBIGUOUS', 'the compose cache is unresolved state');
    assert.throws(() => deriveAutonomousAdmission(discovery, {denyEgressRuntime: true, storageWorld: {...storageWorld, engines: [{engine: 'postgres', services: ['db']}]}}), error => error.code === 'AUTONOMOUS_ADMISSION_AMBIGUOUS', 'a world that runs another store resolves nothing');
    const admitted = deriveAutonomousAdmission(discovery, {denyEgressRuntime: true, storageWorld});
    assert.equal(admitted.declaration.runtimeId, runtime);
    assert.deepEqual(admitted.declaration.stateResolutions.map(item => [item.id, item.mode]), [['compose-state:docker-compose.yml:cache', 'storage-engine']]);
    assert.ok(admitted.declaration.boundaryResolutions.some(item => item.id === 'compose-image:docker-compose.yml:cache' && item.mode === 'storage-engine'));
    assert.ok(admitted.declaration.boundaryResolutions.every(item => ['storage-engine', 'deny-egress-observe'].includes(item.mode)));
  });
}
