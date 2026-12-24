import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { readEcmaExecutionProject } from "./ecma-execution-project.js";
import type { EcmaProjectResolution } from "./ecma-project-resolution.js";
import { EcmaNativeResolver } from "./ecma-native-resolver.js";

export interface WorkspaceRuntimeMapping {
  kind: "owned-runtime-source" | "typescript-source-projection";
  runtimePath: string;
  runtimeSha256: string | null;
  buildParity: "same-source-file" | "unverified";
  modes: Array<"import" | "require">;
  nodeVersion: string;
  compilerVersion: string;
}

const resolverHash = createHash("sha256").update(readFileSync(fileURLToPath(import.meta.url))).update(readFileSync(fileURLToPath(new URL("./ecma-execution-project.js", import.meta.url)))).update(readFileSync(fileURLToPath(new URL("./ecma-native-resolver.js", import.meta.url)))).update(readFileSync(fileURLToPath(new URL("./ecma-native-resolver-worker.js", import.meta.url)))).digest("hex");
interface PackageOwner { path: string; directory: string; sha256: string; localDependencies: Set<string> }

/** Repository ownership and native Node selection are separate facts. A
 * workspace package is never demoted to a vendor merely because it is unbuilt.
 * Compiler output mapping may run real source in a source world, but is not a
 * certificate that a production build executes equivalent emitted bytes. */
