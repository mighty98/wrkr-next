import { dirname, extname, relative, resolve, sep } from "node:path";
import { createHash } from "node:crypto";
import ts from "typescript";
import { createEcmaWorkspaceResolver, type WorkspaceRuntimeMapping } from "./ecma-workspace-resolution.js";

export interface EcmaProjectResolution {
  internal: boolean;
  candidates: string[];
  evidencePaths: string[];
  diagnostics: string[];
  /** Exact compiler/config authority used to classify this alias as product
   * source rather than a replaceable package boundary. */
  resolverSha256: string;
  compilerOptionsSha256: string;
  evidenceFiles: Array<{ path: string; sha256: string }>;
  runtimeMapping?: WorkspaceRuntimeMapping;
}

interface AliasProject {
  configPath: string;
  directory: string;
  files: ReadonlySet<string>;
  options: ts.CompilerOptions;
  aliases: string[];
  aliasTargets: Readonly<Record<string, readonly string[]>>;
  diagnostics: string[];
  compilerOptionsSha256: string;
  evidenceFiles: Array<{ path: string; sha256: string }>;
}

export interface EcmaProjectResolver {
  dispose?(): Promise<void>;
  resolve(importerPath: string, specifier: string): EcmaProjectResolution | null;
  resolveType(importerPath: string, specifier: string, mode?: "import" | "require"): EcmaProjectResolution;
  resolveWorkspace?(importerPath: string, specifier: string, forms: readonly string[]): Promise<EcmaProjectResolution | null>;
  configPaths: string[];
  resolverSha256: string;
}

export const ECMA_PROJECT_RESOLVER_ID = "resolve-ecma-project-alias@1";
export const ECMA_PROJECT_RESOLVER_SHA256 = createHash("sha256").update([
  ECMA_PROJECT_RESOLVER_ID,
  "typescript-resolve-module-name",
  "nearest-containing-config",
  "tracked-source-candidate",
  "exact-single-target",
].join("\0")).digest("hex");

/**
 * Runtime alias resolution is restricted to project-local `paths`; ordinary
 * imports retain the language pack's conservative resolver. The separate type
 * path delegates declaration and conditional selection to the compiler without
 * pretending that a type dependency evaluates a module.
 */
