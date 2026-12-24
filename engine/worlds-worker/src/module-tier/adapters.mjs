/**
 * The worker half of every module-tier adapter (compiled and static
 * languages): its E1 manifest, the files that make up its installer and guest
 * (part of its identity), and how it installs cuts. An adapter installs its
 * guest one of two ways:
 * - `runtimeGuest({backend, cacheDirectory, allowNetwork, signal, imageConfig, guestPlan})`
 *   returns the files, env and launcher arguments a run adds (JVM agent,
 *   .NET startup hook);
 * - `buildStages({cuts, baseImage, workdir, target, entryPath, processControl})`
 *   returns the Dockerfile build stage that compiles the program with its cuts
 *   installed (Go build overlay, Rust cargo patch), with `buildLabel(cuts)` the
 *   label its runtime image carries.
 * Discovery is the intake's `module-tier/<language>.mjs`; the one registry that
 * trusts every module adapter is the intake's module-world-discovery.
 */
import {dotnetModuleAdapter} from './dotnet.mjs';
import {goModuleAdapter} from './go.mjs';
import {jvmModuleAdapter} from './jvm.mjs';
import {rustModuleAdapter} from './rust.mjs';
import {DYNAMIC_MODULE_TIER_ADAPTERS} from './dynamic.mjs';

export const MODULE_TIER_ADAPTERS = Object.freeze([dotnetModuleAdapter, goModuleAdapter, jvmModuleAdapter, rustModuleAdapter]);
/** The dynamic languages' tier installers, whose E1 manifests are their function-world adapters'. */
export {DYNAMIC_MODULE_TIER_ADAPTERS};

/** The adapter of `language`, or null when no module-tier adapter owns it. */
export function moduleTierAdapterFor(language) {
  return MODULE_TIER_ADAPTERS.find(adapter => adapter.manifest.language === language) ?? DYNAMIC_MODULE_TIER_ADAPTERS.find(adapter => adapter.language === language) ?? null;
}
/** The adapter of `language` when it installs its cuts at build time, else null. */
export function moduleTierBuildAdapter(language) {
  const adapter = moduleTierAdapterFor(language);
  return typeof adapter?.buildStages === 'function' ? adapter : null;
}
