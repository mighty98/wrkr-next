import {sealBoundaryInventory} from '@thewrkr/worlds-contracts/boundary-inventory';
import {moduleAdapterMechanisms} from '@thewrkr/worlds-contracts/module-adapter';
import {moduleTierPlanJsonSchema} from '@thewrkr/worlds-contracts/module-tier';
import {gitProcessSource, maskSource, processEntryLanguage, processSourceClosure} from '@thewrkr/worlds-intake/core/process-boundary-discovery';
import {candidateBindings, moduleAdapterRegistry} from '@thewrkr/worlds-intake/module/module-world-discovery';
import {MODULE_TIER_DISCOVERERS} from '@thewrkr/worlds-intake/module-tier/discoverers';

/**
 * Deterministic discovery of the module tier of a process entry (T5): the
 * compiled and static languages (JVM, .NET, Go, Rust) and the dynamic ones
 * (Python, Ruby, PHP).
 *
 * The entry's source closure is the one process discovery reads. Each
 * language's discoverer (`./module-tier/<language>.mjs`) proposes every call
 * from repository code to an exported symbol of another package that it can
 * prove lexically, anchored to the lines of the call sites. A call it can see
 * but cannot prove (a function or method value, reflection, a receiver whose
 * type it cannot read) is an open candidate with a finding its manifest
 * declares, never a cut; a limit of the adapter itself is an inventory gap.
 * The inventory carries the identity the one module adapter registry trusts.
 *
 * A discoverer is `discover({entryPath, closure, files, read, mask})`
 * returning `{candidates, gaps}` in the boundary-inventory body shape.
 */
/** The languages whose process entries have a module tier. */
export function moduleTierLanguages() { return Object.keys(MODULE_TIER_DISCOVERERS).filter(language => moduleAdapterRegistry().forLanguage(language)).sort(); }

/** Discovers the module tier of `entryPath`: the sealed inventory, the adapter's mechanism table and its manifest. */
export function discoverModuleTierBoundaries({repository, revision, entryPath, source, registry = moduleAdapterRegistry()}) {
  const language = processEntryLanguage(entryPath);
  const discoverer = MODULE_TIER_DISCOVERERS[language], entry = registry.forLanguage(language);
  if (!discoverer || !entry) throw Object.assign(new Error(`No module adapter discovers the module tier of ${language ?? 'this entry'}`), {code: 'MODULE_ENTRY_UNSUPPORTED'});
  const files = new Set(source.files);
  if (!files.has(entryPath)) throw Object.assign(new Error('Module entry is not a committed file at this revision'), {code: 'MODULE_ENTRY_MISSING'});
  const closure = processSourceClosure(language, entryPath, files, source);
  const discovery = discoverer.discover({entryPath, closure: closure.files, files, read: source.read, mask: text => maskSource(language, text)});
  const gaps = [...discovery.gaps];
  if (closure.capped) gaps.push({code: 'scan-capped', detail: 'The source closure exceeded the discovery limit; module boundaries in unscanned files are not inventoried.', anchors: []});
  const inventory = sealBoundaryInventory({source: {repository, revision}, entry: {path: entryPath, symbol: null}, adapter: entry.identity, candidates: discovery.candidates, gaps: dedupe(gaps)});
  // The dynamic languages' installers take per-binding hints (binding form, local name, lexical nesting), never part of the inventory.
  const bindings = discovery.bindings ? candidateBindings(inventory, discovery.bindings) : null;
  return Object.freeze({inventory, mechanisms: moduleAdapterMechanisms(entry.manifest), language, manifest: entry.manifest, closure: Object.freeze([...closure.files]), ...(bindings ? {bindings} : {})});
}

/** Discovery bound to one pinned checkout, as the worker and the daemon call it. */
export function discoverRepositoryModuleTierBoundaries({source, entryPath}) {
  if (!source || typeof source.repository !== 'string' || !/^[a-f0-9]{40,64}$/u.test(source.revision ?? '')) throw new Error('Module discovery requires a pinned source checkout');
  return discoverModuleTierBoundaries({repository: source.repositoryId ?? 'repository', revision: source.revision, entryPath, source: gitProcessSource(source.repository, source.revision)});
}

/** The module tier part of the /v1/assurance/boundaries/discover answer, or null when no module adapter owns the entry's language. */
export function moduleTierDiscovery(source, {entryPath}) {
  if (!moduleTierLanguages().includes(processEntryLanguage(entryPath))) return null;
  const {inventory, mechanisms, language, manifest} = discoverRepositoryModuleTierBoundaries({source, entryPath});
  return Object.freeze({kind: 'WorldsModuleTierDiscovery', version: 1, language, inventory, mechanisms, manifest, planSchema: moduleTierPlanJsonSchema(inventory, moduleAdapterRegistry())});
}

function dedupe(gaps) {
  const seen = new Set();
  return gaps.filter(gap => { const key = JSON.stringify([gap.code, gap.detail, gap.anchors]); if (seen.has(key)) return false; seen.add(key); return true; });
}