export function createEcmaProjectResolver(root: string, sourcePaths: readonly string[], lifecycle: { signal?: AbortSignal } = {}): EcmaProjectResolver {
  lifecycle.signal?.throwIfAborted();
  const rootPath = resolve(root), sourceSet = new Set(sourcePaths.map(cleanPath));
  const configPaths = sourcePaths.filter(isEcmaConfigPath).sort();
  const projects: AliasProject[] = [];
  const host: ts.ParseConfigFileHost = {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: () => undefined,
  };
  for (const configPath of configPaths) {
    lifecycle.signal?.throwIfAborted();
    const absoluteConfig = resolve(rootPath, configPath);
    const parsed = ts.getParsedCommandLineOfConfigFile(absoluteConfig, {}, host);
    if (!parsed) continue;
    const files = new Set(parsed.fileNames.flatMap((path) => {
      const relativePath = inside(rootPath, path);
      return relativePath && sourceSet.has(relativePath) ? [relativePath] : [];
    }));
    projects.push({
      configPath: cleanPath(configPath),
      directory: cleanPath(relative(rootPath, dirname(absoluteConfig))) || ".",
      files,
      options: parsed.options,
      aliases: Object.keys(parsed.options.paths ?? {}),
      aliasTargets: parsed.options.paths ?? {},
      diagnostics: parsed.errors.map(formatDiagnostic),
      compilerOptionsSha256: digest(canonical(serializableOptions(parsed.options))),
      evidenceFiles: configEvidenceFiles(absoluteConfig, rootPath),
    });
  }
  const moduleCache = ts.createModuleResolutionCache(rootPath, (value) => value, {});
  let workspaceResolver: ReturnType<typeof createEcmaWorkspaceResolver> | undefined;
  return {
    async dispose(): Promise<void> { await workspaceResolver?.dispose(); workspaceResolver = undefined; },
    resolverSha256: ECMA_PROJECT_RESOLVER_SHA256,
    configPaths: projects.map(({ configPath }) => configPath),
    resolveWorkspace: (importer, specifier, forms) => (workspaceResolver ??= createEcmaWorkspaceResolver(rootPath, sourcePaths, lifecycle)).resolve(importer, specifier, forms),
    resolveType(importerPath, specifier, resolutionMode) {
      const importer = cleanPath(importerPath), matching = projects.filter(project => project.files.has(importer));
      const depth = matching.length ? Math.max(...matching.map(project => pathDepth(project.directory))) : -1;
      const selected = matching.filter(project => pathDepth(project.directory) === depth);
      const options = selected.length ? selected.map(project => project.options) : [{ moduleResolution: ts.ModuleResolutionKind.NodeNext, module: ts.ModuleKind.NodeNext, allowJs: true }];
      const candidates = new Set<string>(), diagnostics = new Set(selected.flatMap(project => project.diagnostics));
      for (const compilerOptions of options) {
        const containingFile = resolve(rootPath, importer);
        const mode = resolutionMode === "import" ? ts.ModuleKind.ESNext : resolutionMode === "require" ? ts.ModuleKind.CommonJS
          : ts.getImpliedNodeFormatForFile(containingFile, moduleCache.getPackageJsonInfoCache(), ts.sys, compilerOptions);
        const resolved = ts.resolveModuleName(specifier, containingFile, compilerOptions, ts.sys, moduleCache, undefined, mode).resolvedModule;
        if (!resolved) continue;
        const candidate = inside(rootPath, resolved.resolvedFileName);
        if (candidate && sourceSet.has(candidate)) candidates.add(candidate);
        else diagnostics.add("Resolved type dependency lies outside the committed source inventory.");
      }
      return {
        internal: specifier.startsWith(".") || selected.some(project => project.aliases.some(pattern => aliasCapture(pattern, stripQuery(specifier)) !== null)),
        candidates: [...candidates].sort(), evidencePaths: selected.map(project => project.configPath).sort(), diagnostics: [...diagnostics].sort(),
        resolverSha256: ECMA_PROJECT_RESOLVER_SHA256, compilerOptionsSha256: digest(canonical(options.map(serializableOptions))),
        evidenceFiles: uniqueEvidenceFiles(selected.flatMap(project => project.evidenceFiles)),
      };
    },
    resolve(importerPath, specifier) {
      const importer = cleanPath(importerPath);
      const cleanSpecifier = stripQuery(specifier);
      const matching = projects.filter((project) => project.files.has(importer) && project.aliases.some((pattern) => aliasCapture(pattern, cleanSpecifier) !== null));
      if (!matching.length) return null;
      const depth = Math.max(...matching.map(({ directory }) => pathDepth(directory)));
      const selected = matching.filter(({ directory }) => pathDepth(directory) === depth);
      const candidates = new Set<string>(), diagnostics = new Set<string>();
      for (const project of selected) {
        for (const diagnostic of project.diagnostics) diagnostics.add(diagnostic);
        const resolution = ts.resolveModuleName(cleanSpecifier, resolve(rootPath, importer), project.options, ts.sys, moduleCache).resolvedModule;
        if (resolution) {
          const candidate = inside(rootPath, resolution.resolvedFileName);
          if (candidate && sourceSet.has(candidate)) candidates.add(candidate);
        }
        const pathsBasePath = (project.options as ts.CompilerOptions & { pathsBasePath?: string }).pathsBasePath;
        const base = pathsBasePath ?? project.options.baseUrl ?? resolve(rootPath, project.directory);
        for (const pattern of project.aliases) {
          const capture = aliasCapture(pattern, cleanSpecifier);
          if (capture === null) continue;
          for (const target of project.aliasTargets[pattern] ?? []) for (const candidate of sourceCandidates(resolve(base, target.replace("*", capture)), rootPath, sourceSet)) candidates.add(candidate);
        }
      }
      return {
        internal: true,
        candidates: [...candidates].sort(),
        evidencePaths: selected.map(({ configPath }) => configPath).sort(),
        diagnostics: [...diagnostics].sort(),
        resolverSha256: ECMA_PROJECT_RESOLVER_SHA256,
        compilerOptionsSha256: digest(canonical(selected.map(({ compilerOptionsSha256 }) => compilerOptionsSha256).sort())),
        evidenceFiles: uniqueEvidenceFiles(selected.flatMap(({ evidenceFiles }) => evidenceFiles)),
      };
    },
  };
}

