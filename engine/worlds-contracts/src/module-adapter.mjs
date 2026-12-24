import { createHash } from "node:crypto";
import { assuranceDigest, canonicalAssuranceJson } from "./assurance-json.mjs";
import { MODULE_LANGUAGES, validateBoundaryAdapter, validateBoundaryInventory } from "./boundary-inventory.mjs";
import { admitWorldPlan, worldPlanJsonSchema } from "./world-plan.mjs";

/**
 * A module adapter cuts one language's imported bindings (tier T5). Every
 * adapter is built in the same five steps, and its manifest declares what it
 * can do so that admission, Resolve and the wrkr never have to know a language:
 *
 * 1. discovery: the binding forms it proves from source, and the open-finding
 *    codes it gives a binding it cannot cut exactly;
 * 2. guest: the control runtime it runs next to the product, which must pass
 *    the control-runtime conformance vectors;
 * 3. installer: the one mechanism that installs a cut;
 * 4. observe: the guest's audit becomes a world execution receipt;
 * 5. rebind: an admitted world moves to a candidate revision only when every
 *    cut binding is unchanged.
 *
 * The registry is the only place that trusts an adapter: by its identity,
 * whose digests cover the manifest, the implementation and the vectors it passes.
 */
/**
 * build-overlay: a Go `go build -overlay`; bytecode-redirect: a JVM java agent;
 * cargo-patch: a Rust build-time path override; module-loader: an import hook
 * of a dynamic runtime; startup-hook: a .NET startup hook.
 */
export const MODULE_ADAPTER_MECHANISMS = Object.freeze(["build-overlay", "bytecode-redirect", "cargo-patch", "module-loader", "startup-hook"]);
export const MODULE_OPERATION_MODES = Object.freeze(["async", "sync"]);
export const MODULE_PORT_KINDS = Object.freeze(["boundary", "clock", "identity", "queue", "state"]);
export const MODULE_CONFORMANCE_SUITES = Object.freeze(["control-runtime"]);
export const MODULE_ADAPTER_LIMITS = Object.freeze({ extensions: 16, bindingForms: 16, openFindings: 32, entryHooks: 16, files: 64, text: 512 });

const idPattern = /^[a-z][a-z0-9-]{1,63}$/u;
const codePattern = /^[a-z][a-z0-9-]{1,63}$/u;
const versionPattern = /^\d+\.\d+\.\d+$/u;
const extensionPattern = /^\.[a-z0-9]{1,8}$/u;
const fileNamePattern = /^[A-Za-z0-9._-]{1,128}(?:\/[A-Za-z0-9._-]{1,128}){0,7}$/u;
const MANIFEST_KEYS = ["kind", "version", "id", "adapterVersion", "language", "mechanism", "sourceExtensions", "entryHooks", "bindingForms", "operationModes", "portKinds", "openFindings", "conformance"];

/**
 * Strictly validates a module adapter manifest. Lists are sorted and unique so
 * that equal manifests always have equal digests.
 */
