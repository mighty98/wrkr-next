import test from "node:test";
import assert from "node:assert/strict";
import { assuranceDigest } from "../src/assurance-json.mjs";
import { BOUNDARY_INVENTORY_LIMITS, boundaryCandidateId, networkBindingAuthority, sealBoundaryInventory, validateBoundaryCoordinate, validateBoundaryInventory } from "../src/boundary-inventory.mjs";
import { anchor, candidates, inventoryBody } from "./world-fixtures.mjs";

const plain = (value) => structuredClone(value);
const reseal = (value) => { const { digest: _digest, ...body } = value; return { ...body, digest: assuranceDigest(body) }; };

test("the same input yields the same candidate ids and digest regardless of input order", () => {
  const first = sealBoundaryInventory(inventoryBody());
  const shuffled = candidates().reverse().map((candidate) => ({ ...candidate, anchors: [...candidate.anchors].reverse(), operations: [...candidate.operations].reverse(), capabilities: [...candidate.capabilities].reverse() }));
  const second = sealBoundaryInventory(inventoryBody({ candidates: shuffled }));
  assert.deepEqual(second, first);
  assert.equal(first.kind, "WorldsBoundaryInventory");
  assert.equal(first.version, 1);
  assert.match(first.digest, /^sha256:[a-f0-9]{64}$/u);
  for (const candidate of first.candidates) {
    assert.match(candidate.id, /^BND-[a-f0-9]{32}$/u);
    assert.equal(candidate.id, boundaryCandidateId(candidate.coordinate, candidate.anchors));
  }
  assert.deepEqual(first.candidates.map((item) => item.id), [...first.candidates.map((item) => item.id)].sort());
  assert.ok(Object.isFrozen(first) && Object.isFrozen(first.candidates[0].coordinate) && Object.isFrozen(first.candidates[0].anchors));
  assert.deepEqual(validateBoundaryInventory(plain(first)), first);
});

test("candidate ids bind the coordinate and anchors but not the proposed operations", () => {
  const [module] = candidates();
  const id = boundaryCandidateId(module.coordinate, module.anchors);
  assert.equal(boundaryCandidateId(module.coordinate, [...module.anchors].reverse()), id);
  assert.notEqual(boundaryCandidateId({ ...module.coordinate, exportName: "pool" }, module.anchors), id);
  assert.notEqual(boundaryCandidateId(module.coordinate, [anchor("src/orders.ts", 3)]), id);
  const withMoreOperations = sealBoundaryInventory(inventoryBody({ candidates: [{ ...module, operations: ["query", "insert", "delete"] }] }));
  assert.equal(withMoreOperations.candidates[0].id, id);
});

test("tampered ids, digests, anchors and operations are rejected", () => {
  const sealed = plain(sealBoundaryInventory(inventoryBody()));
  const tamperedId = plain(sealed); tamperedId.candidates[0].id = `BND-${"0".repeat(32)}`;
  assert.throws(() => validateBoundaryInventory(reseal(tamperedId)), /id does not match/);
  const tamperedDigest = plain(sealed); tamperedDigest.digest = `sha256:${"0".repeat(64)}`;
  assert.throws(() => validateBoundaryInventory(tamperedDigest), /digest/);
  const tamperedAnchor = plain(sealed); tamperedAnchor.candidates[0].anchors[0].startLine -= 1;
  assert.throws(() => validateBoundaryInventory(reseal(tamperedAnchor)), /id does not match/);
  const tamperedSource = plain(sealed); tamperedSource.candidates[0].anchors[0].sourceDigest = `sha256:${"f".repeat(64)}`;
  assert.throws(() => validateBoundaryInventory(reseal(tamperedSource)), /id does not match|canonical order/);
  const tamperedOperations = plain(sealed); tamperedOperations.candidates[0].operations.push("zzz");
  assert.throws(() => validateBoundaryInventory(tamperedOperations), /digest/);
});

test("open candidates must carry an open finding and exact candidates must carry none", () => {
  const [module] = candidates();
  assert.throws(() => sealBoundaryInventory(inventoryBody({ candidates: [{ ...module, completeness: "open" }] })), /must say why it is open/);
  assert.throws(() => sealBoundaryInventory(inventoryBody({ candidates: [{ ...module, openFindings: [{ code: "dynamic-dispatch", detail: "x" }] }] })), /cannot carry open findings/);
  assert.throws(() => sealBoundaryInventory(inventoryBody({ candidates: [{ ...module, completeness: "partial" }] })), /exact or open/);
  assert.throws(() => sealBoundaryInventory(inventoryBody({ candidates: [{ ...module, completeness: "open", openFindings: [{ code: "Dynamic", detail: "x" }] }] })), /kebab-case/);
});

