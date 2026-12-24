import test from "node:test";
import assert from "node:assert/strict";
import { assuranceDigest } from "../src/assurance-json.mjs";
import { sealBoundaryInventory } from "../src/boundary-inventory.mjs";
import { sealWorldExecutionReceipt } from "../src/world-receipt.mjs";
import { admitNetworkWorldPlan } from "../src/network-world.mjs";
import { composeWorldTiers, networkTier } from "../src/world-composition.mjs";
import { admitComposedWorld } from "../src/composed-world.mjs";
import {
  admitServiceWorld, serviceInstanceDigest, serviceWorldDifferences, serviceWorldInputJsonSchema, validateServiceWorldExecution, SERVICE_WORLD_LIMITS,
} from "../src/service-world.mjs";

const digest = (letter) => `sha256:${letter.repeat(64)}`;
const source = { repository: "repo", revision: "a".repeat(40) };
const anchor = (line) => ({ path: "server.py", startLine: line, endLine: line, sourceDigest: digest("3") });
const candidate = (coordinate, line, operations, capabilities, tier = "process") => ({ tier, coordinate, anchors: [anchor(line)], operations, capabilities, completeness: "exact", openFindings: [] });
const processInventory = (entry = "server.py") => sealBoundaryInventory({ source, entry: { path: entry, symbol: null }, adapter: { id: "process-world", version: "1.0.0", implementationDigest: digest("1"), conformanceDigest: digest("2") }, gaps: [],
  candidates: [
    candidate({ kind: "process", channel: "env", name: "GREETING" }, 2, ["os.environ"], ["supply"]),
    candidate({ kind: "process", channel: "argv", name: null }, 3, ["sys.argv"], ["supply"]),
    candidate({ kind: "process", channel: "stdout", name: null }, 4, ["print"], ["observe"]),
    candidate({ kind: "clock", source: "wall" }, 5, ["datetime.now"], ["supply"]),
    candidate({ kind: "random", source: "secure" }, 6, ["uuid.uuid4"], ["supply"]),
  ] });
const networkInventory = (entry = "server.py") => sealBoundaryInventory({ source, entry: { path: entry, symbol: null }, adapter: { id: "network-discovery", version: "1", implementationDigest: digest("4"), conformanceDigest: digest("5") }, gaps: [],
  candidates: [candidate({ kind: "network", protocol: "https", authority: "api.rates.example.com:443" }, 7, ["/v1/rates"], ["observe", "respond"], "network")] });
const mechanisms = { process: "process-input", clock: "preload-clock", random: "preload-random" };
const id = (inventory, kind, channel) => inventory.candidates.find((item) => item.coordinate.kind === kind && (channel === undefined || item.coordinate.channel === channel)).id;
const processPlan = (inventory, { clock = { start: "2024-01-01T00:00:00.000Z", stepMs: 0 }, extra = [] } = {}) => ({ kind: "WorldsWorldPlan", version: 1, inventoryDigest: inventory.digest,
  inputs: { arguments: [], argv: [], env: { GREETING: "hi" }, stdin: null, files: [] },
  cuts: [
    { candidateId: id(inventory, "process", "env"), operations: ["os.environ"], capabilities: ["supply"], controlId: null },
    ...(clock ? [{ candidateId: id(inventory, "clock"), operations: ["datetime.now"], capabilities: ["supply"], controlId: null }] : []),
    { candidateId: id(inventory, "random"), operations: ["uuid.uuid4"], capabilities: ["supply"], controlId: null }, ...extra,
  ], controls: null, networkModels: [], clock, randomSeed: 7 });
const networkPlan = (inventory) => ({ kind: "WorldsWorldPlan", version: 1, inventoryDigest: inventory.digest, inputs: { arguments: [], argv: [], env: {}, stdin: null, files: [] },
  cuts: [{ candidateId: inventory.candidates[0].id, operations: ["/v1/rates"], capabilities: ["respond"], controlId: "rates" }], controls: null, networkModels: [{ id: "rates", kind: "state-machine", reference: digest("9") }], clock: null, randomSeed: null });
const requestClock = ["2024-03-01T09:00:00.000Z", null];

