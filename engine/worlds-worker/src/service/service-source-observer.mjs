import fs from 'node:fs/promises';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {parse} from '@babel/parser';
import {WORLD_ROOT} from '@thewrkr/worlds-worker/process/process-world-runtime';
import {buildPhpFunctionExtension} from '@thewrkr/worlds-worker/php/php-function-extension';

const root = `${WORLD_ROOT}/source-observer`;
const guests = {node: {'guest.cjs': new URL('../instrumentation/service-source-node.cjs', import.meta.url)}, python: {'worlds_source_observer.py': new URL('../instrumentation/service-source-python.py', import.meta.url), 'sitecustomize.py': new URL('../instrumentation/service-source-sitecustomize.py', import.meta.url)}, ruby: {'guest.rb': new URL('../instrumentation/service-source-ruby.rb', import.meta.url)}, php: {'guest.php': new URL('../instrumentation/service-source-php.php', import.meta.url)}};
const hash = value => createHash('sha256').update(value).digest('hex');

/** Only byte-identical committed JavaScript, Python, Ruby or PHP supplies source authority. Bundles,
 * ambiguous copies and unsupported syntax remain unobserved. Function entries
 * under an HTTP context do not establish line coverage or native parity. PHP
 * always attempts request-local inclusion; its optional Zend hook observes
 * bounded user-function entries where the image can compile it. */
