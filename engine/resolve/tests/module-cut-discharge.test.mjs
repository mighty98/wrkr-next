import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildNerveGraph, verifyNerveGraphIntegrity } from '../dist/runtime/nerve-graph.js';
import { phpUseImports } from '../dist/runtime/topology-packs.js';
import { applyModuleWorldCuts, moduleCutEdges, rubyGemLock, verifyModuleCutDischarge, withModuleCutProviders } from '../dist/service/module-world-verification.js';

const roots = [];
async function graphOf(files, root, manifests) {
  const directory = await mkdtemp(join(tmpdir(), 'resolve-module-cut-'));
  roots.push(directory);
  for (const [path, body] of Object.entries(files)) { await mkdir(dirname(join(directory, path)), { recursive: true }); await writeFile(join(directory, path), body); }
  return buildNerveGraph(directory, [root], manifests);
}
test.after(async () => { await Promise.all(roots.map(root => rm(root, { recursive: true, force: true }))); });
const php = {
  'composer.json': '{"name":"acme/shop","require":{"stripe/stripe-php":"^13"},"autoload":{"psr-4":{"App\\\\":"src/"}}}',
  'src/Billing/Gateway.php': '<?php\nnamespace App\\Billing;\nfinal class Gateway { public static function charge(int $a): array { return []; } }\n',
  'orders.php': '<?php\nnamespace App;\nuse App\\Billing\\Gateway;\nuse Stripe\\Charge;\nfunction place(int $a): array { Charge::create(["a" => $a]); return Gateway::charge($a); }\n',
};
const external = graph => graph.nodes.find(node => node.kind === 'external-system' && node.name.startsWith('generic-module:Stripe\\Charge@'));

test('PHP use imports are Nerve edges: a repository class by PSR-4 path, any other class an external package', async () => {
  assert.deepEqual(phpUseImports('<?php use A\\{B, C as D}; $f = function () use ($x) {}; use const E\\F;', new Set(['src/B.php'])).map(item => [item.specifier, item.internal]), [['A\\B', true], ['A\\C', false]]);
  const graph = await graphOf(php, 'orders.php', ['composer.json']);
  const gateway = moduleCutEdges(graph, { language: 'php', importer: 'orders.php', specifier: 'App\\Billing', exportName: 'Gateway' });
  assert.equal(gateway.length, 1);
  assert.equal(graph.nodes.find(node => node.id === gateway[0].from).name, 'src/Billing/Gateway.php');
  const charge = moduleCutEdges(graph, { language: 'php', importer: 'orders.php', specifier: 'Stripe', exportName: 'Charge' });
  assert.deepEqual(charge.map(edge => [edge.kind, edge.from]), [['depends-on', external(graph).id]]);
});

test('a module cut discharges a blocking external package frontier only when every edge into it is cut, and the world must run exactly that', async () => {
  const graph = await graphOf({ ...php, 'refund.php': '<?php\nnamespace App;\nuse Stripe\\Charge;\nfunction refund(): void { Charge::refund(); }\n' }, 'orders.php', ['composer.json']);
  const node = external(graph);
  // An external package in the forward cone blocks; make this one block to exercise the discharge.
  graph.uncertainties = graph.uncertainties.map(gap => gap.nodeId === node.id ? { ...gap, blocking: true } : gap);
  const frontier = graph.uncertainties.find(gap => gap.nodeId === node.id && gap.kind === 'analysis-incomplete');
  const cut = { language: 'php', importer: 'orders.php', specifier: 'Stripe', exportName: 'Charge' };
  const other = structuredClone(graph);
  applyModuleWorldCuts(other, [{ ...cut, exportName: 'Refund' }]);
  assert.ok(other.uncertainties.find(gap => gap.id === frontier.id).blocking, 'a cut of another binding closes nothing');
  const cutGraph = structuredClone(graph);
  applyModuleWorldCuts(cutGraph, [cut]);
  assert.equal(cutGraph.uncertainties.find(gap => gap.id === frontier.id).blocking, false);
  assert.ok(cutGraph.dischargedUncertainties.some(item => item.id === frontier.id && item.by === 'module-cut'));
  verifyNerveGraphIntegrity(cutGraph);
  const coordinate = item => ({ kind: 'module', language: 'php', importer: item.importer, specifier: item.specifier, exportName: item.exportName });
  const world = (ran, extra = []) => ({ cuts: ran.map((item, index) => ({ candidateId: `BND-${index}`, coordinate: coordinate(item) })), candidates: [...ran.map((item, index) => ({ id: `BND-${index}`, coordinate: coordinate(item), completeness: 'exact' })), ...extra] });
  verifyModuleCutDischarge([cut], world([cut]));
  assert.throws(() => verifyModuleCutDischarge([cut], world([])), /other cuts than the analysis discharged/u);
  assert.throws(() => verifyModuleCutDischarge([cut], world([cut], [{ id: 'BND-x', coordinate: { ...coordinate(cut), exportName: 'Refund' }, completeness: 'exact' }])), /did not cut/u);
});

test('a Python cut stands on the import of a repository module or the external module node it names', async () => {
  const graph = await graphOf({ 'requirements.txt': 'requests==2.32.3\n', 'shop/__init__.py': '', 'shop/db.py': 'client = None\n', 'shop/orders.py': 'import requests\nfrom shop.db import client\nfrom requests import post\n\n\ndef place(x):\n    client.insert(x)\n    return post("u")\n' }, 'shop/orders.py', ['requirements.txt']);
  const db = moduleCutEdges(graph, { language: 'python', importer: 'shop/orders.py', specifier: 'shop.db', exportName: 'client' });
  assert.equal(graph.nodes.find(node => node.id === db[0]?.from)?.name, 'shop/db.py');
  const post = moduleCutEdges(graph, { language: 'python', importer: 'shop/orders.py', specifier: 'requests', exportName: 'post' });
  assert.ok(post.length >= 1 && post.every(edge => graph.nodes.find(node => node.id === edge.from).name.startsWith('python-module:requests@')));
});

