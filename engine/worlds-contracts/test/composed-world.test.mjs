import test from "node:test";
import assert from "node:assert/strict";
import { assuranceDigest } from "../src/assurance-json.mjs";
import { sealBoundaryInventory } from "../src/boundary-inventory.mjs";
import { sealWorldExecutionReceipt } from "../src/world-receipt.mjs";
import { admitProcessWorldPlan } from "../src/process-world.mjs";
import { admitNetworkWorldPlan } from "../src/network-world.mjs";
import { admitComposedWorld, composedWorldEvidence, validateComposedWorldEvidence } from "../src/composed-world.mjs";

const digest = (letter) => `sha256:${letter.repeat(64)}`;
const source = { repository: "repo", revision: "a".repeat(40) };
const anchor = (line) => ({ path: "cli.py", startLine: line, endLine: line, sourceDigest: digest("3") });
const processInventory = (entry = "cli.py") => sealBoundaryInventory({ source, entry: { path: entry, symbol: null }, adapter: { id: "process-world", version: "1.0.0", implementationDigest: digest("1"), conformanceDigest: digest("2") }, gaps: [],
  candidates: [{ tier: "process", coordinate: { kind: "process", channel: "stdout", name: null }, anchors: [anchor(2)], operations: ["write"], capabilities: ["observe"], completeness: "exact", openFindings: [] }] });
const networkInventory = (entry = "cli.py") => sealBoundaryInventory({ source, entry: { path: entry, symbol: null }, adapter: { id: "network-discovery", version: "1", implementationDigest: digest("4"), conformanceDigest: digest("5") }, gaps: [],
  candidates: [{ tier: "network", coordinate: { kind: "network", protocol: "https", authority: "api.rates.example.com:443" }, anchors: [anchor(3)], operations: ["/v1/rates"], capabilities: ["observe", "respond"], completeness: "exact", openFindings: [] }] });
const mechanisms = { process: "process-input" };
const processPlan = (inventory) => ({ kind: "WorldsWorldPlan", version: 1, inventoryDigest: inventory.digest, inputs: { arguments: [], argv: [], env: {}, stdin: null, files: [] },
  cuts: [{ candidateId: inventory.candidates[0].id, operations: ["write"], capabilities: ["observe"], controlId: null }], controls: null, networkModels: [], clock: null, randomSeed: null });
const networkPlan = (inventory) => ({ kind: "WorldsWorldPlan", version: 1, inventoryDigest: inventory.digest, inputs: { arguments: [], argv: [], env: {}, stdin: null, files: [] },
  cuts: [{ candidateId: inventory.candidates[0].id, operations: ["/v1/rates"], capabilities: ["respond"], controlId: "rates" }], controls: null, networkModels: [{ id: "rates", kind: "state-machine", reference: digest("9") }], clock: null, randomSeed: null });

function run() {
  const pInventory = processInventory(), nInventory = networkInventory();
  const pPlan = processPlan(pInventory), nPlan = networkPlan(nInventory);
  const admission = admitComposedWorld({ process: { inventory: pInventory, plan: pPlan, mechanisms }, network: { inventory: nInventory, plan: nPlan } });
  const pAdmission = admitProcessWorldPlan(pPlan, pInventory, mechanisms), nAdmission = admitNetworkWorldPlan(nPlan, nInventory);
  const processReceipt = sealWorldExecutionReceipt({ planDigest: pAdmission.planDigest, inventoryDigest: pInventory.digest, adapter: pInventory.adapter,
    cuts: [{ candidateId: pInventory.candidates[0].id, mechanism: "process-input", basis: "live", calibration: null, installed: true, calls: 1, unused: [], unexpected: [], evidenceDigest: digest("6") }],
    escapes: [{ coordinate: { kind: "clock", source: "wall" }, disposition: "uncontrolled", attempts: 1, evidenceDigest: null }] }, pAdmission);
  const networkReceipt = sealWorldExecutionReceipt({ planDigest: nAdmission.planDigest, inventoryDigest: nInventory.digest, adapter: nInventory.adapter,
    cuts: [{ candidateId: nInventory.candidates[0].id, mechanism: "dns-gateway", basis: "synthetic", calibration: null, installed: true, calls: 1, unused: [], unexpected: [], evidenceDigest: digest("7") }],
    escapes: [{ coordinate: { kind: "network", protocol: "tls", authority: "telemetry.example.io:443" }, disposition: "denied", attempts: 2, evidenceDigest: digest("8") }] }, nAdmission);
  const observation = { exitCode: 0, stdout: "1.1\n", stderr: "", writes: [] };
  const execution = {
    processWorld: { kind: "WorldsProcessWorldEvidence", version: 1, inventory: pInventory, plan: pPlan, mechanisms, receipt: processReceipt, observation, observationDigest: assuranceDigest(observation), control: null },
    networkWorld: { kind: "WorldsNetworkWorldEvidence", version: 1, admittedDigest: digest("a"), planDigest: nAdmission.planDigest, inventoryDigest: nInventory.digest,
      routes: [{ cutId: nInventory.candidates[0].id, authority: "api.rates.example.com:443", protocol: "https", model: "state-machine", artifactDigest: digest("9") }],
      trust: { kind: "WorldsNetworkTrustInjection", version: 1, runtime: "python", mechanisms: ["SSL_CERT_FILE"], systemStores: [], findings: [], digest: digest("d") }, receipt: networkReceipt, gatewayLogDigest: digest("c") },
    world: composedWorldEvidence({ admission, processReceipt, networkReceipt }),
  };
  return { execution, nPlan, nInventory, pInventory, pPlan, admission };
}

