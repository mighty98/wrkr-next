import test from 'node:test';
import assert from 'node:assert/strict';
import {validateBoundaryInventory} from '@thewrkr/worlds-contracts/boundary-inventory';
import {discoverModuleTierBoundaries} from '../src/module/module-tier-discovery.mjs';
import {moduleAdapterRegistry} from '../src/module/module-world-discovery.mjs';

const revision = 'a'.repeat(40);
const fromFiles = files => ({files: Object.keys(files), read: file => Buffer.from(files[file])});
const discover = (entryPath, files) => discoverModuleTierBoundaries({repository: 'fixture', revision, entryPath, source: fromFiles(files), registry: moduleAdapterRegistry()});
const summary = inventory => inventory.candidates.map(candidate => [candidate.completeness, candidate.coordinate.importer, candidate.coordinate.specifier, candidate.coordinate.exportName, candidate.operations.join(',')].join(' ')).sort();
const importers = result => Object.fromEntries(result.inventory.candidates.map(candidate => [candidate.id, candidate.coordinate.importer]));

test('a Python module tier inventories the bindings of every file the entry reaches, each in its own importer', () => {
  const result = discover('shop/__main__.py', {
    'shop/__init__.py': '',
    'shop/__main__.py': 'from shop.orders import summary\nprint(summary(3))\n',
    'shop/orders.py': 'from shop.mailer import send\nfrom shop import db\n\ndef summary(n):\n    send(n)\n    return db.client.insert(n)\n',
    'shop/mailer.py': 'def send(n):\n    return n\n',
    'shop/db.py': 'client = None\n',
    'shop/unreached.py': 'from shop.mailer import send\nsend(1)\n',
  });
  assert.deepEqual(validateBoundaryInventory(result.inventory), result.inventory);
  assert.deepEqual(result.mechanisms, {module: 'module-loader'});
  assert.deepEqual(summary(result.inventory), [
    'exact shop/__main__.py shop.orders summary $call',
    'exact shop/orders.py shop db client.insert',
    'exact shop/orders.py shop.mailer send $call',
  ], 'a file the entry never imports is not part of its tier');
  assert.deepEqual(Object.keys(result.bindings).sort(), result.inventory.candidates.map(candidate => candidate.id).sort(), 'each candidate carries its own binding hint');
  assert.deepEqual(new Set(Object.values(importers(result))), new Set(['shop/__main__.py', 'shop/orders.py']));
});

test('a Ruby module tier proves constant calls in each required file separately', () => {
  const result = discover('app.rb', {
    'app.rb': "require_relative 'lib/payments'\nrequire_relative 'lib/report'\nputs Payments::Gateway.charge(5)\nputs Report.line\n",
    'lib/payments.rb': "module Payments\n  class Gateway\n    def self.charge(n) = n\n    def self.status = 'ok'\n  end\nend\n",
    'lib/report.rb': "require_relative 'payments'\nmodule Report\n  def self.line = Payments::Gateway.status\nend\n",
  });
  assert.deepEqual(validateBoundaryInventory(result.inventory), result.inventory);
  assert.deepEqual(summary(result.inventory).filter(line => line.includes('Payments::Gateway')), [
    'exact app.rb lib/payments.rb Payments::Gateway charge',
    'exact lib/report.rb lib/payments.rb Payments::Gateway status',
  ]);
  for (const candidate of result.inventory.candidates.filter(item => item.coordinate.exportName === 'Payments::Gateway')) assert.equal(result.bindings[candidate.id].form, 'constant');
});

test('a PHP module tier follows use imports to the PSR-4 class file and inventories its calls too', () => {
  const result = discover('orders.php', {
    'composer.json': '{"autoload": {"psr-4": {"App\\\\": "src/"}}}',
    'orders.php': "<?php\nrequire __DIR__ . '/vendor/autoload.php';\nuse App\\Report\\Summary;\necho Summary::line();\n",
    'src/Report/Summary.php': "<?php\nnamespace App\\Report;\nuse App\\Mail\\Mailer;\nfinal class Summary { public static function line(): string { return Mailer::status(); } }\n",
    'src/Mail/Mailer.php': "<?php\nnamespace App\\Mail;\nfinal class Mailer { public static function status(): string { return 'ok'; } }\n",
  });
  assert.deepEqual(validateBoundaryInventory(result.inventory), result.inventory);
  assert.deepEqual(summary(result.inventory), [
    'exact orders.php App\\Report Summary line',
    'exact src/Report/Summary.php App\\Mail Mailer status',
  ]);
  assert.deepEqual(Object.values(result.bindings).map(binding => binding.qualified).sort(), ['App\\Mail\\Mailer', 'App\\Report\\Summary']);
});