function run({ instances } = {}) {
  const pInventory = processInventory(), nInventory = networkInventory();
  const pPlan = processPlan(pInventory), nPlan = networkPlan(nInventory);
  const admission = admitServiceWorld({ process: { inventory: pInventory, plan: pPlan, mechanisms }, requestClock, tiers: [networkTier({ inventory: nInventory, plan: nPlan })] });
  const nAdmission = admitNetworkWorldPlan(nPlan, nInventory);
  const cut = (candidateId, mechanism, calls, evidence) => ({ candidateId, mechanism, basis: "synthetic", calibration: null, installed: true, calls, unused: [], unexpected: [], evidenceDigest: digest(evidence) });
  const processReceipt = sealWorldExecutionReceipt({ planDigest: admission.process.planDigest, inventoryDigest: pInventory.digest, adapter: pInventory.adapter,
    cuts: [cut(id(pInventory, "process", "env"), "process-input", 1, "6"), cut(id(pInventory, "clock"), "preload-clock", 3, "7"), cut(id(pInventory, "random"), "preload-random", 2, "8")],
    escapes: [{ coordinate: { kind: "filesystem", path: "/tmp/cache", access: "write" }, disposition: "uncontrolled", attempts: 1, evidenceDigest: digest("e") }] }, admission.process);
  const networkReceipt = sealWorldExecutionReceipt({ planDigest: nAdmission.planDigest, inventoryDigest: nInventory.digest, adapter: nInventory.adapter,
    cuts: [{ candidateId: nInventory.candidates[0].id, mechanism: "dns-gateway", basis: "synthetic", calibration: null, installed: true, calls: 2, unused: [], unexpected: [], evidenceDigest: digest("7") }], escapes: [] }, nAdmission);
  const output = { status: 200, body: { greeting: "hi", at: "2024-03-01T09:00:00Z" } };
  const observation = { outputDigest: assuranceDigest(output), writes: [{ path: "/tmp/cache", change: "added", digest: digest("f"), bytes: 2, content: "ok" }] };
  const observationDigest = assuranceDigest(observation);
  const instance = { observationDigest, outsideDigest: digest("b") };
  const segment = (phase, index, clock, wallAnswers) => ({ phase, index, clock, wallReads: wallAnswers, wallAnswers, monotonicReads: 0, monotonicAnswers: 0, randomCalls: 1, randomBytes: 16 });
  const serviceWorld = { kind: "WorldsServiceWorldEvidence", version: 1, admissionDigest: admission.digest, inventory: pInventory, plan: admission.process.plan, mechanisms, requestClock,
    receipt: processReceipt, observation, observationDigest, segments: [segment("startup", null, null, 1), segment("request", 0, requestClock[0], 1), segment("request", 1, null, 1)],
    control: { loads: 1, wallReads: 3, monotonicReads: 4, randomCalls: 3, randomBytes: 48, randomDeviceOpens: 0, runtimeLoads: 0, wallAnswers: 3, monotonicAnswers: 0, runtimeRandomLoads: 0, runtimeRandomDraws: 0, runtimeRandomAnswers: 0 },
    instances: instances ?? [{ ...instance, digest: serviceInstanceDigest(instance) }, { ...instance, digest: serviceInstanceDigest(instance) }],
    receipts: [{ tier: "network", planDigest: nAdmission.planDigest, digest: networkReceipt.digest }, { tier: "process", planDigest: admission.process.planDigest, digest: processReceipt.digest }].reverse() };
  const execution = { outputDigest: observation.outputDigest, serviceWorld,
    networkWorld: { kind: "WorldsNetworkWorldEvidence", version: 1, admittedDigest: digest("a"), planDigest: nAdmission.planDigest, inventoryDigest: nInventory.digest,
      routes: [{ cutId: nInventory.candidates[0].id, authority: "api.rates.example.com:443", protocol: "https", model: "state-machine", artifactDigest: digest("9") }],
      trust: { kind: "WorldsNetworkTrustInjection", version: 1, runtime: "python", mechanisms: ["SSL_CERT_FILE"], systemStores: [], findings: [], digest: digest("d") }, receipt: networkReceipt, gatewayLogDigest: digest("c") } };
  return { execution, pInventory, pPlan, nInventory, nPlan, admission };
}

