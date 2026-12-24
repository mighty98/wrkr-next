import test from "node:test";
import assert from "node:assert/strict";
import { captureResponseHeaders, matchesResponseHeaders, serviceResponseHeaderNames, validateResponseHeaderExpectations, validateResponseHeaderNames } from "../src/service-response-headers.mjs";

test("the reviewed response metadata covers representation, caching, redirect, challenge and CORS headers", () => {
  assert.deepEqual([...serviceResponseHeaderNames], [
    "access-control-allow-credentials", "access-control-allow-headers", "access-control-allow-methods", "access-control-allow-origin",
    "access-control-expose-headers", "access-control-max-age", "allow", "cache-control", "content-encoding", "content-language",
    "content-length", "content-type", "location", "vary", "www-authenticate",
  ]);
  assert.equal(Object.isFrozen(serviceResponseHeaderNames), true);
  assert.deepEqual(validateResponseHeaderNames(["WWW-Authenticate", "Access-Control-Allow-Origin", "Vary"]), ["access-control-allow-origin", "vary", "www-authenticate"]);
  assert.deepEqual(validateResponseHeaderNames([...serviceResponseHeaderNames].reverse()), [...serviceResponseHeaderNames], "every approved name can be captured at once");
});

test("credentials and arbitrary application headers are never evidence", () => {
  for (const name of ["set-cookie", "authorization", "proxy-authenticate", "x-request-id", "server", "access-control-request-method"]) {
    assert.throws(() => validateResponseHeaderNames([name]), /not approved metadata/u, name);
    assert.throws(() => validateResponseHeaderExpectations({ [name]: { value: "x", match: "exact" } }), /not approved metadata/u, name);
  }
  assert.throws(() => validateResponseHeaderNames(["vary", "Vary"]), /unique/u);
});

test("CORS and challenge expectations are exact; media-type matching stays Content-Type only", () => {
  assert.deepEqual(validateResponseHeaderExpectations({
    "WWW-Authenticate": { value: 'Basic realm="Fake Realm"', match: "exact" },
    "Access-Control-Allow-Origin": { value: "*", match: "exact" },
    "access-control-allow-credentials": { value: "true", match: "exact" },
  }), {
    "access-control-allow-credentials": { value: "true", match: "exact" },
    "access-control-allow-origin": { value: "*", match: "exact" },
    "www-authenticate": { value: 'Basic realm="Fake Realm"', match: "exact" },
  });
  assert.throws(() => validateResponseHeaderExpectations({ "access-control-allow-origin": { value: "*", match: "media-type" } }), /Media type matching/u);
  assert.throws(() => validateResponseHeaderExpectations({ location: { value: "/next\r\nset-cookie: a=b", match: "exact" } }), /review contract/u);
});

test("captured CORS, challenge and redirect headers are compared with their reviewed expectations", () => {
  const response = new Headers({ "Access-Control-Allow-Origin": "https://client.example", "Access-Control-Allow-Credentials": "true", "WWW-Authenticate": 'Basic realm="Fake Realm"', Location: "/get", Vary: "Origin", "Set-Cookie": "session=secret" });
  const captured = captureResponseHeaders(response, ["access-control-allow-origin", "access-control-allow-credentials", "www-authenticate", "location", "vary", "cache-control"]);
  assert.deepEqual(captured, { "access-control-allow-origin": "https://client.example", "access-control-allow-credentials": "true", "www-authenticate": 'Basic realm="Fake Realm"', location: "/get", vary: "Origin", "cache-control": null });
  assert.equal(JSON.stringify(captured).includes("secret"), false, "an unrequested credential header is never captured");
  assert.equal(matchesResponseHeaders(captured, { "access-control-allow-origin": { value: "https://client.example", match: "exact" }, "access-control-allow-credentials": { value: "true", match: "exact" } }), true);
  assert.equal(matchesResponseHeaders(captured, { "www-authenticate": { value: 'Basic realm="Fake Realm"', match: "exact" } }), true);
  assert.equal(matchesResponseHeaders(captured, { "access-control-allow-origin": { value: "*", match: "exact" } }), false, "a reflected origin is not a wildcard");
  assert.equal(matchesResponseHeaders(captured, { "cache-control": { value: "no-cache", match: "exact" } }), false, "an absent header never matches");
  assert.equal(matchesResponseHeaders({}, { "www-authenticate": { value: "Basic", match: "exact" } }), false, "an uncaptured header never matches");
});
