import { z } from "zod";
/** Explicit physical coordinates; absence preserves the original receipt's semantics. */
export const goSourceCoordinatesSchema = z.object({ kind: z.literal("GoSourceCoordinates"), version: z.literal(1), scope: z.literal("physical-file-utf8-v1") }).strict();
