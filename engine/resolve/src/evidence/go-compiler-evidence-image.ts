import { z } from "zod";
import type { GoApplicationBuildPremise } from "@thewrkr/worlds/go-application-build-premise";

// A Go service proof with demand reads its native evidence from a separate
// evidence-only image built from the same selected source as the observed
// application image. Worlds seals this record beside the projection; it
// names that image and the demands it read, and joins both to the binary.
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/u);
export const goCompilerEvidenceImageSchema = z.object({
  kind: z.literal("GoCompilerEvidenceImage"), version: z.literal(1), scope: z.literal("service-build-evidence-image-v1"),
  revision: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u), applicationImage: digest, image: digest,
  capsuleDigest: digest, sourceReceiptDigest: digest, recipeDigest: digest,
  demands: z.object({ evaluation: digest.nullable(), carrier: digest.nullable(), initialization: digest.nullable() }).strict(),
  buildInputsDigest: digest, buildDigest: digest, compilerFactsDigest: digest,
  application: z.object({ path: z.literal("/worlds-app"), bytes: z.number().int().positive(), digest }).strict(),
  instrumentationLabelsDigest: digest,
}).strict();
export type GoCompilerEvidenceImage = z.infer<typeof goCompilerEvidenceImageSchema>;

type Projection = { revision: string; image: string; inventoryDigest: string; dependencyInventory?: { buildDigest?: string | undefined } | undefined };
type Acquisition = { digest?: unknown } | undefined;

/** Verifies the joins a consumer can check: one application build, one
 * compiler inventory, and exactly the demands whose acquisition receipts
 * accompany it. Evidence read from another image is never silently accepted. */
export function verifyGoCompilerEvidenceImage(value: unknown, context: { facts: Projection; applicationBuildPremise?: Readonly<GoApplicationBuildPremise> | undefined; evaluationAcquisition: Acquisition; carrierAcquisition: Acquisition }): GoCompilerEvidenceImage {
  const record = goCompilerEvidenceImageSchema.parse(value), { facts, applicationBuildPremise: premise } = context, demands = record.demands;
  if (record.image === record.applicationImage || Object.values(demands).every(item => item === null)) throw new Error("Evidence image is not a separate demand acquisition.");
  if (record.revision !== facts.revision || record.applicationImage !== facts.image || record.compilerFactsDigest !== facts.inventoryDigest || record.buildDigest !== facts.dependencyInventory?.buildDigest)
    throw new Error("Evidence image belongs to another compiler projection.");
  if (!premise || premise.image !== record.applicationImage || premise.application.path !== record.application.path || premise.application.bytes !== record.application.bytes || premise.application.digest !== record.application.digest
    || premise.originalBuild.buildDigest !== record.buildDigest || premise.originalBuild.compilerFactsDigest !== record.compilerFactsDigest)
    throw new Error("Evidence image is not bound to the observed application binary.");
  for (const [name, acquisition, expected] of [["evaluation", context.evaluationAcquisition, demands.evaluation], ["carrier", context.carrierAcquisition, demands.carrier]] as const)
    if ((acquisition === undefined) !== (expected === null) || acquisition !== undefined && acquisition.digest !== expected) throw new Error(`Evidence image ${name} demand differs from its acquisition receipt.`);
  return record;
}