test("one admission binds a service's process world, its request clock and its network world; one receipt set carries both receipts", () => {
  const { execution, nPlan, nInventory, admission } = run();
  assert.deepEqual(admission.body.tiers.map((tier) => tier.tier), ["process", "network"]);
  assert.deepEqual(admission.body.clock, { mode: "frozen", requestClock });
  assert.equal(admission.body.instances, 2);
  const verified = validateServiceWorldExecution(execution, { networkPlan: nPlan, networkInventory: nInventory, now: 0 });
  assert.equal(verified.admission.digest, admission.digest);
  assert.deepEqual(verified.receipts.map((receipt) => receipt.tier), ["process", "network"]);
  assert.deepEqual(verified.segments.map((segment) => [segment.phase, segment.clock, segment.wallAnswers]), [["startup", null, 1], ["request", requestClock[0], 1], ["request", null, 1]]);
  assert.deepEqual(verified.gaps.map((gap) => [gap.tier, gap.code]), [["process", "uncontrolled-filesystem"]]);
  assert.match(verified.gaps[0].detail, /1 filesystem access that no admitted cut controlled/);
});

test("a service world supplies no argv or stdin and observes no output streams", () => {
  const inventory = processInventory();
  const argvCut = { candidateId: id(inventory, "process", "argv"), operations: ["sys.argv"], capabilities: ["supply"], controlId: null };
  const argvPlan = processPlan(inventory, { extra: [argvCut] });
  argvPlan.inputs.argv = ["--port", "80"];
  assert.throws(() => admitServiceWorld({ process: { inventory, plan: argvPlan, mechanisms }, requestClock: [null] }), /supplies no argv/);
  const stdoutPlan = processPlan(inventory, { extra: [{ candidateId: id(inventory, "process", "stdout"), operations: ["print"], capabilities: ["observe"], controlId: null }] });
  assert.throws(() => admitServiceWorld({ process: { inventory, plan: stdoutPlan, mechanisms }, requestClock: [null] }), /not stdout/);
  const schema = serviceWorldInputJsonSchema(inventory, mechanisms, { requests: 2 });
  const offered = schema.properties.plan.properties.cuts.items.anyOf.map((item) => item.properties.candidateId.enum[0]);
  assert.deepEqual(offered.sort(), [id(inventory, "process", "env"), id(inventory, "clock"), id(inventory, "random")].sort());
  assert.equal(schema.properties.requestClock.minItems, 2);
  assert.equal(schema.properties.requestClock.maxItems, 2);
});

test("the request clock needs a wall clock cut, never goes back and never precedes the world's clock start", () => {
  const inventory = processInventory();
  assert.throws(() => admitServiceWorld({ process: { inventory, plan: processPlan(inventory, { clock: null }), mechanisms }, requestClock: ["2024-03-01T00:00:00.000Z"] }), /cuts the wall clock/);
  const plan = processPlan(inventory);
  assert.throws(() => admitServiceWorld({ process: { inventory, plan, mechanisms }, requestClock: ["2024-03-01T00:00:00.000Z", "2024-02-01T00:00:00.000Z"] }), /never goes back/);
  assert.throws(() => admitServiceWorld({ process: { inventory, plan, mechanisms }, requestClock: ["2023-12-31T00:00:00.000Z"] }), /never goes back/);
  assert.throws(() => admitServiceWorld({ process: { inventory, plan, mechanisms }, requestClock: ["tomorrow"] }), /UTC ISO/);
  assert.throws(() => admitServiceWorld({ process: { inventory, plan, mechanisms }, requestClock: [] }), /one to 16/);
  assert.throws(() => admitServiceWorld({ process: { inventory, plan, mechanisms }, requestClock: Array(SERVICE_WORLD_LIMITS.requests + 1).fill(null) }), /one to 16/);
  const stepped = admitServiceWorld({ process: { inventory, plan: processPlan(inventory, { clock: { start: "2024-01-01T00:00:00.000Z", stepMs: 10 } }), mechanisms }, requestClock: [null] });
  assert.equal(stepped.body.clock.mode, "stepped");
});