test("one admission binds a process world and a network world of the same entry, and one receipt set carries both", () => {
  const { execution, nPlan, nInventory, admission } = run();
  assert.deepEqual(admission.body.tiers.map((tier) => tier.tier), ["process", "network"]);
  const validated = validateComposedWorldEvidence(execution, { networkPlan: nPlan, networkInventory: nInventory, now: 0 });
  assert.equal(validated.admission.digest, admission.digest);
  assert.deepEqual(validated.receipts.map((receipt) => receipt.tier), ["process", "network"]);
  // An escape in either tier is a gap.
  assert.deepEqual(validated.gaps.map((gap) => [gap.tier, gap.code]), [["process", "uncontrolled-clock"], ["network", "network-escape"]]);
});

test("tiers of different entries, a mixed inventory or a borrowed receipt set are refused", () => {
  const { execution, nPlan, nInventory, pInventory, pPlan } = run();
  const other = networkInventory("other.py");
  assert.throws(() => admitComposedWorld({ process: { inventory: pInventory, plan: pPlan, mechanisms }, network: { inventory: other, plan: networkPlan(other) } }), /different entries/);
  assert.throws(() => admitComposedWorld({ process: { inventory: nInventory, plan: nPlan, mechanisms }, network: { inventory: nInventory, plan: nPlan } }), /only its own boundaries/);
  assert.throws(() => validateComposedWorldEvidence({ ...execution, world: { ...execution.world, admissionDigest: digest("0") } }, { networkPlan: nPlan, networkInventory: nInventory }), /different admission/);
  assert.throws(() => validateComposedWorldEvidence({ ...execution, world: { ...execution.world, receipts: [...execution.world.receipts].reverse() } }, { networkPlan: nPlan, networkInventory: nInventory }), /exactly its tiers/);
  const { world: _world, ...withoutSet } = execution;
  assert.throws(() => validateComposedWorldEvidence(withoutSet, { networkPlan: nPlan, networkInventory: nInventory }), /receipt set/);
});

import { STORAGE_ENGINE_PROFILES, admitStorageWorld, storageProfileBasis } from "../src/storage-world.mjs";

function storageRun({ processEnv = {} } = {}) {
  const pInventory = processInventory();
  const sInventory = sealBoundaryInventory({ source, entry: { path: "cli.py", symbol: null }, adapter: { id: "storage-discovery", version: "1", implementationDigest: digest("e"), conformanceDigest: digest("f") }, gaps: [],
    candidates: [{ tier: "storage", coordinate: { kind: "storage", engine: "postgres", dsnEnv: "DATABASE_URL" }, anchors: [anchor(4)], operations: ["*"], capabilities: ["observe", "seed"], completeness: "exact", openFindings: [] }] });
  const pPlan = { ...processPlan(pInventory), inputs: { arguments: [], argv: [], env: processEnv, stdin: null, files: [] } };
  const sPlan = { kind: "WorldsWorldPlan", version: 1, inventoryDigest: sInventory.digest, inputs: { arguments: [], argv: [], env: {}, stdin: null, files: [] },
    cuts: [{ candidateId: sInventory.candidates[0].id, operations: ["*"], capabilities: ["observe"], controlId: null }], controls: null, networkModels: [], clock: null, randomSeed: null };
  const storageWorld = { inventory: sInventory, plan: sPlan, datasets: { [sInventory.candidates[0].id]: { kind: "sql-rows", tables: [] } } };
  return { pInventory, pPlan, storageWorld };
}

