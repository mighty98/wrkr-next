import test from "node:test";
import assert from "node:assert/strict";
import { sealBoundaryInventory } from "../src/boundary-inventory.mjs";
import {
  admitModuleWorldPlan, createModuleAdapterRegistry, moduleAdapterIdentity, moduleAdapterManifestDigest, moduleAdapterMechanisms,
  moduleInventoryAdapter, moduleWorldPlanJsonSchema, validateModuleAdapterManifest,
} from "../src/module-adapter.mjs";
import { anchor } from "./world-fixtures.mjs";

const manifest = (overrides = {}) => ({
  kind: "WorldsModuleAdapterManifest", version: 1, id: "python-module", adapterVersion: "1.0.0", language: "python", mechanism: "module-loader",
  sourceExtensions: [".py"], entryHooks: ["sitecustomize"],
  bindingForms: [{ code: "from-import", detail: "from x import y, called as y(...) or y.a(...)." }],
  operationModes: ["sync", "async"], portKinds: ["boundary", "state"],
  openFindings: [{ code: "reassigned-binding", detail: "The importer assigns the bound name again." }],
  conformance: ["control-runtime"], ...overrides,
});
const files = { implementation: [{ name: "discovery.mjs", bytes: "export {}" }, { name: "guest/controls.py", bytes: Buffer.from("x = 1") }], conformance: [{ name: "a.json", bytes: "{}" }] };
const identity = moduleAdapterIdentity(manifest(), files);
const registry = createModuleAdapterRegistry([{ manifest: manifest(), identity }]);
const candidate = (exportName, completeness = "exact", language = "python") => ({
  tier: "module", coordinate: { kind: "module", language, importer: "app/orders.py", specifier: "app.db", exportName },
  anchors: [anchor("app/orders.py", 3)], operations: ["$call", "insert"], capabilities: ["observe", "respond"], completeness,
  openFindings: completeness === "open" ? [{ code: "reassigned-binding", detail: "db is assigned on line 9." }] : [],
});
const inventory = (candidates = [candidate("db"), candidate("cache", "open")], adapter = identity) => sealBoundaryInventory({
  source: { repository: "github.com/acme/shop", revision: "0123456789abcdef0123456789abcdef01234567" }, entry: { path: "app/orders.py", symbol: "place_order" },
  adapter, candidates, gaps: [],
});
const plan = (sealed, mode = "sync", inputs = {}) => ({
  kind: "WorldsWorldPlan", version: 1, inventoryDigest: sealed.digest,
  inputs: { arguments: [{ sku: "A-1" }], argv: [], env: {}, stdin: null, files: [], ...inputs },
  cuts: [{ candidateId: sealed.candidates.find((item) => item.completeness === "exact").id, operations: ["insert"], capabilities: ["respond"], controlId: "db" }],
  controls: { schemaVersion: 1, ports: [{ id: "db", kind: "boundary", operations: { insert: { mode, outcomes: [{ kind: "return", value: { id: 1 }, committed: true, ticks: 0 }] } } }] },
  networkModels: [], clock: null, randomSeed: null,
});

test("a manifest is canonical: lists are sorted, so equal manifests have equal digests and identities", () => {
  const shuffled = manifest({ operationModes: ["async", "sync"], portKinds: ["state", "boundary"] });
  assert.deepEqual(validateModuleAdapterManifest(shuffled), validateModuleAdapterManifest(manifest()));
  assert.equal(moduleAdapterManifestDigest(shuffled), moduleAdapterManifestDigest(manifest()));
  assert.deepEqual(moduleAdapterIdentity(shuffled, { ...files, implementation: [...files.implementation].reverse() }), identity);
  assert.equal(identity.id, "python-module");
  assert.equal(identity.version, "1.0.0");
  assert.match(identity.implementationDigest, /^sha256:[a-f0-9]{64}$/u);
});

test("the identity changes with the manifest, any implementation byte, and the conformance vectors", () => {
  assert.notEqual(moduleAdapterIdentity(manifest({ operationModes: ["sync"] }), files).implementationDigest, identity.implementationDigest);
  assert.notEqual(moduleAdapterIdentity(manifest(), { ...files, implementation: [{ name: "discovery.mjs", bytes: "export {};" }, files.implementation[1]] }).implementationDigest, identity.implementationDigest);
  const vectors = moduleAdapterIdentity(manifest(), { ...files, conformance: [{ name: "a.json", bytes: "{ }" }] });
  assert.equal(vectors.implementationDigest, identity.implementationDigest);
  assert.notEqual(vectors.conformanceDigest, identity.conformanceDigest);
});

test("a manifest refuses unknown fields, languages, mechanisms, modes and a missing conformance suite", () => {
  assert.throws(() => validateModuleAdapterManifest({ ...manifest(), extra: true }), /missing or unknown fields/u);
  assert.throws(() => validateModuleAdapterManifest(manifest({ language: "cobol" })), /language is unknown/u);
  assert.throws(() => validateModuleAdapterManifest(manifest({ mechanism: "dns-gateway" })), /cannot install a module cut/u);
  assert.throws(() => validateModuleAdapterManifest(manifest({ operationModes: ["eventually"] })), /operation mode is invalid/u);
  assert.throws(() => validateModuleAdapterManifest(manifest({ conformance: [] })), /conformance suite/u);
  assert.throws(() => validateModuleAdapterManifest(manifest({ sourceExtensions: ["py"] })), /source extension is invalid/u);
  assert.throws(() => validateModuleAdapterManifest(manifest({ openFindings: [{ code: "A", detail: "x" }] })), /slug code/u);
  assert.throws(() => moduleAdapterIdentity(manifest(), { ...files, implementation: [{ name: "../x", bytes: "" }] }), /relative name/u);
});