test("unknown fields are rejected at every level", () => {
  const sealed = sealBoundaryInventory(inventoryBody());
  const mutate = (change) => { const copy = plain(sealed); change(copy); return reseal(copy); };
  assert.throws(() => validateBoundaryInventory(mutate((value) => { value.fidelity = "real"; })), /unknown fields/);
  assert.throws(() => validateBoundaryInventory(mutate((value) => { value.adapter.trusted = true; })), /unknown fields/);
  assert.throws(() => validateBoundaryInventory(mutate((value) => { value.source.branch = "main"; })), /unknown fields/);
  assert.throws(() => validateBoundaryInventory(mutate((value) => { value.entry.kind = "module"; })), /unknown fields/);
  assert.throws(() => validateBoundaryInventory(mutate((value) => { value.candidates[0].mechanism = "module-loader"; })), /unknown fields/);
  assert.throws(() => validateBoundaryInventory(mutate((value) => { value.candidates[0].coordinate.alias = "x"; })), /unknown fields/);
  assert.throws(() => validateBoundaryInventory(mutate((value) => { value.candidates[0].anchors[0].column = 1; })), /unknown fields/);
  assert.throws(() => validateBoundaryInventory(mutate((value) => { value.gaps[0].severity = "high"; })), /unknown fields/);
  assert.throws(() => validateBoundaryInventory(mutate((value) => { value.version = 2; })), /version/);
});

test("candidate tier, capability, operation and ordering are checked", () => {
  const sealed = sealBoundaryInventory(inventoryBody());
  const mutate = (change) => { const copy = plain(sealed); change(copy); return reseal(copy); };
  assert.throws(() => validateBoundaryInventory(mutate((value) => { value.candidates.find((item) => item.coordinate.kind === "clock").tier = "module"; })), /tier must be process/);
  assert.throws(() => validateBoundaryInventory(mutate((value) => { value.candidates[0].capabilities = ["teleport"]; })), /unknown capability/);
  assert.throws(() => validateBoundaryInventory(mutate((value) => { value.candidates[0].operations = [""]; })), /invalid operation/);
  assert.throws(() => validateBoundaryInventory(mutate((value) => { value.candidates[0].operations = []; })), /operations must be a list of 1/);
  assert.throws(() => validateBoundaryInventory(mutate((value) => { value.candidates.reverse(); })), /canonical order/);
  assert.throws(() => validateBoundaryInventory(mutate((value) => { value.candidates[0].capabilities.reverse(); })), /canonical order/);
  const [module] = candidates();
  assert.throws(() => sealBoundaryInventory(inventoryBody({ candidates: [module, { ...module, anchors: [anchor("src/orders.ts", 99)] }] })), /one coordinate as several candidates/);
  assert.throws(() => sealBoundaryInventory(inventoryBody({ candidates: [{ ...module, operations: ["query", "query"] }] })), /duplicated/);
  assert.throws(() => sealBoundaryInventory(inventoryBody({ candidates: [{ ...module, anchors: [anchor("src/orders.ts", 3), anchor("src/orders.ts", 3)] }] })), /duplicate anchor/);
});