export function validateModuleAdapterManifest(value) {
  if (!record(value)) throw new Error("Module adapter manifest is invalid.");
  exact(value, MANIFEST_KEYS, "module adapter manifest");
  if (value.kind !== "WorldsModuleAdapterManifest" || value.version !== 1) throw new Error("Module adapter manifest kind or version is invalid.");
  if (typeof value.id !== "string" || !idPattern.test(value.id)) throw new Error("Module adapter id must be a lower-case slug.");
  if (typeof value.adapterVersion !== "string" || !versionPattern.test(value.adapterVersion)) throw new Error("Module adapter version must be MAJOR.MINOR.PATCH.");
  if (!MODULE_LANGUAGES.includes(value.language)) throw new Error(`Module adapter language is unknown: ${String(value.language)}.`);
  if (!MODULE_ADAPTER_MECHANISMS.includes(value.mechanism)) throw new Error(`Module adapter mechanism cannot install a module cut: ${String(value.mechanism)}.`);
  const sourceExtensions = sortedUnique(value.sourceExtensions, MODULE_ADAPTER_LIMITS.extensions, "source extension", (item) => typeof item === "string" && extensionPattern.test(item), 1);
  const entryHooks = sortedUnique(value.entryHooks, MODULE_ADAPTER_LIMITS.entryHooks, "entry hook", (item) => typeof item === "string" && codePattern.test(item), 1);
  const operationModes = sortedUnique(value.operationModes, MODULE_OPERATION_MODES.length, "operation mode", (item) => MODULE_OPERATION_MODES.includes(item), 1);
  const portKinds = sortedUnique(value.portKinds, MODULE_PORT_KINDS.length, "port kind", (item) => MODULE_PORT_KINDS.includes(item), 1);
  const conformance = sortedUnique(value.conformance, MODULE_CONFORMANCE_SUITES.length, "conformance suite", (item) => MODULE_CONFORMANCE_SUITES.includes(item), 1);
  if (!conformance.includes("control-runtime")) throw new Error("A module adapter must pass the control-runtime conformance vectors.");
  const bindingForms = described(value.bindingForms, MODULE_ADAPTER_LIMITS.bindingForms, "binding form", 1);
  const openFindings = described(value.openFindings, MODULE_ADAPTER_LIMITS.openFindings, "open finding", 1);
  return freeze({
    kind: "WorldsModuleAdapterManifest", version: 1, id: value.id, adapterVersion: value.adapterVersion, language: value.language, mechanism: value.mechanism,
    sourceExtensions, entryHooks, bindingForms, operationModes, portKinds, openFindings, conformance,
  });
}

/**
 * The adapter's boundary identity. The implementation digest covers the
 * manifest and every implementation file (discovery, guest, installer,
 * observer, rebinder); the conformance digest covers the vectors it passes.
 * Files are `{ name, bytes }` with repository-independent names.
 */
export function moduleAdapterIdentity(manifestValue, { implementation, conformance }) {
  const manifest = validateModuleAdapterManifest(manifestValue);
  const hash = createHash("sha256").update("worlds-module-adapter/v1\0").update(canonicalAssuranceJson(manifest)).update("\0");
  for (const file of files(implementation, "implementation")) hash.update(file.name).update("\0").update(file.bytes).update("\0");
  const vectors = createHash("sha256").update("worlds-module-conformance/v1\0");
  for (const file of files(conformance, "conformance")) vectors.update(file.name).update("\0").update(file.bytes).update("\0");
  return validateBoundaryAdapter({ id: manifest.id, version: manifest.adapterVersion, implementationDigest: `sha256:${hash.digest("hex")}`, conformanceDigest: `sha256:${vectors.digest("hex")}` });
}

/**
 * The registry of trusted module adapters, at most one per language. Entries
 * are `{ manifest, identity }`; an identity must name its manifest's id and version.
 */
