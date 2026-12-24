/**
 * The isolation a the wrkr daemon reports for every proof it can run.
 *
 * `trusted-product` is the default: the Docker backend runs trusted source and
 * makes no tenant or host-lifetime claim.
 *
 * `dedicated-tenant-vm` is an ephemeral host pinned to one tenant. It refuses
 * every other tenant, has a hard deletion time no later than `hostExpiresAt`,
 * and never lets runtime containers reach the network. It is not hostile-code
 * isolation: `hostileCode` and `hostileCodeCertified` stay false.
 *
 * `egress.build` names the build-phase network policy. `dependency-install`
 * means the image build and its dependency-resolution containers have the
 * default network so package managers can fetch; individual build steps are
 * not restricted. Source build receipts record the same value as `network`
 * (`"dependency-install"`, or `"none"` when `egress.build` is `denied`).
 */
export const ISOLATION_CLASSES = Object.freeze(["trusted-product", "dedicated-tenant-vm"]);
export const BUILD_EGRESS = Object.freeze(["denied", "dependency-install"]);
export const DEDICATED_HOST_MAX_LIFETIME_MS = 24 * 60 * 60 * 1000;
export const TRUSTED_PRODUCT_ISOLATION = Object.freeze({ class: "trusted-product" });

const TENANT = /^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,255}$/u;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/u;

/** Returns the frozen canonical isolation, or throws ISOLATION_INVALID. */
export function validateIsolation(value) {
  if (!record(value)) invalid("Isolation must be an object.");
  if (value.class === "trusted-product") {
    if (keys(value) !== "class") invalid("Trusted-product isolation carries only its class.");
    return TRUSTED_PRODUCT_ISOLATION;
  }
  if (value.class !== "dedicated-tenant-vm" || keys(value) !== "class,egress,hostExpiresAt,tenantId") invalid("Isolation class or fields are not recognized.");
  if (typeof value.tenantId !== "string" || !TENANT.test(value.tenantId)) invalid("Dedicated tenant identity is invalid.");
  if (canonicalInstant(value.hostExpiresAt) !== value.hostExpiresAt) invalid("Dedicated host expiry must be a canonical UTC instant.");
  const egress = value.egress;
  if (!record(egress) || keys(egress) !== "build,runtime" || egress.runtime !== "denied" || !BUILD_EGRESS.includes(egress.build)) invalid("Dedicated host egress must deny runtime and name a build policy.");
  return Object.freeze({ class: value.class, tenantId: value.tenantId, hostExpiresAt: value.hostExpiresAt, egress: Object.freeze({ runtime: "denied", build: egress.build }) });
}

/** Admits a dedicated host whose expiry is later than `now` and at most 24 hours ahead. */
export function admitDedicatedTenantHost({ tenantId, hostExpiresAt, buildEgress } = {}, now) {
  if (!Number.isFinite(now)) throw new Error("Dedicated host admission requires an explicit valid admission time.");
  if (typeof tenantId !== "string" || !TENANT.test(tenantId)) throw coded("DEDICATED_TENANT_INVALID", "Dedicated tenant identity is invalid.");
  const expiresAt = canonicalInstant(hostExpiresAt);
  if (expiresAt === null) throw coded("DEDICATED_HOST_EXPIRY_INVALID", "Dedicated host expiry must be an ISO 8601 UTC instant.");
  const at = Date.parse(expiresAt);
  if (at <= now || at - now > DEDICATED_HOST_MAX_LIFETIME_MS) throw coded("DEDICATED_HOST_EXPIRY_INVALID", "Dedicated host expiry must be in the future and at most 24 hours ahead.");
  return validateIsolation({ class: "dedicated-tenant-vm", tenantId, hostExpiresAt: expiresAt, egress: { runtime: "denied", build: buildEgress } });
}

function canonicalInstant(value) {
  if (typeof value !== "string" || !INSTANT.test(value)) return null;
  const at = Date.parse(value);
  if (!Number.isFinite(at)) return null;
  const canonical = new Date(at).toISOString();
  // Reject calendar rollovers such as February 30.
  return canonical.slice(0, 19) === value.slice(0, 19) ? canonical : null;
}
function record(value) { return Boolean(value && typeof value === "object" && !Array.isArray(value)); }
function keys(value) { return Object.keys(value).sort().join(","); }
function coded(code, message) { return Object.assign(new Error(message), { code }); }
function invalid(message) { throw coded("ISOLATION_INVALID", message); }