test("coordinate variants are exact", () => {
  const good = [
    { kind: "process", channel: "argv", name: null }, { kind: "process", channel: "env", name: "HOME" },
    { kind: "filesystem", path: "/etc/hosts", access: "read" }, { kind: "filesystem", path: "out/report.txt", access: "write" },
    { kind: "clock", source: "monotonic" }, { kind: "random", source: "secure" }, { kind: "random", source: "runtime" },
    { kind: "network", protocol: "grpc", authority: "[::1]:50051" }, { kind: "network", protocol: "dns", authority: "api.example.com:53" }, { kind: "network", protocol: "udp", authority: "203.0.113.9:123" }, { kind: "storage", engine: "redis", dsnEnv: "REDIS_URL" },
    { kind: "storage", engine: "mongodb", dsnEnv: "MONGO_URI" }, { kind: "storage", engine: "rabbitmq", dsnEnv: "AMQP_URL" }, { kind: "storage", engine: "sqlite", dsnEnv: "DATABASE_URL" },
    { kind: "module", language: "python", importer: "app/orders.py", specifier: "requests", exportName: "Session.get" },
    { kind: "module", language: "ruby", importer: "app/orders.rb", specifier: "lib/payments.rb", exportName: "Payments::Gateway" },
  ];
  for (const coordinate of good) assert.deepEqual(validateBoundaryCoordinate(coordinate), coordinate);
  const bad = [
    { kind: "process", channel: "env", name: null }, { kind: "process", channel: "argv", name: "0" }, { kind: "process", channel: "tty", name: null },
    { kind: "filesystem", path: "../secret", access: "read" }, { kind: "filesystem", path: "/etc/../shadow", access: "read" }, { kind: "filesystem", path: "a", access: "append" },
    { kind: "clock", source: "cpu" }, { kind: "random", source: "dice" },
    { kind: "network", protocol: "https", authority: "API.example.com:443" }, { kind: "network", protocol: "https", authority: "example.com" },
    { kind: "network", protocol: "https", authority: "example.com:70000" }, { kind: "network", protocol: "ftp", authority: "example.com:21" },
    { kind: "storage", engine: "oracle", dsnEnv: "DB" }, { kind: "storage", engine: "mysql", dsnEnv: "db-url" },
    { kind: "module", language: "cobol", importer: "a.cob", specifier: "x", exportName: "y" },
    { kind: "module", language: "ecmascript", importer: "/abs/a.js", specifier: "x", exportName: "y" },
    { kind: "module", language: "ecmascript", importer: "a.js", specifier: "", exportName: "y" },
    { kind: "module", language: "ecmascript", importer: "a.js", specifier: "x", exportName: "not valid" },
    { kind: "module", language: "ruby", importer: "a.rb", specifier: "x", exportName: "A:::B" }, { kind: "module", language: "ruby", importer: "a.rb", specifier: "x", exportName: "::A" },
    { kind: "queue" }, null,
  ];
  for (const coordinate of bad) assert.throws(() => validateBoundaryCoordinate(coordinate), undefined, JSON.stringify(coordinate));
});

test("inventory sizes are bounded", () => {
  const many = Array.from({ length: BOUNDARY_INVENTORY_LIMITS.candidates + 1 }, (_, index) => ({
    tier: "process", coordinate: { kind: "process", channel: "env", name: `VAR_${index}` }, anchors: [anchor("src/a.ts", index + 1)],
    operations: ["read"], capabilities: ["supply"], completeness: "exact", openFindings: [],
  }));
  assert.throws(() => sealBoundaryInventory(inventoryBody({ candidates: many })), /candidates must be a list of 0 to 256/);
  assert.equal(sealBoundaryInventory(inventoryBody({ candidates: many.slice(0, BOUNDARY_INVENTORY_LIMITS.candidates) })).candidates.length, 256);
  const [module] = candidates();
  const anchors = Array.from({ length: BOUNDARY_INVENTORY_LIMITS.anchors + 1 }, (_, index) => anchor("src/orders.ts", index + 1));
  assert.throws(() => sealBoundaryInventory(inventoryBody({ candidates: [{ ...module, anchors }] })), /anchors must be a list of 1 to 32/);
  assert.throws(() => sealBoundaryInventory(inventoryBody({ candidates: [{ ...module, anchors: [] }] })), /anchors must be a list of 1/);
  assert.throws(() => sealBoundaryInventory(inventoryBody({ gaps: [{ code: "x-y", detail: "d".repeat(501), anchors: [] }] })), /bounded detail/);
});

test("source, entry and adapter identity are strict", () => {
  assert.throws(() => sealBoundaryInventory(inventoryBody({ source: { repository: "r", revision: "main" } })), /exact revision/);
  assert.throws(() => sealBoundaryInventory(inventoryBody({ entry: { path: "src/a.ts", symbol: "*" } })), /symbol/);
  assert.equal(sealBoundaryInventory(inventoryBody({ entry: { path: "bin/run.py", symbol: null } })).entry.symbol, null);
  assert.throws(() => sealBoundaryInventory(inventoryBody({ adapter: { id: "ecmascript", version: "1", implementationDigest: "abc", conformanceDigest: "abc" } })), /implementationDigest/);
});

