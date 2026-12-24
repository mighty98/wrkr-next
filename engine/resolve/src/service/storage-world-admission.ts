import { canonicalAssuranceJson } from "@thewrkr/worlds";
import { validateBoundaryInventory } from "@thewrkr/worlds/boundary-inventory";
import {
  SCHEMA_APPLIERS, STORAGE_DATASET_KINDS, STORAGE_ENGINE_PROFILES, STORAGE_WORLD_LIMITS, STORAGE_WORLD_MECHANISMS,
  admitStorageWorld, selectStorageEngineProfile, storageCutOutcomes, storageProfileBasis, validateStorageSchema, validateStorageWorldEvidence,
  type SchemaApplier, type StorageDatasetKind, type StorageEngineProfile, type StorageProfileMatch, type StorageSchema, type StorageStateDiff,
} from "@thewrkr/worlds/storage-world";
import { STORAGE_BOUNDARY_ADAPTER } from "@thewrkr/worlds/storage-boundary-discovery";
import type { StorageEngine } from "@thewrkr/worlds/boundary-inventory";
import type { NerveGraph } from "../runtime/nerve-graph.js";

/** Drivers whose sessions a storage world can be attached to. */
export const STORAGE_WORLD_DRIVERS = Object.freeze(["http-service", "repository-runtime"]);

/** Per-node storage world verdict copied onto a proof node result. */
export interface StorageWorldNodeVerdict {
  version: 1;
  admittedDigest: string;
  receiptDigest: string;
  status: "satisfied" | "unsatisfied";
  cuts: Array<{
    candidateId: string; engine: StorageEngine; product: string; version: string; image: string; match: StorageProfileMatch; basis: string;
    fidelity: { boundary: string; label: string }; calls: number; observation: "commands" | "state";
    schema: { tool: string | null; applier: SchemaApplier | null; digest: string }; seed: { datasetDigest: string; records: number };
    diff: StorageStateDiff; satisfied: boolean; reasons: string[]; nerveNodeIds: string[];
  }>;
  gaps: Array<{ code: string; cutId: string | null; detail: string }>;
}

/** One exact storage candidate and the pinned engine a storage world would run for it. */
export interface StorageEngineOffer {
  candidateId: string; engine: StorageEngine; dsnEnv: string; profile: StorageEngineProfile;
  declared: { product: string | null; version: string | null } | null; match: StorageProfileMatch; basis: "engine" | "emulator"; dataset: StorageDatasetKind;
  binding: { env: string[]; hosts: string[] };
  schema: { tool: string | null; applier: SchemaApplier | null; files: number; preview: StorageSchema | null };
}
export interface VerifiedStorageWorldDiscovery { kind: "WorldsStorageWorldDiscovery"; version: 1; inventory: ReturnType<typeof validateBoundaryInventory>; mechanisms: typeof STORAGE_WORLD_MECHANISMS; engines: StorageEngineOffer[] }

const envPattern = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u;
const aliasPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/u;
const toolPattern = /^[a-z][a-z0-9-]{1,31}$/u;
const versionPattern = /^v?[0-9A-Za-z][0-9A-Za-z.-]{0,63}$/u;
const record = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === "object" && !Array.isArray(value));
const exactKeys = (value: Record<string, unknown>, keys: string[]) => Object.keys(value).sort().join("\0") === [...keys].sort().join("\0");
const sortedNames = (value: unknown, min: number, max: number, pattern: RegExp) => Array.isArray(value) && value.length >= min && value.length <= max
  && value.every((item, index) => typeof item === "string" && pattern.test(item) && (index === 0 || (value[index - 1] as string) < item));

/**
 * Checks the storage part of a /boundaries/discover answer before any world
 * author sees it. The inventory must be sealed by the storage discovery this
 * Resolve trusts, for the requested entry and revision. Every engine offer
 * must name an exact storage candidate once and repeat its engine and
 * variable; its pinned profile, how it matched the declaration, its basis and
 * its dataset shape are recomputed here from the declaration, never taken
 * from the answer. Worlds re-admits the chosen world again.
 */