test("disagreeing instances, a borrowed admission, a missing tier or a different receipt set are refused", () => {
  const { execution, nPlan, nInventory } = run();
  const context = { networkPlan: nPlan, networkInventory: nInventory };
  const other = { observationDigest: digest("0"), outsideDigest: digest("b") };
  const [first] = execution.serviceWorld.instances;
  assert.throws(() => validateServiceWorldExecution({ ...execution, serviceWorld: { ...execution.serviceWorld, instances: [first, { ...other, digest: serviceInstanceDigest(other) }] } }, context), /disagree/);
  assert.throws(() => validateServiceWorldExecution({ ...execution, serviceWorld: { ...execution.serviceWorld, instances: [first] } }, context), /2 fresh instances/);
  assert.throws(() => validateServiceWorldExecution({ ...execution, serviceWorld: { ...execution.serviceWorld, admissionDigest: digest("0") } }, context), /different admission/);
  assert.throws(() => validateServiceWorldExecution(execution, {}), /asked for and run/);
  assert.throws(() => validateServiceWorldExecution({ ...execution, serviceWorld: { ...execution.serviceWorld, receipts: execution.serviceWorld.receipts.slice(0, 1) } }, context), /exactly its tiers/);
  assert.throws(() => validateServiceWorldExecution({ ...execution, outputDigest: digest("0") }, context), /output differs/);
  const segments = structuredClone(execution.serviceWorld.segments); segments[1].clock = null;
  assert.throws(() => validateServiceWorldExecution({ ...execution, serviceWorld: { ...execution.serviceWorld, segments } }, context), /different clock/);
  const inflated = structuredClone(execution.serviceWorld.segments); inflated[2].wallAnswers = 99;
  assert.throws(() => validateServiceWorldExecution({ ...execution, serviceWorld: { ...execution.serviceWorld, segments: inflated } }, context), /more wallAnswers/);
});

test("differences between two instances are named by JSON path, writes by file", () => {
  const left = { output: { status: 200, steps: [{ body: { id: "a", at: 1 } }] }, writes: [{ path: "/app/a.json", digest: digest("1") }], outside: { network: [{ calls: 1 }] } };
  const right = { output: { status: 200, steps: [{ body: { id: "b", at: 1 } }] }, writes: [{ path: "/app/a.json", digest: digest("2") }, { path: "/tmp/x", digest: digest("3") }], outside: { network: [{ calls: 2 }] } };
  assert.deepEqual(serviceWorldDifferences(left, right), ["output.steps[0].body.id", "outside.network[0].calls", "writes[/app/a.json].digest", "writes[/tmp/x]"]);
  assert.deepEqual(serviceWorldDifferences(left, structuredClone(left)), []);
});

test("generic composition orders tiers process first and the rest by name, and keeps the composed-world digest", () => {
  const pInventory = processInventory(), nInventory = networkInventory();
  const storage = sealBoundaryInventory({ source, entry: { path: "server.py", symbol: null }, adapter: { id: "storage-discovery", version: "1", implementationDigest: digest("6"), conformanceDigest: digest("7") }, gaps: [],
    candidates: [candidate({ kind: "storage", engine: "postgres", dsnEnv: "DATABASE_URL" }, 8, ["connect"], ["respond"], "storage")] });
  const admit = (inventory) => () => ({ planDigest: digest("8"), inventoryDigest: inventory.digest, adapter: inventory.adapter });
  const composition = composeWorldTiers([{ tier: "process", inventory: pInventory, admit: admit(pInventory) }, { tier: "storage", inventory: storage, admit: admit(storage) }, { tier: "network", inventory: nInventory, admit: admit(nInventory) }]);
  assert.deepEqual(composition.tiers.map((tier) => tier.tier), ["process", "network", "storage"]);
  // Another tier can lead (a module tier and its peers); the rest still follow by name.
  assert.deepEqual(composeWorldTiers([{ tier: "storage", inventory: storage, admit: admit(storage) }, { tier: "process", inventory: pInventory, admit: admit(pInventory) }]).tiers.map((tier) => tier.tier), ["storage", "process"]);
  assert.throws(() => composeWorldTiers([{ tier: "process", inventory: pInventory, admit: admit(pInventory) }, { tier: "process", inventory: pInventory, admit: admit(pInventory) }]), /process tier twice/);
  assert.throws(() => composeWorldTiers([{ tier: "process", inventory: pInventory, admit: admit(pInventory) }, { tier: "storage", inventory: nInventory, admit: admit(nInventory) }]), /only its own boundaries/);
  assert.throws(() => composeWorldTiers([{ tier: "process", inventory: pInventory, admit: admit(nInventory) }]), /different inventory/);
  // The CLI composed world keeps its admission body shape on the generic composition.
  const cliInventory = sealBoundaryInventory({ source, entry: { path: "server.py", symbol: null }, adapter: pInventory.adapter, gaps: [], candidates: [candidate({ kind: "process", channel: "stdout", name: null }, 4, ["print"], ["observe"])] });
  const composed = admitComposedWorld({ process: { inventory: cliInventory, plan: { kind: "WorldsWorldPlan", version: 1, inventoryDigest: cliInventory.digest, inputs: { arguments: [], argv: [], env: {}, stdin: null, files: [] }, cuts: [], controls: null, networkModels: [], clock: null, randomSeed: null }, mechanisms },
    network: { inventory: nInventory, plan: networkPlan(nInventory) } });
  assert.deepEqual(Object.keys(composed.body).sort(), ["entry", "kind", "source", "tiers", "version"]);
});

