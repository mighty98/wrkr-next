import { createReadStream } from "node:fs";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { replaceFile } from "../host-platform.js";
import { join, resolve } from "node:path";
import type { AssuranceSpineAnalysisResult } from "./assurance-spine.js";
import type { AssuranceAnalysisStore } from "./resolve-worlds-executor.js";

/** Operator-owned immutable analysis retention. Source remains in the brokered
 * checkout; this store holds only signed graph coordinates and obligations. */
export class FileAssuranceAnalysisStore implements AssuranceAnalysisStore {
  readonly #directory: string;
  constructor(directory: string) { this.#directory = resolve(directory); }
  async get(digest: string, reusable?: AssuranceSpineAnalysisResult): Promise<AssuranceSpineAnalysisResult | null> {
    const file = this.file(digest);
    try {
      // Acquisition already holds the freshly persisted graph. Validate the
      // on-disk bytes before reusing it, without parsing a second full graph.
      if (reusable?.digest === digest && reusable.kind === "resolve-assurance-analysis" && reusable.schemaVersion === 1 && analysisDigest(reusable) === digest) {
        const expected = createHash("sha256").update(JSON.stringify(reusable)).digest("hex");
        const actual = createHash("sha256");
        for await (const chunk of createReadStream(file)) actual.update(chunk);
        // Streaming yields to other work; revalidate the candidate before
        // returning it so mutation during the read cannot bypass integrity.
        if (actual.digest("hex") === expected && reusable.digest === digest && analysisDigest(reusable) === digest) return reusable;
      }
      const value = JSON.parse(await readFile(file, "utf8")) as AssuranceSpineAnalysisResult;
      if (!value || value.digest !== digest || value.kind !== "resolve-assurance-analysis" || value.schemaVersion !== 1 || analysisDigest(value) !== digest) throw new Error("Retained assurance analysis failed integrity validation.");
      // Each read already parses a fresh, caller-owned object. Cloning again
      // doubles the live graph during proof admission without adding isolation.
      return value;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }
  async put(result: AssuranceSpineAnalysisResult): Promise<void> {
    const file = this.file(result.digest); await mkdir(this.#directory, { recursive: true, mode: 0o700 });
    try { await readFile(file); return; } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(temporary, JSON.stringify(result), { encoding: "utf8", mode: 0o600, flag: "wx" });
    try { await replaceFile(temporary, file); } catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") return; throw error; }
  }
  private file(digest: string): string {
    if (!/^sha256:[a-f0-9]{64}$/u.test(digest)) throw new Error("Assurance analysis digest is invalid.");
    return join(this.#directory, `${digest.slice("sha256:".length)}.json`);
  }
}

function analysisDigest(value: AssuranceSpineAnalysisResult): string {
  const { digest: _digest, ...body } = value;
  return `sha256:${createHash("sha256").update(JSON.stringify(body)).digest("hex")}`;
}
