import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {moduleTierLaunch} from '@thewrkr/worlds-worker/module/module-tier-runtime';
import {DYNAMIC_MODULE_TIER_ADAPTERS} from '../src/module-tier/dynamic.mjs';
const WIN_SKIP = process.platform === 'win32' ? 'needs POSIX symlinks, file modes or process groups (Linux or macOS); skipped on Windows' : false;

const php = DYNAMIC_MODULE_TIER_ADAPTERS.find(adapter => adapter.language === 'php');
const launcher = {program: 'php', path: '/worlds-world/php'};

test('a service command starts PHP through the world launcher when its program is php, and is left alone otherwise', () => {
  assert.deepEqual(moduleTierLaunch(['php', '-S', '0.0.0.0:8080', 'router.php'], launcher), ['/worlds-world/php', '-S', '0.0.0.0:8080', 'router.php']);
  assert.deepEqual(moduleTierLaunch(['/bin/sh', '-lc', 'php artisan serve --host=0.0.0.0 --port=8080'], launcher), ['/bin/sh', '-lc', '/worlds-world/php artisan serve --host=0.0.0.0 --port=8080']);
  assert.deepEqual(moduleTierLaunch(['/bin/sh', '-c', 'exec /usr/local/bin/php -S 0.0.0.0:80 public/index.php'], launcher), ['/bin/sh', '-c', 'exec /worlds-world/php -S 0.0.0.0:80 public/index.php']);
  assert.deepEqual(moduleTierLaunch(['/bin/sh', '-lc', 'PHP_CLI_SERVER_WORKERS=3 php -S 0.0.0.0:8080 router.php'], launcher), ['/bin/sh', '-lc', 'PHP_CLI_SERVER_WORKERS=3 /worlds-world/php -S 0.0.0.0:8080 router.php']);
  assert.deepEqual(moduleTierLaunch(['docker-php-entrypoint', '/bin/sh', '-lc', 'php -S 0.0.0.0:8080 router.php'], launcher), ['docker-php-entrypoint', '/bin/sh', '-lc', '/worlds-world/php -S 0.0.0.0:8080 router.php']);
  for (const command of [['node', 'server.js'], ['/bin/sh', '-lc', 'php -S 0.0.0.0:80 "$ROUTER"'], ['/bin/sh', '-lc', 'cd app && php -S 0.0.0.0:80 r.php'], ['/bin/sh', '-x', 'php -S a r.php']]) assert.equal(moduleTierLaunch(command, launcher), null, command.join(' '));
  assert.equal(moduleTierLaunch(['php', 'a.php'], null), null);
});

test('the PHP launcher runs a router-mode built-in server through the world router with the world environment', { skip: WIN_SKIP }, async () => {
  const guest = await php.runtimeGuest({imageConfig: {WorkingDir: '/app', Env: []}, bindings: {}});
  assert.deepEqual(guest.launcher, launcher);
  assert.equal(guest.env.PHP_BINARY, '/worlds-world/php');
  const launcherFile = guest.files.find(file => file.name === 'php');
  assert.equal(launcherFile.executable, true);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-php-launcher-'));
  fs.mkdirSync(path.join(directory, 'bin')); fs.mkdirSync(path.join(directory, 'app', 'public'), {recursive: true});
  fs.writeFileSync(path.join(directory, 'bin', 'php'), '#!/bin/sh\necho "router=${WORLDS_PHP_ROUTER:-none} plan=$WORLDS_MODULE_PLAN scan=$PHP_INI_SCAN_DIR args=$*"\n', {mode: 0o755});
  fs.writeFileSync(path.join(directory, 'launcher'), launcherFile.content, {mode: 0o755});
  // A filtered environment (as artisan serve gives its server) still gets the world's variables.
  const run = (...args) => execFileSync(path.join(directory, 'launcher'), args, {cwd: path.join(directory, 'app'), env: {PATH: `${path.join(directory, 'bin')}:/usr/bin:/bin`}, encoding: 'utf8'}).trim();
  const real = fs.realpathSync(path.join(directory, 'app', 'public'));
  assert.equal(run('-S', '0.0.0.0:8080', '-t', 'public', 'public/index.php'), `router=${real}/index.php plan=/worlds-world/module-plan.json scan=:/worlds-world args=-S 0.0.0.0:8080 -t public /worlds-world/worlds_router.php`);
  assert.equal(run('-S', '0.0.0.0:8080', '-t', 'public'), 'router=none plan=/worlds-world/module-plan.json scan=:/worlds-world args=-S 0.0.0.0:8080 -t public', 'document-root mode keeps the prepend');
  assert.equal(run('artisan', 'serve'), 'router=none plan=/worlds-world/module-plan.json scan=:/worlds-world args=artisan serve');
});