export function verifyStorageWorldDiscovery(value: unknown, request: { revision: string; entryPath: string }): VerifiedStorageWorldDiscovery {
  const answer = value as { kind?: unknown; version?: unknown; inventory?: unknown; mechanisms?: unknown; engines?: unknown } | null;
  if (!record(answer) || answer.kind !== "WorldsStorageWorldDiscovery" || answer.version !== 1) throw new Error("Worlds returned an invalid storage boundary discovery.");
  const inventory = validateBoundaryInventory(answer.inventory);
  if (inventory.source.revision !== request.revision || inventory.entry.path !== request.entryPath || inventory.entry.symbol !== null) throw new Error("Storage boundary discovery describes a different entry or revision.");
  if (canonicalAssuranceJson(inventory.adapter) !== canonicalAssuranceJson(STORAGE_BOUNDARY_ADAPTER)) throw new Error("Storage boundary discovery came from an untrusted storage discovery.");
  if (inventory.candidates.some(candidate => candidate.tier !== "storage")) throw new Error("Storage boundary discovery carries a boundary of another tier.");
  if (canonicalAssuranceJson(answer.mechanisms) !== canonicalAssuranceJson(STORAGE_WORLD_MECHANISMS)) throw new Error("Storage boundary discovery names a mechanism other than the storage world's.");
  if (!Array.isArray(answer.engines) || answer.engines.length > inventory.candidates.length) throw new Error("Storage boundary discovery engines are invalid.");
  const exact = new Map(inventory.candidates.filter(candidate => candidate.completeness === "exact").map(candidate => [candidate.id, candidate]));
  const seen = new Set<string>();
  const engines = (answer.engines as unknown[]).map((item): StorageEngineOffer => {
    const candidate = record(item) ? exact.get(item.candidateId as string) : undefined;
    if (!record(item) || !candidate) throw new Error("A storage engine offer names what is not an exact storage candidate.");
    if (seen.has(candidate.id)) throw new Error("A storage candidate is offered an engine more than once.");
    seen.add(candidate.id);
    if (!exactKeys(item, ["candidateId", "engine", "dsnEnv", "profile", "declared", "match", "basis", "dataset", "binding", "schema"])) throw new Error(`The engine offer for ${candidate.id} has missing or unknown fields.`);
    const coordinate = candidate.coordinate as { engine: StorageEngine; dsnEnv: string };
    if (item.engine !== coordinate.engine || item.dsnEnv !== coordinate.dsnEnv) throw new Error(`The engine offer for ${candidate.id} differs from its candidate.`);
    let declared: StorageEngineOffer["declared"] = null;
    if (item.declared !== null) {
      const value = item.declared;
      if (!record(value) || !exactKeys(value, ["product", "version"]) || !(value.product === null || (typeof value.product === "string" && toolPattern.test(value.product))) || !(value.version === null || (typeof value.version === "string" && versionPattern.test(value.version))))
        throw new Error(`The engine offer for ${candidate.id} declares an invalid product or version.`);
      declared = { product: value.product as string | null, version: value.version as string | null };
    }
    // The profile, its match and its basis follow from the declaration alone.
    const profile = STORAGE_ENGINE_PROFILES.find(entry => record(item.profile) && entry.id === item.profile.id);
    if (!profile || canonicalAssuranceJson(profile) !== canonicalAssuranceJson(item.profile)) throw new Error(`The engine offer for ${candidate.id} is not one of the pinned engine profiles.`);
    const selected = selectStorageEngineProfile(coordinate.engine, declared);
    if (!selected || selected.profile.id !== profile.id || selected.match !== item.match) throw new Error(`The engine offer for ${candidate.id} runs a profile its declaration does not select.`);
    const basis = storageProfileBasis(profile, declared?.product ?? null) as "engine" | "emulator";
    if (item.basis !== basis) throw new Error(`The engine offer for ${candidate.id} claims a basis its profile does not have.`);
    if (item.dataset !== STORAGE_DATASET_KINDS[coordinate.engine]) throw new Error(`The engine offer for ${candidate.id} names a dataset its engine does not take.`);
    const binding = item.binding;
    if (!record(binding) || !exactKeys(binding, ["env", "hosts"]) || !sortedNames(binding.env, 1, STORAGE_WORLD_LIMITS.env, envPattern) || !(binding.env as string[]).includes(coordinate.dsnEnv)
      || !sortedNames(binding.hosts, 1, STORAGE_WORLD_LIMITS.aliases, aliasPattern)) throw new Error(`The engine offer for ${candidate.id} does not bind its engine through ${coordinate.dsnEnv} and named hosts.`);
    const schema = item.schema;
    if (!record(schema) || !exactKeys(schema, ["tool", "applier", "files", "preview"]) || (schema.tool === null) !== (schema.applier === null)
      || (schema.tool !== null && (typeof schema.tool !== "string" || !toolPattern.test(schema.tool) || !(SCHEMA_APPLIERS as readonly unknown[]).includes(schema.applier)))
      || !Number.isSafeInteger(schema.files) || (schema.tool === null ? schema.files !== 0 : (schema.files as number) < 1)) throw new Error(`The engine offer for ${candidate.id} names an invalid migration.`);
    const preview = schema.preview === null ? null : validateStorageSchema(schema.preview);
    if (preview && (preview.kind === "sql") !== (STORAGE_DATASET_KINDS[coordinate.engine] === "sql-rows")) throw new Error(`The engine offer for ${candidate.id} previews a schema of the wrong kind.`);
    return { candidateId: candidate.id, engine: coordinate.engine, dsnEnv: coordinate.dsnEnv, profile: { ...profile }, declared, match: selected.match, basis, dataset: STORAGE_DATASET_KINDS[coordinate.engine],
      binding: { env: [...binding.env as string[]], hosts: [...binding.hosts as string[]] }, schema: { tool: schema.tool as string | null, applier: schema.applier as SchemaApplier | null, files: schema.files as number, preview } };
  });
  return { kind: "WorldsStorageWorldDiscovery", version: 1, inventory, mechanisms: STORAGE_WORLD_MECHANISMS, engines };
}

