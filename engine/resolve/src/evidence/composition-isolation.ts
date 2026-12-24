import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

const lifecycleSchema = z.object({
  schemaVersion: z.literal(1), id: z.string().uuid(), serviceId: z.string(),
  container: z.string().regex(/^resolve-app-[0-9]+-[a-f0-9]{8}$/u),
  image: z.string().regex(/^sha256:[a-f0-9]{64}$/u), recipeSha256: z.string().regex(/^[a-f0-9]{64}$/u),
  recipeHashEncoding: z.literal("canonical-json-sha256@1"),
  isolation: z.literal("loopback-only"), network: z.literal("none"), status: z.literal("removed"),
  startedAt: z.string().datetime(), readyAt: z.string().datetime(), removedAt: z.string().datetime(),
}).passthrough();

/** Capture final service bytes inside the host-authenticated composition, not
 * a mutable artifact path alone. Historical records remain diagnostic until
 * they have equivalent retained isolation evidence; never backfill a signature. */
export async function captureCompositionServiceLifecycle(evidenceRoot: string, service: Record<string, unknown>, recipeSha256: string) {
  const artifact = `service-${service.processId}.json`;
  if (service.artifact !== artifact || !/^service-[a-f0-9-]{36}\.json$/u.test(artifact)) throw new Error("Composition service lifecycle has an invalid artifact identity.");
  const bytes = await readFile(join(evidenceRoot, artifact));
  const observation = JSON.parse(bytes.toString("utf8"));
  validateLifecycle(observation, service, recipeSha256);
  return { artifact, sha256: createHash("sha256").update(bytes).digest("hex"), observation };
}

export async function verifyCompositionServiceLifecycle(input: {
  evidenceRoot: string; service: Record<string, unknown>; recipeSha256: string;
  witness: unknown; observations: Record<string, Record<string, unknown>>;
}) {
  const captured = await captureCompositionServiceLifecycle(input.evidenceRoot, input.service, input.recipeSha256);
  if (!isDeepStrictEqual(captured, input.witness)) throw new Error("Composition service lifecycle changed from its authenticated execution.");
  const lifecycle = validateLifecycle(captured.observation, input.service, input.recipeSha256);
  for (const observation of Object.values(input.observations)) {
    const execution = observation.execution ?? ("executionTree" in observation ? observation : undefined);
    if (!execution) continue;
    const child = z.object({ serviceProcessId: z.literal(lifecycle.id), network: z.literal(`container:${lifecycle.container}`) }).passthrough();
    child.parse(execution);
  }
  return captured;
}

function validateLifecycle(value: unknown, service: Record<string, unknown>, recipeSha256: string) {
  const lifecycle = lifecycleSchema.parse(value);
  if (lifecycle.id !== service.processId || lifecycle.serviceId !== service.serviceId || lifecycle.recipeSha256 !== recipeSha256
    || Date.parse(lifecycle.readyAt) < Date.parse(lifecycle.startedAt) || Date.parse(lifecycle.removedAt) < Date.parse(lifecycle.readyAt)) throw new Error("Composition lifecycle differs from its service/recipe or has invalid ordering.");
  return lifecycle;
}