test("a process world composes with a storage world alone, and with a network and a storage world", () => {
  const { pInventory, pPlan, storageWorld } = storageRun();
  const admission = admitComposedWorld({ process: { inventory: pInventory, plan: pPlan, mechanisms }, storage: storageWorld });
  assert.deepEqual(admission.body.tiers.map((tier) => tier.tier), ["process", "storage"]);
  assert.equal(admission.network, null);
  assert.equal(admission.body.tiers[1].admittedDigest, admitStorageWorld(storageWorld).digest);
  const nInventory = networkInventory();
  const all = admitComposedWorld({ process: { inventory: pInventory, plan: pPlan, mechanisms }, network: { inventory: nInventory, plan: networkPlan(nInventory) }, storage: storageWorld });
  assert.deepEqual(all.body.tiers.map((tier) => tier.tier), ["process", "network", "storage"]);
  // Without a storage tier the admission is exactly what it was before storage worlds existed.
  const { admission: before } = run();
  assert.deepEqual(before.body.tiers.map((tier) => tier.tier), ["process", "network"]);
  assert.throws(() => admitComposedWorld({ process: { inventory: pInventory, plan: pPlan, mechanisms } }), /network or storage world/);
});

test("the process tier cannot supply the variable a storage cut binds", () => {
  const { pInventory, storageWorld } = storageRun();
  const envInventory = sealBoundaryInventory({ source, entry: { path: "cli.py", symbol: null }, adapter: pInventory.adapter, gaps: [],
    candidates: [{ tier: "process", coordinate: { kind: "process", channel: "env", name: "DATABASE_URL" }, anchors: [anchor(5)], operations: ["read"], capabilities: ["supply"], completeness: "exact", openFindings: [] }] });
  const plan = { kind: "WorldsWorldPlan", version: 1, inventoryDigest: envInventory.digest, inputs: { arguments: [], argv: [], env: { DATABASE_URL: "postgres://prod.example.com/app" }, stdin: null, files: [] },
    cuts: [{ candidateId: envInventory.candidates[0].id, operations: ["read"], capabilities: ["supply"], controlId: null }], controls: null, networkModels: [], clock: null, randomSeed: null };
  assert.throws(() => admitComposedWorld({ process: { inventory: envInventory, plan, mechanisms }, storage: storageWorld }), /sets DATABASE_URL, which the storage world binds/);
});

