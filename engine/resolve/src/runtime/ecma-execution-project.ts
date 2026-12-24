import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import ts from "typescript";

export interface EcmaExecutionProject {
  options: ts.CompilerOptions;
  parsed: ts.ParsedCommandLine | null;
  format: "module" | "commonjs";
  evidenceFiles: Array<{ path: string; sha256: string }>;
  compilerOptionsSha256: string;
}

/** Compiler input absence is a preparation demand, not a target assertion
 * failure. Syntax and invalid compiler options are deliberately not retryable
 * through dependency installation. */
export class EcmaProjectInputsMissing extends Error {
  constructor(readonly sourcePath: string, readonly configPath: string, readonly diagnosticCodes: number[], message: string) {
    super(message);
    this.name = "EcmaProjectInputsMissing";
  }
}

export function findEcmaProjectConfig(workspace: string, source: string): string | null {
  const root = realpathSync(workspace), absolute = existsSync(source) ? realpathSync(source) : resolve(source);
  const nearest = (name: string): string | null => {
    let directory = dirname(absolute);
    while (directory === root || directory.startsWith(`${root}${sep}`)) {
      const candidate = join(directory, name);
      if (existsSync(candidate)) return candidate;
      if (directory === root) break;
      directory = dirname(directory);
    }
    return null;
  };
  return nearest("tsconfig.json") ?? nearest("jsconfig.json");
}

/** Read current compiler and package semantics; never cache by pathname across
 * proof phases. Capture inherited config bytes, including package-based extends. */
export function readEcmaExecutionProject(workspace: string, source: string, mode: "files" | "options" = "files"): EcmaExecutionProject {
  const root = realpathSync(workspace), absolute = existsSync(source) ? realpathSync(source) : resolve(source);
  const evidence = new Map<string, string>();
  const workspacePackages = workspacePackageDirectories(root);
  const redirected = (path: string): string => redirectWorkspacePackagePath(root, path, workspacePackages) ?? path;
  const read = (path: string): string | undefined => {
    const selected = redirected(path);
    if (!existsSync(selected)) return undefined;
    const actual = realpathSync(selected);
    if (actual !== root && !actual.startsWith(`${root}${sep}`)) throw new Error(`ECMAScript project configuration escapes the workspace: ${path}`);
    const body = readFileSync(actual, "utf8");
    evidence.set(relative(root, actual).split(sep).join("/"), hash(body));
    return rewriteWorkspaceConfigExtends(body, workspacePackages);
  };
  const nearest = (name: string): string | null => {
    let directory = dirname(absolute);
    while (directory === root || directory.startsWith(`${root}${sep}`)) {
      const candidate = join(directory, name);
      if (existsSync(candidate)) return candidate;
      if (directory === root) break;
      directory = dirname(directory);
    }
    return null;
  };
  const configPath = findEcmaProjectConfig(root, absolute);
  let fatal: ts.Diagnostic | undefined;
  // Import-mode selection needs compiler options, not a recursive enumeration
  // of every project source for every import. Still use the compiler's real
  // config/extends/package resolver and validate its diagnostics. Only the
  // output-to-source mapper requests file enumeration. An options-only result
  // exposes no parsed file inventory and cannot authorize an emit mapping.
  const parsed = configPath ? ts.getParsedCommandLineOfConfigFile(configPath, {}, {
    ...ts.sys,
    ...(mode === "options" ? { readDirectory: () => [] } : {}),
    // A package-manager link may still name a removed sibling worktree.  For
    // TypeScript `extends`, resolve the declared package back to the current
    // repository's owned package before deciding an input is missing.
    fileExists: path => existsSync(redirected(path)),
    readFile: read,
    // Config `extends: "@scope/package/tsconfig.json"` is resolved from the
    // compiler host's current directory.  Resolve runs outside the target
    // repository, so the default process cwd would incorrectly search Resolve
    // itself instead of the inspected workspace.
    getCurrentDirectory: () => root,
    onUnRecoverableConfigFileDiagnostic: diagnostic => { fatal = diagnostic; },
  }) : null;
  const errors = parsed?.errors.filter(error => ![18002, 18003].includes(error.code)) ?? [];
  if (configPath && (!parsed || fatal || errors.length)) {
    const diagnostics = [...(fatal ? [fatal] : []), ...errors];
    const message = `ECMAScript project configuration is incomplete: ${diagnostics.map(error => ts.flattenDiagnosticMessageText(error.messageText, " ")).join("; ")}`;
    if (diagnostics.length && diagnostics.every(error => [6053, 5083].includes(error.code))) {
      throw new EcmaProjectInputsMissing(relative(root, absolute).split(sep).join("/"), relative(root, configPath).split(sep).join("/"), diagnostics.map(error => error.code), message);
    }
    throw new Error(message);
  }
  const options = parsed?.options ?? {};
  const packagePath = nearest("package.json"), body = packagePath ? read(packagePath) : undefined;
  const descriptor: unknown = body === undefined ? {} : JSON.parse(body);
  const modulePackage = descriptor !== null && typeof descriptor === "object" && "type" in descriptor && descriptor.type === "module";
  const extension = extname(absolute).toLowerCase();
  const commonJsOption = options.module !== undefined && [ts.ModuleKind.CommonJS, ts.ModuleKind.AMD, ts.ModuleKind.UMD, ts.ModuleKind.System].includes(options.module);
  const explicitEsmOption = options.module !== undefined && !commonJsOption && ![ts.ModuleKind.Node16, ts.ModuleKind.NodeNext, ts.ModuleKind.Preserve].includes(options.module);
  const format = [".mts", ".mjs"].includes(extension) ? "module" : [".cts", ".cjs"].includes(extension) ? "commonjs" : commonJsOption ? "commonjs" : explicitEsmOption || modulePackage ? "module" : "commonjs";
  return { options, parsed: mode === "files" ? parsed ?? null : null, format, compilerOptionsSha256: hash(JSON.stringify(serializableEcmaCompilerOptions(options))), evidenceFiles: [...evidence].map(([path, sha256]) => ({ path, sha256 })).sort((left, right) => left.path.localeCompare(right.path)) };
}

