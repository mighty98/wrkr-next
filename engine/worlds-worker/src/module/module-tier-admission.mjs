import {admitModuleTierWorld, moduleGuestPlan} from '@thewrkr/worlds-contracts/module-tier';
import {moduleTierAdapterFor} from '../module-tier/adapters.mjs';

/**
 * Rediscovers the module tier of `entryPath` from pinned source and admits
 * `plan` together with the run's other tiers (`peers`, from moduleTierPeer),
 * before anything builds. Returns what the build and the run need.
 */
export function admitModuleTierRun({source, entryPath, plan, peers = [], repositoryIntake}) {
  if (typeof repositoryIntake?.discoverModuleTierBoundaries !== 'function' || typeof repositoryIntake.moduleAdapterRegistry !== 'function') throw new Error('A module tier requires the intake module-tier discovery and the module adapter registry');
  const discovered = repositoryIntake.discoverModuleTierBoundaries({source, entryPath});
  const adapter = moduleTierAdapterFor(discovered.language);
  if (!adapter) throw Object.assign(new Error(`No module adapter installs ${discovered.language} cuts`), {code: 'MODULE_ENTRY_UNSUPPORTED'});
  const admitted = admitModuleTierWorld({module: {inventory: discovered.inventory, plan}, peers}, repositoryIntake.moduleAdapterRegistry());
  const guestPlan = moduleGuestPlan(admitted.module, discovered.inventory);
  const build = typeof adapter.buildStages === 'function' ? Object.freeze({language: discovered.language, entryPath, cuts: guestPlan.cuts}) : null;
  return Object.freeze({discovered, adapter, admitted, guestPlan, build});
}
