import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { lstat, readFile, realpath, stat } from "node:fs/promises";
import { dirname, resolve, sep } from "node:path";
import { z } from "zod";

/** Explicit operator preparation adapters, separate from product code and proof
 * authority. Additional native toolchains implement this preparation contract;
 * they do not need changes to the graph or the execution proof model. */
export const nativeToolchainSchema = z.object({
  provider: z.literal("prisma-schema"),
  owner: z.string().min(1).max(500),
  packageChain: z.array(z.string().regex(/^(?:@[a-zA-Z0-9_.-]+\/)?[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/u)).min(1).max(8),
  binaryTarget: z.enum(["linux-arm64-openssl-3.0.x", "debian-openssl-3.0.x", "linux-musl-openssl-3.0.x", "linux-musl-arm64-openssl-3.0.x"]),
}).strict();
export type NativeToolchainRecipe = z.infer<typeof nativeToolchainSchema>;
export const nativeToolchainsSchema = z.array(nativeToolchainSchema).max(16);

export async function prepareNativeToolchain(workspace: string, input: unknown) {
  const recipe = nativeToolchainSchema.parse(input), root = await realpath(workspace);
  const contained = async (path: string) => {
    const actual = await realpath(path);
    if (!actual.startsWith(`${root}${sep}`)) throw new Error("Native toolchain dependency must belong to this prepared workspace, not another checkout.");
    return actual;
  };
  let manifest = await contained(resolve(root, recipe.owner, "package.json"));
  const packages: Array<{ name: string; version: string; manifestSha256: string }> = [];
  for (const name of recipe.packageChain) {
    manifest = await contained(createRequire(manifest).resolve(`${name}/package.json`));
    const body = await readFile(manifest), pkg = JSON.parse(body.toString());
    if (pkg.name !== name || typeof pkg.version !== "string") throw new Error(`Native toolchain package identity mismatch: ${name}`);
    packages.push({ name, version: pkg.version, manifestSha256: createHash("sha256").update(body).digest("hex") });
  }
  if (packages.at(-1)?.name !== "@prisma/engines") throw new Error("Prisma schema adapter requires the installed @prisma/engines package, resolved through its actual dependency chain.");
  const require = createRequire(manifest);
  // Resolve and containment-check every executable provider before loading it.
  const fetchPath = await contained(require.resolve("@prisma/fetch-engine"));
  const versionPath = await contained(require.resolve("@prisma/engines-version"));
  const { enginesVersion } = require(versionPath) as { enginesVersion: string };
  if (!/^[a-f0-9]{40}$/u.test(enginesVersion)) throw new Error("Installed Prisma engine commit is not an immutable revision.");
  const { download, BinaryType } = require(fetchPath) as {
    BinaryType: { SchemaEngineBinary: string };
    download: (options: Record<string, unknown>) => Promise<unknown>;
  };
  const directory = dirname(manifest), startedAt = new Date().toISOString();
  const artifactPath = resolve(directory, `schema-engine-${recipe.binaryTarget}`);
  const existing = await lstat(artifactPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (existing && (!existing.isFile() || existing.isSymbolicLink())) throw new Error("Native artifact destination must be a regular owned file, never a symlink or directory.");
  // Use the installed vendor's checksum-aware downloader. Unlike postinstall,
  // a missing artifact or failed download must be fatal, never failSilent.
  await download({ binaries: { [BinaryType.SchemaEngineBinary]: directory }, version: enginesVersion,
    binaryTargets: [recipe.binaryTarget], failSilent: false, showProgress: false });
  const artifact = await contained(artifactPath);
  const metadata = await stat(artifact);
  if (!metadata.isFile() || metadata.size === 0 || !(metadata.mode & 0o111)) throw new Error("Prepared schema engine is missing, empty, or not executable.");
  return { schemaVersion: 1, provider: recipe.provider, packages, binaryTarget: recipe.binaryTarget, engineRevision: enginesVersion,
    artifact: artifact.slice(root.length + 1), bytes: metadata.size, sha256: createHash("sha256").update(await readFile(artifact)).digest("hex"),
    startedAt, completedAt: new Date().toISOString(), certifiesProductBehavior: false };
}