test("a composed run with a storage tier is re-admitted with its storage receipt in the set", () => {
  const { pInventory, pPlan, storageWorld } = storageRun();
  const admission = admitComposedWorld({ process: { inventory: pInventory, plan: pPlan, mechanisms }, storage: storageWorld });
  const pAdmission = admitProcessWorldPlan(pPlan, pInventory, mechanisms);
  const processReceipt = sealWorldExecutionReceipt({ planDigest: pAdmission.planDigest, inventoryDigest: pInventory.digest, adapter: pInventory.adapter,
    cuts: [{ candidateId: pInventory.candidates[0].id, mechanism: "process-input", basis: "live", calibration: null, installed: true, calls: 1, unused: [], unexpected: [], evidenceDigest: digest("6") }], escapes: [] }, pAdmission);
  const profile = { ...STORAGE_ENGINE_PROFILES.find((item) => item.id === "postgres-18") };
  const schema = { kind: "sql", tables: [{ name: "rates", columns: [{ name: "id", type: "integer", nullable: false, hasDefault: true, generated: false }] }] };
  const engine = { cutId: storageWorld.inventory.candidates[0].id, engine: "postgres", profile, declared: null, match: "default", binding: { env: ["DATABASE_URL"], hosts: ["db"] },
    schema: { tool: "sql-files", applier: "engine-client", migrationsDigest: digest("1"), digest: assuranceDigest(schema), definition: schema }, seed: { datasetDigest: assuranceDigest({ kind: "sql-rows", tables: [] }), records: 0 },
    runs: [0, 1].map(() => ({ startDigest: digest("2"), finalDigest: digest("2"), commands: 3, commandsDigest: digest("3"), diff: { added: 0, removed: 0, groups: [] } })), observation: "commands", clock: null };
  const storage = admitStorageWorld(storageWorld);
  const storageReceipt = sealWorldExecutionReceipt({ planDigest: storage.admission.planDigest, inventoryDigest: storage.admission.inventoryDigest, adapter: storage.admission.adapter,
    cuts: [{ candidateId: engine.cutId, mechanism: "engine-container", basis: storageProfileBasis(profile), calibration: null, installed: true, calls: 3, unused: [], unexpected: [], evidenceDigest: assuranceDigest(engine) }], escapes: [] }, storage.admission);
  const observation = { exitCode: 0, stdout: "1.1\n", stderr: "", writes: [] };
  const execution = {
    processWorld: { kind: "WorldsProcessWorldEvidence", version: 1, inventory: pInventory, plan: pPlan, mechanisms, receipt: processReceipt, observation, observationDigest: assuranceDigest(observation), control: null },
    storageWorld: { kind: "WorldsStorageWorldEvidence", version: 1, admittedDigest: storage.digest, planDigest: storage.admission.planDigest, inventoryDigest: storage.admission.inventoryDigest, engines: [engine], receipt: storageReceipt, logDigest: digest("4") },
    world: composedWorldEvidence({ admission, processReceipt, storageReceipt }),
  };
  const validated = validateComposedWorldEvidence(execution, { storageWorld, now: 0 });
  assert.deepEqual(validated.receipts.map((receipt) => receipt.tier), ["process", "storage"]);
  assert.equal(validated.network, null);
  assert.equal(validated.storage.engines[0].profile.id, "postgres-18");
  assert.throws(() => validateComposedWorldEvidence({ ...execution, storageWorld: undefined }, { storageWorld }), /storage world it ran/);
  assert.throws(() => validateComposedWorldEvidence({ ...execution, world: { ...execution.world, receipts: execution.world.receipts.slice(0, 1) } }, { storageWorld }), /exactly its tiers/);
});

test("the process tier cannot supply a key the network tier binds to its stand-in", () => {
  const envAnchor = anchor(4);
  const pInventory = sealBoundaryInventory({ source, entry: { path: "cli.py", symbol: null }, adapter: { id: "process-world", version: "1.0.0", implementationDigest: digest("1"), conformanceDigest: digest("2") }, gaps: [],
    candidates: [{ tier: "process", coordinate: { kind: "process", channel: "env", name: "RATES_URL" }, anchors: [envAnchor], operations: ["read"], capabilities: ["supply"], completeness: "exact", openFindings: [] }] });
  const pPlan = { ...processPlan(pInventory), inputs: { arguments: [], argv: [], env: { RATES_URL: "https://elsewhere.example.com" }, stdin: null, files: [] }, cuts: [{ candidateId: pInventory.candidates[0].id, operations: ["read"], capabilities: ["supply"], controlId: null }] };
  const nInventory = sealBoundaryInventory({ source, entry: { path: "cli.py", symbol: null }, adapter: { id: "network-discovery", version: "1", implementationDigest: digest("4"), conformanceDigest: digest("5") }, gaps: [],
    candidates: [{ tier: "network", coordinate: { kind: "network", protocol: "https", authority: "rates-url.env.worlds.invalid:443" }, anchors: [envAnchor], operations: ["/*"], capabilities: ["observe", "respond"], completeness: "exact", openFindings: [],
      bindings: [{ source: "env", key: "RATES_URL", value: "https://rates-url.env.worlds.invalid" }] }] });
  const nPlan = { ...networkPlan(nInventory), cuts: [{ candidateId: nInventory.candidates[0].id, operations: ["/*"], capabilities: ["respond"], controlId: "rates" }] };
  assert.throws(() => admitComposedWorld({ process: { inventory: pInventory, plan: pPlan, mechanisms }, network: { inventory: nInventory, plan: nPlan } }), /The process world sets RATES_URL/);
  const unsupplied = { ...pPlan, inputs: { ...pPlan.inputs, env: {} }, cuts: [] };
  assert.ok(admitComposedWorld({ process: { inventory: pInventory, plan: unsupplied, mechanisms }, network: { inventory: nInventory, plan: nPlan } }).digest);
});