test("a variable one tier binds is set by no other tier, whichever tiers the world has", () => {
  const pInventory = processInventory(), nInventory = networkInventory();
  const admit = (inventory) => () => ({ planDigest: digest("8"), inventoryDigest: inventory.digest, adapter: inventory.adapter });
  const binder = { tier: "network", inventory: nInventory, admit: admit(nInventory), binds: () => [{ key: "RATES_URL", what: "to its stand-in" }] };
  assert.throws(() => composeWorldTiers([{ tier: "process", inventory: pInventory, admit: admit(pInventory), sets: () => ["RATES_URL"] }, binder]), /The process world sets RATES_URL, which the network world binds to its stand-in/);
  assert.equal(composeWorldTiers([{ tier: "process", inventory: pInventory, admit: admit(pInventory), sets: () => ["OTHER"] }, binder]).tiers.length, 2);
});

test("a service world composes its storage world as one more tier, whose DSN no other tier may set", async () => {
  const { storageTier } = await import("../src/world-composition.mjs");
  const pInventory = processInventory();
  const sInventory = sealBoundaryInventory({ source, entry: { path: "server.py", symbol: null }, adapter: { id: "storage-discovery", version: "1", implementationDigest: digest("e"), conformanceDigest: digest("f") }, gaps: [],
    candidates: [{ tier: "storage", coordinate: { kind: "storage", engine: "postgres", dsnEnv: "GREETING" }, anchors: [anchor(9)], operations: ["*"], capabilities: ["observe", "seed"], completeness: "exact", openFindings: [] }] });
  const storageWorld = (inventory) => ({ inventory, plan: { kind: "WorldsWorldPlan", version: 1, inventoryDigest: inventory.digest, inputs: { arguments: [], argv: [], env: {}, stdin: null, files: [] },
    cuts: [{ candidateId: inventory.candidates[0].id, operations: ["*"], capabilities: ["observe"], controlId: null }], controls: null, networkModels: [], clock: null, randomSeed: null }, datasets: { [inventory.candidates[0].id]: { kind: "sql-rows", tables: [] } } });
  // The process plan supplies GREETING, which this storage cut binds: refused.
  assert.throws(() => admitServiceWorld({ process: { inventory: pInventory, plan: processPlan(pInventory), mechanisms }, requestClock, tiers: [storageTier(storageWorld(sInventory))] }), /The process world sets GREETING, which the storage world binds to its engine/);
  const dbInventory = sealBoundaryInventory({ ...{ source, entry: { path: "server.py", symbol: null }, adapter: sInventory.adapter, gaps: [] },
    candidates: [{ ...sInventory.candidates[0], id: undefined, coordinate: { kind: "storage", engine: "postgres", dsnEnv: "DATABASE_URL" } }].map(({ id: _id, ...candidate }) => candidate) });
  const admission = admitServiceWorld({ process: { inventory: pInventory, plan: processPlan(pInventory), mechanisms }, requestClock, tiers: [storageTier(storageWorld(dbInventory))] });
  assert.deepEqual(admission.body.tiers.map((tier) => tier.tier), ["process", "storage"]);
  assert.match(admission.body.tiers[1].admittedDigest, /^sha256:/);
});