test('a cut in a file the entry reaches through another repository file stands on that importer\'s own edge', async () => {
  const files = {
    'composer.json': '{"name":"acme/shop","require":{"stripe/stripe-php":"^13"},"autoload":{"psr-4":{"App\\\\":"src/"}}}',
    'index.php': '<?php\nrequire __DIR__ . "/vendor/autoload.php";\nuse App\\Billing\\Checkout;\necho Checkout::pay(5);\n',
    'src/Billing/Checkout.php': '<?php\nnamespace App\\Billing;\nuse Stripe\\Charge;\nfinal class Checkout { public static function pay(int $a): string { return Charge::create(["a" => $a])->id; } }\n',
  };
  const graph = await graphOf(files, 'index.php', ['composer.json']);
  const cut = { language: 'php', importer: 'src/Billing/Checkout.php', specifier: 'Stripe', exportName: 'Charge' };
  assert.deepEqual(moduleCutEdges(graph, cut).map(edge => [edge.kind, edge.from, edge.evidencePath]), [['depends-on', external(graph).id, 'src/Billing/Checkout.php']]);
  assert.deepEqual(moduleCutEdges(graph, { ...cut, importer: 'index.php' }), [], 'the entry does not import the package itself');
  const node = external(graph);
  graph.uncertainties = graph.uncertainties.map(gap => gap.nodeId === node.id ? { ...gap, blocking: true } : gap);
  applyModuleWorldCuts(graph, [cut]);
  assert.ok(graph.dischargedUncertainties?.some(item => item.by === 'module-cut'), 'the transitive importer\'s cut closes the package frontier');
  // A module tier's verified cuts and inventory candidates satisfy the same discharge check as a function world's.
  const coordinate = { kind: 'module', ...cut };
  verifyModuleCutDischarge([cut], { cuts: [{ candidateId: 'BND-1', coordinate }], candidates: [{ id: 'BND-1', coordinate, completeness: 'exact' }] });
});

test('a Ruby cut of a gem constant is attributed to the locked gem its importer requires, and discharges only when the world proves that gem defines it', async () => {
  const lock = 'GEM\n  remote: https://rubygems.org/\n  specs:\n    aws-sdk-s3 (1.170.0)\n    nokogiri (1.16.7-x86_64-linux-musl)\n    stripe (13.5.0)\n\nPLATFORMS\n  ruby\n\nDEPENDENCIES\n  stripe (= 13.5.0)\n';
  assert.deepEqual([...rubyGemLock(lock)], [['aws-sdk-s3', '1.170.0'], ['nokogiri', '1.16.7'], ['stripe', '13.5.0']]);
  const files = {
    'Gemfile': 'source "https://rubygems.org"\ngem "stripe", "13.5.0"\n', 'Gemfile.lock': lock,
    'app.rb': "require_relative 'lib/billing'\nputs Billing.charge(3)\n",
    'lib/billing.rb': "require 'stripe'\nrequire 'aws-sdk-s3'\nrequire 'json'\nmodule Billing\n  def self.charge(q)\n    Aws::S3::Client.new\n    Stripe::Charge.create(amount: q).id\n  end\nend\n",
  };
  const graph = await graphOf(files, 'app.rb', ['Gemfile', 'Gemfile.lock']);
  const cut = { language: 'ruby', importer: 'lib/billing.rb', specifier: '::Stripe', exportName: 'Stripe::Charge' };
  const [attributed, s3, unknown] = withModuleCutProviders(graph, [cut, { ...cut, specifier: '::Aws', exportName: 'Aws::S3::Client' }, { ...cut, specifier: '::Faraday', exportName: 'Faraday' }], () => lock);
  assert.deepEqual(attributed.provider, { package: 'stripe', version: '13.5.0' });
  assert.deepEqual(s3.provider, { package: 'aws-sdk-s3', version: '1.170.0' }, 'a dashed gem nests its constant');
  assert.equal(unknown.provider, undefined, 'a constant no required gem defines is attributed to none');
  assert.equal(moduleCutEdges(graph, cut).length, 0, 'an unattributed gem constant stands on no edge');
  const edges = moduleCutEdges(graph, attributed);
  assert.equal(edges.length, 1);
  assert.match(graph.nodes.find(node => node.id === edges[0].from).name, /^generic-module:stripe@/u);
  const stripe = graph.nodes.find(node => node.id === edges[0].from);
  graph.uncertainties = graph.uncertainties.map(gap => gap.nodeId === stripe.id ? { ...gap, blocking: true } : gap);
  applyModuleWorldCuts(graph, [attributed]);
  assert.ok(graph.dischargedUncertainties.some(item => item.by === 'module-cut'));
  const coordinate = { kind: 'module', language: 'ruby', importer: cut.importer, specifier: cut.specifier, exportName: cut.exportName };
  const world = provider => ({ cuts: [{ candidateId: 'BND-1', coordinate, provider }], candidates: [{ id: 'BND-1', coordinate, completeness: 'exact' }] });
  verifyModuleCutDischarge([attributed], world({ package: 'stripe', version: '13.5.0' }));
  assert.throws(() => verifyModuleCutDischarge([attributed], world({ package: 'stripe-mock', version: '1.0.0' })), /found it defined in stripe-mock/u);
  assert.throws(() => verifyModuleCutDischarge([attributed], world(null)), /did not prove where it is defined/u);
});
