import { LocalObjectStore, assuranceDigest, canonicalAssuranceJson } from "@thewrkr/worlds";

export interface RetainedEvidenceObject { digest: string; objectDigest: string }

/** Exact invocation evidence is retained independently of reusable compiler
 * knowledge. Only a durable job's membership grants access to these objects.
 * This directory has the same lifetime as its jobs and is not a GC cache. */
export class AssuranceEvidenceStore {
  readonly #objects: LocalObjectStore;
  constructor(directory: string) { this.#objects = new LocalObjectStore({ directory }); }
  async retain(value: unknown, digest: string, maxBytes: number): Promise<RetainedEvidenceObject> {
    verify(value, digest, maxBytes);
    // The wrapper's storage digest is deliberately distinct from the original
    // canonical proof digest. Storage canonicalization must not remint proof IDs.
    const stored = await this.#objects.put("assurance-evidence", { value });
    return { digest, objectDigest: stored.digest };
  }
  async read(reference: RetainedEvidenceObject, maxBytes: number): Promise<unknown> {
    if (!reference || !/^sha256:[a-f0-9]{64}$/u.test(reference.digest) || !/^sha256:[a-f0-9]{64}$/u.test(reference.objectDigest)) throw new Error("Invalid retained evidence object.");
    const stored = await this.#objects.get("assurance-evidence", reference.objectDigest) as { value?: unknown };
    if (!stored || typeof stored !== "object" || Object.keys(stored).length !== 1 || !Object.hasOwn(stored, "value")) throw new Error("Invalid retained evidence wrapper.");
    verify(stored.value, reference.digest, maxBytes);
    return stored.value;
  }
}

function verify(value: unknown, digest: string, maxBytes: number): void {
  if (Buffer.byteLength(canonicalAssuranceJson(value)) > maxBytes || assuranceDigest(value) !== digest) throw new Error("Retained evidence failed its size or original digest check.");
}
