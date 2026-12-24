import { createHash, createHmac, timingSafeEqual } from "node:crypto";

/** Authenticity of a saved diagnostic, not proof admission or correctness. */
interface CompositionRecordReceipt {
  schemaVersion: 1;
  bodySha256: string;
  hmacSha256: string;
}

const domain = "resolve:composition-record:v1\0";

export function authenticateCompositionRecord<T extends Record<string, unknown>>(body: T, key: Uint8Array): T & { hostReceipt: CompositionRecordReceipt } {
  if ("hostReceipt" in body || typeof body.id !== "string" || body.certifies !== false) throw new Error("Expected an unsigned diagnostic composition record.");
  const bodySha256 = createHash("sha256").update(JSON.stringify(body)).digest("hex");
  const hmacSha256 = createHmac("sha256", key).update(domain).update(bodySha256).digest("hex");
  return { ...body, hostReceipt: { schemaVersion: 1, bodySha256, hmacSha256 } };
}

export function verifyCompositionRecord(value: unknown, expectedId: string, key: Uint8Array): asserts value is Record<string, unknown> & { hostReceipt: CompositionRecordReceipt } {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Malformed saved composition record.");
  const { hostReceipt, ...body } = value as Record<string, unknown>;
  if (body.id !== expectedId) throw new Error("Saved composition record has the wrong execution identity.");
  const expected = authenticateCompositionRecord(body, key).hostReceipt;
  const receipt = hostReceipt as Partial<CompositionRecordReceipt> | undefined;
  if (!receipt || receipt.schemaVersion !== 1 || receipt.bodySha256 !== expected.bodySha256 || typeof receipt.hmacSha256 !== "string" || !/^[a-f0-9]{64}$/u.test(receipt.hmacSha256)
    || !timingSafeEqual(Buffer.from(receipt.hmacSha256, "hex"), Buffer.from(expected.hmacSha256, "hex"))) {
    throw new Error("Saved composition record failed host authentication; retained bytes are not trusted evidence.");
  }
}