test("the registry trusts an adapter only by its exact identity and keeps one adapter per language and extension", () => {
  assert.equal(registry.forLanguage("python").identity, registry.trusted(identity).identity);
  assert.equal(registry.forLanguage("ruby"), null);
  assert.equal(registry.forPath("app/orders.py").manifest.id, "python-module");
  assert.equal(registry.forPath("app/orders.rb"), null);
  assert.equal(registry.trusted({ ...identity, implementationDigest: `sha256:${"0".repeat(64)}` }), null);
  assert.equal(registry.trusted({ ...identity, conformanceDigest: `sha256:${"0".repeat(64)}` }), null);
  assert.equal(registry.trusted({ ...identity, version: "1.0.1" }), null);
  assert.equal(registry.trusted("python-module"), null);
  assert.throws(() => createModuleAdapterRegistry([{ manifest: manifest(), identity }, { manifest: manifest({ id: "python-two" }), identity: moduleAdapterIdentity(manifest({ id: "python-two" }), files) }]), /two adapters for python/u);
  const ruby = manifest({ id: "ruby-module", language: "ruby", sourceExtensions: [".py"] });
  assert.throws(() => createModuleAdapterRegistry([{ manifest: manifest(), identity }, { manifest: ruby, identity: moduleAdapterIdentity(ruby, files) }]), /both claim \.py/u);
  assert.throws(() => createModuleAdapterRegistry([{ manifest: manifest(), identity: { ...identity, version: "2.0.0" } }]), /does not name its manifest/u);
});

test("a module inventory must come from a trusted adapter of its own language and use only declared open findings", () => {
  const sealed = inventory();
  assert.equal(moduleInventoryAdapter(sealed, registry).entry.manifest.language, "python");
  assert.equal(moduleAdapterMechanisms(manifest()).module, "module-loader");
  assert.throws(() => moduleInventoryAdapter(inventory(undefined, { ...identity, implementationDigest: `sha256:${"9".repeat(64)}` }), registry), /trusted module adapter/u);
  assert.throws(() => moduleInventoryAdapter(inventory([candidate("db", "exact", "ruby")]), registry), /discovered a ruby boundary/u);
  const undeclared = candidate("cache", "open");
  undeclared.openFindings = [{ code: "made-up", detail: "x" }];
  assert.throws(() => moduleInventoryAdapter(inventory([undeclared]), registry), /undeclared open finding: made-up/u);
  const network = { tier: "network", coordinate: { kind: "network", protocol: "https", authority: "api.example.com:443" }, anchors: [anchor("app/orders.py", 4)], operations: ["GET /"], capabilities: ["respond"], completeness: "exact", openFindings: [] };
  assert.throws(() => moduleInventoryAdapter(inventory([network]), registry), /cannot discover a network boundary/u);
});

test("module world admission keeps the adapter's mechanism and refuses modes the guest cannot answer", () => {
  const sealed = inventory();
  const admitted = admitModuleWorldPlan(plan(sealed), sealed, registry);
  assert.deepEqual(Object.values(admitted.mechanisms), ["module-loader"]);
  const syncOnly = manifest({ operationModes: ["sync"] });
  const syncIdentity = moduleAdapterIdentity(syncOnly, files);
  const syncRegistry = createModuleAdapterRegistry([{ manifest: syncOnly, identity: syncIdentity }]);
  const syncInventory = inventory(undefined, syncIdentity);
  assert.throws(() => admitModuleWorldPlan(plan(syncInventory, "async"), syncInventory, syncRegistry), /cannot answer async operation db\.insert/u);
  const statePlan = plan(sealed);
  statePlan.controls.ports[0].kind = "queue";
  assert.throws(() => admitModuleWorldPlan(statePlan, sealed, registry), /cannot control a queue port/u);
  assert.throws(() => admitModuleWorldPlan(plan(sealed, "sync", { env: { TOKEN: "x" } }), sealed, registry), /arguments only/u);
  const open = plan(sealed);
  open.cuts[0].candidateId = sealed.candidates.find((item) => item.completeness === "open").id;
  assert.throws(() => admitModuleWorldPlan(open, sealed, registry), /only exact boundaries can be cut/u);
});

test("the module world author schema offers only exact candidates and the guest's modes and port kinds", () => {
  const sealed = inventory();
  const schema = moduleWorldPlanJsonSchema(sealed, registry);
  assert.deepEqual(schema.properties.cuts.items.anyOf.map((item) => item.properties.candidateId.enum[0]), [sealed.candidates.find((item) => item.completeness === "exact").id]);
  const port = schema.properties.controls.anyOf[1].properties.ports.items;
  assert.deepEqual(port.properties.kind.enum, ["boundary", "state"]);
  assert.deepEqual(port.properties.operations.additionalProperties.properties.mode.enum, ["async", "sync"]);
});
