import test from 'node:test';
import assert from 'node:assert/strict';
import {validateRepositoryCommandWorldInput} from '@thewrkr/worlds-worker/repository/repository-script-invocation';
import {createRepositoryRuntimeAssuranceAdapter} from '@thewrkr/worlds-worker/assurance/repository-runtime-assurance-adapter';

const world = {kind: 'WorldsWorldPlan'};

test('a repository command in a process world names its entry; env and files come only from the world plan', () => {
  validateRepositoryCommandWorldInput({argv: ['python', 'manage.py', 'report'], entryPath: 'manage.py', world, cwd: 'app', runtimeId: 'python:pyproject.toml'});
  assert.throws(() => validateRepositoryCommandWorldInput({argv: ['python', 'manage.py'], world}), /names the committed entry/);
  assert.throws(() => validateRepositoryCommandWorldInput({argv: ['python', 'manage.py'], entryPath: '../manage.py', world}), /names the committed entry/);
  assert.throws(() => validateRepositoryCommandWorldInput({argv: ['python', 'manage.py'], entryPath: 'manage.py', world, environment: {A: '1'}}), /env and files come from the world plan/);
  assert.throws(() => validateRepositoryCommandWorldInput({argv: ['python', 'manage.py'], entryPath: 'manage.py', world, files: []}), /env and files come from the world plan/);
  assert.throws(() => validateRepositoryCommandWorldInput({argv: [], entryPath: 'manage.py', world}), /argv/);
  assert.throws(() => validateRepositoryCommandWorldInput({argv: ['x'], entryPath: 'manage.py', world, cwd: '/abs'}), /working directory/);
});

test('the runtime adapter runs a command with a world only as a process world of its entry', async () => {
  const intake = {compileRepositoryDiscovery() {}, deriveAutonomousAdmission() {}, deriveDockerfileTargetAdmissions() {}, materializeRepositoryCapsule() {}};
  const adapter = createRepositoryRuntimeAssuranceAdapter({backend: {run: async () => ''}, repositoryIntake: intake});
  const source = {repository: '/nonexistent', revision: 'a'.repeat(40)};
  await assert.rejects(adapter.execute({source, node: {code: 'none'}, input: {argv: ['node', 'cli.js'], world}}), /committed entry its argv runs/);
  // With its entry the command goes to the process world, which needs the intake's process discovery.
  await assert.rejects(adapter.execute({source, node: {code: 'none'}, input: {argv: ['node', 'cli.js'], entryPath: 'cli.js', world}}), /process-boundary discovery/);
});
