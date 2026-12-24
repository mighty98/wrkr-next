import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {sealBoundaryInventory} from '@thewrkr/worlds-contracts/boundary-inventory';
import {createModuleAdapterRegistry, moduleAdapterIdentity, moduleWorldPlanJsonSchema} from '@thewrkr/worlds-contracts/module-adapter';
import {gitProcessSource} from '@thewrkr/worlds-intake/core/process-boundary-discovery';
import {analysePythonModule, PYTHON_BINDING_FORMS, PYTHON_OPEN_FINDINGS} from '@thewrkr/worlds-intake/core/python-module-discovery';
import {analyseRubyModule, RUBY_BINDING_FORMS, RUBY_OPEN_FINDINGS} from '@thewrkr/worlds-intake/ruby/ruby-module-discovery';
import {analysePhpModule, PHP_BINDING_FORMS, PHP_OPEN_FINDINGS} from '@thewrkr/worlds-intake/core/php-module-discovery';
import {MODULE_TIER_ADAPTERS} from '@thewrkr/worlds-worker/module-tier/adapters';
import {MODULE_TIER_DISCOVERERS} from '@thewrkr/worlds-intake/module-tier/discoverers';

/**
 * Module world discovery for the dynamic languages: the bindings one entry
 * file imports, each with the calls the file makes through it. A function
 * proof enters `symbol` in that file; the world may cut only these bindings,
 * and only those discovery proved exact.
 */
export const MODULE_DISCOVERY_LIMITS = Object.freeze({bytes: 1024 * 1024});
const CAPABILITIES = Object.freeze(['fail', 'observe', 'respond']);

const ANALYSERS = Object.freeze({
  python: analysePythonModule,
  ruby: analyseRubyModule,
  php: analysePhpModule,
});

export const MODULE_ADAPTER_MANIFESTS = Object.freeze({
  python: Object.freeze({
    kind: 'WorldsModuleAdapterManifest', version: 1, id: 'python-module', adapterVersion: '1.0.0', language: 'python', mechanism: 'module-loader',
    sourceExtensions: ['.py'], entryHooks: ['sitecustomize'], bindingForms: PYTHON_BINDING_FORMS, operationModes: ['async', 'sync'],
    portKinds: ['boundary', 'clock', 'identity', 'queue', 'state'], openFindings: PYTHON_OPEN_FINDINGS, conformance: ['control-runtime'],
  }),
  // An async Ruby operation is awaited as Ruby awaits: the calling fiber yields per tick (to the Fiber scheduler under the async gem).
  ruby: Object.freeze({
    kind: 'WorldsModuleAdapterManifest', version: 1, id: 'ruby-module', adapterVersion: '1.0.0', language: 'ruby', mechanism: 'module-loader',
    sourceExtensions: ['.rb'], entryHooks: ['rubyopt'], bindingForms: RUBY_BINDING_FORMS, operationModes: ['async', 'sync'],
    portKinds: ['boundary', 'clock', 'identity', 'queue', 'state'], openFindings: RUBY_OPEN_FINDINGS, conformance: ['control-runtime'],
  }),
  // An async PHP operation is awaited as the running PHP awaits: a Revolt (amphp v3) fiber suspends per tick; under ReactPHP it is a promise.
  php: Object.freeze({
    kind: 'WorldsModuleAdapterManifest', version: 1, id: 'php-module', adapterVersion: '1.0.0', language: 'php', mechanism: 'module-loader',
    sourceExtensions: ['.php'], entryHooks: ['auto-prepend-file'], bindingForms: PHP_BINDING_FORMS, operationModes: ['async', 'sync'],
    portKinds: ['boundary', 'clock', 'identity', 'queue', 'state'], openFindings: PHP_OPEN_FINDINGS, conformance: ['control-runtime'],
  }),
});

/** Implementation files of each adapter, relative to the worker and intake sources. */
const IMPLEMENTATION = Object.freeze({
  python: {intake: ['core/python-module-discovery.mjs', 'module-tier/dynamic.mjs'], worker: ['module-guests/python/worlds_controls.py', 'module-guests/python/worlds_module_guest.py', 'module-guests/python/worlds_module_runner.py', 'module-guests/python/sitecustomize.py', 'module-tier/dynamic.mjs']},
  ruby: {intake: ['ruby/ruby-module-discovery.mjs', 'module-tier/dynamic.mjs'], worker: ['module-guests/ruby/worlds_controls.rb', 'module-guests/ruby/worlds_module_guest.rb', 'module-guests/ruby/worlds_module_runner.rb', 'module-tier/dynamic.mjs']},
  php: {intake: ['core/php-module-discovery.mjs', 'module-tier/dynamic.mjs'], worker: ['module-guests/php/WorldsControls.php', 'module-guests/php/worlds_module_guest.php', 'module-guests/php/worlds_module_runner.php', 'module-tier/dynamic.mjs']},
});
const SHARED = Object.freeze({intake: ['module/module-world-discovery.mjs'], worker: ['module/module-world-runtime.mjs', 'repository/repository-module-world.mjs'], contracts: ['module-adapter.mjs', 'module-world.mjs', 'controls.mjs']});

