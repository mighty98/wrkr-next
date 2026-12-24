import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {validateBoundaryInventory} from '@thewrkr/worlds-contracts/boundary-inventory';
import {admitModuleWorldPlan} from '@thewrkr/worlds-contracts/module-adapter';
import {discoverModuleBoundaries, moduleAdapterRegistry, mergeAnchors} from '../src/module/module-world-discovery.mjs';

/**
 * Golden inventories: each fixture's discovered candidates and gaps must equal
 * its checked-in golden file exactly. Regenerate with UPDATE_GOLDEN=1 and
 * review every changed candidate before committing.
 */
const fixtures = fileURLToPath(new URL('./fixtures/module-world/', import.meta.url));
const cases = [
  {language: 'python', entry: 'app/orders.py', symbol: 'place_order'},
  {language: 'python', entry: 'app/star.py', symbol: 'run'},
  {language: 'python', entry: 'app/dynamic.py', symbol: 'run'},
  {language: 'python', entry: 'app/rebind.py', symbol: 'run'},
  {language: 'ruby', entry: 'app/orders.rb', symbol: 'place_order'},
  {language: 'ruby', entry: 'app/dynamic.rb', symbol: 'run'},
  {language: 'ruby', entry: 'app/reopen.rb', symbol: 'run'},
  {language: 'php', entry: 'src/orders.php', symbol: 'place_order'},
  {language: 'php', entry: 'src/dynamic.php', symbol: 'run'},
];

function memorySource(root) {
  const files = [];
  const walk = directory => { for (const name of fs.readdirSync(path.join(root, directory))) { const relative = directory ? `${directory}/${name}` : name; if (fs.statSync(path.join(root, relative)).isDirectory()) walk(relative); else if (!name.endsWith('.golden.json')) files.push(relative); } };
  walk('');
  return {files: files.sort(), read: file => fs.readFileSync(path.join(root, file))};
}
const discover = ({language, entry, symbol}) => discoverModuleBoundaries({repository: `fixture-${language}`, revision: '0'.repeat(40), entryPath: entry, symbol, source: memorySource(path.join(fixtures, language))});
const golden = inventory => ({
  entry: inventory.entry,
  candidates: inventory.candidates.map(candidate => ({id: candidate.id, coordinate: candidate.coordinate, lines: candidate.anchors.map(anchor => anchor.startLine === anchor.endLine ? anchor.startLine : `${anchor.startLine}-${anchor.endLine}`),
    operations: candidate.operations, completeness: candidate.completeness, findings: candidate.openFindings.map(finding => finding.code)})),
  gaps: inventory.gaps.map(gap => ({code: gap.code, lines: gap.anchors.map(anchor => anchor.startLine)})),
});

for (const item of cases) {
  test(`${item.language} module discovery of ${item.entry} matches its golden inventory`, () => {
    const discovered = discover(item);
    validateBoundaryInventory(discovered.inventory);
    assert.equal(discovered.inventory.adapter.id, `${item.language}-module`);
    const file = path.join(fixtures, item.language, `${item.entry}.golden.json`);
    const actual = golden(discovered.inventory);
    if (process.env.UPDATE_GOLDEN === '1') fs.writeFileSync(file, `${JSON.stringify(actual, null, 2)}\n`);
    assert.deepEqual(actual, JSON.parse(fs.readFileSync(file, 'utf8')));
    for (const candidate of discovered.inventory.candidates) assert.ok(discovered.bindings[candidate.id], 'every candidate carries its installation binding');
  });
}

test('python discovery proves only calls through a binding exact, and anchors the import and every use', () => {
  const {inventory, bindings} = discover(cases[0]);
  const exact = inventory.candidates.filter(candidate => candidate.completeness === 'exact').map(candidate => `${candidate.coordinate.specifier}:${candidate.coordinate.exportName}`).sort();
  assert.deepEqual(exact, ['.mail:send', 'app.audit:record', 'app.db:client', 'app.metrics:count', 'app.metrics:timer', 'requests:post']);
  const client = inventory.candidates.find(candidate => candidate.coordinate.exportName === 'client');
  assert.deepEqual(client.operations, ['insert', 'users.find']);
  assert.deepEqual(bindings[client.id], {form: 'from-import', local: 'client'});
  const timer = inventory.candidates.find(candidate => candidate.coordinate.exportName === 'timer');
  assert.deepEqual(bindings[timer.id], {form: 'module-import', local: 'metrics.timer'});
  assert.deepEqual(timer.operations, ['start']);
  const open = Object.fromEntries(inventory.candidates.filter(candidate => candidate.completeness === 'open').map(candidate => [candidate.coordinate.exportName, candidate.openFindings.map(finding => finding.code)]));
  assert.deepEqual(open.cache, ['receiver-attribute-write']);
  assert.deepEqual(open.now, ['binding-escapes', 'reassigned-binding']);
  assert.deepEqual(open.tracer, ['shadowed-binding'], 'a parameter of the same name hides which calls are the import');
  // Bindings nothing calls through are gaps, never candidates: a value use, an f-string, an attribute read, a decorator.
  assert.deepEqual(inventory.gaps.map(gap => gap.code).sort(), ['attribute-read', 'binding-escapes', 'decorator-use', 'fstring-use']);
});

