import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {admitModuleWorldPlan} from '@thewrkr/worlds-contracts/module-adapter';
import {discoverModuleBoundaries, moduleAdapterRegistry} from '@thewrkr/worlds-intake/module/module-world-discovery';
import {moduleWorldConfiguration, observeModuleWorld} from '@thewrkr/worlds-worker/module/module-world-runtime';

/**
 * The PHP installer, guest and observer without a materialized image: on the
 * local php when there is one, otherwise (WORLDS_MODULE_GUEST_DOCKER=1)
 * in php:8.3-cli with the repository mounted. Set WORLDS_MODULE_WORLD_CACHE
 * to a directory Docker can mount.
 */
const guest = fileURLToPath(new URL('../src/module-guests/php/', import.meta.url));
const local = spawnSync('php', ['--version']).status === 0;
const docker = process.env.WORLDS_MODULE_GUEST_DOCKER === '1';
const files = {
  'src/Mail/Mailer.php': '<?php\nnamespace App\\Mail;\nfinal class Mailer {\n    public static function send(string $to): string { throw new \\RuntimeException("the real mailer must not answer the importer"); }\n}\n',
  'src/Other/notify.php': '<?php\nnamespace App\\Other;\nuse App\\Mail\\Mailer;\nfunction notify(): string { try { return Mailer::send("x"); } catch (\\RuntimeException) { return "real-from-other"; } }\n',
  'src/orders.php': [
    '<?php',
    'namespace App\\Orders;',
    '',
    'use App\\Mail\\{Mailer, Unused};',
    'use function App\\Other\\notify;',
    '',
    'spl_autoload_register(function (string $class) { $file = __DIR__ . "/" . str_replace(["App\\\\", "\\\\"], ["", "/"], $class) . ".php"; if (is_file($file)) require $file; });',
    'require_once __DIR__ . "/Other/notify.php";',
    '',
    'function place_order(string $sku): array',
    '{',
    '    $sent = mailer::send(to: "ops@example.com");',
    '    $session = new Mailer($sku);',
    '    return ["sent" => $sent, "other" => notify(), "session" => $session->state()];',
    '}',
    '',
  ].join('\n'),
};
const sync = value => ({mode: 'sync', outcomes: [{kind: 'return', value, committed: true, ticks: 0}]});

test('the php guest rebinds a cut use import in its importer only', {skip: !local && !docker && 'php is not installed (set WORLDS_MODULE_GUEST_DOCKER=1)', timeout: 300_000}, () => {
  const root = fs.mkdtempSync(path.join(process.env.WORLDS_MODULE_WORLD_CACHE ?? os.tmpdir(), 'pw-module-php-'));
  for (const [file, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(root, file)), {recursive: true}); fs.writeFileSync(path.join(root, file), text); }
  const source = {files: Object.keys(files).sort(), read: file => fs.readFileSync(path.join(root, file))};
  const discovered = discoverModuleBoundaries({repository: 'fixture', revision: 'a'.repeat(40), entryPath: 'src/orders.php', symbol: 'place_order', source});
  const mailer = discovered.inventory.candidates.find(candidate => candidate.coordinate.exportName === 'Mailer');
  assert.deepEqual([mailer.completeness, mailer.coordinate.specifier, mailer.operations], ['exact', 'App\\Mail', ['$new', 'send']]);
  const notify = discovered.inventory.candidates.find(candidate => candidate.coordinate.exportName === 'notify');
  assert.deepEqual([notify.completeness, notify.operations], ['exact', ['$call']]);
  const admission = admitModuleWorldPlan({kind: 'WorldsWorldPlan', version: 1, inventoryDigest: discovered.inventory.digest, inputs: {arguments: ['A-1'], argv: [], env: {}, stdin: null, files: []},
    cuts: [{candidateId: mailer.id, operations: ['$new', 'send'], capabilities: ['respond'], controlId: 'mail'}],
    controls: {schemaVersion: 1, ports: [{id: 'mail', kind: 'boundary', operations: {send: sync('queued'), $new: sync({$control: 'session'})}}, {id: 'session', kind: 'boundary', operations: {state: sync('open')}}]},
    networkModels: [], clock: null, randomSeed: null}, discovered.inventory, moduleAdapterRegistry());
  const workdir = local ? root : '/w';
  const configuration = moduleWorldConfiguration({admission, inventory: discovered.inventory, bindings: discovered.bindings, workdir});
  configuration.auditPath = `${workdir}/audit.json`;
  fs.writeFileSync(path.join(root, 'world.json'), JSON.stringify(configuration));
  const argv = ['php', '-d', `auto_prepend_file=${local ? guest : '/g/'}worlds_module_guest.php`, `${local ? guest : '/g/'}worlds_module_runner.php`, workdir, 'src/orders.php', 'place_order'];
  const result = local
    ? spawnSync(argv[0], argv.slice(1), {encoding: 'utf8', env: {...process.env, WORLDS_MODULE_WORLD: path.join(root, 'world.json')}})
    : spawnSync('docker', ['run', '--rm', '--network', 'none', '-v', `${guest}:/g:ro`, '-v', `${root}:/w`, '-e', 'WORLDS_MODULE_WORLD=/w/world.json', 'php:8.3-cli', ...argv], {encoding: 'utf8'});
  assert.equal(result.status, 0, result.stderr);
  const observed = observeModuleWorld({admission, inventory: discovered.inventory, report: fs.readFileSync(path.join(root, 'audit.json'))});
  assert.deepEqual(observed.observation, {completed: true, value: {sent: 'queued', other: 'real-from-other', session: 'open'}, error: null}, 'a case-insensitive use of the alias is the cut; another file keeps the real class');
  assert.deepEqual(observed.receipt.cuts.map(cut => [cut.installed, cut.calls, cut.unused, cut.unexpected]), [[true, 3, [], []]]);
  assert.deepEqual(observed.audit.events.map(event => `${event.controlId}.${event.operation}`), ['mail.send', 'mail.$new', 'session.state']);
  assert.deepEqual(observed.audit.events[0].argumentShape.items[0].fields.map(field => field.name), ['$keywords'], 'named arguments travel as one trailing $keywords object');
  assert.deepEqual(observed.receipt.escapes, []);
});
