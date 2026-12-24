import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { verifySourceContractCandidate, type SourceContractCandidate } from "./source-contract.js";

/** Adapter requests are retained by the host so a changed compiler input can
 * be re-inspected. Neither a request nor a candidate grants runtime authority. */
export interface SourceContractInspection {
  adapter: string;
  query: Record<string, unknown>;
  sourceInventorySha256: string;
  artifact: string;
  artifactSha256: string;
  candidates: SourceContractCandidate[];
}

export interface SourceContractLedger {
  schemaVersion: 1;
  inspections: SourceContractInspection[];
  hmacSha256: string;
}

export function sourceContractRequestKey(value: Pick<SourceContractInspection, "adapter" | "query">): string {
  return createHash("sha256").update(canonical({ adapter: value.adapter, query: value.query })).digest("hex");
}

export function verifySourceContractLedger(ledger: SourceContractLedger, key: Uint8Array): void {
  const { hmacSha256, ...body } = ledger;
  if (ledger.schemaVersion !== 1 || !Array.isArray(ledger.inspections) || !/^[a-f0-9]{64}$/u.test(hmacSha256)
    || !timingSafeEqual(Buffer.from(hmacSha256, "hex"), Buffer.from(sign(body, key), "hex"))) throw new Error("Source contract ledger failed host authentication.");
  for (const entry of ledger.inspections) {
    if (!entry.adapter || !entry.query || !entry.candidates.length || !/^[a-f0-9]{64}$/u.test(entry.sourceInventorySha256)
      || !/^[a-f0-9]{64}$/u.test(entry.artifactSha256) || !/^[a-zA-Z0-9._-]+$/u.test(entry.artifact)) throw new Error("Source contract inspection has invalid evidence coordinates.");
    for (const candidate of entry.candidates) {
      verifySourceContractCandidate(candidate);
      if (candidate.adapter !== entry.adapter) throw new Error("Source contract inspection changed adapters.");
    }
  }
}

export function appendSourceContractInspection(ledger: SourceContractLedger | null | undefined, entry: SourceContractInspection, key: Uint8Array): SourceContractLedger {
  if (ledger) verifySourceContractLedger(ledger, key);
  const body = { schemaVersion: 1 as const, inspections: [...(ledger?.inspections ?? []), structuredClone(entry)] };
  const next = { ...body, hmacSha256: sign(body, key) };
  verifySourceContractLedger(next, key);
  return next;
}

/** Every known request remains an obligation. A failed reinspection cannot
 * replace it with an empty result and thereby shrink the impact graph. */
export function sourceContractRequestHistories(ledger: SourceContractLedger | null | undefined, key: Uint8Array): SourceContractInspection[][] {
  if (!ledger) return [];
  verifySourceContractLedger(ledger, key);
  const histories = new Map<string, SourceContractInspection[]>();
  for (const entry of ledger.inspections) {
    const request = sourceContractRequestKey(entry), history = histories.get(request) ?? [];
    history.unshift(entry);
    histories.set(request, history);
  }
  return [...histories.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, history]) => history);
}

function sign(body: unknown, key: Uint8Array): string {
  if (key.byteLength < 32) throw new Error("Source contract ledger requires a host key.");
  return createHmac("sha256", key).update("resolve-source-contract-ledger@1\0").update(canonical(body)).digest("hex");
}
function canonical(value: unknown): string { return JSON.stringify(stable(value)); }
function stable(value: unknown): unknown { return Array.isArray(value) ? value.map(stable) : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, stable(item)])) : value; }
