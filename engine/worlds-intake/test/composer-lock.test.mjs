import {fileURLToPath} from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {composerContentHash, composerLock, phpJsonEncode} from '../src/core/composer-lock.mjs';
import {compileRepositoryDiscovery} from '../src/repository/repository-discovery.mjs';
import {phpCapsuleRecipe} from '../src/repository/repository-materializer.mjs';

const fixture = fileURLToPath(new URL('../../worlds-worker/test/fixtures/module-world/php-symfony/', import.meta.url));
const manifest = fs.readFileSync(path.join(fixture, 'composer.json'), 'utf8');
const lock = fs.readFileSync(path.join(fixture, 'composer.lock'), 'utf8');

function repository(files) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-composer-'));
  fs.cpSync(fixture, directory, {recursive: true});
  for (const [file, content] of Object.entries(files)) { if (content === null) fs.rmSync(path.join(directory, file)); else fs.writeFileSync(path.join(directory, file), content); }
  const git = (...args) => execFileSync('git', ['-C', directory, ...args], {encoding: 'utf8'});
  git('init', '-q'); git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'f');
  return compileRepositoryDiscovery({repository: directory, commit: git('rev-parse', 'HEAD').trim()});
}

test('a Composer lock pins its manifest only when its content hash is Composer\'s hash of that manifest', () => {
  assert.equal(composerContentHash(JSON.parse(manifest)), JSON.parse(lock)['content-hash'], 'the hash Composer itself wrote');
  assert.equal(phpJsonEncode({a: 'x/y', b: {}, c: ['é']}), '{"a":"x\\/y","b":[],"c":["\\u00e9"]}', 'PHP json_encode escaping and empty objects');
  assert.deepEqual(composerLock(manifest, lock).packages.map(item => item.name), ['symfony/deprecation-contracts', 'symfony/http-foundation', 'symfony/polyfill-mbstring']);
  assert.match(composerLock(manifest.replace('^7.3', '^7.4'), lock).reason, /made for another composer.json/u);
  assert.match(composerLock(manifest, undefined).reason, /no composer.lock/u);
});

test('discovery installs a locked Composer project and refuses one whose lock is missing or stale', () => {
  const locked = repository({});
  assert.deepEqual(locked.buildCandidates.map(item => [item.id, item.kind]), [['php-composer:composer.json', 'php-composer-install-locked']]);
  assert.equal(locked.runtimeCandidates.find(item => item.id === 'php:composer.json').dependencyClosure, 'locked');
  assert.ok(!locked.uncertainties.some(item => item.code.startsWith('PHP_DEPENDENCY')));
  for (const [files, reason] of [[{'composer.lock': null}, /no composer.lock/u], [{'composer.json': manifest.replace('^7.3', '^7.4')}, /made for another composer.json/u]]) {
    const refused = repository(files);
    assert.deepEqual(refused.buildCandidates, []);
    assert.match(refused.uncertainties.find(item => item.code === 'PHP_DEPENDENCY_CLOSURE_UNRESOLVED').message, reason);
  }
});

test('the PHP recipe installs the lock in a pinned Composer stage without scripts and checks the runtime platform', () => {
  const recipe = phpCapsuleRecipe({build: [{kind: 'php-composer-install-locked', command: 'composer install --no-dev --no-interaction --no-progress --no-scripts --prefer-dist'}], start: {command: 'php billing.php'}});
  assert.match(recipe, /^FROM composer:2@sha256:[a-f0-9]{64} AS composer$/mu);
  assert.match(recipe, /--no-scripts/u);
  assert.match(recipe, /^FROM php:8\.3-alpine@sha256:[a-f0-9]{64}$/mu);
  assert.match(recipe, /composer check-platform-reqs --no-dev/u);
  assert.throws(() => phpCapsuleRecipe({build: [{kind: 'php-composer-install-locked', command: 'composer install'}], start: {command: 'php a.php'}}), /reviewed install command/u);
  assert.doesNotMatch(phpCapsuleRecipe({build: [], start: {command: 'php a.php'}}), /composer/u);
});

test('a Composer project without dependencies still gets its declared autoloader from its lock', () => {
  const autoload = JSON.stringify({name: 'example/orders', autoload: {'psr-4': {'App\\': 'src/'}}, scripts: {start: 'php billing.php'}});
  const emptyLock = JSON.stringify({'content-hash': composerContentHash(JSON.parse(autoload)), packages: [], 'packages-dev': []});
  const locked = repository({'composer.json': autoload, 'composer.lock': emptyLock});
  assert.deepEqual(locked.buildCandidates.map(item => [item.id, item.kind]), [['php-composer:composer.json', 'php-composer-install-locked']]);
  assert.equal(locked.runtimeCandidates.find(item => item.id === 'php:composer.json').dependencyClosure, 'none');
  const unlocked = repository({'composer.json': autoload, 'composer.lock': null});
  assert.deepEqual(unlocked.buildCandidates, [], 'without a lock nothing is installed; no dependency is unresolved either');
  assert.ok(!unlocked.uncertainties.some(item => item.code.startsWith('PHP_DEPENDENCY')));
});