test('ruby discovery proves constants called from one lexical context, names the file that defines them, and keeps everything else open', () => {
  const {inventory, bindings} = discover(cases.find(item => item.entry === 'app/orders.rb'));
  const exact = Object.fromEntries(inventory.candidates.filter(candidate => candidate.completeness === 'exact').map(candidate => [candidate.coordinate.exportName, [candidate.coordinate.specifier, candidate.operations]]));
  assert.deepEqual(exact, {Clock: ['::Clock', ['now']], JSON: ['::JSON', ['generate']], Logger: ['::Logger', ['info']], Metrics: ['::Metrics', ['increment', 'timing']], 'Payments::Gateway': ['lib/payments.rb', ['charge']], Redis: ['::Redis', ['$new']]});
  const clock = inventory.candidates.find(candidate => candidate.coordinate.exportName === 'Clock');
  assert.deepEqual(bindings[clock.id], {absolute: true, nesting: [], form: 'constant', local: 'Clock'});
  const open = Object.fromEntries(inventory.candidates.filter(candidate => candidate.completeness === 'open').map(candidate => [candidate.coordinate.exportName, candidate.openFindings.map(finding => finding.code)]));
  assert.deepEqual(open, {Hooks: ['binding-escapes'], Mailer: ['ambiguous-constant-lookup']});
  assert.deepEqual(inventory.gaps.map(gap => gap.code).sort(), ['block-argument', 'dynamic-dispatch', 'interpolation-use', 'operation-name-not-portable', 'receiver-attribute-write']);
});

test('php discovery proves static calls, construction and function calls through a use import, case-insensitively, and keeps everything else open', () => {
  const {inventory, bindings} = discover(cases.find(item => item.entry === 'src/orders.php'));
  const exact = Object.fromEntries(inventory.candidates.filter(candidate => candidate.completeness === 'exact').map(candidate => [`${candidate.coordinate.specifier}\\${candidate.coordinate.exportName}`, candidate.operations]));
  assert.deepEqual(exact, {'App\\Billing\\Gateway': ['$new', 'charge'], 'App\\Billing\\Ledger': ['record'], 'App\\Clock\\SystemClock': ['now'], 'App\\Flags\\Flags': ['enabled'], 'App\\Support\\audit': ['$call'], 'App\\Support\\send_sms': ['$call']});
  const ledger = inventory.candidates.find(candidate => candidate.coordinate.exportName === 'Ledger');
  assert.deepEqual(bindings[ledger.id], {qualified: 'App\\Billing\\Ledger', form: 'class-import', local: 'Book'});
  const open = Object.fromEntries(inventory.candidates.filter(candidate => candidate.completeness === 'open').map(candidate => [candidate.coordinate.exportName, candidate.openFindings.map(finding => finding.code)]));
  assert.deepEqual(open, {Mailer: ['qualified-reference'], Store: ['class-constant-read']});
  assert.deepEqual(inventory.gaps.map(gap => gap.code).sort(), ['binding-escapes', 'binding-escapes', 'type-use']);
});

test('a module world plan can cut only an exact candidate of a trusted inventory', () => {
  const {inventory} = discover(cases[0]);
  const client = inventory.candidates.find(candidate => candidate.coordinate.exportName === 'client');
  const cache = inventory.candidates.find(candidate => candidate.coordinate.exportName === 'cache');
  const plan = candidate => ({kind: 'WorldsWorldPlan', version: 1, inventoryDigest: inventory.digest, inputs: {arguments: ['A-1'], argv: [], env: {}, stdin: null, files: []},
    cuts: [{candidateId: candidate.id, operations: [candidate.operations[0]], capabilities: ['respond'], controlId: 'db'}],
    controls: {schemaVersion: 1, ports: [{id: 'db', kind: 'boundary', operations: {[candidate.operations[0]]: {mode: 'async', outcomes: [{kind: 'return', value: {id: 1}, committed: true, ticks: 0}]}}}]},
    networkModels: [], clock: null, randomSeed: null});
  assert.equal(admitModuleWorldPlan(plan(client), inventory, moduleAdapterRegistry()).mechanisms[client.id], 'module-loader');
  assert.throws(() => admitModuleWorldPlan(plan(cache), inventory, moduleAdapterRegistry()), /only exact boundaries can be cut/u);
});

test('discovery refuses an entry without the named top-level function, and a file no adapter owns', () => {
  assert.throws(() => discover({...cases[0], symbol: 'missing'}), /no top-level function missing/u);
  assert.throws(() => discoverModuleBoundaries({repository: 'r', revision: '0'.repeat(40), entryPath: 'README.md', symbol: 'x', source: {files: ['README.md'], read: () => Buffer.from('')}}), /No module adapter owns/u);
});

test('anchors merge adjacent lines and keep every line covered within 32 ranges', () => {
  const anchors = mergeAnchors('a.py', `sha256:${'a'.repeat(64)}`, [1, 2, 3, 10, ...Array.from({length: 40}, (_, index) => 100 + index * 3)]);
  assert.ok(anchors.length <= 32);
  assert.deepEqual(anchors[0], {path: 'a.py', startLine: 1, endLine: 3, sourceDigest: `sha256:${'a'.repeat(64)}`});
  for (const line of [1, 2, 3, 10, 100, 217]) assert.ok(anchors.some(anchor => anchor.startLine <= line && line <= anchor.endLine), `line ${line} is covered`);
});
