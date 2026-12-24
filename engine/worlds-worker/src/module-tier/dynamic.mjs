import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {MODULE_GUEST_ENV} from '@thewrkr/worlds-contracts/module-tier';

/**
 * The module-tier installers of the dynamic languages: the same guests as
 * their function worlds, loaded into any process of the run (a CLI, a test
 * runner, an application server) through the language's own entry hook, with
 * the host's guest plan and the binding hints discovery proved:
 * - Python: sitecustomize on PYTHONPATH installs the import hook;
 * - Ruby: RUBYOPT -r loads the guest, which prepends to each proven constant;
 * - PHP: an ini file in an extra scan directory prepends the guest, whose
 *   stream wrapper rebinds the proven use clauses (and which includes a
 *   primary script that is an importer itself). PHP's built-in server runs a
 *   router script without auto_prepend_file, so the world's `php` launcher
 *   (the service command's php, and PHP_BINARY for launchers such as
 *   `artisan serve` that start PHP themselves) starts such a server with the
 *   world's router, which loads the guest and then the application's router.
 * Their E1 manifests are the function-world ones (one adapter per language).
 */
const WORLD_ROOT = '/worlds-world';
const guest = (language, names) => names.map(name => new URL(`../module-guests/${language}/${name}`, import.meta.url));
const FILES = Object.freeze({
  python: guest('python', ['worlds_controls.py', 'worlds_module_guest.py', 'sitecustomize.py']),
  ruby: guest('ruby', ['worlds_controls.rb', 'worlds_module_guest.rb']),
  php: guest('php', ['WorldsControls.php', 'worlds_module_guest.php']),
});
const PHP_INI = `; Starts the Worlds module tier guest in every PHP process of the world.\nauto_prepend_file = ${WORLD_ROOT}/worlds_module_guest.php\n`;
const PHP_LAUNCHER = `${WORLD_ROOT}/php`, PHP_ROUTER = `${WORLD_ROOT}/worlds_router.php`;
const PHP_ROUTER_SOURCE = `<?php
// The world's router for PHP's built-in server, which runs a router script
// without auto_prepend_file: it loads the module guest, then runs the
// application's router and returns its answer (false serves the file as is).
const WORLDS_ROUTER = true;
require_once '${WORLD_ROOT}/worlds_module_guest.php';
return require getenv('WORLDS_PHP_ROUTER');
`;
const shellQuote = value => `'${String(value).replaceAll("'", "'\\''")}'`;
/** The world's php launcher; it sets the world's environment itself, for launchers that start PHP with a filtered one. */
function phpLauncher(env) {
  return `#!/bin/sh
# The world's php. A built-in server started with a router script runs the
# world's router (which loads the module guest first) with the router in
# WORLDS_PHP_ROUTER; every other invocation runs php unchanged.
export ${Object.entries(env).map(([key, value]) => `${key}=${shellQuote(value)}`).join(' ')}
real=$(command -v php) || { echo 'worlds: no php on PATH' >&2; exit 127; }
server=0
for argument; do [ "$argument" = -S ] && server=1; done
if [ "$server" = 1 ]; then
  count=$#; value=0; router=
  while [ "$count" -gt 0 ]; do
    argument=$1; shift; count=$((count - 1))
    if [ "$value" = 1 ]; then value=0; set -- "$@" "$argument"; continue; fi
    case $argument in
      -S|-t|-d|-c|-z) value=1; set -- "$@" "$argument" ;;
      -*) set -- "$@" "$argument" ;;
      *) if [ -z "$router" ]; then router=$argument; set -- "$@" ${PHP_ROUTER}; else set -- "$@" "$argument"; fi ;;
    esac
  done
  if [ -n "$router" ]; then
    directory=$(cd "$(dirname -- "$router")" && pwd -P) || exit 1
    WORLDS_PHP_ROUTER="$directory/$(basename -- "$router")"; export WORLDS_PHP_ROUTER
  fi
fi
exec "$real" "$@"
`;
}

function environment(language, imageEnv) {
  if (language === 'python') return {PYTHONPATH: [WORLD_ROOT, imageEnv.PYTHONPATH].filter(Boolean).join(':'), PYTHONDONTWRITEBYTECODE: '1'};
  if (language === 'ruby') return {RUBYOPT: [`-r${WORLD_ROOT}/worlds_module_guest.rb`, imageEnv.RUBYOPT].filter(Boolean).join(' ')};
  // The leading ':' (an empty first entry) keeps the image's own scan directory.
  return {PHP_INI_SCAN_DIR: `${imageEnv.PHP_INI_SCAN_DIR ?? ''}:${WORLD_ROOT}`, PHP_BINARY: PHP_LAUNCHER};
}

function adapter(language, kind) {
  const files = FILES[language];
  const digest = () => {
    const hash = createHash('sha256');
    for (const url of files) hash.update(url.pathname.split('/').at(-1)).update('\0').update(readFileSync(url)).update('\0');
    if (language === 'php') hash.update(PHP_INI).update(PHP_ROUTER_SOURCE).update(phpLauncher({}));
    return `sha256:${hash.digest('hex')}`;
  };
  return Object.freeze({
    language, manifest: Object.freeze({language}),
    implementationFiles: Object.freeze([new URL(import.meta.url), ...files]),
    /** Files, env and (no) launcher arguments a run adds; `bindings` are discovery's per-cut hints. */
    async runtimeGuest({imageConfig, bindings = {}}) {
      const imageEnv = Object.fromEntries((imageConfig?.Env ?? []).map(item => [item.slice(0, item.indexOf('=')), item.slice(item.indexOf('=') + 1)]));
      const env = {...environment(language, imageEnv), WORLDS_MODULE_BINDINGS: `${WORLD_ROOT}/module-bindings.json`, WORLDS_MODULE_ROOT: imageConfig?.WorkingDir || '/'};
      const php = language === 'php' ? [{name: 'worlds-module.ini', content: PHP_INI}, {name: 'worlds_router.php', content: PHP_ROUTER_SOURCE}, {name: 'php', content: phpLauncher({...MODULE_GUEST_ENV, ...env}), executable: true}] : [];
      return Object.freeze({kind, digest: digest(), arguments: Object.freeze([]), env: Object.freeze(env),
        ...(language === 'php' ? {launcher: Object.freeze({program: 'php', path: PHP_LAUNCHER})} : {}),
        files: Object.freeze([...files.map(url => Object.freeze({name: url.pathname.split('/').at(-1), path: fileURLToPath(url)})), {name: 'module-bindings.json', content: JSON.stringify(bindings)}, ...php])});
    },
  });
}

export const DYNAMIC_MODULE_TIER_ADAPTERS = Object.freeze([adapter('python', 'python-sitecustomize'), adapter('ruby', 'ruby-rubyopt'), adapter('php', 'php-auto-prepend')]);