export async function prepareServiceSourceObserver({source, runtime, telemetryEndpoint, backend, signal, phpPrependOccupied = false}) {
  const command = [...runtime.imageConfig?.Entrypoint ?? [], ...runtime.imageConfig?.Cmd ?? []];
  const language = runtime.capsule?.runtime?.runtime === 'php' ? 'php' : command.some(part => /^(?:node|nodejs|npm|npx)$/.test(path.posix.basename(part))) ? 'node'
    : command.some(part => /^(?:python(?:3(?:\.\d+)?)?|uvicorn|gunicorn|hypercorn|flask)$/.test(path.posix.basename(part))) ? 'python' : command.some(part => /^(?:ruby(?:[0-9.]+)?|bundle|rackup|puma|unicorn|falcon|rails)$/.test(path.posix.basename(part))) ? 'ruby'
      : command.some(part => /^(?:php(?:[0-9.]+)?|php-fpm(?:[0-9.]+)?)$/.test(path.posix.basename(part))) ? 'php' : null;
  if (!language) return null;
  if (language === 'php') {
    // Another prepend guest or explicit per-command PHP configuration owns
    // this single-valued hook. Missing observation is preferable to changing
    // the reviewed application's existing behavior.
    if (phpPrependOccupied || command.some(part => part.includes('auto_prepend_file')) || !backend?.run) return null;
    let existing;
    try { existing = await backend.run(['run', '--rm', '--network', 'none', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--entrypoint', 'php', runtime.image, '-r', 'echo ini_get("auto_prepend_file");'], {signal, timeout: 30000}); }
    catch (error) { if (signal?.aborted) throw error; return null; }
    if (existing) return null;
  }
  const files = execFileSync('git', ['-C', source.repository, 'ls-tree', '-r', '--name-only', '-z', source.revision], {encoding: 'utf8', maxBuffer: 8 * 1024 * 1024})
    .split('\0').filter(file => (language === 'python' ? /\.py$/ : language === 'ruby' ? /\.rb$/ : language === 'php' ? /\.php$/ : /\.(?:js|mjs|cjs)$/).test(file) && !file.split('/').some(part => part === 'node_modules' || part === 'vendor'));
  if (files.length > 1024) return null;
  const manifest = {}, duplicates = new Set();
  let bytes = 0;
  for (const file of files) {
    let sourceBytes;
    try { sourceBytes = execFileSync('git', ['-C', source.repository, 'show', `${source.revision}:${file}`], {maxBuffer: 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe']}); }
    catch { continue; }
    bytes += sourceBytes.length;
    if (bytes > 8 * 1024 * 1024) return null;
    const digest = hash(sourceBytes);
    if (duplicates.has(digest)) continue;
    if (manifest[digest]) { delete manifest[digest]; duplicates.add(digest); continue; }
    if (language !== 'node') { manifest[digest] = {path: file}; continue; }
    let ast;
    try { ast = parse(sourceBytes.toString('utf8'), {sourceType: 'unambiguous', allowReturnOutsideFunction: true}); }
    catch { continue; }
    const offsets = [];
    let shadowed = false;
    const inspectBinding = node => {
      if (!node || typeof node !== 'object') return;
      if (node.type === 'Identifier' && ['globalThis', 'Symbol'].includes(node.name)) shadowed = true;
      for (const value of Object.values(node)) {
        if (Array.isArray(value)) value.forEach(inspectBinding);
        else if (value && typeof value === 'object') inspectBinding(value);
      }
    };
    const visit = node => {
      if (!node || typeof node !== 'object') return;
      if (node.type === 'VariableDeclarator' || /^(?:Function|Class)(?:Declaration|Expression)$/.test(node.type ?? '')) inspectBinding(node.id);
      if (node.params) node.params.forEach(inspectBinding);
      if (node.type === 'CatchClause') inspectBinding(node.param);
      if (/^Import.*Specifier$/.test(node.type ?? '')) inspectBinding(node.local);
      if (['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression', 'ObjectMethod', 'ClassMethod', 'ClassPrivateMethod'].includes(node.type)
        && node.body?.type === 'BlockStatement' && !node.body.directives?.some(item => item.value.value === 'use asm')) {
        offsets.push(node.body.directives?.at(-1)?.end ?? node.body.start + 1);
      }
      for (const [key, value] of Object.entries(node)) {
        if (['loc', 'tokens', 'comments', 'leadingComments', 'trailingComments', 'innerComments'].includes(key)) continue;
        if (Array.isArray(value)) value.forEach(visit);
        else if (value && typeof value === 'object') visit(value);
      }
    };
    try { visit(ast.program); } catch { continue; }
    // A source binding must never redirect the injected observer expression.
    if (!shadowed && offsets.length && offsets.length <= 10000) manifest[digest] = {path: file, offsets: [...new Set(offsets)].sort((a, b) => b - a)};
  }
  if (!Object.keys(manifest).length) return null;
  const endpoint = new URL(telemetryEndpoint);
  if (endpoint.protocol !== 'http:' || endpoint.username || endpoint.password || endpoint.pathname !== '/v1/traces')
    throw new Error('Source observation requires the owned service telemetry receiver');
  const configBytes = JSON.stringify({endpoint: endpoint.href});
  const guestFiles = Object.fromEntries(await Promise.all(Object.entries(guests[language]).map(async ([name, url]) => [name, await fs.readFile(url)])));
  const functionExtension = language === 'php' ? await buildPhpFunctionExtension({backend, image: runtime.image, signal}) : null;
  if (language === 'php') {
    if (functionExtension) guestFiles['worlds_observer.so'] = functionExtension;
    guestFiles['worlds.ini'] = Buffer.from(`${functionExtension ? `extension=${root}/worlds_observer.so\n` : ''}auto_prepend_file=${root}/guest.php\n`);
  }
  const guestBytes = Buffer.concat(Object.entries(guestFiles).sort().flatMap(([name, bytes]) => [Buffer.from(name + '\0'), bytes]));
  const manifestBytes = JSON.stringify(manifest);
  return {
    root, environment: language === 'node' ? {NODE_OPTIONS: `--require ${root}/guest.cjs`} : language === 'python' ? {PYTHONPATH: root} : language === 'php' ? {PHP_INI_SCAN_DIR: root} : {RUBYOPT: `-r${root}/guest.rb`},
    receipt: {kind: language === 'node' ? 'NodeRequestSourceObserver' : language === 'python' ? 'PythonRequestSourceObserver' : language === 'php' ? 'PhpRequestSourceInclusionObserver' : 'RubyRequestSourceObserver', version: 1, scope: language === 'php' ? 'http-request-included-files' : 'http-request-function-entries', causalCompleteness: false,
      sourceMatch: 'committed-byte-identity', guestDigest: `sha256:${hash(guestBytes)}`, manifestDigest: `sha256:${hash(manifestBytes)}`, configDigest: `sha256:${hash(configBytes)}`,
      ...(functionExtension ? {functionObserver: {kind: 'PhpZendUserFunctionObserver', version: 1, extensionDigest: `sha256:${hash(functionExtension)}`, scope: 'request-user-function-entries', maxEntries: 1024, maxEmittedEntries: 128}} : {}),
      limitations: [...(language === 'node' ? ['node-register-hooks-required', 'block-function-entries-only', 'instrumented-compiled-source-differs-from-committed-bytes', 'worker-threads-unobserved', 'telemetry-emitter-provenance-unverified'] : language === 'python' ? ['python-3.10-or-newer-profile-required', 'asgi-starlette-django-wsgi-flask-django-only', 'new-threads-only', 'compiled-source-byte-identity-unproven', 'telemetry-emitter-provenance-unverified'] : language === 'php' ? [...(functionExtension ? ['php-auto-prepend-or-zend-hook-required'] : ['php-auto-prepend-required', 'built-in-server-router-unobserved-without-zend-hook']), 'existing-auto-prepend-or-composed-module-guest-unobserved', ...(functionExtension ? ['user-function-entries-only-no-line-coverage', 'function-names-display-only', 'compiled-source-byte-identity-unproven', 'function-entry-cap-1024', 'function-entry-emission-cap-128'] : ['included-files-only-no-function-or-line-execution-credit', 'php-function-extension-toolchain-unavailable']), 'telemetry-emitter-provenance-unverified'] : ['mri-ruby-3-or-newer-required', 'rack-builder-sinatra-rails-request-hooks', 'compiled-after-observer-only', 'child-threads-fibers-ractors-unobserved', 'hijacked-streams-unobserved', 'compiled-source-byte-identity-unproven', 'telemetry-emitter-provenance-unverified']), 'generated-source-unobserved', 'background-after-response-unobserved', 'native-parity-unverified']},
    async place({backend, name, directory, signal}) {
      const stage = await fs.mkdtemp(path.join(directory, 'source-observer-'));
      try {
        await fs.chmod(stage, 0o755);
        await fs.mkdir(path.join(stage, 'source-observer'), {mode: 0o755});
        for (const [name, bytes] of Object.entries(guestFiles)) await fs.writeFile(path.join(stage, 'source-observer', name), bytes, {mode: 0o444});
        await fs.writeFile(path.join(stage, 'source-observer/manifest.json'), manifestBytes, {mode: 0o444});
        await fs.writeFile(path.join(stage, 'source-observer/config.json'), configBytes, {mode: 0o444});
        await backend.run(['cp', `${stage}/.`, `${name}:${WORLD_ROOT}`], {signal});
      } finally { await fs.rm(stage, {recursive: true, force: true}); }
    },
  };
}