export function createEcmaWorkspaceResolver(workspace: string, sourcePaths: readonly string[], lifecycle: { signal?: AbortSignal } = {}) {
  lifecycle.signal?.throwIfAborted();
  const root = realpathSync(workspace), sourceSet = new Set(sourcePaths);
  const packages = new Map<string, PackageOwner[]>();
  const owners: PackageOwner[] = [];
  for (const path of sourcePaths.filter(path => /(?:^|\/)package\.json$/u.test(path))) {
    if (path.startsWith("/") || path.split(/[\\/]/u).includes("..")) throw new Error("Workspace package inventory must contain relative paths.");
    const absolute = realpathSync(resolve(root, path));
    if (!within(root, absolute)) throw new Error("Workspace package manifest escapes its repository.");
    const body = readFileSync(absolute, "utf8");
    const descriptor: unknown = JSON.parse(body);
    const localDependencies = new Set<string>();
    if (descriptor && typeof descriptor === "object") {
      for (const field of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"] as const) {
        const entries = (descriptor as Record<string, unknown>)[field];
        if (!entries || typeof entries !== "object") continue;
        for (const [name, version] of Object.entries(entries)) if (typeof version === "string" && /^(?:workspace|file|link):/u.test(version)) localDependencies.add(name);
      }
    }
    const owner = { path: portable(relative(root, absolute)), directory: dirname(absolute), sha256: hash(body), localDependencies };
    owners.push(owner);
    const name = descriptor && typeof descriptor === "object" && "name" in descriptor ? descriptor.name : undefined;
    if (typeof name !== "string" || !name.trim()) continue;
    packages.set(name, [...(packages.get(name) ?? []), owner]);
  }
  const cache = new Map<string, Promise<EcmaProjectResolution | null>>();
  const nativeResolver = new EcmaNativeResolver();
  return {
    async dispose(): Promise<void> { cache.clear(); await nativeResolver.dispose(); },
    resolve(importer: string, specifier: string, forms: readonly string[]): Promise<EcmaProjectResolution | null> {
      const key = `${importer}\0${specifier}\0${[...forms].sort().join(",")}`;
      let result = cache.get(key);
      if (!result) { result = resolveOwned(importer, specifier, forms); cache.set(key, result); }
      return result;
    },
  };

  async function resolveOwned(importer: string, specifier: string, forms: readonly string[]): Promise<EcmaProjectResolution | null> {
    lifecycle.signal?.throwIfAborted();
    if (isBuiltin(specifier)) return null;
    const importerAbsolute = resolve(root, importer);
    if (!within(root, importerAbsolute)) throw new Error("Workspace package importer escapes the repository.");
    const matching = [...packages.keys()].filter(name => specifier === name || specifier.startsWith(`${name}/`)).sort((left, right) => right.length - left.length);
    const name = matching[0];
    const privateImport = specifier.startsWith("#");
    const importerOwner = owners.filter(owner => ownedFile(owner.directory, importerAbsolute)).sort((left, right) => right.directory.length - left.directory.length)[0];
    const dependencyName = specifier.split("/").slice(0, specifier.startsWith("@") ? 2 : 1).join("/");
    const declaredLocal = importerOwner?.localDependencies.has(dependencyName) ?? false;
    // Package names are not identities: dependency aliases may select an owned
    // package with a different name, and fixture manifests can duplicate names.
    // Let native selection identify the actual owner before classifying a cut.
    const importerProject = readEcmaExecutionProject(root, importerAbsolute, "options");
    const modes = new Set<"import" | "require">();
    if (forms.includes("require")) modes.add("require");
    // The owned runner transpiles TS/JSX CommonJS files with ModuleKind.CommonJS,
    // which lowers import() to require(). Plain .cjs keeps native import().
    const lowersDynamicImport = /\.(?:cts|mts|tsx?|jsx)$/iu.test(importer) && importerProject.format === "commonjs";
    if (forms.includes("dynamic")) modes.add(lowersDynamicImport ? "require" : "import");
    if (forms.some(form => !["require", "dynamic"].includes(form)) || !forms.length) modes.add(importerProject.format === "commonjs" ? "require" : "import");
    const orderedModes = [...modes].sort();
    const response = await nativeResolver.resolve(importerAbsolute, specifier, orderedModes, lifecycle.signal);
    if (response.error || !response.urls?.length) {
      if (!name && !privateImport && !declaredLocal && ["MODULE_NOT_FOUND", "ERR_MODULE_NOT_FOUND"].includes(response.error?.code ?? "")) return null;
      throw new Error(`Workspace package resolution for '${specifier}' failed: ${response.error?.code ?? "unknown"} ${response.error?.message ?? "no native result"}`);
    }
    const runtimePaths = [...new Set(response.urls.map(url => {
      const parsed = new URL(url);
      if (parsed.protocol !== "file:" || parsed.search || parsed.hash) throw new Error("Workspace package runtime entry must be an ordinary file URL.");
      return canonicalMissingPath(fileURLToPath(parsed));
    }))];
    const ownerOf = (path: string) => owners.filter(owner => ownedFile(owner.directory, path)).sort((left, right) => right.directory.length - left.directory.length)[0];
    if (!name && !declaredLocal && runtimePaths.every(path => !ownerOf(path) && !sourceSet.has(portable(relative(root, path))))) return null;
    if (runtimePaths.length !== 1) throw new Error(`Workspace package '${specifier}' selects different import/require entries; one source edge cannot represent both.`);
    const runtimePath = runtimePaths[0]!;
    const pkg = ownerOf(runtimePath);
    if (!pkg || name && !packages.get(name)!.some(owner => owner.directory === pkg.directory)) {
      if (!name && !declaredLocal && !sourceSet.has(portable(relative(root, runtimePath)))) return null;
      throw new Error(`Workspace package '${specifier}' resolves outside its inventoried owner; installed package identity differs.`);
    }
    const runtimeRelative = portable(relative(root, runtimePath));
    const direct = sourceSet.has(runtimeRelative) && !/\.d\.[cm]?ts$/u.test(runtimeRelative);
    const project = direct ? readEcmaExecutionProject(root, runtimePath, "options") : readEcmaExecutionProject(root, join(pkg.directory, "__resolve_entry__.ts"));
    const candidates = direct ? [runtimeRelative] : [];
    if (!direct && project.parsed && !project.options.noEmit && !project.options.emitDeclarationOnly && !project.options.outFile) {
      for (const path of project.parsed.fileNames) {
        const sourcePath = portable(relative(root, path));
        if (!sourceSet.has(sourcePath) || !within(pkg.directory, path) || /\.d\.[cm]?ts$/u.test(path) || ![".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"].includes(extname(path))) continue;
        if (ts.getOutputFileNames(project.parsed, path, false).some(output => resolve(output) === runtimePath)) candidates.push(sourcePath);
      }
    }
    if (candidates.length !== 1) throw new Error(`Workspace package '${specifier}' runtime entry '${runtimeRelative}' has ${candidates.length} inventoried source mappings; keep the owned boundary real and supply its build adapter.`);
    const evidenceFiles = [...new Map([...importerProject.evidenceFiles, ...project.evidenceFiles, { path: pkg.path, sha256: pkg.sha256 }].map(file => [file.path, file])).values()].sort((left, right) => left.path.localeCompare(right.path));
    const runtimeMapping: WorkspaceRuntimeMapping = { kind: direct ? "owned-runtime-source" : "typescript-source-projection", runtimePath: runtimeRelative, runtimeSha256: existsSync(runtimePath) ? hash(readFileSync(runtimePath)) : null, buildParity: direct ? "same-source-file" : "unverified", modes: orderedModes, nodeVersion: process.version, compilerVersion: ts.version };
    return { internal: true, candidates, evidencePaths: evidenceFiles.map(file => file.path), diagnostics: [], resolverSha256: resolverHash, compilerOptionsSha256: hash(JSON.stringify([importerProject.compilerOptionsSha256, project.compilerOptionsSha256])), evidenceFiles, runtimeMapping };
  }
}

function within(root: string, path: string): boolean { return path === root || path.startsWith(`${root}${sep}`); }
function ownedFile(root: string, path: string): boolean { return within(root, path) && !relative(root, path).split(sep).includes("node_modules"); }
function portable(path: string): string { return path.split(sep).join("/"); }
function hash(value: string | Uint8Array): string { return createHash("sha256").update(value).digest("hex"); }
function canonicalMissingPath(path: string): string {
  if (existsSync(path)) return realpathSync(path);
  const parent = dirname(path);
  if (parent === path) throw new Error("Workspace runtime entry has no existing parent.");
  return join(canonicalMissingPath(parent), relative(parent, path));
}