interface StorageWorldInput { inventory: unknown; plan: unknown; datasets: unknown }
type IntentNode = { id?: unknown; driverId?: unknown; input?: { storageWorld?: StorageWorldInput } };

/**
 * Admission of every storage world a proof intent asks for, before anything
 * runs. The inventory must come from the storage discovery Resolve trusts (by
 * its implementation and conformance digests) at the proof's revision, and the
 * whole world must re-admit: storage cuts only, inside the inventory, each
 * with one dataset of its engine's shape. A cut anchored in a file the
 * analysis read must be anchored in the same bytes.
 *
 * Nerve binding. Nerve has no node or edge for an environment read, and its
 * data-store resources (`database`, `cache`, `queue`) name a relation, key or
 * topic with no engine and, unless a host attests one, no authority; nothing
 * in the graph names an engine container or the variable that binds it. No
 * Nerve node is therefore the same boundary as a storage cut, and every cut is
 * admitted with no Nerve node ids: it controls the world but discharges no
 * Nerve uncertainty.
 */
export function admitStorageWorldIntent(intent: unknown, context: { revision: string; graph: Pick<NerveGraph, "nodes" | "fileReceipts"> }): Map<string, { nerveNodeIds: Map<string, string[]> }> {
  const admitted = new Map<string, { nerveNodeIds: Map<string, string[]> }>();
  const nodes = (intent as { nodes?: IntentNode[] } | null)?.nodes;
  if (!Array.isArray(nodes)) return admitted;
  const analysed = new Map(context.graph.fileReceipts.filter(receipt => receipt.sha256).map(receipt => [receipt.path, `sha256:${String(receipt.sha256).replace(/^sha256:/u, "")}`] as const));
  for (const node of nodes) {
    const world = node?.input?.storageWorld;
    if (world === undefined) continue;
    if (typeof node.id !== "string" || !STORAGE_WORLD_DRIVERS.includes(String(node.driverId))) throw new Error("A storage world attaches only to http-service and repository-runtime proof nodes.");
    if (!record(world) || !exactKeys(world, ["inventory", "plan", "datasets"])) throw new Error(`Proof node ${node.id} storage world is invalid.`);
    const inventory = trustedStorageInventory(world.inventory, String(node.id));
    if (inventory.source.revision !== context.revision) throw new Error(`Proof node ${node.id} storage inventory was discovered at another revision.`);
    const storage = admitStorageWorld(world);
    const nerveNodeIds = new Map<string, string[]>();
    for (const cut of storage.admission.plan.cuts) {
      const candidate = inventory.candidates.find(item => item.id === cut.candidateId)!;
      for (const anchor of candidate.anchors) if (analysed.has(anchor.path) && analysed.get(anchor.path) !== anchor.sourceDigest) throw new Error(`Storage cut anchor in ${anchor.path} differs from the analysed source.`);
      nerveNodeIds.set(cut.candidateId, []);
    }
    admitted.set(node.id, { nerveNodeIds });
  }
  return admitted;
}

