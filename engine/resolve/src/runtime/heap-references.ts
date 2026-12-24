import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const HEAP_REFERENCE_KERNEL_SHA256 = createHash("sha256").update(readFileSync(fileURLToPath(import.meta.url))).digest("hex");

/** A finite, language-neutral may-reference model. Locations are adapter-owned
 * abstractions, not concrete addresses or promises of unique runtime objects.
 * Null location means unknown object; null field means an unknown field key. */
export interface HeapReferenceModel {
  allocations: Array<{ pointer: string; location: string }>;
  copies: Array<{ from: string; to: string }>;
  stores: Array<{ base: string; field: string | null; value: string }>;
  loads: Array<{ base: string; field: string | null; to: string }>;
  unknowns: string[];
}

export interface HeapReferenceSolution {
  pointsTo: ReadonlyMap<string, ReadonlySet<string | null>>;
  slots: ReadonlyMap<string | null, ReadonlyMap<string | null, ReadonlySet<string | null>>>;
  facts: number;
}

/** Inclusion constraints, solved by monotone worklist propagation. Copies do
 * not unify pointers: p may refer to A or B while q refers only to A. Store/load
 * edges are installed as base locations become known, including late stores,
 * nested references and cycles. No path-depth or iteration cutoff is used. */
export function solveHeapReferences(model: HeapReferenceModel): HeapReferenceSolution {
  const points = new Map<string, Set<string | null>>(), outgoing = new Map<string, Set<string>>();
  const variables = new Map<string, string>(), slotIds = new Map<string | null, Map<string | null, string>>();
  const allFieldReaders = new Map<string | null, Set<string>>();
  const stores = new Map<string, typeof model.stores>(), loads = new Map<string, typeof model.loads>();
  const queue: Array<{ pointer: string; location: string | null }> = [];
  const variable = (id: string): string => {
    if (typeof id !== "string" || !id.trim()) throw new Error("Heap reference pointers require nonempty IDs.");
    const key = JSON.stringify(["variable", id]); variables.set(id, key); return key;
  };
  const add = (pointer: string, location: string | null): void => {
    const values = points.get(pointer) ?? new Set<string | null>();
    if (values.has(location)) return;
    values.add(location); points.set(pointer, values); queue.push({ pointer, location });
  };
  const copy = (from: string, to: string): void => {
    const targets = outgoing.get(from) ?? new Set<string>();
    if (targets.has(to)) return;
    targets.add(to); outgoing.set(from, targets);
    for (const location of points.get(from) ?? []) add(to, location);
  };
  const slot = (location: string | null, field: string | null): string => {
    const fields = slotIds.get(location) ?? new Map<string | null, string>();
    let id = fields.get(field);
    if (!id) {
      id = JSON.stringify(["slot", location, field]); fields.set(field, id); slotIds.set(location, fields);
      for (const reader of allFieldReaders.get(location) ?? []) copy(id, reader);
    }
    return id;
  };
  const read = (location: string | null, field: string | null, to: string): void => {
    copy(slot(location, null), to);
    if (field !== null) copy(slot(location, field), to);
    else {
      const readers = allFieldReaders.get(location) ?? new Set<string>();
      readers.add(to); allFieldReaders.set(location, readers);
      for (const id of slotIds.get(location)?.values() ?? []) copy(id, to);
    }
  };
  for (const item of model.allocations) {
    if (typeof item.location !== "string" || !item.location.trim()) throw new Error("Heap allocations require nonempty location IDs.");
    add(variable(item.pointer), item.location);
  }
  for (const id of model.unknowns) add(variable(id), null);
  for (const item of model.copies) copy(variable(item.from), variable(item.to));
  for (const item of model.stores) {
    if (item.field !== null && typeof item.field !== "string") throw new Error("Heap store field must be a string or null.");
    const base = variable(item.base); variable(item.value);
    stores.set(base, [...(stores.get(base) ?? []), item]);
  }
  for (const item of model.loads) {
    if (item.field !== null && typeof item.field !== "string") throw new Error("Heap load field must be a string or null.");
    const base = variable(item.base); variable(item.to);
    loads.set(base, [...(loads.get(base) ?? []), item]);
  }
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const { pointer, location } = queue[cursor]!;
    for (const target of outgoing.get(pointer) ?? []) add(target, location);
    for (const item of stores.get(pointer) ?? []) copy(variable(item.value), slot(location, item.field));
    for (const item of loads.get(pointer) ?? []) {
      const to = variable(item.to);
      // Only an enabled load participates; an empty base reference set does
      // not acquire an object merely because an unknown-address store exists.
      read(null, item.field, to);
      if (location === null) add(to, null);
      else read(location, item.field, to);
    }
  }
  return {
    pointsTo: new Map([...variables].map(([id, key]) => [id, new Set(points.get(key) ?? [])])),
    slots: new Map([...slotIds].map(([location, fields]) => [location, new Map([...fields].map(([field, id]) => [field, new Set(points.get(id) ?? [])]))])),
    facts: queue.length,
  };
}