test("a network candidate may carry the configuration keys the world binds to its authority", () => {
  const network = candidates()[1];
  const bound = { ...network, coordinate: { kind: "network", protocol: "https", authority: "payments-url.env.worlds.invalid:443" },
    bindings: [{ source: "env", key: "PAYMENTS_URL", value: "https://payments-url.env.worlds.invalid" }, { source: "env", key: "PAYMENTS_BASEURL", value: "https://payments-url.env.worlds.invalid/v1" }] };
  const sealed = sealBoundaryInventory(inventoryBody({ candidates: [bound] }));
  assert.deepEqual(sealed.candidates[0].bindings.map((item) => item.key), ["PAYMENTS_BASEURL", "PAYMENTS_URL"]);
  assert.equal(sealed.candidates[0].id, boundaryCandidateId(bound.coordinate, bound.anchors));
  assert.deepEqual(validateBoundaryInventory(plain(sealed)), sealed);
  // Without bindings a candidate carries no bindings field, so existing digests are unchanged.
  assert.equal(Object.hasOwn(sealBoundaryInventory(inventoryBody({ candidates: [{ ...network, bindings: [] }] })).candidates[0], "bindings"), false);
  assert.equal(sealBoundaryInventory(inventoryBody({ candidates: [{ ...network, bindings: [] }] })).digest, sealBoundaryInventory(inventoryBody({ candidates: [network] })).digest);
  const refuse = (bindings, coordinate = bound.coordinate) => assert.throws(() => sealBoundaryInventory(inventoryBody({ candidates: [{ ...bound, coordinate, bindings }] })));
  refuse([{ source: "env", key: "PAYMENTS_URL", value: "https://elsewhere.example.com" }]);
  refuse([{ source: "env", key: "PAYMENTS_URL", value: "http://payments-url.env.worlds.invalid" }]);
  refuse([{ source: "file", key: "PAYMENTS_URL", value: "https://payments-url.env.worlds.invalid" }]);
  refuse([{ source: "env", key: "payments.url", value: "https://payments-url.env.worlds.invalid" }]);
  refuse([{ source: "env", key: "PAYMENTS_URL", value: "https://payments-url.env.worlds.invalid", extra: 1 }]);
  refuse([{ source: "env", key: "A", value: "https://payments-url.env.worlds.invalid" }, { source: "env", key: "A", value: "https://payments-url.env.worlds.invalid" }]);
  // A bare host names only the host; the code that reads it dials the candidate's port.
  const hostOnly = { ...bound, coordinate: { kind: "network", protocol: "https", authority: "weather-host.env.worlds.invalid:8443" }, bindings: [{ source: "env", key: "WEATHER_HOST", value: "weather-host.env.worlds.invalid" }] };
  assert.equal(sealBoundaryInventory(inventoryBody({ candidates: [hostOnly] })).candidates[0].bindings[0].key, "WEATHER_HOST");
  refuse([{ source: "env", key: "WEATHER_HOST", value: "weather-host.env.worlds.invalid:443" }], hostOnly.coordinate);
  assert.throws(() => sealBoundaryInventory(inventoryBody({ candidates: [{ ...candidates()[4], bindings: [{ source: "env", key: "API_KEY", value: "x.example.com" }] }] })), /only a network candidate/);
});

test("a binding value names exactly one authority for the protocol the world serves it as", () => {
  assert.equal(networkBindingAuthority("https://api.example.com/v1/", "https"), "api.example.com:443");
  assert.equal(networkBindingAuthority("http://10.0.0.4:8080", "http"), "10.0.0.4:8080");
  assert.equal(networkBindingAuthority("ledger.example.com:8443", "grpc"), "ledger.example.com:8443");
  assert.equal(networkBindingAuthority("api.example.com", "http"), "api.example.com:80");
  for (const [value, protocol] of [["https://API.example.com", "https"], ["https://u@api.example.com", "https"], ["https://api.example.com?x=1", "https"], ["ftp://api.example.com", "https"], ["http://ledger.example.com", "grpc"], ["api.example.com/v1", "https"], ["api.example.com", "tcp"], ["", "https"]])
    assert.throws(() => networkBindingAuthority(value, protocol), undefined, `${value} as ${protocol}`);
});

test("a network candidate a reviewer accepted from a previous run carries its observation", () => {
  const network = candidates()[1];
  const observed = { ...network, observation: { receiptDigest: `sha256:${"e".repeat(64)}`, attempts: 2 } };
  const sealed = sealBoundaryInventory(inventoryBody({ candidates: [observed] }));
  assert.deepEqual(sealed.candidates[0].observation, observed.observation);
  assert.deepEqual(validateBoundaryInventory(plain(sealed)), sealed);
  for (const observation of [{ receiptDigest: "x", attempts: 2 }, { receiptDigest: `sha256:${"e".repeat(64)}`, attempts: 0 }, { receiptDigest: `sha256:${"e".repeat(64)}`, attempts: 1, extra: true }])
    assert.throws(() => sealBoundaryInventory(inventoryBody({ candidates: [{ ...network, observation }] })));
  assert.throws(() => sealBoundaryInventory(inventoryBody({ candidates: [{ ...candidates()[4], observation: observed.observation }] })), /only a network candidate/);
});