let registry;
/** The trusted module adapters of this installation, identified from their own code and vectors. */
export function moduleAdapterRegistry() {
  if (!registry) {
    const intake = new URL('../', import.meta.url);
    const worker = new URL('../', import.meta.resolve('@thewrkr/worlds-worker/process/process-world-runtime'));
    const contracts = new URL('.', import.meta.resolve('@thewrkr/worlds-contracts/module-adapter'));
    const vectors = new URL('../conformance/control-runtime/', contracts);
    const conformance = [
      ...fs.readdirSync(vectors).filter(name => name.endsWith('.json')).sort().map(name => ({name: `control-runtime/${name}`, bytes: fs.readFileSync(new URL(name, vectors))})),
      {name: 'control-runtime.behaviours.json', bytes: fs.readFileSync(new URL('../conformance/control-runtime.behaviours.json', contracts))},
    ];
    const read = (base, prefix) => name => ({name: `${prefix}/${name}`, bytes: fs.readFileSync(new URL(name, base))});
    const shared = [...SHARED.intake.map(read(intake, 'intake')), ...SHARED.worker.map(read(worker, 'worker')), ...SHARED.contracts.map(read(contracts, 'contracts'))];
    // The compiled and static languages' adapters cut a process entry's module tier: their own discoverer, installer and guest, plus the shared tier code.
    const packages = new URL('../../../', import.meta.url);
    const file = url => ({name: url.pathname.slice(packages.pathname.length), bytes: fs.readFileSync(url)});
    const tierShared = [new URL('module/module-tier-discovery.mjs', intake), new URL('core/process-boundary-discovery.mjs', intake), new URL('module/module-tier-runtime.mjs', worker), new URL('module-tier.mjs', contracts)].map(file);
    registry = createModuleAdapterRegistry([
      ...Object.entries(MODULE_ADAPTER_MANIFESTS).map(([language, manifest]) => ({
        manifest,
        identity: moduleAdapterIdentity(manifest, {implementation: [...shared, ...IMPLEMENTATION[language].intake.map(read(intake, 'intake')), ...IMPLEMENTATION[language].worker.map(read(worker, 'worker'))], conformance}),
      })),
      ...MODULE_TIER_ADAPTERS.map(adapter => ({
        manifest: adapter.manifest,
        identity: moduleAdapterIdentity(adapter.manifest, {implementation: [...shared, ...tierShared, file(MODULE_TIER_DISCOVERERS[adapter.manifest.language].source), ...adapter.implementationFiles.map(file)], conformance}),
      })),
    ]);
  }
  return registry;
}

/**
 * Discovers the module bindings of `entryPath` for a function proof of
 * `symbol`. Returns the sealed inventory and, per candidate id, the binding
 * form and local name the installer needs (never part of the inventory).
 */
export function discoverModuleBoundaries({repository, revision, entryPath, symbol, source, registry: trusted = moduleAdapterRegistry()}) {
  const entry = trusted.forPath(entryPath);
  if (!entry) throw new Error(`No module adapter owns ${entryPath}`);
  const language = entry.manifest.language;
  if (!ANALYSERS[language]) throw Object.assign(new Error(`The ${language} module adapter cuts the module tier of a process entry, not an entered function`), {code: 'MODULE_ENTRY_UNSUPPORTED'});
  if (typeof symbol !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/u.test(symbol)) throw new Error('A function proof names one function of the entry file');
  if (!source.files.includes(entryPath)) throw new Error(`Entry file is not in the revision: ${entryPath}`);
  const bytes = source.read(entryPath);
  if (bytes.length > MODULE_DISCOVERY_LIMITS.bytes) throw new Error('Entry file exceeds the module discovery limit');
  const text = bytes.toString('utf8');
  const sourceDigest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
  const analysis = ANALYSERS[language](text, {entryPath, source});
  if (!analysis.functions.has(symbol)) throw new Error(`The entry file defines no top-level function ${symbol}`);
  const {candidates, gaps, bindings} = moduleBindingCandidates({language, manifest: entry.manifest, importer: entryPath, sourceDigest, analysis});
  const inventory = sealBoundaryInventory({source: {repository, revision}, entry: {path: entryPath, symbol}, adapter: entry.identity, candidates, gaps});
  return Object.freeze({inventory, language, manifest: entry.manifest, bindings: candidateBindings(inventory, bindings), entryDigest: sourceDigest});
}

/**
 * The candidates one importer file proves, from its language's analysis: a
 * binding called through is a candidate (open with its findings, or exact);
 * one nothing calls through is a gap. `bindings` are the installer's hints
 * per coordinate (never part of the inventory).
 */
