import test from "node:test";
import assert from "node:assert/strict";
import {
  BUILD_EGRESS, DEDICATED_HOST_MAX_LIFETIME_MS, ISOLATION_CLASSES, TRUSTED_PRODUCT_ISOLATION,
  admitDedicatedTenantHost, validateIsolation,
} from "../src/isolation.mjs";

const now = Date.parse("2026-09-30T12:00:00.000Z");
const dedicated = { class: "dedicated-tenant-vm", tenantId: "tenant-a", hostExpiresAt: "2026-09-30T15:00:00.000Z", egress: { runtime: "denied", build: "dependency-install" } };

test("the isolation vocabulary is closed and trusted-product is the default shape", () => {
  assert.deepEqual(ISOLATION_CLASSES, ["trusted-product", "dedicated-tenant-vm"]);
  assert.deepEqual(BUILD_EGRESS, ["denied", "dependency-install"]);
  assert.equal(DEDICATED_HOST_MAX_LIFETIME_MS, 24 * 60 * 60 * 1000);
  assert.deepEqual(TRUSTED_PRODUCT_ISOLATION, { class: "trusted-product" });
  assert.equal(Object.isFrozen(TRUSTED_PRODUCT_ISOLATION), true);
  assert.deepEqual(validateIsolation({ class: "trusted-product" }), TRUSTED_PRODUCT_ISOLATION);
});

test("a dedicated tenant host is admitted with a canonical expiry inside its lifetime window", () => {
  const admitted = admitDedicatedTenantHost({ tenantId: "tenant-a", hostExpiresAt: "2026-09-30T15:00:00Z", buildEgress: "dependency-install" }, now);
  assert.deepEqual(admitted, dedicated);
  assert.equal(Object.isFrozen(admitted) && Object.isFrozen(admitted.egress), true);
  assert.deepEqual(validateIsolation(admitted), dedicated);
  const denied = admitDedicatedTenantHost({ tenantId: "tenant-a", hostExpiresAt: "2026-10-01T12:00:00.000Z", buildEgress: "denied" }, now);
  assert.equal(denied.egress.build, "denied");
  assert.equal(denied.hostExpiresAt, "2026-10-01T12:00:00.000Z", "exactly 24 hours ahead is admitted");
});

test("an expired, too-distant or non-canonical host expiry is refused", () => {
  const refuse = (hostExpiresAt, code = "DEDICATED_HOST_EXPIRY_INVALID") => assert.throws(
    () => admitDedicatedTenantHost({ tenantId: "tenant-a", hostExpiresAt, buildEgress: "denied" }, now),
    error => error.code === code, String(hostExpiresAt));
  refuse("2026-09-30T12:00:00.000Z");
  refuse("2026-09-30T11:59:59.000Z");
  refuse("2026-10-01T12:00:00.001Z");
  for (const value of [undefined, "", "tomorrow", "2026-09-30T15:00:00+05:30", "2026-09-30 15:00:00Z", "2026-02-30T15:00:00Z", 1790000000000]) refuse(value);
  assert.throws(() => admitDedicatedTenantHost({ tenantId: "tenant-a", hostExpiresAt: dedicated.hostExpiresAt, buildEgress: "denied" }, Number.NaN), /explicit valid admission time/);
});

test("the tenant and build egress must be valid identities from the vocabulary", () => {
  for (const tenantId of [undefined, "", " tenant", "-tenant", "t".repeat(257), "tenant\n"])
    assert.throws(() => admitDedicatedTenantHost({ tenantId, hostExpiresAt: dedicated.hostExpiresAt, buildEgress: "denied" }, now), error => error.code === "DEDICATED_TENANT_INVALID");
  for (const buildEgress of [undefined, "allowed", true])
    assert.throws(() => admitDedicatedTenantHost({ tenantId: "tenant-a", hostExpiresAt: dedicated.hostExpiresAt, buildEgress }, now), error => error.code === "ISOLATION_INVALID");
});

test("validation accepts only the exact shape of each class", () => {
  const invalid = [
    null, [], {}, { class: "hostile-code" }, { class: "trusted-product", tenantId: "tenant-a" },
    { ...dedicated, extra: true }, { ...dedicated, hostileCode: true }, { ...dedicated, tenantId: "" },
    { ...dedicated, hostExpiresAt: "2026-09-30T15:00:00Z" }, { ...dedicated, egress: { runtime: "allowlisted", build: "denied" } },
    { ...dedicated, egress: { runtime: "denied" } }, { ...dedicated, egress: { runtime: "denied", build: "denied", other: "x" } },
    { class: "dedicated-tenant-vm", tenantId: "tenant-a", egress: dedicated.egress },
  ];
  for (const value of invalid) assert.throws(() => validateIsolation(value), error => error.code === "ISOLATION_INVALID", JSON.stringify(value));
});
