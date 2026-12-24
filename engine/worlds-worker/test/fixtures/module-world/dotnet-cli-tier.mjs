import {fileURLToPath} from 'node:url';
import fs from 'node:fs';
import path from 'node:path';
import {admitModuleTierPlan, moduleGuestPlan} from '@thewrkr/worlds-contracts/module-tier';
import {discoverModuleTierBoundaries} from '@thewrkr/worlds-intake/module/module-tier-discovery';
import {createModuleAdapterRegistry} from '@thewrkr/worlds-contracts/module-adapter';
import {dotnetModuleAdapter} from '../../../src/module-tier/dotnet.mjs';

/** The .NET cli fixture and module tiers over it, shared by the guest tests. */
export const dotnetCliFixture = fileURLToPath(new URL('../../../../worlds-intake/test/fixtures/module-world/dotnet/cli/', import.meta.url));
/** A fixed adapter identity, so a recorded guest audit stays the audit of the same plan when the adapter's code changes. */
const registry = createModuleAdapterRegistry([{manifest: dotnetModuleAdapter.manifest, identity: {id: 'dotnet-module', version: '1.0.0', implementationDigest: `sha256:${'1'.repeat(64)}`, conformanceDigest: `sha256:${'2'.repeat(64)}`}}]);
const walk = (root, prefix = '') => fs.readdirSync(path.join(root, prefix), {withFileTypes: true}).flatMap(entry => entry.isDirectory() ? walk(root, path.posix.join(prefix, entry.name)) : [path.posix.join(prefix, entry.name)]);

/** The gateway (container-replaced), the tax table (static call) and the audit log (instance call), answered by `ports`. */
export function dotnetCliTier(ports) {
  const {inventory} = discoverModuleTierBoundaries({repository: 'fixture', revision: 'a'.repeat(40), entryPath: 'Program.cs', registry, source: {files: walk(dotnetCliFixture), read: file => fs.readFileSync(path.join(dotnetCliFixture, file))}});
  const id = name => inventory.candidates.find(candidate => candidate.coordinate.exportName === name).id;
  const cuts = [['IPaymentGateway', 'ChargeAsync', 'gateway'], ['TaxTable', 'RateFor', 'tax'], ['AuditLog', 'Write', 'log']];
  const plan = {kind: 'WorldsWorldPlan', version: 1, inventoryDigest: inventory.digest, inputs: {arguments: [], argv: [], env: {}, stdin: null, files: []},
    cuts: cuts.map(([name, operation, port]) => ({candidateId: id(name), operations: [operation], capabilities: ['respond'], controlId: port})),
    controls: {schemaVersion: 1, ports: cuts.map(([, operation, port]) => ({id: port, kind: 'boundary', operations: {[operation]: ports[port]}}))}, networkModels: [], clock: null, randomSeed: null};
  const admission = admitModuleTierPlan(plan, inventory, registry);
  return {inventory, admission, guestPlan: moduleGuestPlan(admission, inventory), id};
}

export const answeringPorts = {
  gateway: {mode: 'async', outcomes: [{kind: 'return', value: {id: 'ch_1', status: 'succeeded'}, committed: true, ticks: 1}]},
  tax: {mode: 'sync', outcomes: [{kind: 'return', value: 0.09, committed: false, ticks: 0}]},
  log: {mode: 'sync', outcomes: [{kind: 'return', value: null, committed: false, ticks: 0}]},
};