function configEvidenceFiles(configPath: string, root: string, seen = new Set<string>()): Array<{ path: string; sha256: string }> {
  const clean = inside(root, configPath);
  if (!clean || seen.has(clean)) return [];
  const body = ts.sys.readFile(configPath);
  if (body === undefined) return [];
  seen.add(clean);
  const output = [{ path: clean, sha256: digest(body) }];
  const parsed = ts.parseConfigFileTextToJson(configPath, body).config as { extends?: string | string[] } | undefined;
  const inherited = typeof parsed?.extends === "string" ? [parsed.extends] : Array.isArray(parsed?.extends) ? parsed.extends : [];
  for (const item of inherited) {
    if (!item.startsWith(".") && !item.startsWith("/")) continue;
    const base = resolve(dirname(configPath), item);
    const candidates = extname(base) ? [base] : [`${base}.json`, resolve(base, "tsconfig.json")];
    const target = candidates.find((candidate) => ts.sys.fileExists(candidate));
    if (target) output.push(...configEvidenceFiles(target, root, seen));
  }
  return uniqueEvidenceFiles(output);
}

function serializableOptions(options: ts.CompilerOptions): Record<string, unknown> {
  const output: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(options).sort(([left], [right]) => left.localeCompare(right))) {
    if (["configFile", "extendedSourceFiles"].includes(key) || typeof value === "function" || value === undefined) continue;
    output[key] = value;
  }
  return output;
}
function uniqueEvidenceFiles(values: Array<{ path: string; sha256: string }>): Array<{ path: string; sha256: string }> {
  return [...new Map(values.map((item) => [`${item.path}\0${item.sha256}`, item])).values()].sort((left, right) => left.path.localeCompare(right.path) || left.sha256.localeCompare(right.sha256));
}
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
  return JSON.stringify(value) ?? "null";
}
function digest(value: string): string { return createHash("sha256").update(value).digest("hex"); }

function isEcmaConfigPath(path: string): boolean { return /(?:^|\/)(?:tsconfig|jsconfig)(?:\.[^/]+)?\.json$/iu.test(path); }
function aliasCapture(pattern: string, specifier: string): string | null {
  const star = pattern.indexOf("*");
  if (star < 0) return pattern === specifier ? "" : null;
  const prefix = pattern.slice(0, star), suffix = pattern.slice(star + 1);
  return specifier.startsWith(prefix) && specifier.endsWith(suffix) ? specifier.slice(prefix.length, specifier.length - suffix.length) : null;
}
function sourceCandidates(absoluteTarget: string, root: string, sourcePaths: ReadonlySet<string>): string[] {
  const extension = extname(absoluteTarget).toLowerCase(), codeExtensions = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".d.ts"];
  const runtimeBase = /\.(?:mjs|cjs|js|jsx)$/iu.test(absoluteTarget) ? absoluteTarget.replace(/\.(?:mjs|cjs|js|jsx)$/iu, "") : absoluteTarget;
  const variants = extension
    ? [absoluteTarget, ...(/\.(?:mjs|cjs|js|jsx)$/iu.test(absoluteTarget) ? codeExtensions.map((item) => `${runtimeBase}${item}`) : [])]
    : [absoluteTarget, ...codeExtensions.map((item) => `${absoluteTarget}${item}`), ...codeExtensions.map((item) => resolve(absoluteTarget, `index${item}`))];
  return [...new Set(variants.flatMap((path) => { const candidate = inside(root, path); return candidate && sourcePaths.has(candidate) ? [candidate] : []; }))].sort();
}
function pathDepth(path: string): number { return path === "." ? 0 : path.split("/").length; }
function inside(root: string, path: string): string | null {
  const absolute = resolve(path), prefix = `${root}${sep}`;
  if (absolute !== root && !absolute.startsWith(prefix)) return null;
  return cleanPath(relative(root, absolute));
}
function cleanPath(path: string): string { return path.replace(/\\/gu, "/").replace(/^\.\//u, "") || "."; }
function stripQuery(value: string): string { return value.split(/[?#]/u)[0] ?? value; }
function formatDiagnostic(diagnostic: ts.Diagnostic): string {
  const location = diagnostic.file && diagnostic.start !== undefined ? ` at ${cleanPath(diagnostic.file.fileName)}:${diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start).line + 1}` : "";
  return `TypeScript project diagnostic${location}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, " ")}`;
}