function rewriteWorkspaceConfigExtends(body: string, packages: Map<string, string>): string {
  // TypeScript resolves a package `extends` through the host process cwd
  // before it invokes the supplied file callbacks.  Replace only a declared
  // workspace package reference with its immutable in-repository config path;
  // the original config bytes are still the evidence commitment above.
  return body.replace(/(["']extends["']\s*:\s*["'])([^"']+)(["'])/u, (_all, prefix: string, reference: string, suffix: string) => {
    const name = [...packages.keys()].filter(candidate => reference === candidate || reference.startsWith(`${candidate}/`)).sort((a, b) => b.length - a.length)[0];
    if (!name) return `${prefix}${reference}${suffix}`;
    const directory = packages.get(name)!;
    const rest = reference.slice(name.length).replace(/^\//u, "");
    const target = join(directory, rest || "tsconfig.json");
    return existsSync(target) ? `${prefix}${target.split(sep).join("/")}${suffix}` : `${prefix}${reference}${suffix}`;
  });
}

const packageDirectoryCache = new Map<string, Map<string, string>>();

function workspacePackageDirectories(root: string): Map<string, string> {
  const cached = packageDirectoryCache.get(root);
  if (cached) return cached;
  const packages = new Map<string, string>();
  const paths = workspaceManifestPaths(root);
  for (const path of paths.sort()) {
    try {
      const descriptor: unknown = JSON.parse(readFileSync(path, "utf8"));
      const name = descriptor && typeof descriptor === "object" ? (descriptor as { name?: unknown }).name : undefined;
      if (typeof name !== "string" || !name || packages.has(name)) continue;
      const directory = dirname(realpathSync(path));
      if (directory === root || directory.startsWith(`${root}${sep}`)) packages.set(name, directory);
    } catch { /* A malformed unrelated manifest is not an extends candidate. */ }
  }
  packageDirectoryCache.set(root, packages);
  return packages;
}

function workspaceManifestPaths(root: string): string[] {
  const skip = new Set([".git", ".qa", ".resolve", ".agents", ".codex", "node_modules", "dist", "build", ".turbo", "coverage", "__pycache__"]);
  const paths: string[] = [];
  const visit = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) { if (!skip.has(entry.name)) visit(join(directory, entry.name)); }
      else if (entry.isFile() && entry.name === "package.json") paths.push(join(directory, entry.name));
    }
  };
  visit(root);
  return paths;
}

function redirectWorkspacePackagePath(root: string, path: string, packages: Map<string, string>): string | null {
  const parts = resolve(path).split(sep);
  const marker = parts.lastIndexOf("node_modules");
  if (marker < 0 || marker + 1 >= parts.length) return null;
  const scoped = parts[marker + 1]!.startsWith("@");
  const nameParts = parts.slice(marker + 1, marker + (scoped ? 3 : 2));
  if (nameParts.length !== (scoped ? 2 : 1)) return null;
  const directory = packages.get(nameParts.join("/"));
  if (!directory) return null;
  const suffix = parts.slice(marker + (scoped ? 3 : 2));
  const target = join(directory, ...suffix);
  const actual = resolve(target);
  return actual === root || actual.startsWith(`${root}${sep}`) ? actual : null;
}

export function serializableEcmaCompilerOptions(options: ts.CompilerOptions): Record<string, unknown> {
  return Object.fromEntries(Object.entries(options).filter(([key, value]) => !["configFile", "extendedSourceFiles"].includes(key) && typeof value !== "function" && value !== undefined).sort(([left], [right]) => left.localeCompare(right)));
}
function hash(value: string): string { return createHash("sha256").update(value).digest("hex"); }
