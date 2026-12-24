import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { posix } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

export const ECMA_MODULE_SNAPSHOT_SHA256 = createHash("sha256").update(readFileSync(fileURLToPath(import.meta.url))).digest("hex");
export interface EcmaSnapshotFile { path: string; body: string; }
export interface EcmaModuleLink {
  from: string;
  specifier: string;
  to: string | null;
  status: "selected-source" | "workspace-source-candidate" | "source-build-candidate" | "unresolved";
  evidencePaths: string[];
}

/** A closed, in-memory resolution surface. Workspace manifests establish
 * source candidates, not installed-package identity or executable build parity.
 * Nothing here loads application code or reads an ambient project filesystem. */
export function createEcmaModuleSnapshot(root: string, sources: EcmaSnapshotFile[], metadata: EcmaSnapshotFile[], defaults: ts.CompilerOptions) {
  const sourceBodies = new Map(sources.map(file => [posix.join(root, file.path), file.body]));
  const bodies = new Map(sourceBodies);
  const packages = new Map<string, string>();
  for (const file of metadata) {
    if (!file.path || file.path.startsWith("/") || file.path.includes("\\") || file.path.split("/").some(part => part === ".." || part === ".") || !file.path.endsWith(".json") || typeof file.body !== "string") throw new Error("Module resolution metadata requires relative JSON/config paths with exact bodies.");
    const absolute = posix.join(root, file.path);
    if (bodies.has(absolute)) throw new Error("Module resolution snapshot contains a duplicate path.");
    bodies.set(absolute, file.body);
    if (posix.basename(file.path) !== "package.json") continue;
    const value: unknown = JSON.parse(file.body);
    const name = value && typeof value === "object" && "name" in value ? value.name : undefined;
    if (typeof name !== "string") continue;
    if (!/^(?:@[a-zA-Z0-9._-]+\/)?[a-zA-Z0-9._-]+$/u.test(name) || name === "." || name === "..") throw new Error("Module snapshot has an invalid package name.");
    if (packages.has(name)) throw new Error(`Module snapshot has duplicate workspace package '${name}'.`);
    packages.set(name, posix.dirname(absolute));
  }
  const canonical = (path: string): string => {
    const normalized = posix.normalize(path.replace(/\\/gu, "/"));
    const prefix = `${root}/node_modules/`;
    if (!normalized.startsWith(prefix)) return normalized;
    const parts = normalized.slice(prefix.length).split("/");
    const name = parts[0]?.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]!;
    const directory = packages.get(name);
    return directory ? posix.join(directory, ...parts.slice(name.startsWith("@") ? 2 : 1)) : normalized;
  };
  const directoryExists = (path: string): boolean => {
    const prefix = `${canonical(path).replace(/\/$/u, "")}/`;
    return [...bodies.keys()].some(candidate => candidate.startsWith(prefix)) || path === `${root}/node_modules` || [...packages.keys()].some(name => `${root}/node_modules/${name}`.startsWith(`${path}/`));
  };
  const configHost: ts.ParseConfigFileHost = {
    useCaseSensitiveFileNames: true,
    fileExists: path => bodies.has(canonical(path)),
    readFile: path => bodies.get(canonical(path)),
    readDirectory: path => [...sourceBodies.keys()].filter(candidate => candidate.startsWith(`${canonical(path)}/`)),
    directoryExists,
    realpath: canonical,
    getCurrentDirectory: () => root,
    onUnRecoverableConfigFileDiagnostic: diagnostic => { throw new Error(`Module snapshot config: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, " ")}`); },
  };
  const configs = new Map<string, ts.CompilerOptions>();
  for (const file of metadata.filter(file => /(?:^|\/)(?:tsconfig|jsconfig)\.json$/u.test(file.path))) {
    const absolute = posix.join(root, file.path);
    const parsed = ts.getParsedCommandLineOfConfigFile(absolute, {}, configHost);
    const errors = parsed?.errors.filter(error => ![18002, 18003].includes(error.code)) ?? [];
    if (!parsed || errors.length) throw new Error(`Module snapshot config '${file.path}' is incomplete or invalid: ${errors.map(error => ts.flattenDiagnosticMessageText(error.messageText, " ")).join("; ")}`);
    configs.set(posix.dirname(absolute), parsed.options);
  }
  const nearestOptions = (path: string): ts.CompilerOptions => [...configs].filter(([directory]) => path.startsWith(`${directory}/`)).sort(([left], [right]) => right.length - left.length)[0]?.[1] ?? defaults;
  const projections = new Map<string, string[]>();
  for (const [directory, options] of configs) {
    // No guessed src/dist conventions, inferred rootDir, outFile or custom
    // emitters. A projection remains explicitly unverified build provenance.
    if (!options.rootDir || !options.outDir || options.outFile || options.noEmit || options.emitDeclarationOnly) continue;
    for (const path of sourceBodies.keys()) {
      if (!path.startsWith(`${directory}/`) || !path.startsWith(`${options.rootDir}/`) || /\.d\.[cm]?ts$/u.test(path)) continue;
      const extension = posix.extname(path);
      if (![".ts", ".tsx", ".mts", ".cts"].includes(extension)) continue;
      const relative = posix.relative(options.rootDir, path).slice(0, -extension.length);
      const jsExtension = extension === ".mts" ? ".mjs" : extension === ".cts" ? ".cjs" : extension === ".tsx" && options.jsx === ts.JsxEmit.Preserve ? ".jsx" : ".js";
      const declaration = extension === ".mts" ? ".d.mts" : extension === ".cts" ? ".d.cts" : ".d.ts";
      for (const suffix of [jsExtension, declaration]) {
        const output = posix.join(options.outDir, `${relative}${suffix}`);
        projections.set(output, [...new Set([...(projections.get(output) ?? []), path])]);
      }
    }
  }
  const projected = (path: string): string | undefined => {
    const candidates = projections.get(canonical(path));
    return candidates?.length === 1 ? candidates[0] : undefined;
  };
  const host: ts.ModuleResolutionHost = {
    fileExists: path => bodies.has(canonical(path)) || projected(path) !== undefined,
    readFile: path => bodies.get(canonical(path)) ?? sourceBodies.get(projected(path) ?? ""),
    directoryExists: path => directoryExists(path) || [...projections.keys()].some(candidate => candidate.startsWith(`${canonical(path)}/`)),
    realpath: canonical,
    getCurrentDirectory: () => root,
  };
  const links = new Map<string, EcmaModuleLink>();
  return {
    links,
    resolve(specifier: string, importer: string): ts.ResolvedModule | undefined {
      const options = nearestOptions(canonical(importer));
      const result = ts.resolveModuleName(specifier, importer, { ...defaults, ...options }, host).resolvedModule;
      const resolvedPath = result ? canonical(result.resolvedFileName) : undefined;
      const sourcePath = resolvedPath && sourceBodies.has(resolvedPath) ? resolvedPath : resolvedPath ? projected(resolvedPath) : undefined;
      const projection = sourcePath !== undefined && sourcePath !== resolvedPath;
      const link: EcmaModuleLink = {
        from: posix.relative(root, canonical(importer)), specifier,
        to: sourcePath ? posix.relative(root, sourcePath) : null,
        status: !sourcePath ? "unresolved" : projection ? "source-build-candidate" : !specifier.startsWith(".") ? "workspace-source-candidate" : "selected-source",
        // The selected config surface is small and immutable; retain all its
        // bytes rather than claiming a partial config dependency trace is exact.
        evidencePaths: metadata.map(file => file.path).sort(),
      };
      links.set(`${link.from}\0${specifier}`, link);
      return sourcePath ? { resolvedFileName: sourcePath, isExternalLibraryImport: false } : undefined;
    },
  };
}
