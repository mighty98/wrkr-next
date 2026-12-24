import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { redactServiceRequestAuth, serviceAuthorizationHeader, serviceRequestAuthLimits, validateServiceRequestAuth } from "../src/service-request-auth.mjs";

const sha = value => "sha256:" + createHash("sha256").update(value, "utf8").digest("hex");

test("basic credentials are encoded exactly as given, preserving a colon in the username", () => {
  const auth = validateServiceRequestAuth({ scheme: "basic", username: "a", password: "b:c" });
  assert.deepEqual(auth, { scheme: "basic", username: "a", password: "b:c" });
  assert.equal(Object.isFrozen(auth), true);
  assert.equal(serviceAuthorizationHeader(auth), "Basic " + Buffer.from("a:b:c").toString("base64"));
  assert.equal(serviceAuthorizationHeader({ scheme: "basic", username: "a:b", password: "c" }), "Basic " + Buffer.from("a:b:c").toString("base64"));
  assert.equal(serviceAuthorizationHeader({ scheme: "basic", username: "", password: "" }), "Basic " + Buffer.from(":").toString("base64"));
});

test("bearer credentials are sent verbatim", () => {
  assert.equal(serviceAuthorizationHeader({ scheme: "bearer", token: "synthetic-token.1" }), "Bearer synthetic-token.1");
});

test("an absent credential stays absent", () => {
  assert.equal(validateServiceRequestAuth(undefined), undefined);
});

test("credentials outside the bounded printable contract are rejected", () => {
  const invalid = [
    null, "basic", [], { scheme: "digest", username: "a", password: "b" },
    { scheme: "basic", username: "a" }, { scheme: "basic", username: "a", password: "b", token: "c" },
    { scheme: "basic", username: "a\r\nX-Injected: 1", password: "b" }, { scheme: "basic", username: "a", password: "b\n" },
    { scheme: "basic", username: "a\0", password: "b" }, { scheme: "basic", username: "é", password: "b" },
    { scheme: "basic", username: 1, password: "b" }, { scheme: "basic", username: "a".repeat(serviceRequestAuthLimits.username + 1), password: "b" },
    { scheme: "basic", username: "a", password: "b".repeat(serviceRequestAuthLimits.password + 1) },
    { scheme: "bearer", token: "" }, { scheme: "bearer", token: " padded" }, { scheme: "bearer", token: "a\tb" },
    { scheme: "bearer", token: "t".repeat(serviceRequestAuthLimits.token + 1) }, { scheme: "bearer", token: "t", username: "a" },
  ];
  for (const value of invalid) assert.throws(() => validateServiceRequestAuth(value), /credential/i, JSON.stringify(value));
  assert.throws(() => serviceAuthorizationHeader({ scheme: "basic", username: "a\n", password: "b" }), /credential/i);
});

test("redaction keeps the scheme and username and never the plaintext secret", () => {
  const basic = redactServiceRequestAuth({ scheme: "basic", username: "a:b", password: "c" });
  assert.deepEqual(basic, { scheme: "basic", username: "a:b", passwordDigest: sha("c"), synthetic: true });
  const bearer = redactServiceRequestAuth({ scheme: "bearer", token: "synthetic-token" });
  assert.deepEqual(bearer, { scheme: "bearer", tokenDigest: sha("synthetic-token"), synthetic: true });
  assert.equal(JSON.stringify(bearer).includes("synthetic-token\""), false);
  assert.equal(redactServiceRequestAuth(undefined), undefined);
});
