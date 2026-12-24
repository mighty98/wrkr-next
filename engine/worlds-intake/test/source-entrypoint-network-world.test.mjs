import {fileURLToPath} from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {compileRepositoryDiscovery} from '../src/repository/repository-discovery.mjs';
import {deriveSourceEntrypointAdmission} from '../src/repository/repository-admission.mjs';

const fixture = fileURLToPath(new URL('../../worlds-worker/test/fixtures/service-world/go/', import.meta.url));

test('a Go service entry whose outside APIs a network world answers is admitted with those boundaries resolved, and refused otherwise', async () => {
  const repository = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-entry-network-'));
  fs.cpSync(fixture, repository, {recursive: true});
  const git = (...args) => execFileSync('git', ['-C', repository, ...args], {encoding: 'utf8'});
  git('init', '-q'); git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'quote');
  const discovery = await compileRepositoryDiscovery({repository, commit: git('rev-parse', 'HEAD').trim()});
  assert.equal(discovery.boundaryCandidates.length, 1, 'the rates API is a discovered boundary');
  assert.throws(() => deriveSourceEntrypointAdmission(discovery, {sourcePath: 'main.go'}), error => error.code === 'SOURCE_ENTRYPOINT_UNRESOLVED');
  assert.throws(() => deriveSourceEntrypointAdmission(discovery, {sourcePath: 'main.go', networkWorldAnswers: {hostnames: ['other.example.com']}}), error => error.code === 'SOURCE_ENTRYPOINT_UNRESOLVED', 'a world that does not answer the API resolves nothing');
  const admitted = deriveSourceEntrypointAdmission(discovery, {sourcePath: 'main.go', networkWorldAnswers: {hostnames: ['api.rates.example.com']}});
  assert.equal(admitted.mode, 'reviewed-main-package-network-world');
  assert.deepEqual(admitted.declaration.boundaryResolutions.map(item => [item.id, item.mode]), [[discovery.boundaryCandidates[0].id, 'model']]);
  assert.deepEqual(admitted.admission.capsule.boundaries.map(item => item.mode), ['model']);
  assert.throws(() => deriveSourceEntrypointAdmission(discovery, {sourcePath: 'main.go', networkWorldAnswers: {hostnames: []}}), error => error.code === 'INVALID_NETWORK_WORLD_ANSWER');
  fs.rmSync(repository, {recursive: true, force: true});
});