/**
 * After execution: the adapter's evidence must be the receipt of exactly the
 * admitted storage world, each engine a pinned profile its declaration selects,
 * seeded with the admitted dataset. A cut is satisfied only when its engine was
 * installed and, where it reports commands, used; fidelity is read from the
 * receipt (`calibrated` for the product's own engine, `simulated` for another
 * product's stand-in, never `live`), and what the world could not see is a gap.
 */
export function verifyStorageWorldResult(input: { node: IntentNode; adapterEvidence: unknown; nerveNodeIds: Map<string, string[]>; now: Date }): StorageWorldNodeVerdict {
  const world = input.node.input!.storageWorld!;
  const evidence = (input.adapterEvidence as { storageWorld?: unknown } | null)?.storageWorld;
  if (evidence === undefined) throw new Error(`Proof node ${String(input.node.id)} asked for a storage world but its evidence has none.`);
  trustedStorageInventory(world.inventory, String(input.node.id));
  const validated = validateStorageWorldEvidence(evidence, world);
  const outcomes = storageCutOutcomes(validated, input.now);
  const cuts = outcomes.cuts.map(cut => ({
    candidateId: cut.candidateId, engine: cut.engine, product: cut.product, version: cut.version, image: cut.image, match: cut.match, basis: cut.basis, fidelity: { boundary: cut.fidelity.boundary, label: cut.fidelity.label },
    calls: cut.calls, observation: cut.observation, schema: { ...cut.schema }, seed: { ...cut.seed }, diff: structuredClone(cut.diff) as StorageStateDiff,
    satisfied: cut.satisfied, reasons: [...cut.reasons], nerveNodeIds: input.nerveNodeIds.get(cut.candidateId) ?? [],
  }));
  return {
    version: 1, admittedDigest: validated.admitted.digest, receiptDigest: validated.receipt.digest,
    status: cuts.every(cut => cut.satisfied) ? "satisfied" : "unsatisfied", cuts,
    gaps: outcomes.gaps.map(gap => ({ code: gap.code, cutId: gap.cutId, detail: gap.detail })),
  };
}

function trustedStorageInventory(value: unknown, nodeId: string) {
  const inventory = validateBoundaryInventory(value);
  if (canonicalAssuranceJson(inventory.adapter) !== canonicalAssuranceJson(STORAGE_BOUNDARY_ADAPTER)) throw new Error(`Proof node ${nodeId} storage inventory was not produced by the trusted storage discovery.`);
  return inventory;
}
