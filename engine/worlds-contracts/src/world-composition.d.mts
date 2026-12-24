import type { BoundaryAdapterIdentityV1 } from "./boundary-inventory.mjs";
export interface WorldTierAdmission { readonly planDigest: string; readonly inventoryDigest: string; readonly adapter: BoundaryAdapterIdentityV1 }
/** One tier of a composed world. Its callbacks are methods, so a tier of any admission type composes. */
export interface WorldTierInput<A extends WorldTierAdmission = WorldTierAdmission> {
  tier: string; inventory: unknown; admit(): A;
  entry?(admission: A): Record<string, unknown>;
  binds?(admission: A): ReadonlyArray<{ key: string; what: string }>;
  sets?(admission: A): readonly string[];
}
export interface WorldTierEntry { tier: string; planDigest: string; inventoryDigest: string; adapter: BoundaryAdapterIdentityV1; [field: string]: unknown }
export interface WorldComposition {
  readonly admissions: Readonly<Record<string, WorldTierAdmission>>;
  readonly source: { readonly repository: string; readonly revision: string };
  readonly entry: string;
  readonly tiers: readonly WorldTierEntry[];
}
/** Binds admitted tiers (the lead first, the rest by name) to one source and entry; each tier admits its own plan, and a key one tier binds is set by no other. */
export declare function composeWorldTiers(tiers: readonly WorldTierInput[]): WorldComposition;
/** One receipt digest per tier, in the composition's tier order. */
export declare function composedTierReceipts(composition: WorldComposition, receipts: Readonly<Record<string, { digest: string }>>): ReadonlyArray<{ tier: string; planDigest: string; digest: string }>;
import type { AdmittedWorldPlan, CutMechanism } from "./world-plan.mjs";
import type { CoordinateKind } from "./boundary-inventory.mjs";
/** The process tier; `admit` is the process admission of the world's kind. */
export declare function processTier(input: { inventory: unknown; plan: unknown; mechanisms: Partial<Record<CoordinateKind, CutMechanism>> }, admit?: (plan: unknown, inventory: unknown, mechanisms: Partial<Record<CoordinateKind, CutMechanism>>) => AdmittedWorldPlan): WorldTierInput<AdmittedWorldPlan>;
/** The network tier: binds the keys its cuts point at their stand-ins. */
export declare function networkTier(input: { inventory: unknown; plan: unknown }): WorldTierInput<AdmittedWorldPlan>;
/** The storage tier: binds each dataset's DSN variable to its engine. */
export declare function storageTier(input: { inventory: unknown; plan: unknown; datasets: unknown }): WorldTierInput<AdmittedWorldPlan & { world: unknown }>;