export function createModuleAdapterRegistry(entries) {
  if (!Array.isArray(entries) || entries.length > MODULE_LANGUAGES.length) throw new Error("Module adapter registry entries must be a bounded list.");
  const byLanguage = new Map();
  const byId = new Map();
  for (const entry of entries) {
    if (!record(entry)) throw new Error("Module adapter registry entry is invalid.");
    exact(entry, ["manifest", "identity"], "module adapter registry entry");
    const manifest = validateModuleAdapterManifest(entry.manifest);
    const identity = validateBoundaryAdapter(entry.identity);
    if (identity.id !== manifest.id || identity.version !== manifest.adapterVersion) throw new Error(`Module adapter identity ${identity.id}@${identity.version} does not name its manifest ${manifest.id}@${manifest.adapterVersion}.`);
    if (byLanguage.has(manifest.language)) throw new Error(`Module adapter registry has two adapters for ${manifest.language}.`);
    if (byId.has(manifest.id)) throw new Error(`Module adapter registry has a duplicate adapter id: ${manifest.id}.`);
    const frozen = freeze({ manifest, identity });
    byLanguage.set(manifest.language, frozen);
    byId.set(manifest.id, frozen);
  }
  const languages = Object.freeze([...byLanguage.keys()].sort());
  const extensionOwners = new Map();
  for (const entry of byLanguage.values()) for (const extension of entry.manifest.sourceExtensions) {
    if (extensionOwners.has(extension)) throw new Error(`Module adapters ${extensionOwners.get(extension)} and ${entry.manifest.id} both claim ${extension}.`);
    extensionOwners.set(extension, entry.manifest.id);
  }
  const registry = {
    languages,
    entries: Object.freeze(languages.map((language) => byLanguage.get(language))),
    /** The adapter for a module language, or null. */
    forLanguage(language) { return byLanguage.get(language) ?? null; },
    /** The adapter whose source extensions own `path`, or null. */
    forPath(path) {
      if (typeof path !== "string") return null;
      const match = /(\.[A-Za-z0-9]{1,8})$/u.exec(path);
      const id = match ? extensionOwners.get(match[1].toLowerCase()) : undefined;
      return id ? byId.get(id) : null;
    },
    /** The registered adapter with exactly this identity (id, version and both digests), or null. */
    trusted(identityValue) {
      let identity;
      try { identity = validateBoundaryAdapter(identityValue); } catch { return null; }
      const entry = byId.get(identity.id);
      return entry && canonicalAssuranceJson(entry.identity) === canonicalAssuranceJson(identity) ? entry : null;
    },
  };
  return Object.freeze(registry);
}

/**
 * The adapter that discovered `inventory`, which must be trusted by the
 * registry and hold only module candidates of the adapter's own language.
 */
export function moduleInventoryAdapter(inventoryValue, registry) {
  const inventory = validateBoundaryInventory(inventoryValue);
  const entry = registry.trusted(inventory.adapter);
  if (!entry) throw new Error(`Module world inventory was not discovered by a trusted module adapter: ${inventory.adapter.id}@${inventory.adapter.version}.`);
  for (const candidate of inventory.candidates) {
    if (candidate.coordinate.kind !== "module") throw new Error(`Module adapter ${entry.manifest.id} cannot discover a ${candidate.coordinate.kind} boundary: ${candidate.id}.`);
    if (candidate.coordinate.language !== entry.manifest.language) throw new Error(`Module adapter ${entry.manifest.id} discovered a ${candidate.coordinate.language} boundary: ${candidate.id}.`);
    for (const finding of candidate.openFindings)
      if (!entry.manifest.openFindings.some((item) => item.code === finding.code)) throw new Error(`Module adapter ${entry.manifest.id} gave an undeclared open finding: ${finding.code}.`);
  }
  return { inventory, entry };
}

/** Coordinate kind to mechanism, for `admitWorldPlan`: always the adapter's own, never the plan's. */
export function moduleAdapterMechanisms(manifestValue) {
  return Object.freeze({ module: validateModuleAdapterManifest(manifestValue).mechanism });
}

/**
 * Admits a module world plan: the inventory's adapter must be trusted, and
 * every control port may only use the operation modes and port kinds the
 * adapter's guest supports. Everything else is `admitWorldPlan`.
 */
export function admitModuleWorldPlan(plan, inventoryValue, registry) {
  const { inventory, entry } = moduleInventoryAdapter(inventoryValue, registry);
  const admission = admitWorldPlan(plan, inventory, moduleAdapterMechanisms(entry.manifest));
  const { argv, env, stdin, files: inputFiles } = admission.plan.inputs;
  // A function is entered with arguments only; any other input would be an uncut process boundary.
  if (argv.length || Object.keys(env).length || stdin !== null || inputFiles.length) throw new Error("A module world enters a function with arguments only; argv, env, stdin and files are process-world cuts.");
  for (const port of admission.plan.controls?.ports ?? []) {
    if (!entry.manifest.portKinds.includes(port.kind)) throw new Error(`Module adapter ${entry.manifest.id} cannot control a ${port.kind} port: ${port.id}.`);
    for (const [name, operation] of Object.entries(port.operations))
      if (!entry.manifest.operationModes.includes(operation.mode)) throw new Error(`Module adapter ${entry.manifest.id} cannot answer ${operation.mode} operation ${port.id}.${name}; it answers ${entry.manifest.operationModes.join(" and ")} operations.`);
  }
  return admission;
}

