import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {checkForeignVector, checkVectorShape, loadVectors, vectorDirectory} from '../../worlds-contracts/test/control-runtime-vectors.mjs';

/**
 * Every module world guest's control runtime must reproduce every
 * control-runtime conformance vector exactly. A guest runs with the local
 * interpreter when there is one; WORLDS_MODULE_GUEST_DOCKER=1 runs it in
 * the language's official image instead (needs Docker).
 */
const guests = fileURLToPath(new URL('../src/module-guests/', import.meta.url));
const vectorsPath = fileURLToPath(vectorDirectory);
const docker = process.env.WORLDS_MODULE_GUEST_DOCKER === '1';
const RUNNERS = {
  python: {binary: 'python3', image: 'python:3.12-slim', argv: directory => ['python3', `${directory}/python/run_control_vectors.py`]},
  ruby: {binary: 'ruby', image: 'ruby:3.3-slim', argv: directory => ['ruby', `${directory}/ruby/run_control_vectors.rb`]},
  php: {binary: 'php', image: 'php:8.3-cli', argv: directory => ['php', `${directory}/php/run_control_vectors.php`]},
};
const vectors = loadVectors();

function available(binary) { return spawnSync(binary, ['--version'], {stdio: 'ignore'}).status === 0; }

for (const [language, runner] of Object.entries(RUNNERS)) {
  const local = available(runner.binary);
  test(`the ${language} module guest passes every control-runtime conformance vector`, {skip: !local && !docker && `${runner.binary} is not installed (set WORLDS_MODULE_GUEST_DOCKER=1)`, timeout: 600_000}, () => {
    const files = vectors.map(({name}) => `${docker ? '/vectors' : vectorsPath}/${name}`);
    const argv = docker
      ? ['docker', 'run', '--rm', '--network', 'none', '-v', `${guests}:/guests:ro`, '-v', `${vectorsPath}:/vectors:ro`, runner.image, ...runner.argv('/guests'), ...files]
      : [...runner.argv(guests.replace(/\/$/u, '')), ...files];
    const output = execFileSync(argv[0], argv.slice(1), {encoding: 'utf8', maxBuffer: 64 * 1024 * 1024});
    const results = output.trim().split('\n').map(line => JSON.parse(line));
    assert.equal(results.length, vectors.length);
    for (const [index, {name, vector}] of vectors.entries()) {
      assert.deepEqual(checkVectorShape(name, vector), []);
      const {failures, audit} = checkForeignVector(vector, results[index]);
      assert.deepEqual(failures.filter(failure => !failure.startsWith('audit differs')), [], `${language} ${vector.name} step expectations`);
      assert.deepEqual(audit, vector.expectedAudit, `${language} ${vector.name} audit`);
    }
  });
}
