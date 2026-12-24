export type IsolationClass = "trusted-product" | "dedicated-tenant-vm";
/** Build-phase network policy. Source build receipts record `network: "dependency-install"` or `"none"`. */
export type BuildEgress = "denied" | "dependency-install";
/** The default: trusted source on the Docker backend, no tenant or host-lifetime claim. */
export interface TrustedProductIsolation {
    readonly class: "trusted-product";
}
/**
 * An ephemeral host pinned to one tenant with a hard deletion time no later than
 * `hostExpiresAt`. Runtime containers never have egress. Not hostile-code isolation.
 */
export interface DedicatedTenantIsolation {
    readonly class: "dedicated-tenant-vm";
    readonly tenantId: string;
    /** Canonical UTC instant, `new Date(...).toISOString()` form. */
    readonly hostExpiresAt: string;
    readonly egress: { readonly runtime: "denied"; readonly build: BuildEgress };
}
export type Isolation = TrustedProductIsolation | DedicatedTenantIsolation;
export declare const ISOLATION_CLASSES: readonly IsolationClass[];
export declare const BUILD_EGRESS: readonly BuildEgress[];
export declare const DEDICATED_HOST_MAX_LIFETIME_MS: number;
export declare const TRUSTED_PRODUCT_ISOLATION: TrustedProductIsolation;
/** Returns the frozen canonical isolation, or throws an error with code ISOLATION_INVALID. */
export declare function validateIsolation(value: unknown): Isolation;
/**
 * Admits a dedicated host whose expiry is later than `now` and at most 24 hours ahead.
 * Throws DEDICATED_TENANT_INVALID, DEDICATED_HOST_EXPIRY_INVALID or ISOLATION_INVALID.
 */
export declare function admitDedicatedTenantHost(input: { tenantId: string; hostExpiresAt: string; buildEgress: BuildEgress }, now: number): DedicatedTenantIsolation;