export function moduleBindingCandidates({language, manifest, importer, sourceDigest, analysis}) {
  const anchors = lines => mergeAnchors(importer, sourceDigest, lines);
  const candidates = [], bindings = [], gaps = analysis.gaps.map(gap => ({code: gap.code, detail: gap.detail, anchors: anchors(gap.lines)}));
  const emit = ({specifier, exportName, form, local, importLine, operations, findings, install = {}}) => {
    const lines = [importLine, ...[...operations.values()].flatMap(set => [...set]), ...[...findings.values()].flatMap(set => [...set])];
    const findingList = [...findings.keys()].sort().map(code => ({code, detail: findingDetail(manifest, code, local, [...findings.get(code)].sort((a, b) => a - b))}));
    if (!operations.size) {
      // Nothing calls through the binding: there is no operation to cut.
      if (findingList.length) gaps.push({code: findingList[0].code, detail: `${local} from ${specifier}: ${findingList[0].detail}`, anchors: anchors(lines)});
      return;
    }
    const coordinate = {kind: 'module', language, importer, specifier, exportName};
    candidates.push({tier: 'module', coordinate, anchors: anchors(lines), operations: [...operations.keys()].sort(), capabilities: [...CAPABILITIES],
      completeness: findingList.length ? 'open' : 'exact', openFindings: findingList.slice(0, 16)});
    bindings.push({coordinate, form, local, install});
  };
  for (const binding of analysis.bindings) {
    if (binding.form !== 'module-import') emit(binding);
    else for (const [member, use] of binding.members) {
      const findings = new Map(use.findings);
      for (const [code, set] of binding.findings) findings.set(code, new Set([...(findings.get(code) ?? []), ...set]));
      emit({specifier: binding.specifier, exportName: member, form: 'module-import', local: `${binding.local}.${member}`, importLine: binding.importLine, operations: use.operations, findings});
    }
  }
  return {candidates, gaps, bindings};
}

/** The installer's hints per candidate id of a sealed inventory. */
export function candidateBindings(inventory, bindings) {
  const byCoordinate = new Map(bindings.map(item => [JSON.stringify(item.coordinate), item]));
  return Object.freeze(Object.fromEntries(inventory.candidates.filter(candidate => byCoordinate.has(JSON.stringify(candidate.coordinate))).map(candidate => {
    const binding = byCoordinate.get(JSON.stringify(candidate.coordinate));
    return [candidate.id, Object.freeze({...binding.install, form: binding.form, local: binding.local})];
  })));
}

/** The language analysers of the dynamic-language module adapters, for the module tier. */
export const MODULE_BINDING_ANALYSERS = ANALYSERS;

/** Discovery bound to one pinned checkout. */
export function discoverRepositoryModuleBoundaries({source, entryPath, symbol}) {
  if (!source || typeof source.repository !== 'string' || !/^[a-f0-9]{40,64}$/u.test(source.revision ?? '')) throw new Error('Module discovery requires a pinned source checkout');
  return discoverModuleBoundaries({repository: source.repositoryId ?? 'repository', revision: source.revision, entryPath, symbol, source: gitProcessSource(source.repository, source.revision)});
}

/** The module world discovery answer: inventory, the adapter manifest and the world-author schema. */
export function moduleWorldDiscovery(source, {entryPath, symbol}) {
  const discovered = discoverRepositoryModuleBoundaries({source, entryPath, symbol});
  return Object.freeze({kind: 'WorldsModuleWorldDiscovery', version: 1, language: discovered.language, inventory: discovered.inventory, manifest: discovered.manifest,
    planSchema: moduleWorldPlanJsonSchema(discovered.inventory, moduleAdapterRegistry())});
}

function findingDetail(manifest, code, local, lines) {
  const known = manifest.openFindings.find(item => item.code === code);
  return `${local}: ${known ? known.detail : code} (line${lines.length > 1 ? 's' : ''} ${lines.slice(0, 8).join(', ')}${lines.length > 8 ? ', ...' : ''})`.slice(0, 500);
}

/** Source lines as anchors: adjacent lines merge, and at most 32 ranges remain. */
export function mergeAnchors(file, sourceDigest, lines) {
  const sorted = [...new Set(lines)].filter(Number.isSafeInteger).sort((left, right) => left - right);
  let ranges = [];
  for (const line of sorted) {
    const last = ranges.at(-1);
    if (last && line <= last[1] + 1) last[1] = line; else ranges.push([line, line]);
  }
  while (ranges.length > 32) {
    // Merge the two closest neighbours, so every line stays covered.
    let best = 0;
    for (let index = 1; index < ranges.length - 1; index += 1) if (ranges[index + 1][0] - ranges[index][1] < ranges[best + 1][0] - ranges[best][1]) best = index;
    ranges = [...ranges.slice(0, best), [ranges[best][0], ranges[best + 1][1]], ...ranges.slice(best + 2)];
  }
  return ranges.map(([startLine, endLine]) => ({path: file, startLine, endLine, sourceDigest}));
}

export const MODULE_WORLD_LANGUAGES = Object.freeze(Object.keys(ANALYSERS));
export function moduleEntryLanguage(entryPath) { return moduleAdapterRegistry().forPath(entryPath)?.manifest.language ?? null; }