/**
 * The AI world author's schema for a module world: the world-plan schema,
 * restricted to the modes and port kinds the adapter's guest can answer.
 */
export function moduleWorldPlanJsonSchema(inventoryValue, registry) {
  const { inventory, entry } = moduleInventoryAdapter(inventoryValue, registry);
  const schema = structuredClone(worldPlanJsonSchema(inventory));
  const ports = schema.properties.controls.anyOf[1].properties.ports.items;
  ports.properties.kind.enum = [...entry.manifest.portKinds];
  ports.properties.operations.additionalProperties.properties.mode.enum = [...entry.manifest.operationModes];
  schema.description = `${schema.description} Module bindings are cut by the ${entry.manifest.id} adapter for ${entry.manifest.language}.`;
  return freeze(schema);
}

/** A stable digest of a manifest, for evidence that names the adapter that ran. */
export function moduleAdapterManifestDigest(manifestValue) {
  return assuranceDigest(validateModuleAdapterManifest(manifestValue));
}

function described(value, max, label, min) {
  if (!Array.isArray(value) || value.length < min || value.length > max) throw new Error(`Module adapter manifest needs ${min} to ${max} ${label}s.`);
  const items = value.map((item) => {
    if (!record(item)) throw new Error(`Module adapter ${label} is invalid.`);
    exact(item, ["code", "detail"], label);
    if (typeof item.code !== "string" || !codePattern.test(item.code) || typeof item.detail !== "string" || !item.detail.trim() || item.detail.length > MODULE_ADAPTER_LIMITS.text)
      throw new Error(`Module adapter ${label} needs a slug code and a bounded detail.`);
    return { code: item.code, detail: item.detail };
  }).sort((left, right) => compare(left.code, right.code));
  if (new Set(items.map((item) => item.code)).size !== items.length) throw new Error(`Module adapter manifest has a duplicate ${label}.`);
  return items;
}
function files(value, label) {
  if (!Array.isArray(value) || value.length < 1 || value.length > MODULE_ADAPTER_LIMITS.files) throw new Error(`Module adapter ${label} needs 1 to ${MODULE_ADAPTER_LIMITS.files} files.`);
  const list = value.map((file) => {
    if (!record(file) || typeof file.name !== "string" || !fileNamePattern.test(file.name) || file.name.split("/").some((part) => part === "." || part === "..") || !(file.bytes instanceof Uint8Array || typeof file.bytes === "string"))
      throw new Error(`Module adapter ${label} file needs a relative name and bytes.`);
    return { name: file.name, bytes: file.bytes };
  }).sort((left, right) => compare(left.name, right.name));
  if (new Set(list.map((file) => file.name)).size !== list.length) throw new Error(`Module adapter ${label} has a duplicate file name.`);
  return list;
}
function sortedUnique(value, max, label, valid, min) {
  if (!Array.isArray(value) || value.length < min || value.length > max) throw new Error(`Module adapter manifest needs ${min} to ${max} ${label}s.`);
  for (const item of value) if (!valid(item)) throw new Error(`Module adapter ${label} is invalid: ${String(item)}.`);
  if (new Set(value).size !== value.length) throw new Error(`Module adapter manifest has a duplicate ${label}.`);
  return [...value].sort(compare);
}
function compare(left, right) { return left < right ? -1 : left > right ? 1 : 0; }
function record(value) { return Boolean(value && typeof value === "object" && !Array.isArray(value)); }
function exact(value, keys, label) {
  if (Object.keys(value).sort().join("\0") !== [...keys].sort().join("\0")) throw new Error(`The ${label} has missing or unknown fields.`);
}
function freeze(value) {
  if (value && typeof value === "object" && !ArrayBuffer.isView(value)) { Object.values(value).forEach(freeze); Object.freeze(value); }
  return value;
}
