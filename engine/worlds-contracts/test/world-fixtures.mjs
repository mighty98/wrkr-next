import { sealBoundaryInventory } from "../src/boundary-inventory.mjs";

export const fileDigest = (letter) => `sha256:${letter.repeat(64)}`;
export const anchor = (path, line, letter = "a") => ({ path, startLine: line, endLine: line, sourceDigest: fileDigest(letter) });
export const adapter = { id: "ecmascript", version: "1.0.0", implementationDigest: fileDigest("1"), conformanceDigest: fileDigest("2") };

export function candidates() {
  return [
    { tier: "module", coordinate: { kind: "module", language: "ecmascript", importer: "src/orders.ts", specifier: "./db.js", exportName: "db" },
      anchors: [anchor("src/orders.ts", 3), anchor("src/orders.ts", 12)], operations: ["query", "insert"], capabilities: ["respond", "fail", "observe"], completeness: "exact", openFindings: [] },
    { tier: "network", coordinate: { kind: "network", protocol: "https", authority: "api.stripe.com:443" },
      anchors: [anchor("src/pay.ts", 7, "b")], operations: ["POST /v1/charges"], capabilities: ["respond", "fail"], completeness: "exact", openFindings: [] },
    { tier: "process", coordinate: { kind: "clock", source: "wall" },
      anchors: [anchor("src/orders.ts", 20)], operations: ["now"], capabilities: ["time"], completeness: "exact", openFindings: [] },
    { tier: "process", coordinate: { kind: "random", source: "pseudo" },
      anchors: [anchor("src/orders.ts", 21)], operations: ["next"], capabilities: ["seed"], completeness: "exact", openFindings: [] },
    { tier: "process", coordinate: { kind: "process", channel: "env", name: "API_KEY" },
      anchors: [anchor("src/pay.ts", 2, "b")], operations: ["read"], capabilities: ["supply"], completeness: "exact", openFindings: [] },
    { tier: "storage", coordinate: { kind: "storage", engine: "postgres", dsnEnv: "DATABASE_URL" },
      anchors: [anchor("src/db.ts", 1, "c")], operations: ["connect"], capabilities: ["seed", "observe"], completeness: "exact", openFindings: [] },
    { tier: "filesystem", coordinate: { kind: "filesystem", path: "config/app.json", access: "read" },
      anchors: [anchor("src/config.ts", 4, "d")], operations: ["read"], capabilities: ["supply"], completeness: "exact", openFindings: [] },
    { tier: "module", coordinate: { kind: "module", language: "ecmascript", importer: "src/orders.ts", specifier: "./plugins.js", exportName: "load" },
      anchors: [anchor("src/orders.ts", 30)], operations: ["$call"], capabilities: ["respond"], completeness: "open",
      openFindings: [{ code: "dynamic-dispatch", detail: "The loaded plugin is chosen at runtime." }] },
  ];
}

export function inventoryBody(overrides = {}) {
  return {
    source: { repository: "github.com/acme/shop", revision: "0123456789abcdef0123456789abcdef01234567" },
    entry: { path: "src/orders.ts", symbol: "placeOrder" },
    adapter,
    candidates: candidates(),
    gaps: [{ code: "dynamic-import", detail: "import(name) cannot be resolved from source.", anchors: [anchor("src/orders.ts", 40)] }],
    ...overrides,
  };
}

export const inventory = () => sealBoundaryInventory(inventoryBody());
export const byKind = (sealed, kind, extra = () => true) => sealed.candidates.find((candidate) => candidate.coordinate.kind === kind && extra(candidate));

export const mechanisms = { module: "module-loader", network: "dns-gateway", clock: "runtime-clock", random: "runtime-random", process: "process-input", storage: "engine-container", filesystem: "filesystem-overlay" };
export const answer = (value) => ({ mode: "async", outcomes: [{ kind: "return", value, committed: false, ticks: 0 }] });

export function validPlan(sealed = inventory()) {
  const exact = (kind) => byKind(sealed, kind, (candidate) => candidate.completeness === "exact");
  return {
    kind: "WorldsWorldPlan", version: 1, inventoryDigest: sealed.digest,
    inputs: { arguments: [{ sku: "A-1" }], argv: [], env: { API_KEY: "test-key" }, stdin: null, files: [{ path: "config/app.json", content: "{}" }] },
    cuts: [
      { candidateId: exact("module").id, operations: ["query", "insert"], capabilities: ["respond"], controlId: "db" },
      { candidateId: exact("network").id, operations: ["POST /v1/charges"], capabilities: ["respond", "fail"], controlId: "stripe" },
      { candidateId: exact("clock").id, operations: ["now"], capabilities: ["time"], controlId: null },
      { candidateId: exact("random").id, operations: ["next"], capabilities: ["seed"], controlId: null },
      { candidateId: exact("process").id, operations: ["read"], capabilities: ["supply"], controlId: null },
      { candidateId: exact("storage").id, operations: ["connect"], capabilities: ["seed"], controlId: null },
      { candidateId: exact("filesystem").id, operations: ["read"], capabilities: ["supply"], controlId: null },
    ],
    controls: { schemaVersion: 1, ports: [{ id: "db", kind: "boundary", operations: { query: answer([]), insert: answer({ id: 1 }) } }] },
    networkModels: [{ id: "stripe", kind: "state-machine", reference: `sha256:${"e".repeat(64)}` }],
    clock: { start: "2026-01-01T00:00:00Z", stepMs: 0 },
    randomSeed: 42,
  };
}
