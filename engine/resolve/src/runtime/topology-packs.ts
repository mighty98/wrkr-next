import { basename, dirname, extname, join } from "node:path";
import ts from "typescript";
import { createHash } from "node:crypto";
import { parseDeclarativeEventRoutesSource } from "../simulation/recorded-event-adapter.js";
import type { NerveEdgeKind, NerveNodeKind } from "./nerve-graph.js";
import { extractSqlLineage, type SqlLineageUnit } from "./sql-lineage.js";
import { analyzeDockerfileCompoundProcess } from "./dockerfile-compound-process.js";
import { discoverRubyFileLoads } from "@thewrkr/worlds/ruby-file-loads";

export interface TopologyComponent {
  adapter: string;
  name: string;
  owner: string;
  manifestPath: string;
  dependencies: string[];
  dependencyPaths: string[];
}

export interface TopologyImport {
  specifier: string;
  candidates: string[];
  /** Import syntax determines the dependency namespace. Missing/custom syntax
   * remains generic and cannot inherit Node builtin or package authority. */
  externalKind?: "node-package" | "go-package" | "python-module" | "rust-module" | "jvm-import" | "generic-module" | "github-action";
  /** An explicitly erased import is a type contract, not a module load.
   * Omission remains conservative runtime semantics for existing adapters. */
  phase?: "type";
  resolutionMode?: "import" | "require";
  /** Statically named bindings crossing this import. `*` is conservative. */
  importedNames?: string[];
  internal?: boolean;
  resolutionEvidencePaths?: string[];
  resolutionDiagnostics?: string[];
}

export interface TopologyResourceReference {
  kind: NerveNodeKind;
  name: string;
  authority: string | null;
  direction: "produce" | "consume";
  edge: NerveEdgeKind;
  /** Exact ECMAScript symbol containing this boundary operation when the AST
   * can prove one. Omitted means the conservative file envelope owns it. */
  sourceSymbol?: string;
  /** Syntactic access provenance, not receiver or deployment identity. */
  access?: TopologyResourceAccess;
}

export interface TopologyResourceAccess {
  sourcePath: string;
  sourceSha256: string;
  offsetUnit: "utf16";
  startOffset: number;
  endOffset: number;
  startLine: number;
  endLine: number;
  receiver: { text: string; startOffset: number; endOffset: number };
  operation: string;
}

export interface TopologyResourceIdentity {
  id: string;
  kind: NerveNodeKind;
  /** Unqualified adapter name; authority remains a separate identity field. */
  name: string;
  authority: string | null;
}

export interface TopologyDynamicBoundary {
  reason: string;
  /** A direct imported call may resolve to owned implementation source. */
  importedCall?: { specifier: string; imported: string };
  /** Data direction only. Even a read can have a changed selector or control
   * dependency, so this annotation never grants a completeness exemption. */
  propagation?: "input" | "output" | "bidirectional";
  /** Exact callable containing the unresolved boundary when the language
   * adapter can prove one. Absence deliberately retains the file envelope. */
  sourceSymbol?: string;
}

export interface TopologySourceObservation {
  packIds: string[];
  imports: TopologyImport[];
  resources: TopologyResourceReference[];
  dynamicBoundaryReasons: string[];
  dynamicBoundaries: TopologyDynamicBoundary[];
  analysisGaps: string[];
  symbols: TopologySymbol[];
  localSymbolReferences: Array<{ from: string; to: string; sites?: TopologyReferenceSite[] }>;
  importedSymbolReferences: Array<{ from: string; specifier: string; imported: string; sites?: TopologyReferenceSite[] }>;
}

/** Syntactic evidence, not execution or non-effect authority. A callable may be
 * invoked immediately, retained, or never invoked; that requires data flow. */
export interface TopologyReferenceSite {
  line: number;
  column: number;
  use: "direct-call" | "construction" | "value-reference" | "dynamic-import-binding" | "callback-argument";
  enclosingCallable: { line: number; column: number } | null;
}

export interface TopologySymbol { name: string; exportedName: string | null; startLine: number; endLine: number; callableBody?: true; }
export interface TopologyPackObservation {
  imports: TopologyImport[];
  resources: TopologyResourceReference[];
  dynamicBoundaryReasons: string[];
  dynamicBoundaries?: TopologyDynamicBoundary[];
  analysisGaps?: string[];
  symbols?: TopologySymbol[];
  localSymbolReferences?: TopologySourceObservation["localSymbolReferences"];
  importedSymbolReferences?: TopologySourceObservation["importedSymbolReferences"];
}

export interface TopologyPackContext {
  path: string;
  body: string;
  sourcePaths: ReadonlySet<string>;
  owner: string | null;
  ecmaSourceFile?: ts.SourceFile;
  goLexicalSource?: GoLexicalSource;
  sourceStrings?: Readonly<Record<string, string>>;
  rustLibrary?: { name: string; path: string; manifestPath: string };
  rustDependencies?: Readonly<Record<string,{path:string;conditional:boolean;manifestPaths?:string[]}>>;
}

export interface TopologyCapabilityPack {
  id: string;
  version: string;
  fileExtensions?: string[];
  contentMode?: "text" | "opaque";
  matches(path: string, body: string): boolean;
  extract(context: TopologyPackContext): TopologyPackObservation;
  /** Enumerate all direct possible intersections between existing resources.
   * Overlap is nontransitive: a broad domain is not an equivalence bridge.
   * This cannot remove edges, assert closure, or join distinct/unknown authorities. */
  resourceOverlaps?(resources: readonly TopologyResourceIdentity[]): Array<{ left: string; right: string }>;
}

const codeExtensions = new Set([".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts", ".ts", ".tsx"]);
const pythonExtensions = new Set([".py", ".pyi"]);
const javaExtensions = new Set([".java", ".kt", ".kts"]);
const styleExtensions = new Set([".css", ".scss", ".sass", ".less"]);
const opaqueAssetExtensions = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".woff", ".woff2", ".ttf", ".otf", ".pdf"]);
const staticDataExtensions = new Set([".json", ".yaml", ".yml"]);
const portableModuleExtensions = new Set([".c", ".h", ".cc", ".cpp", ".cxx", ".hh", ".hpp", ".hxx", ".m", ".mm", ".swift", ".cs", ".rb", ".php", ".lua", ".dart", ".sh", ".bash", ".zsh", ".fish"]);
const boundarySourceExtensions = new Set([...codeExtensions, ...pythonExtensions, ...javaExtensions, ".go", ".rs", ".cs", ".rb", ".php", ".scala", ".sql", ...portableModuleExtensions]);

export const BUILTIN_TOPOLOGY_PACKS: readonly TopologyCapabilityPack[] = [
  {
    id: "ecmascript-modules", version: "3",
    fileExtensions: [...codeExtensions],
    matches: (path) => codeExtensions.has(extname(path).toLowerCase()),
    extract: ({ path, body, sourcePaths, ecmaSourceFile }) => ({ ...ecmaModuleObservation(path, body, sourcePaths, ecmaSourceFile), resources: [] }),
  },
  {
    id: "rpc-contracts", version: "6",
    fileExtensions: [...codeExtensions],
    matches: (path, body) => codeExtensions.has(extname(path).toLowerCase()) && /\.(?:mutate|query|subscribe)|\.(?:mutation|query|subscription)\s*\(/u.test(body),
    extract: ({ path, body, ecmaSourceFile }) => rpcContractObservation(path, body, ecmaSourceFile),
  },
  {
    id: "python-modules", version: "2",
    fileExtensions: [...pythonExtensions],
    matches: (path) => pythonExtensions.has(extname(path).toLowerCase()),
    extract: ({ path, body, sourcePaths, owner }) => ({ imports: pythonImports(path, body, sourcePaths, owner), resources: [], dynamicBoundaryReasons: pythonDynamicBoundaryReasons(body) }),
  },
  {
    id: "go-modules", version: "6",
    fileExtensions: [".go"],
    matches: (path) => extname(path).toLowerCase() === ".go",
    extract: ({ body, sourcePaths, owner, goLexicalSource }) => goModuleObservation(body, sourcePaths, owner, goLexicalSource),
  },
  {
    id: "rust-modules", version: "1",
    fileExtensions: [".rs"],
    matches: (path) => extname(path).toLowerCase() === ".rs",
    extract: ({ path, body, sourcePaths, owner, rustLibrary, rustDependencies }) => ({ imports: rustImports(path, body, sourcePaths, owner, rustLibrary, rustDependencies), resources: [], dynamicBoundaryReasons: /\b(?:libloading\s*::\s*)?(?:Library|Symbol)\s*::\s*(?:new|get)\s*\(|\bLibrary\s*\.\s*get\s*\(/u.test(body) ? ["A Rust library or symbol is loaded through a runtime-selected native boundary."] : [] }),
  },
  {
    id: "jvm-modules", version: "2",
    fileExtensions: [...javaExtensions],
    matches: (path) => javaExtensions.has(extname(path).toLowerCase()),
    extract: ({ body, sourcePaths, owner }) => ({ imports: jvmImports(jvmSpecifiers(body), sourcePaths, owner, [".java", ".kt", ".kts"]), resources: [], dynamicBoundaryReasons: jvmDynamicBoundaryReasons(body) }),
  },
  {
    id: "portable-module-imports", version: "1",
    fileExtensions: [...portableModuleExtensions],
    matches: (path) => portableModuleExtensions.has(extname(path).toLowerCase()),
    extract: ({ path, body, sourcePaths, owner }) => portableModuleObservation(path, body, sourcePaths, owner),
  },
  {
    id: "schema-imports", version: "1",
    fileExtensions: [".proto", ".graphql", ".gql"],
    matches: (path) => [".proto", ".graphql", ".gql"].includes(extname(path).toLowerCase()),
    extract: ({ path, body, sourcePaths }) => ({ imports: schemaImports(path, body, sourcePaths), resources: [], dynamicBoundaryReasons: [] }),
  },
  {
    id: "style-imports", version: "1",
    fileExtensions: [...styleExtensions],
    matches: (path) => styleExtensions.has(extname(path).toLowerCase()),
    extract: ({ path, body, sourcePaths }) => ({ imports: styleImports(path, body, sourcePaths), resources: [], dynamicBoundaryReasons: /(?:@(?:import|use|forward)|url)\s*\(?\s*(?:\$\{|#\{|var\()/u.test(body) ? ["A stylesheet dependency is selected dynamically."] : [] }),
  },
  {
    id: "mdx-imports", version: "1",
    fileExtensions: [".mdx"],
    matches: (path) => extname(path).toLowerCase() === ".mdx",
    extract: ({ path, body, sourcePaths }) => ({ imports: ecmaImports(path, body, sourcePaths), resources: [], dynamicBoundaryReasons: [] }),
  },
  {
    id: "opaque-assets", version: "1",
    fileExtensions: [...opaqueAssetExtensions, ".svg"],
    contentMode: "opaque",
    matches: (path) => opaqueAssetExtensions.has(extname(path).toLowerCase()) || extname(path).toLowerCase() === ".svg",
    extract: () => ({ imports: [], resources: [], dynamicBoundaryReasons: [] }),
  },
  {
    // Dockerfile is an executable build declaration, not an extensionless
    // shell script.  The adapter only admits Docker syntax bearing a FROM
    // instruction and does not infer build-context COPY semantics.
    id: "dockerfile-build-topology", version: "1",
    matches: (path, body) => basename(path) === "Dockerfile" && isDockerfile(body),
    extract: ({ path, body, sourcePaths }) => dockerfileBuildTopology(path, body, sourcePaths),
  },
  {
    id: "resolve-event-routes", version: "1",
    fileExtensions: [".json"],
    matches: (path, body) => extname(path).toLowerCase() === ".json" && isResolveEventRoutes(body),
    extract: ({ body }) => ({
      imports: [], resources: [], dynamicBoundaryReasons: [],
      symbols: parseDeclarativeEventRoutesSource(body).events.flatMap(({ eventType, routes }) => [
        { name: `event:${eventType}`, exportedName: eventType, startLine: 1, endLine: 1 },
        ...routes.map(({ branchId }) => ({ name: `branch:${eventType}:${branchId}`, exportedName: branchId, startLine: 1, endLine: 1 })),
      ]),
    }),
  },
  {
    id: "helm-chart-topology", version: "1",
    fileExtensions: [".yaml", ".yml", ".tpl"],
    matches: (path) => /(?:^|\/)(?:charts?|helm-chart)(?:\/|$)/u.test(path) && [".yaml", ".yml", ".tpl"].includes(extname(path).toLowerCase()),
    extract: ({ path, body, sourcePaths }) => helmTopology(path, body, sourcePaths),
  },
  {
    id: "terragrunt-hcl-topology", version: "1",
    fileExtensions: [".hcl"],
    matches: (path) => /(?:^|\/)terraform(?:\/|$)/u.test(path) && extname(path).toLowerCase() === ".hcl",
    extract: ({ path, body, sourcePaths }) => terragruntHclTopology(path, body, sourcePaths),
  },
  {
    id: "datadog-json-topology", version: "2",
    fileExtensions: [".json"],
    // Schema identifies this portable declaration; directory names do not.
    matches: (path, body) => extname(path).toLowerCase() === ".json" && isDatadogMetricsJson(body),
    extract: ({ body }) => datadogJsonTopology(body),
  },
  {
    id: "grafana-dashboard-json-topology", version: "3",
    fileExtensions: [".json"],
    matches: (path, body) => extname(path).toLowerCase() === ".json" && isGrafanaDashboardJson(body),
    extract: ({ path, body }) => grafanaDashboardTopology(path, body),
  },
  {
    // A schema-checked generated property catalog has no runtime topology;
    // any importing MDX/source still retains its ordinary dependency edge.
    id: "reference-props-catalog-json", version: "2",
    fileExtensions: [".json"],
    matches: (path, body) => extname(path).toLowerCase() === ".json" && isReferencePropsCatalogJson(body),
    extract: () => ({ imports: [], resources: [], dynamicBoundaryReasons: [] }),
  },
  {
    // BigQuery's field-array schema is self-identifying across repositories.
    id: "bigquery-schema-json-topology", version: "3",
    fileExtensions: [".json"],
    matches: (path, body) => extname(path).toLowerCase() === ".json" && isBigQuerySchemaJson(body),
    extract: ({ path, body }) => ({
      imports: [],
      resources: [{ kind: "schema", name: `bigquery-schema:${basename(path, ".json")}`, authority: null, direction: "produce", edge: "declares",
        ...(jsonPropertyAccess(path, body, "$schema", "bigquery-schema-declaration") ?? jsonPropertyAccess(path, body, "name", "bigquery-schema-field-declaration") ? { access: jsonPropertyAccess(path, body, "$schema", "bigquery-schema-declaration") ?? jsonPropertyAccess(path, body, "name", "bigquery-schema-field-declaration")! } : {}) }],
      dynamicBoundaryReasons: [],
    }),
  },
  {
    // The monitor envelope distinguishes this from arbitrary JSON.
    id: "datadog-log-monitor-json-topology", version: "3",
    fileExtensions: [".json"],
    matches: (path, body) => extname(path).toLowerCase() === ".json" && isDatadogLogMonitorJson(body),
    extract: ({ path, body }) => datadogLogMonitorTopology(path, body),
  },
  {
    // The Datadog monitor API envelope is self-identifying. This proves only
    // its declaration and literal tag selectors; query and alert semantics
    // remain a runtime frontier.
    id: "datadog-monitor-json-topology", version: "1",
    fileExtensions: [".json"],
    matches: (path, body) => extname(path).toLowerCase() === ".json" && isDatadogMonitorJson(body),
    extract: ({ path, body }) => datadogMonitorTopology(path, body),
  },
  {
    // The title/layout/widgets envelope is a portable dashboard declaration.
    // Widget query evaluation is deliberately not inferred by this adapter.
    id: "datadog-dashboard-json-topology", version: "1",
    fileExtensions: [".json"],
    matches: (path, body) => extname(path).toLowerCase() === ".json" && isDatadogDashboardJson(body),
    extract: ({ path, body }) => datadogDashboardTopology(path, body),
  },
  {
    // Synthetic HTTP checks declare a concrete URL and method. Availability,
    // redirects and assertion evaluation remain runtime observations.
    id: "datadog-synthetic-http-json-topology", version: "1",
    fileExtensions: [".json"],
    matches: (path, body) => extname(path).toLowerCase() === ".json" && isDatadogSyntheticHttpJson(body),
    extract: ({ path, body }) => datadogSyntheticHttpTopology(path, body),
  },
  {
    // The persisted PostHog dashboard envelope is portable across repos.
    id: "posthog-dashboard-json-topology", version: "3",
    fileExtensions: [".json"],
    matches: (path, body) => extname(path).toLowerCase() === ".json" && isPosthogDashboardJson(body),
    extract: ({ path, body }) => posthogDashboardTopology(path, body),
  },
  {
    // This table-manifest schema is source truth independent of its path.
    id: "bigquery-table-manifest", version: "3",
    fileExtensions: [".json"],
    matches: (path, body) => extname(path).toLowerCase() === ".json" && bigQueryTableIds(body).length > 0,
    extract: ({ path, body }) => ({
      imports: [],
      resources: bigQueryTableReferences(path, body),
      dynamicBoundaryReasons: [],
    }),
  },
  {
    // Generated by scripts/ci/generate-cloud-build-circleci-jobs.mjs.  This
    // is a fixed job-plan schema, not a general Cloud Build JSON parser.
    id: "generated-cloud-build-job-plan", version: "1",
    fileExtensions: [".json"],
    matches: (path, body) => /(?:^|\/)\.cloudbuild\/generated\/[^/]+\.json$/u.test(path)
      && isGeneratedCloudBuildJobPlan(body),
    extract: ({ path, body, sourcePaths }) => generatedCloudBuildJobPlanTopology(path, body, sourcePaths),
  },
  {
    // Reviewed relation inventories bind names to evidence, never permission.
    id: "migration-safety-catalog", version: "3",
    fileExtensions: [".json"],
    matches: (path, body) => extname(path).toLowerCase() === ".json" && migrationSafetyTables(body).length > 0,
    extract: ({ path, body }) => ({
      imports: [],
      resources: migrationSafetyReferences(path, body),
      dynamicBoundaryReasons: [],
    }),
  },
  {
    id: "tla-model-checker-config", version: "1",
    fileExtensions: [".cfg"],
    // TLA+ model-checker configs are scoped to the owned formal-spec root;
    // arbitrary CFG files remain unsupported configuration surfaces.
    matches: (path, body) => /(?:^|\/)specs\/tla\/[^/]+\/[^/]+\.cfg$/u.test(path) && isTlaModelCheckerConfig(body),
    extract: ({ path, body, sourcePaths }) => tlaModelCheckerConfigTopology(path, body, sourcePaths),
  },
  {
    // CircleCI's checked-in continuation configs share a stable v2.1 schema.
    // This is deliberately not a general YAML or CI parser.
    id: "circleci-job-config", version: "1",
    fileExtensions: [".yaml", ".yml"],
    matches: (path, body) => /(?:^|\/)\.circleci\/(?:config|continue_config_[A-Za-z0-9_-]+)\.ya?ml$/u.test(path)
      && isCircleCiJobConfig(body),
    extract: ({ path, body, sourcePaths }) => circleCiJobConfigTopology(path, body, sourcePaths),
  },
  {
    // Cloud Build's step schema is portable. Substitutions and shell args stay
    // explicit runtime frontiers regardless of the file's location.
    id: "cloud-build-step-config", version: "2",
    fileExtensions: [".yaml", ".yml"],
    matches: (path, body) => [".yaml", ".yml"].includes(extname(path).toLowerCase()) && isCloudBuildStepConfig(body),
    extract: ({ path, body }) => cloudBuildStepConfigTopology(path, body),
  },
  {
    id: "terraform-topology", version: "2",
    fileExtensions: [".tf"],
    matches: (path) => extname(path).toLowerCase() === ".tf",
    extract: ({ path, body, sourcePaths }) => terraformTopology(path, body, sourcePaths),
  },
  {
    id: "ast-grep-rule-dsl", version: "1",
    fileExtensions: [".yaml", ".yml"],
    matches: (path) => /(?:^|\/)ast-grep-rules(?:\/|$)/u.test(path) && [".yaml", ".yml"].includes(extname(path).toLowerCase()),
    extract: ({ path, body, sourcePaths }) => astGrepRuleTopology(path, body, sourcePaths),
  },
  {
    id: "github-actions-topology", version: "6",
    fileExtensions: [".yaml", ".yml"],
    // This is intentionally scoped to GitHub's fixed workflow/action locations.
    // Other YAML remains an explicit unsupported configuration frontier.
    matches: (path) => /(?:^|\/)\.github\/(?:workflows(?:\/|$)|actions\/)/u.test(path) && [".yaml", ".yml"].includes(extname(path).toLowerCase()),
    extract: ({ path, body, sourcePaths }) => githubActionsTopology(path, body, sourcePaths),
  },
  {
    id: "dockerfile-process-topology", version: "1",
    matches: (path) => /(?:^|\/)Dockerfile(?:\.[^/]+)?$/u.test(path),
    extract: ({ path, body, sourcePaths }) => dockerfileProcessTopology(path, body, sourcePaths),
  },
  {
    id: "static-data", version: "2",
    fileExtensions: [...staticDataExtensions],
    // JSON/YAML is frequently executable topology in disguise: deploy specs,
    // route/worker registries, generated-client inputs, feature configuration,
    // and workflow definitions. An empty generic observation cannot prove that
    // such a file has no consumers. Keep the no-op pack only for explicitly
    // named test fixtures/snapshots and TypeScript/JavaScript project files
    // already interpreted by the compiler-owned project resolver; every other
    // structured file receives the inventory's unsupported-configuration
    // receipt and blocks until a schema-specific pack understands it.
    matches: (path) => staticDataExtensions.has(extname(path).toLowerCase()) && (isDefensiblyInertStaticData(path) || isEcmaProjectConfiguration(path)),
    extract: () => ({ imports: [], resources: [], dynamicBoundaryReasons: [] }),
  },
  {
    id: "shared-boundaries", version: "15",
    fileExtensions: [...boundarySourceExtensions],
    matches: (path, body) => boundarySourceExtensions.has(extname(path).toLowerCase()) && (extname(path).toLowerCase() === ".sql" || /\b(?:fs|select|insert|update|delete|query|execute|prisma|tx|orm|database|dbReadReplica|findMany|findFirst|findUnique|createMany|updateMany|deleteMany|fetch|axios|express|fastify|request|publish|subscribe|consume|sendToQueue|cache|redis|memcache|eventBus|emitter|events|registry|inject|injector|container|getService|router|server|app|readFile|writeFile|open|createReadStream|createWriteStream|spawn|execFile|fork|Worker|connect|createConnection|lookup|resolve4|\w*(?:http|client|queue|broker|cache|redis|db|orm)\w*|Get|Post|Put|Patch|Delete|Subscribe|MessagePattern|EventPattern)\b/iu.test(body)),
    extract: ({ path, body, owner, ecmaSourceFile, sourceStrings, goLexicalSource }) => sharedBoundaryObservation(path, body, owner, ecmaSourceFile, sourceStrings, goLexicalSource),
    resourceOverlaps: httpResourceOverlaps,
  },
];

function dockerfileProcessTopology(path: string, body: string, sourcePaths: ReadonlySet<string>): TopologyPackObservation {
  const result = analyzeDockerfileCompoundProcess({ path, body });
  let processes: Array<{ argv: string[]; entrypoint: { startOffset: number; endOffset: number; instruction: "CMD" | "ENTRYPOINT" } }>;
  if (result.status === "derived") {
    processes = result.processes.map((process) => ({ argv: process.argv, entrypoint: result.entrypoint }));
  } else {
    // A normal JSON CMD is already one explicit PID-1 argv. It does not need
    // the compound-shell adapter; reject variables, shell form, and any other
    // nonliteral form instead of treating every ordinary container as dynamic.
    const match = [...body.matchAll(/^(CMD|ENTRYPOINT)\s+(\[[^\r\n]+\])\s*$/gmu)].at(-1);
    if (!match) return { imports: [], resources: [], dynamicBoundaryReasons: [`Dockerfile compound-process topology is open: ${result.reason}.`] };
    let argv: unknown;
    try { argv = JSON.parse(match[2]!); } catch { return { imports: [], resources: [], dynamicBoundaryReasons: ["Dockerfile JSON entrypoint is invalid."] }; }
    if (!Array.isArray(argv) || !argv.length || argv.some((value) => typeof value !== "string" || !value || /[$`\r\n\0]/u.test(value))) {
      return { imports: [], resources: [], dynamicBoundaryReasons: ["Dockerfile entrypoint is not a literal argv."] };
    }
    const offset = match.index ?? 0;
    processes = [{ argv: argv as string[], entrypoint: { startOffset: offset, endOffset: offset + match[0].length, instruction: match[1] as "CMD" | "ENTRYPOINT" } }];
  }
  const final = processes.at(-1)!.argv, imports: TopologyImport[] = [];
  // Resolve `node path` through one exact literal COPY mapping. Directory
  // copies, aliases, globs, and shell evaluation remain open.
  if (final[0] === "node" && final.length === 2 && /^[A-Za-z0-9_./-]+\.(?:[cm]?js|ts)$/u.test(final[1]!)) {
    for (const copy of body.matchAll(/^COPY\s+([A-Za-z0-9._/-]+)\s+([^\s$*]+)\s*$/gmu)) {
      const source = copy[1]!, destination = copy[2]!.replace(/\/$/u, "");
      const direct = destination === final[1] && sourcePaths.has(source);
      const nested = final[1]!.startsWith(`${destination}/`) && sourcePaths.has(`${source}/${final[1]!.slice(destination.length + 1)}`);
      if (direct || nested) { imports.push({ specifier: `docker-exec:${final.join(" ")}`, candidates: [direct ? source : `${source}/${final[1]!.slice(destination.length + 1)}`], internal: true, resolutionEvidencePaths: [path] }); break; }
    }
  }
  return { imports,
    resources: processes.map((process) => ({ kind: "service" as const, name: `container-process:${process.argv[0]}`, authority: `dockerfile:${path}`, direction: "produce" as const, edge: "executes" as const,
      access: { sourcePath: path, sourceSha256: createHash("sha256").update(body).digest("hex"), offsetUnit: "utf16" as const, startOffset: process.entrypoint.startOffset, endOffset: process.entrypoint.endOffset, startLine: body.slice(0, process.entrypoint.startOffset).split("\n").length, endLine: body.slice(0, process.entrypoint.endOffset).split("\n").length, receiver: { text: process.entrypoint.instruction, startOffset: process.entrypoint.startOffset, endOffset: process.entrypoint.endOffset }, operation: "dockerfile-compound-process" } })), dynamicBoundaryReasons: [] };
}

/** Helm has two different namespaces: chart dependencies are filesystem
 * locations, while template calls are named definitions.  This deliberately
 * resolves only file:// chart repositories and definitions in the same owned
 * template source.  A name could otherwise be defined by any template and
 * guessing all .tpl files would fabricate a causal edge. */
function helmTopology(path: string, body: string, sourcePaths: ReadonlySet<string>): TopologyPackObservation {
  const imports: TopologyImport[] = [];
  const dynamicBoundaryReasons: string[] = [];
  const symbols: TopologySymbol[] = [];
  const localSymbolReferences: NonNullable<TopologyPackObservation["localSymbolReferences"]> = [];

  if (/^Chart\.ya?ml$/iu.test(basename(path))) {
    for (const match of body.matchAll(/^\s*repository\s*:\s*["']?(file:\/\/[^\s"'#]+)["']?\s*(?:#.*)?$/gmu)) {
      const location = match[1]!;
      const relative = location.slice("file://".length);
      if (!relative.startsWith("./") && !relative.startsWith("../")) {
        dynamicBoundaryReasons.push("Helm file dependency is not a relative local chart path.");
        continue;
      }
      const directory = clean(join(dirname(path), relative));
      const candidates = [...sourcePaths]
        .filter(candidate => candidate === `${directory}/Chart.yaml` || candidate === `${directory}/Chart.yml`)
        .sort();
      imports.push({ specifier: location, candidates });
      if (!candidates.length) dynamicBoundaryReasons.push(`Helm local chart dependency '${location}' has no owned Chart.yaml.`);
    }
    if (/^\s*repository\s*:\s*(?!["']?file:\/\/)/gmu.test(body)) {
      dynamicBoundaryReasons.push("Helm repository dependency is remote or dynamically selected.");
    }
  }

  if (/\.tpl$/iu.test(path)) {
    const definitions = new Set<string>();
    for (const match of body.matchAll(/\{\{-?\s*define\s+["']([^"']+)["']/gu)) {
      const name = match[1]!;
      definitions.add(name);
      const startOffset = match.index ?? 0;
      symbols.push({ name: `helm-template:${name}`, exportedName: name, startLine: 1 + body.slice(0, startOffset).split("\n").length - 1, endLine: 1 + body.slice(0, startOffset + match[0].length).split("\n").length - 1 });
    }
    for (const match of body.matchAll(/\{\{-?\s*(?:include|template)\s+["']([^"']+)["']/gu)) {
      const name = match[1]!;
      if (definitions.has(name)) localSymbolReferences.push({ from: `helm-template:${name}`, to: `helm-template:${name}` });
      else dynamicBoundaryReasons.push(`Helm named template '${name}' requires an owned definition catalog.`);
    }
  }

  if (/\{\{[^}]*\.(?:Values|Release|Chart)|\b(?:range|if|with|lookup)\b/u.test(body)) {
    dynamicBoundaryReasons.push("Helm values/function evaluation remains dynamic.");
  }
  return {
    imports: uniqueBy(imports, item => `${item.specifier}:${item.candidates.join("|")}`),
    resources: [],
    dynamicBoundaryReasons: [...new Set(dynamicBoundaryReasons)].sort(),
    symbols: uniqueBy(symbols, item => item.name),
    localSymbolReferences: uniqueBy(localSymbolReferences, item => `${item.from}:${item.to}`),
  };
}

function terragruntHclTopology(path: string, body: string, sourcePaths: ReadonlySet<string>): TopologyPackObservation {
  const imports:TopologyImport[]=[], dynamicBoundaryReasons:string[]=[];
  const add=(value:string)=>{if(/\$\{|\bfind_in_parent_folders\b|\bget_/u.test(value)){dynamicBoundaryReasons.push("Terragrunt path expression requires HCL evaluation.");return;}if(!value.startsWith('./')&&!value.startsWith('../')){dynamicBoundaryReasons.push("Terragrunt source is remote or non-local.");return;}const raw=clean(join(dirname(path),value)),candidates=[...sourcePaths].filter(p=>p===raw||(p.startsWith(`${raw}/`) && /(?:\.hcl|\.tf)$/u.test(p))).sort();if(candidates.length)for(const candidate of candidates)imports.push({specifier:value,candidates:[candidate]});else{imports.push({specifier:value,candidates:[]});dynamicBoundaryReasons.push(`Terragrunt local reference '${value}' has no owned config.`);}};
  for(const match of body.matchAll(/(?:config_path|source)\s*=\s*"([^"]+)"|read_terragrunt_config\(\s*"([^"]+)"\s*\)/gu)){const v=match[1]??match[2];if(v)add(v);}
  if(/\b(?:dependency|outputs|generate|inputs|locals)\b/u.test(body))dynamicBoundaryReasons.push("Terragrunt dependency/output/evaluation semantics are unmodeled.");
  return {imports:uniqueBy(imports,i=>`${i.specifier}:${i.candidates.join('|')}`),resources:[],dynamicBoundaryReasons:[...new Set(dynamicBoundaryReasons)].sort()};
}

function datadogJsonTopology(body: string): TopologyPackObservation {
  let value: unknown; try { value=JSON.parse(body); } catch { return {imports:[],resources:[],dynamicBoundaryReasons:["Datadog JSON is invalid."]}; }
  if (!value || typeof value!=="object" || Array.isArray(value)) return {imports:[],resources:[],dynamicBoundaryReasons:["Datadog JSON root is not an object."]};
  const record=value as Record<string,unknown>, site=typeof record.site==='string' && /^[a-z0-9-]+$/iu.test(record.site)?record.site:null, resources:TopologyResourceReference[]=[];
  const metrics=Array.isArray(record.metrics)?record.metrics:[];
  for(const item of metrics) if(item && typeof item==='object' && typeof (item as Record<string,unknown>).metric==='string') { const metric=(item as Record<string,unknown>).metric as string; if(!/[${}]/u.test(metric)) resources.push({kind:"external-system",name:`datadog:${site??"unknown"}:metric:${metric}`,authority:site?`datadog:${site}`:null,direction:"consume",edge:"reads"}); }
  const dynamicBoundaryReasons:string[]=[]; if(/\$\{|\{\{|\}\}/u.test(body) || /"queries"\s*:/u.test(body)) dynamicBoundaryReasons.push("Datadog dashboard query uses templates or an unmodeled query DSL.");
  return {imports:[],resources:uniqueBy(resources,resourceReferenceKey),dynamicBoundaryReasons};
}

/** A narrow structural admission check keeps arbitrary JSON from being
 * mistaken for a Datadog declaration merely because it happens to parse. */
function isDatadogMetricsJson(body: string): boolean {
  try {
    const value = JSON.parse(body) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const record = value as Record<string, unknown>;
    if (!Array.isArray(record.metrics) || record.metrics.length === 0) return false;
    if (record.site !== undefined && (typeof record.site !== "string" || !/^[a-z0-9-]+$/iu.test(record.site))) return false;
    return record.metrics.every((item) => item && typeof item === "object" && !Array.isArray(item)
      && typeof (item as Record<string, unknown>).metric === "string");
  } catch { return false; }
}

/** A docs-only, generated property catalog is deliberately schema-checked
 * before it is treated as topology-free data.  Arbitrary JSON never matches. */
function isReferencePropsCatalogJson(body: string): boolean {
  try {
    const value = JSON.parse(body) as unknown;
    return Array.isArray(value) && value.every((item) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return false;
      const record = item as Record<string, unknown>;
      return typeof record.name === "string" && typeof record.type === "string"
        && typeof record.description === "string"
        && Object.values(record).every((entry) => entry === null || ["string", "number", "boolean"].includes(typeof entry));
    });
  } catch { return false; }
}

function isBigQuerySchemaJson(body: string): boolean {
  const field = (value: unknown): boolean => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const record = value as Record<string, unknown>;
    if (typeof record.name !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(record.name)) return false;
    if (typeof record.type !== "string" || !/^[A-Z]+(?:\([0-9]+(?:,[0-9]+)?\))?$/u.test(record.type)) return false;
    if (record.mode !== undefined && (typeof record.mode !== "string" || !["NULLABLE", "REQUIRED", "REPEATED"].includes(record.mode))) return false;
    return record.fields === undefined || (Array.isArray(record.fields) && record.fields.every(field));
  };
  try { const value = JSON.parse(body) as unknown; return Array.isArray(value) && value.length > 0 && value.every(field); }
  catch { return false; }
}

function isDatadogLogMonitorJson(body: string): boolean {
  try {
    const value = JSON.parse(body) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const record = value as Record<string, unknown>;
    return record.type === "log alert" && typeof record.name === "string" && typeof record.query === "string"
      && typeof record.message === "string" && Array.isArray(record.tags) && record.tags.every((tag) => typeof tag === "string")
      && Boolean(record.options && typeof record.options === "object" && !Array.isArray(record.options));
  } catch { return false; }
}

/** Static service selectors are real observability relationships, but this is
 * not a Datadog query evaluator: alert routing and the rest of the DSL stay a
 * typed dynamic boundary. */
function datadogLogMonitorTopology(path: string, body: string): TopologyPackObservation {
  const record = JSON.parse(body) as Record<string, unknown>;
  const query = record.query as string;
  const services = [...query.matchAll(/(?:^|[\s(])service:([A-Za-z0-9_.-]+)/gu)].map((match) => match[1]!);
  // The selector is declared by this monitor's query property. Retain its
  // source span so a collector cannot substitute a same-named selector in a
  // different monitor.
  const access = jsonPropertyAccess(path, body, "query", "datadog-log-monitor-query");
  const resources = [...new Set(services)].sort().map((service) => ({
    kind: "external-system" as const,
    name: `datadog-log-selector:service:${service}`,
    authority: null,
    direction: "consume" as const,
    edge: "reads" as const,
    ...(access ? { access } : {}),
  }));
  return {
    imports: [], resources,
    dynamicBoundaryReasons: ["Datadog monitor query DSL and alert-routing semantics require runtime topology observation."],
  };
}

/** A standard Datadog monitor declaration has stable literal fields across
 * metric, query, service-check and event monitors. The query is deliberately
 * retained as a runtime frontier: recognising a monitor must never be treated
 * as evaluating Datadog's query or notification languages. */
function isDatadogMonitorJson(body: string): boolean {
  try {
    const value = JSON.parse(body) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const record = value as Record<string, unknown>;
    return record.type !== "log alert" && typeof record.type === "string" && record.type.length > 0
      && typeof record.name === "string" && record.name.length > 0
      && typeof record.message === "string" && typeof record.query === "string"
      && Array.isArray(record.tags) && record.tags.every((tag) => typeof tag === "string")
      && Boolean(record.options && typeof record.options === "object" && !Array.isArray(record.options));
  } catch { return false; }
}

function datadogMonitorTopology(path: string, body: string): TopologyPackObservation {
  const record = JSON.parse(body) as Record<string, unknown>, name = record.name as string;
  const access = jsonPropertyAccess(path, body, "name", "datadog-monitor-declaration");
  return {
    imports: [],
    resources: [{ kind: "external-system", name: `datadog-monitor:${name}`, authority: "datadog", direction: "produce", edge: "declares", ...(access ? { access } : {}) }],
    dynamicBoundaryReasons: ["Datadog monitor query, notification, and alert-state semantics require runtime topology observation."],
  };
}

/** The public dashboard envelope is sufficient to prove that this JSON is a
 * Datadog declaration, without assigning meaning to its widget query DSL. */
function isDatadogDashboardJson(body: string): boolean {
  try {
    const value = JSON.parse(body) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const record = value as Record<string, unknown>;
    return typeof record.title === "string" && record.title.length > 0
      && (record.layout_type === "ordered" || record.layout_type === "free")
      && Array.isArray(record.widgets) && record.widgets.every((widget) => widget && typeof widget === "object" && !Array.isArray(widget));
  } catch { return false; }
}

function datadogDashboardTopology(path: string, body: string): TopologyPackObservation {
  const dashboard = JSON.parse(body) as Record<string, unknown>, title = dashboard.title as string;
  const access = jsonPropertyAccess(path, body, "title", "datadog-dashboard-declaration");
  return {
    imports: [],
    resources: [{ kind: "external-system", name: `datadog-dashboard:${title}`, authority: "datadog", direction: "produce", edge: "declares", ...(access ? { access } : {}) }],
    dynamicBoundaryReasons: ["Datadog dashboard widget query, variable, and rendering semantics require runtime topology observation."],
  };
}

/** Datadog's API HTTP synthetic schema declares the URL and method exactly.
 * This does not speculate about transport, redirects, assertions or status. */
function isDatadogSyntheticHttpJson(body: string): boolean {
  try {
    const value = JSON.parse(body) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const record = value as Record<string, unknown>, request = record.request_definition;
    if (record.type !== "api" || record.subtype !== "http" || typeof record.name !== "string" || !Array.isArray(record.tags)
      || !record.tags.every((tag) => typeof tag === "string") || !request || typeof request !== "object" || Array.isArray(request)) return false;
    const definition = request as Record<string, unknown>;
    if (typeof definition.method !== "string" || !/^[A-Z]+$/u.test(definition.method) || typeof definition.url !== "string") return false;
    const url = new URL(definition.url);
    return (url.protocol === "http:" || url.protocol === "https:") && !!url.hostname;
  } catch { return false; }
}

function datadogSyntheticHttpTopology(path: string, body: string): TopologyPackObservation {
  const definition = (JSON.parse(body) as { request_definition: { method: string; url: string } }).request_definition;
  const endpoint = new URL(definition.url), access = jsonPropertyAccess(path, body, "url", "datadog-synthetic-http-url");
  return {
    imports: [],
    resources: [{ kind: "external-system", name: `http-endpoint:${definition.method}:${definition.url}`, authority: endpoint.origin, direction: "consume", edge: "calls", ...(access ? { access } : {}) }],
    dynamicBoundaryReasons: ["Datadog synthetic HTTP assertion, transport, redirect, and availability semantics require runtime topology observation."],
  };
}

function isPosthogDashboardJson(body: string): boolean {
  try {
    const value = JSON.parse(body) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const record = value as Record<string, unknown>;
    if (typeof record.name !== "string" || typeof record.description !== "string" || typeof record.pinned !== "boolean"
      || !record.filters || typeof record.filters !== "object" || Array.isArray(record.filters) || !Array.isArray(record.insights)) return false;
    return record.insights.every((insight) => {
      if (!insight || typeof insight !== "object" || Array.isArray(insight)) return false;
      const query = (insight as Record<string, unknown>).query;
      if (!query || typeof query !== "object" || Array.isArray(query)) return false;
      const source = (query as Record<string, unknown>).source;
      return Boolean(source && typeof source === "object" && !Array.isArray(source)
        && (source as Record<string, unknown>).kind === "HogQLQuery" && typeof (source as Record<string, unknown>).query === "string");
    });
  } catch { return false; }
}

function isConfigurationV2JsonSchema(body: string): boolean {
  const schema = (value: unknown): boolean => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const record = value as Record<string, unknown>;
    if (record.type !== "object" || !record.properties || typeof record.properties !== "object" || Array.isArray(record.properties)) return false;
    return Object.values(record.properties as Record<string, unknown>).every((property) => {
      if (!property || typeof property !== "object" || Array.isArray(property)) return false;
      const descriptor = property as Record<string, unknown>;
      return typeof descriptor.type === "string" || typeof descriptor.description === "string"
        || (Array.isArray(descriptor.anyOf) && descriptor.anyOf.every(schema));
    });
  };
  try {
    const value = JSON.parse(body) as unknown;
    return Boolean(value && typeof value === "object" && !Array.isArray(value)
      && (value as Record<string, unknown>)["$schema"] === "https://json-schema.org/draft/2020-12/schema" && schema(value));
  } catch { return false; }
}

/** Extract only complete owned BigQuery table declarations.  A field schema
 * alone has no table identity and deliberately remains outside this pack. */
function bigQueryTableIds(body: string): string[] {
  let value: unknown;
  try { value = JSON.parse(body); } catch { return []; }
  const tables = new Set<string>();
  const manifest = (candidate: unknown): void => {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return;
    const record = candidate as Record<string, unknown>;
    if (typeof record.table_id === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/u.test(record.table_id)
      && Array.isArray(record.schema) && record.schema.length > 0 && record.schema.every((field) => isBigQuerySchemaField(field))) tables.add(record.table_id);
  };
  const visit = (candidate: unknown): void => {
    manifest(candidate);
    if (Array.isArray(candidate)) { for (const entry of candidate) visit(entry); return; }
    if (!candidate || typeof candidate !== "object") return;
    for (const entry of Object.values(candidate as Record<string, unknown>)) visit(entry);
  };
  visit(value);
  return [...tables].sort();
}

function bigQueryTableReferences(path: string, body: string): TopologyResourceReference[] {
  const tables = bigQueryTableIds(body), accesses = new Map<string, TopologyResourceAccess>();
  for (const match of body.matchAll(/"table_id"\s*:\s*("(?:[^"\\]|\\["\\/bfnrt]|\\u[0-9a-fA-F]{4})*")/gu)) {
    try {
      const table = JSON.parse(match[1]!);
      if (typeof table !== "string" || !tables.includes(table) || accesses.has(table)) continue;
      const startOffset = (match.index ?? 0) + match[0]!.lastIndexOf(match[1]!);
      accesses.set(table, textTopologyAccess(path, body, startOffset, startOffset + match[1]!.length, match[1]!, "bigquery-table-id-declaration"));
    } catch { /* The manifest recognizer rejects malformed JSON. */ }
  }
  return tables.map((table) => ({ kind: "schema" as const, name: `bigquery-table:${table}`, authority: null, direction: "produce" as const, edge: "declares" as const,
    ...(accesses.get(table) ? { access: accesses.get(table)! } : {}) }));
}

/** A pack-defined JSON property is an exact configuration declaration.  It
 * deliberately returns no witness for duplicate/malformed values rather than
 * guessing which object owns a property. */
function jsonPropertyAccess(path: string, body: string, property: string, operation: string): TopologyResourceAccess | undefined {
  const token = JSON.stringify(property);
  const match = new RegExp(`${escapeRegExp(token)}\\s*:`, "u").exec(body);
  if (!match || match.index === undefined) return undefined;
  return textTopologyAccess(path, body, match.index, match.index + token.length, token, operation);
}

function escapeRegExp(value: string): string { return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"); }

function isBigQuerySchemaField(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (typeof record.name !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(record.name)) return false;
  if (typeof record.type !== "string" || !/^[A-Z]+(?:\([0-9]+(?:,[0-9]+)?\))?$/u.test(record.type)) return false;
  if (record.mode !== undefined && (typeof record.mode !== "string" || !["NULLABLE", "REQUIRED", "REPEATED"].includes(record.mode))) return false;
  return record.fields === undefined || (Array.isArray(record.fields) && record.fields.every(isBigQuerySchemaField));
}

function isGeneratedCloudBuildJobPlan(body: string): boolean {
  try {
    const value = JSON.parse(body) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const record = value as Record<string, unknown>;
    return Number.isInteger(record.schemaVersion) && typeof record.configKey === "string" && typeof record.source === "string"
      && typeof record.sourceSha256 === "string" && /^[a-f0-9]{64}$/iu.test(record.sourceSha256)
      && Boolean(record.jobs && typeof record.jobs === "object" && !Array.isArray(record.jobs)) && Array.isArray(record.workflowJobs);
  } catch { return false; }
}

function generatedCloudBuildJobPlanTopology(path: string, body: string, sourcePaths: ReadonlySet<string>): TopologyPackObservation {
  const plan = JSON.parse(body) as { jobs: Record<string, unknown> };
  const imports: TopologyImport[] = [], resources: TopologyResourceReference[] = [], dynamicBoundaryReasons = new Set<string>();
  const addScript = (specifier: string): void => {
    if (!/^(?:\.?\/)?scripts\/[A-Za-z0-9_./-]+\.(?:[cm]?js|ts|sh)$/u.test(specifier) || specifier.includes("..")) return;
    const raw = clean(specifier.replace(/^\.\//u, ""));
    const candidates = existing([raw, `${raw}/index.js`, `${raw}/index.mjs`], sourcePaths);
    imports.push({ specifier, candidates });
    if (!candidates.length) dynamicBoundaryReasons.add(`Generated Cloud Build job references missing owned script '${specifier}'.`);
  };
  // This generated plan has a fixed validated JSON schema.  Match only string
  // members of its flat `images` arrays so a mention in a command, report, or
  // source field cannot become an authority witness.  Duplicate job images get
  // distinct ranges and therefore cannot accidentally authenticate one another.
  const imageAccesses = new Map<string, TopologyResourceAccess[]>();
  for (const array of body.matchAll(/"images"\s*:\s*\[([^\[\]{}]*)\]/gu)) {
    const members = array[1]!, base = (array.index ?? 0) + array[0]!.indexOf(members);
    for (const token of members.matchAll(/"(?:[^"\\]|\\["\\/bfnrt]|\\u[0-9a-fA-F]{4})*"/gu)) {
      try {
        const image = JSON.parse(token[0]!);
        if (typeof image !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.:/@-]*$/u.test(image)) continue;
        const prior = imageAccesses.get(image) ?? [];
        prior.push(textTopologyAccess(path, body, base + (token.index ?? 0), base + (token.index ?? 0) + token[0]!.length, token[0]!, "generated-cloud-build-image-declaration"));
        imageAccesses.set(image, prior);
      } catch { /* isGeneratedCloudBuildJobPlan already rejected malformed JSON. */ }
    }
  }
  for (const job of Object.values(plan.jobs)) {
    if (!job || typeof job !== "object" || Array.isArray(job)) continue;
    const record = job as Record<string, unknown>;
    for (const image of Array.isArray(record.images) ? record.images : []) {
      if (typeof image === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:/@-]*$/u.test(image)) {
        const access = imageAccesses.get(image)?.shift();
        // Schema-valid image but missing source location is still represented
        // as a gap; do not attach a file-wide or guessed substitute witness.
        resources.push({ kind: "external-system", name: `container-image:${image}`, authority: null, direction: "consume", edge: "reads", ...(access ? { access } : {}) });
      }
    }
    for (const phase of [record.preflightSteps, record.runSteps]) for (const step of Array.isArray(phase) ? phase : []) {
      const command = step && typeof step === "object" && !Array.isArray(step) ? (step as Record<string, unknown>).command : undefined;
      if (typeof command !== "string") continue;
      if (/\$\{|\$\(|`|\$[A-Za-z_{]/u.test(command)) { dynamicBoundaryReasons.add("Generated Cloud Build shell command contains runtime substitution."); continue; }
      for (const match of command.matchAll(/(?:^|[;&|]\s*|\n\s*)(?:bash|sh|node)\s+([^\s]+)/gu)) addScript(match[1]!);
    }
  }
  return { imports: uniqueBy(imports, (item) => `${item.specifier}:${item.candidates.join("|")}`), resources: uniqueBy(resources, resourceReferenceKey), dynamicBoundaryReasons: [...dynamicBoundaryReasons].sort() };
}

function migrationSafetyTables(body: string): string[] {
  let value: unknown;
  try { value = JSON.parse(body); } catch { return []; }
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  const record = value as Record<string, unknown>, validRelation = (name: unknown): name is string => typeof name === "string" && /^[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*$/iu.test(name);
  const entries = Object.entries(record);
  const fromPlans = entries.length > 0 && entries.every(([, entry]) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
    const plan = entry as Record<string, unknown>;
    return typeof plan.sqlSha256 === "string" && /^[a-f0-9]{64}$/iu.test(plan.sqlSha256) && Array.isArray(plan.tables) && plan.tables.length > 0 && plan.tables.every(validRelation);
  });
  if (fromPlans) return [...new Set(entries.flatMap(([, entry]) => (entry as Record<string, unknown>).tables as string[]))].sort();
  const fromLargeTables = entries.length > 0 && entries.every(([table, entry]) => validRelation(table) && entry && typeof entry === "object" && !Array.isArray(entry)
    && Array.isArray((entry as Record<string, unknown>).risks) && typeof (entry as Record<string, unknown>).observedAt === "string"
    && Number.isInteger((entry as Record<string, unknown>).estimatedRows));
  if (fromLargeTables) return entries.map(([table]) => table).sort();
  const fromIndexOwners = entries.length > 0 && entries.every(([index, entry]) => /^[a-z_][a-z0-9_.]*$/iu.test(index) && entry && typeof entry === "object" && !Array.isArray(entry)
    && validRelation((entry as Record<string, unknown>).table) && typeof (entry as Record<string, unknown>).evidence === "string");
  if (fromIndexOwners) return [...new Set(entries.map(([, entry]) => (entry as Record<string, unknown>).table as string))].sort();
  return [];
}

/**
 * A reviewed relation catalogue is configuration, rather than executable SQL.
 * We still retain an exact JSON-token witness for each declared table.  Do not
 * use a file-wide witness here: a prose mention of a relation must never let a
 * collector attest a different declaration in the same catalogue.
 *
 * The three accepted catalogue shapes are deliberately the same shapes as
 * migrationSafetyTables.  Any unsupported JSON layout continues to have no
 * resource at all; any accepted relation for which we cannot locate its exact
 * JSON declaration stays an authority gap instead of being widened.
 */
function migrationSafetyReferences(path: string, body: string): TopologyResourceReference[] {
  const tables = migrationSafetyTables(body);
  const accesses = migrationSafetyLiteralAccesses(path, body, tables);
  return tables.map((table) => ({
    kind: "schema" as const,
    name: `postgres-relation:${table}`,
    authority: null,
    direction: "consume" as const,
    edge: "reads" as const,
    ...(accesses.get(table)?.length ? { access: accesses.get(table)![0] } : {}),
  }));
}

function migrationSafetyLiteralAccesses(path: string, body: string, tables: readonly string[]): Map<string, TopologyResourceAccess[]> {
  const wanted = new Set(tables), found = new Map<string, TopologyResourceAccess[]>();
  const add = (table: string, startOffset: number, endOffset: number, operation: string): void => {
    if (!wanted.has(table)) return;
    const access = textTopologyAccess(path, body, startOffset, endOffset, JSON.stringify(table), operation);
    const prior = found.get(table) ?? [];
    // A catalogue can repeat a relation across reviewed plans.  One exact
    // witness is sufficient to plan that static resource, while retaining a
    // deterministic first declaration avoids exploding equivalent scope work.
    if (!prior.some((item) => item.startOffset === access.startOffset && item.endOffset === access.endOffset)) found.set(table, [...prior, access]);
  };
  const jsonString = /"(?:[^"\\]|\\["\\/bfnrt]|\\u[0-9a-fA-F]{4})*"/gu;
  // `tables` is an array of string literals in the reviewed-plan shape.  The
  // bounded character class rejects nested arrays/objects and interpolated
  // forms, so a match is an actual JSON array member rather than a nearby log
  // or documentation string.
  for (const array of body.matchAll(/"tables"\s*:\s*\[([^\[\]{}]*)\]/gu)) {
    const items = array[1]!, base = (array.index ?? 0) + array[0]!.indexOf(items);
    for (const token of items.matchAll(jsonString)) {
      try {
        const table = JSON.parse(token[0]!);
        if (typeof table === "string") add(table, base + (token.index ?? 0), base + (token.index ?? 0) + token[0]!.length, "migration-safety-tables-declaration");
      } catch { /* The enclosing document was already schema-validated. */ }
    }
  }
  // Large-table catalogues use the relation as a root object key.  A JSON
  // property token followed immediately by ':' is exact syntax, not a text
  // search over the document body.
  for (const token of body.matchAll(/("(?:[^"\\]|\\["\\/bfnrt]|\\u[0-9a-fA-F]{4})*")\s*:/gu)) {
    try {
      const table = JSON.parse(token[1]!);
      if (typeof table === "string") {
        const startOffset = (token.index ?? 0) + token[0]!.indexOf(token[1]!);
        add(table, startOffset, startOffset + token[1]!.length, "migration-safety-relation-key");
      }
    } catch { /* see above */ }
  }
  // Index-owner catalogues carry their relation under a stable `table` field.
  for (const match of body.matchAll(/"table"\s*:\s*("(?:[^"\\]|\\["\\/bfnrt]|\\u[0-9a-fA-F]{4})*")/gu)) {
    try {
      const table = JSON.parse(match[1]!);
      if (typeof table === "string") {
        const startOffset = (match.index ?? 0) + match[0]!.lastIndexOf(match[1]!);
        add(table, startOffset, startOffset + match[1]!.length, "migration-safety-index-owner-declaration");
      }
    } catch { /* see above */ }
  }
  return found;
}

function isTlaModelCheckerConfig(body: string): boolean {
  const directives = [...body.matchAll(/^\s*(SPECIFICATION|INIT|NEXT|INVARIANT|PROPERTY)\s+([A-Za-z_][A-Za-z0-9_]*)\s*$/gmu)];
  const specification = directives.filter((item) => item[1] === "SPECIFICATION");
  const init = directives.filter((item) => item[1] === "INIT"), next = directives.filter((item) => item[1] === "NEXT");
  return (specification.length === 1 || (specification.length === 0 && init.length === 1 && next.length === 1))
    && !/\$\{|\{\{/u.test(body);
}

/** Model-checker directives are static proof topology.  We only infer the
 * sibling module when its filename is exact; incident configs may bind a
 * differently named module and stay an explicit resolver frontier. */
function tlaModelCheckerConfigTopology(path: string, body: string, sourcePaths: ReadonlySet<string>): TopologyPackObservation {
  const directives = [...body.matchAll(/^\s*(SPECIFICATION|INIT|NEXT|INVARIANT|PROPERTY)\s+([A-Za-z_][A-Za-z0-9_]*)\s*$/gmu)];
  const symbols: TopologySymbol[] = directives.map((directive) => ({ name: `tla:${directive[1]!.toLowerCase()}:${directive[2]!}`, exportedName: directive[2]!, startLine: body.slice(0, directive.index).split(/\r?\n/u).length, endLine: body.slice(0, directive.index).split(/\r?\n/u).length }));
  const sibling = clean(join(dirname(path), `${basename(path, ".cfg")}.tla`));
  const candidates = existing([sibling], sourcePaths);
  const imports: TopologyImport[] = candidates.length ? [{ specifier: `./${basename(sibling)}`, candidates }] : [];
  const specification = directives.find((directive) => directive[1] === "SPECIFICATION")?.[2];
  return {
    imports, resources: [], symbols,
    localSymbolReferences: specification ? directives.filter((directive) => directive[1] !== "SPECIFICATION").map((directive) => ({ from: `tla:${directive[1]!.toLowerCase()}:${directive[2]!}`, to: `tla:specification:${specification}` })) : [],
    dynamicBoundaryReasons: candidates.length ? [] : ["TLA+ config model module is not inferable from an exact owned sibling filename."],
  };
}

function isCircleCiJobConfig(body: string): boolean {
  return /^\s*version:\s*2\.1\s*$/mu.test(body) && /^jobs:\s*$/mu.test(body) && /^\s{2}[A-Za-z][A-Za-z0-9_-]*:\s*$/mu.test(body);
}

function isDockerfile(body: string): boolean {
  return /^\s*FROM\s+(?:--platform=[^\s]+\s+)?\S+/imu.test(body);
}

/** A Docker base image is an exact build dependency when literal.  Build
 * contexts, COPY sources, build args, and RUN programs are deliberately not
 * guessed from a Dockerfile because they depend on the caller's build command
 * and build-time environment. */
function dockerfileBuildTopology(path: string, body: string, sourcePaths: ReadonlySet<string>): TopologyPackObservation {
  const resources: TopologyResourceReference[] = [], dynamicBoundaryReasons = new Set<string>();
  const sourceSha256 = createHash("sha256").update(body).digest("hex");
  const stageAliases = new Set<string>();
  const addImage = (image: string, match: RegExpExecArray, operation: "docker-from" | "docker-copy-from"): void => {
    if (/\$\{|\$[A-Za-z_][A-Za-z0-9_]*|\*|\?/u.test(image)) {
      dynamicBoundaryReasons.add("Docker base image is selected through a build argument or pattern.");
      return;
    }
    if (image.toLowerCase() === "scratch") return;
    const startOffset = match.index + match[0].indexOf(image), endOffset = startOffset + image.length;
    const line = body.slice(0, startOffset).split(/\r?\n/u).length;
    resources.push({
      // An OCI digest names one immutable artifact. A mutable tag remains an
      // unresolved deployment authority and is intentionally not promoted.
      kind: "external-system", name: `container-image:${image}`, authority: /@sha256:[a-f0-9]{64}$/iu.test(image) ? `oci:${image}` : null, direction: "consume", edge: "reads",
      access: {
        sourcePath: path, sourceSha256, offsetUnit: "utf16", startOffset, endOffset, startLine: line, endLine: line,
        receiver: { text: operation === "docker-from" ? "FROM" : "COPY --from", startOffset: match.index, endOffset: match.index + 4 }, operation,
      },
    });
  };
  for (const match of body.matchAll(/^\s*FROM\s+(?:--platform=[^\s]+\s+)?([^\s]+)(?:\s+AS\s+[A-Za-z0-9_.-]+)?\s*$/gimu)) {
    const image = match[1]!;
    const alias = /\s+AS\s+([A-Za-z0-9_.-]+)\s*$/iu.exec(match[0])?.[1];
    if (alias) stageAliases.add(alias.toLowerCase());
    if (/^\s*FROM\s+--platform=[^\s]*\$[A-Za-z_{]/imu.test(match[0])) {
      dynamicBoundaryReasons.add("Docker base-image platform is selected through a build argument.");
    }
    addImage(image, match, "docker-from");
  }
  for (const match of body.matchAll(/^\s*COPY\s+(?:--[^\s]+\s+)*--from=([^\s]+)\s+/gimu)) {
    const image = match[1]!;
    if (!stageAliases.has(image.toLowerCase())) addImage(image, match, "docker-copy-from");
  }
  // Static Docker context is only knowable for a deliberately small COPY
  // subset: one literal tracked source, one literal destination, no flags that
  // alter source semantics. Everything else stays an explicit runtime frontier.
  const literalCopy = /^\s*COPY\s+([A-Za-z0-9][A-Za-z0-9._/-]*)\s+(?:\.?\/?[A-Za-z0-9_./-]+)\s*$/gimu;
  const copies = [...body.matchAll(/^\s*COPY\b.*$/gimu)];
  const exactCopies = [...body.matchAll(literalCopy)];
  const copiesAreExact = copies.length === exactCopies.length && exactCopies.every((match) => {
    const source = match[1]!;
    return !source.includes("..") && sourcePaths.has(source);
  });
  if (/^\s*(?:ARG|ENV|RUN|ADD)\b/imu.test(body) || !copiesAreExact) {
    dynamicBoundaryReasons.add("Docker build context, build arguments, or build command semantics require sealed build observation.");
  }
  return { imports: [], resources: uniqueBy(resources, resourceReferenceKey), dynamicBoundaryReasons: [...dynamicBoundaryReasons].sort() };
}

/** A CircleCI v2.1 adapter that extracts only literal container images and
 * root-workspace script launches. Orbs, parameters, and shell evaluation stay
 * outside static closure. */
function circleCiJobConfigTopology(path: string, body: string, sourcePaths: ReadonlySet<string>): TopologyPackObservation {
  const imports: TopologyImport[] = [], resources: TopologyResourceReference[] = [], dynamicBoundaryReasons = new Set<string>();
  const addScript = (specifier: string): void => {
    if (!/^(?:\.?\/)?scripts\/[A-Za-z0-9_./-]+\.(?:[cm]?js|ts|sh)$/u.test(specifier) || specifier.includes("..")) return;
    const raw = clean(specifier.replace(/^\.\//u, "")), candidates = existing([raw, `${raw}/index.js`, `${raw}/index.mjs`], sourcePaths);
    imports.push({ specifier, candidates });
    if (!candidates.length) dynamicBoundaryReasons.add(`CircleCI config references missing owned script '${specifier}'.`);
  };
  let offset = 0;
  for (const line of body.split(/\r?\n/u)) {
    const imageMatch = /^\s*(?:-\s*)?image:\s*(['"]?)([A-Za-z0-9][A-Za-z0-9_.:/@-]*)\1\s*(?:#.*)?$/u.exec(line);
    const image = imageMatch?.[2];
    if (image && imageMatch?.index !== undefined) {
      const startOffset = offset + imageMatch.index + imageMatch[0].lastIndexOf(image);
      resources.push(containerImageReference(path, body, image, startOffset, startOffset + image.length, "CircleCI image", "circleci-image-declaration"));
    }
    offset += line.length + 1;
    const script = /^\s*(?:-\s*)?(?:command:\s*)?(?:bash|sh|node)\s+([^\s]+)/u.exec(line)?.[1];
    if (script) addScript(script);
  }
  if (/<<\s*[^>]+>>|\$\{|\$\(|`|\$[A-Za-z_{]/u.test(body)) dynamicBoundaryReasons.add("CircleCI parameterized shell or config evaluation requires runtime topology observation.");
  return { imports: uniqueBy(imports, (item) => `${item.specifier}:${item.candidates.join("|")}`), resources: uniqueBy(resources, resourceReferenceKey), dynamicBoundaryReasons: [...dynamicBoundaryReasons].sort() };
}

function isCloudBuildStepConfig(body: string): boolean {
  return /^steps:\s*$/mu.test(body)
    && /^ {2}-\s+(?:id|name):\s*[^\r\n]+$/mu.test(body);
}

/** Cloud Build supplies each step's image exactly as written.  Image tags and
 * digests are dependencies, while substitutions, scripts, and output images
 * need the build's runtime inputs and therefore remain explicit obligations. */
function cloudBuildStepConfigTopology(path: string, body: string): TopologyPackObservation {
  const resources: TopologyResourceReference[] = [], dynamicBoundaryReasons = new Set<string>();
  let stepIndent: number | null = null, offset = 0;
  for (const line of body.split(/\r?\n/u)) {
    const start = /^( {2})-\s+(?:(?:id:\s*[^\r\n]+)|(?:name:\s*['"]?([A-Za-z0-9][A-Za-z0-9_.:/@-]*)['"]?\s*(?:#.*)?))$/u.exec(line);
    if (start) stepIndent = start[1]!.length;
    else if (stepIndent !== null && line.trim() && /^\s*/u.exec(line)![0].length <= stepIndent) stepIndent = null;
    const image = start?.[2] ?? (stepIndent !== null
      ? new RegExp(`^ {${stepIndent + 2}}name:\\s*['\"]?([A-Za-z0-9][A-Za-z0-9_.:/@-]*)['\"]?\\s*(?:#.*)?$`, "u").exec(line)?.[1]
      : undefined);
    if (image) {
      const imageStart = line.indexOf(image);
      if (imageStart >= 0) {
        resources.push(containerImageReference(path, body, image, offset + imageStart, offset + imageStart + image.length, "Cloud Build name", "cloud-build-step-image-declaration"));
      }
    }
    offset += line.length + 1;
  }
  if (/\$\{|\$_[A-Za-z0-9_]+|\$[A-Za-z_][A-Za-z0-9_]*|\$\$/u.test(body)) {
    dynamicBoundaryReasons.add("Cloud Build substitutions or runtime step arguments require runtime topology observation.");
  }
  if (/^\s*(?:args|script|entrypoint):/mu.test(body)) {
    dynamicBoundaryReasons.add("Cloud Build step command semantics require runtime topology observation.");
  }
  return { imports: [], resources: uniqueBy(resources, resourceReferenceKey), dynamicBoundaryReasons: [...dynamicBoundaryReasons].sort() };
}

/** The event predicate is an exact static relationship.  Query projection,
 * joins, and dashboard execution remain HOGQL runtime semantics. */
function posthogDashboardTopology(path: string, body: string): TopologyPackObservation {
  const dashboard = JSON.parse(body) as Record<string, unknown>;
  const events = new Set<string>();
  for (const insight of dashboard.insights as Record<string, unknown>[]) {
    const query = ((insight.query as Record<string, unknown>).source as Record<string, unknown>).query as string;
    for (const match of query.matchAll(/\bevent\s*=\s*'([^'\\]+)'/giu)) events.add(match[1]!);
  }
  const accesses = posthogEventLiteralAccesses(path, body, events);
  return {
    imports: [],
    resources: [...events].sort().map((event) => ({ kind: "external-system" as const, name: `posthog-event:${event}`, authority: null, direction: "consume" as const, edge: "reads" as const,
      ...(accesses.get(event) ? { access: accesses.get(event)! } : {}) })),
    dynamicBoundaryReasons: ["PostHog HogQL query, joins, and dashboard execution semantics require runtime topology observation."],
  };
}

/** Exact literal predicate witnesses for the stable PostHog dashboard pack.
 * The parser above establishes that the event came from an insight query; this
 * raw scan only recovers the byte range of the same literal predicate in the
 * source JSON.  Dynamic HogQL remains a runtime boundary. */
function posthogEventLiteralAccesses(path: string, body: string, events: ReadonlySet<string>): Map<string, TopologyResourceAccess> {
  const found = new Map<string, TopologyResourceAccess>();
  for (const match of body.matchAll(/\bevent\s*=\s*'([^'\\\r\n]+)'/giu)) {
    const event = match[1]!;
    if (!events.has(event) || found.has(event)) continue;
    const startOffset = match.index ?? 0, endOffset = startOffset + match[0]!.length;
    found.set(event, textTopologyAccess(path, body, startOffset, endOffset, match[0]!, "posthog-event-predicate"));
  }
  return found;
}

/** Grafana dashboard JSON is a declared query topology.  A datasource label
 * is a source-grounded logical resource, but it is not a deployment identity;
 * keep authority null and leave target/query evaluation dynamic. */
function isGrafanaDashboardJson(body: string): boolean {
  try {
    const value = JSON.parse(body) as unknown;
    return Boolean(value && typeof value === "object" && !Array.isArray(value)
      && (Array.isArray((value as Record<string, unknown>).panels) || "templating" in (value as Record<string, unknown>)));
  } catch { return false; }
}
function grafanaDashboardTopology(path: string, body: string): TopologyPackObservation {
  const value = JSON.parse(body) as Record<string, unknown>, datasourceNames = new Set<string>();
  let querySurface = false;
  const visit = (item: unknown): void => {
    if (Array.isArray(item)) { for (const child of item) visit(child); return; }
    if (!item || typeof item !== "object") return;
    const record = item as Record<string, unknown>;
    const datasource = record.datasource;
    const candidate = typeof datasource === "string" ? datasource : datasource && typeof datasource === "object" && typeof (datasource as Record<string, unknown>).uid === "string" ? (datasource as Record<string, unknown>).uid as string : null;
    if (candidate && candidate !== "-- Mixed --" && !/[${}]/u.test(candidate)) datasourceNames.add(candidate);
    if ("targets" in record || "rawSql" in record || "expr" in record || "query" in record) querySurface = true;
    for (const child of Object.values(record)) visit(child);
  };
  visit(value);
  const accesses = grafanaDatasourceLiteralAccesses(path, body, datasourceNames);
  const resources: TopologyResourceReference[] = [...datasourceNames].sort().map((name) => ({ kind: "external-system", name: `grafana-datasource:${name}`, authority: null, direction: "consume", edge: "reads",
    ...(accesses.get(name) ? { access: accesses.get(name)! } : {}) }));
  return { imports: [], resources, dynamicBoundaryReasons: querySurface ? ["Grafana target/query DSL and dashboard variables require a datasource-specific execution adapter."] : [] };
}

/** Datasource labels are only collectible when they occur in a literal
 * `datasource` property.  A dashboard title, annotation, or query string with
 * the same words cannot be promoted into an authority witness. */
function grafanaDatasourceLiteralAccesses(path: string, body: string, names: ReadonlySet<string>): Map<string, TopologyResourceAccess> {
  const found = new Map<string, TopologyResourceAccess>();
  for (const match of body.matchAll(/"datasource"\s*:\s*("(?:[^"\\]|\\["\\/bfnrt]|\\u[0-9a-fA-F]{4})*")/gu)) {
    try {
      const name = JSON.parse(match[1]!);
      if (typeof name !== "string" || !names.has(name) || found.has(name)) continue;
      const startOffset = (match.index ?? 0) + match[0]!.lastIndexOf(match[1]!);
      found.set(name, textTopologyAccess(path, body, startOffset, startOffset + match[1]!.length, match[1]!, "grafana-datasource-declaration"));
    } catch { /* Dashboard recognition already rejected malformed JSON. */ }
  }
  return found;
}

/** Strictly static Terraform extraction. The HCL evaluator, providers and
 * dynamic expressions are intentionally outside this source adapter.
 *
 * A resource/data header is nevertheless an exact declaration made by the
 * repository.  Bind its logical Terraform address to that header's source
 * range.  This lets the authority collector observe the precise declaration
 * which selected a runtime provider object; it does not evaluate HCL, infer
 * a provider identity, or make a dynamic instance collectible. */
function terraformTopology(path: string, body: string, sourcePaths: ReadonlySet<string>): TopologyPackObservation {
  const imports: TopologyImport[] = [], resources: TopologyResourceReference[] = [], dynamicBoundaryReasons: string[] = [];
  for (const match of body.matchAll(/\bmodule\s+"([^"]+)"\s*\{([\s\S]*?)^\}/gmu)) {
    const source = /^\s*source\s*=\s*"([^"]+)"\s*$/mu.exec(match[2]! )?.[1];
    if (!source) { dynamicBoundaryReasons.push("Terraform module source is absent or dynamically selected."); continue; }
    if (!source.startsWith("./") && !source.startsWith("../")) { dynamicBoundaryReasons.push("Terraform module source is remote and requires a pinned module adapter."); continue; }
    const raw=clean(join(dirname(path),source)), candidates=[...sourcePaths].filter(candidate=>candidate.startsWith(`${raw}/`) && candidate.endsWith('.tf')).sort();
    // Terraform evaluates every .tf file in a referenced local module
    // directory. Represent that as one exact import edge per tracked member;
    // collapsing the directory into a multi-candidate "choice" would falsely
    // treat a deterministic aggregate as an ambiguous import.
    if (candidates.length) for (const candidate of candidates) imports.push({ specifier: source, candidates: [candidate] });
    else { imports.push({specifier:source,candidates:[]}); dynamicBoundaryReasons.push(`Terraform local module '${source}' has no owned HCL source.`); }
  }
  for (const match of body.matchAll(/^\s*(resource|data)\s+"([^"]+)"\s+"([^"]+)"\s*\{/gmu)) {
    const declaration = match[0]!, startOffset = match.index!, endOffset = startOffset + declaration.length;
    const access = textTopologyAccess(path, body, startOffset, endOffset, declaration.trim(), `terraform-${match[1]}-declaration`);
    resources.push({kind:"external-system",name:`terraform:${match[1]}:${match[2]}.${match[3]}`,authority:null,direction:match[1]==='resource'?"produce":"consume",edge:match[1]==='resource'?"writes":"reads",access});
  }
  if (/\b(?:dynamic|for_each|count)\b|\$\{|\bprovider\s+"/u.test(body)) dynamicBoundaryReasons.push("Terraform evaluation contains provider, interpolation, or dynamic-instance semantics.");
  return {imports:uniqueBy(imports,item=>`${item.specifier}:${item.candidates.join('|')}`),resources:uniqueBy(resources,resourceReferenceKey),dynamicBoundaryReasons:[...new Set(dynamicBoundaryReasons)].sort()};
}

/** Produce source evidence for non-ECMAScript declarative packs.  The offsets
 * refer to the exact header token span, never an entire file or HCL block, so
 * one declaration cannot be used to authenticate another. */
function textTopologyAccess(path: string, body: string, startOffset: number, endOffset: number, receiver: string, operation: string): TopologyResourceAccess {
  const before = body.slice(0, startOffset), untilEnd = body.slice(0, endOffset);
  return {
    sourcePath: clean(path), sourceSha256: createHash("sha256").update(body).digest("hex"), offsetUnit: "utf16", startOffset, endOffset,
    startLine: before.split("\n").length, endLine: untilEnd.split("\n").length,
    receiver: { text: receiver, startOffset, endOffset }, operation,
  };
}

/** ast-grep rule/test YAML is an analysis DSL, not application runtime
 * topology. Recognize only its stable repository-local directives; unknown
 * top-level fields and path substitutions remain explicit inspection gaps. */
function astGrepRuleTopology(path: string, body: string, sourcePaths: ReadonlySet<string>): TopologyPackObservation {
  const imports: TopologyImport[] = [], dynamicBoundaryReasons: string[] = [], analysisGaps: string[] = [];
  const relativeRoot = path.split("ast-grep-rules/")[1] ?? "";
  const topKeys = [...body.matchAll(/^([A-Za-z][A-Za-z0-9_-]*):/gmu)].map(match => match[1]!);
  const allowed = relativeRoot === "sgconfig.yml"
    ? new Set(["ruleDirs", "utilDirs", "languageGlobs", "testConfigs"])
    : relativeRoot.startsWith("tests/")
      ? new Set(["id", "valid", "invalid", "fixed", "error", "snapshots"])
      : new Set(["id", "message", "severity", "language", "rule", "constraints", "utils", "transform", "fix", "note", "metadata", "rewriters", "ast-grep-essentials"]);
  for (const key of topKeys) if (!allowed.has(key)) analysisGaps.push(`ast-grep DSL directive '${key}' is not modeled by the installed rule adapter.`);
  const addDirectory = (value: string): void => {
    if (/\$\{|\{\{/.test(value)) { dynamicBoundaryReasons.push("ast-grep rule directory is selected dynamically."); return; }
    const raw = clean(join(dirname(path), value));
    const candidates = [...sourcePaths].filter(candidate => candidate.startsWith(`${raw}/`) && /\.ya?ml$/iu.test(candidate));
    if (!candidates.length) analysisGaps.push(`ast-grep local rule directory '${value}' has no owned YAML members.`);
    else imports.push({ specifier: value, candidates: candidates.sort() });
  };
  if (relativeRoot === "sgconfig.yml") for (const match of body.matchAll(/^\s*-(?:\s+)?(?:ruleDirs|utilDirs)?\s*:?\s*([^#\s]+)|^\s*(?:ruleDirs|utilDirs):\s*([^#\s]+)\s*$/gmu)) {
    const value = match[1] ?? match[2]; if (value && !["rules", "utils"].includes(value)) addDirectory(value);
  }
  return { imports: uniqueBy(imports, item => `${item.specifier}:${item.candidates.join("|")}`), resources: [], dynamicBoundaryReasons: [...new Set(dynamicBoundaryReasons)].sort(), analysisGaps: [...new Set(analysisGaps)].sort() };
}

/** A CI container declaration is useful to the authority collector only when
 * the image token is literal and its exact source bytes are retained.  Tags
 * and digests are deliberately preserved as written; variables, expressions,
 * aliases and YAML structures outside the supported CI schemas remain open. */
function containerImageReference(path: string, body: string, image: string, startOffset: number, endOffset: number, receiver: string, operation: string): TopologyResourceReference {
  return { kind: "external-system", name: `container-image:${image}`, authority: null, direction: "consume", edge: "reads",
    access: textTopologyAccess(path, body, startOffset, endOffset, receiver, operation) };
}

/** A narrow line-oriented adapter for GitHub's stable `uses`, `run`, and
 * action `main` directives. It deliberately does not claim generic YAML
 * semantics: substitutions, remote actions, containers and composite shell
 * programs stay explicit runtime frontiers. */
function githubActionsTopology(path: string, body: string, sourcePaths: ReadonlySet<string>): TopologyPackObservation {
  const imports: TopologyImport[] = [], resources: TopologyResourceReference[] = [];
  const dynamicBoundaryReasons: string[] = [], analysisGaps: string[] = [];
  const lines = body.split(/\r?\n/u);
  const lineOffsets: number[] = []; let cursor = 0;
  for (const line of lines) { lineOffsets.push(cursor); cursor += line.length + 1; }
  const literalImage = (value: string): string | null => {
    const unquoted = value.replace(/\s+#.*$/u, "").trim().replace(/^(?:"([^"\r\n]+)"|'([^'\r\n]+)')$/u, "$1$2");
    return /^[A-Za-z0-9][A-Za-z0-9_.:/@-]*$/u.test(unquoted) && !/[${}]/u.test(unquoted) ? unquoted : null;
  };
  const withinContainerOrServices = (index: number, indent: number): boolean => {
    for (let cursor = index - 1; cursor >= 0; cursor--) {
      const prior = lines[cursor]!, priorIndent = prior.match(/^\s*/u)?.[0].length ?? 0;
      if (!prior.trim() || priorIndent >= indent) continue;
      if (/^\s*(?:container|services):\s*(?:#.*)?$/u.test(prior)) return true;
      // Nested service names and job keys sit between `services:` and `image:`.
      // Keep walking parents; only the document root proves this is unrelated.
      if (priorIndent === 0) return false;
    }
    return false;
  };
  const addCiImage = (index: number, value: string, receiver: string, operation: string): void => {
    const image = literalImage(value);
    if (!image) { dynamicBoundaryReasons.push("GitHub Actions container image is selected dynamically."); return; }
    const start = lineOffsets[index]! + lines[index]!.indexOf(image);
    resources.push(containerImageReference(path, body, image, start, start + image.length, receiver, operation));
  };
  const addLocal = (specifier: string, repositoryRelative = false, workingDirectory?: string): void => {
    const normalized = stripQuery(specifier.trim().replace(/^['"]|['"]$/gu, ""));
    if (!normalized.startsWith("./") && !normalized.startsWith("../")) return;
    // GitHub Actions defines a local `uses: ./…` path from the repository
    // root, unlike action.yaml `main`, which is relative to that action.
    // A literal step `working-directory` is also relative to repository root.
    const raw = clean(repositoryRelative ? normalized : join(workingDirectory ?? dirname(path), normalized));
    const candidates = existing([raw, `${raw}.js`, `${raw}.mjs`, `${raw}.cjs`, `${raw}.ts`, `${raw}.tsx`, `${raw}/index.js`, `${raw}/index.mjs`, `${raw}/index.ts`, `${raw}/action.yml`, `${raw}/action.yaml`], sourcePaths);
    imports.push({ specifier: normalized, candidates });
    if (!candidates.length) dynamicBoundaryReasons.push(`GitHub Actions local reference '${normalized}' does not resolve to one owned source artifact.`);
  };
  const stepWorkingDirectory = (runIndex: number, runIndent: number): string | null | undefined => {
    let stepStart = runIndex;
    for (let cursor = runIndex - 1; cursor >= 0; cursor--) {
      const candidate = lines[cursor]!;
      const candidateIndent = candidate.match(/^\s*/u)?.[0].length ?? 0;
      if (candidateIndent < runIndent && /^\s*-\s+/u.test(candidate)) { stepStart = cursor; break; }
    }
    for (let cursor = stepStart; cursor <= runIndex; cursor++) {
      const directory = /^\s*working-directory:\s*(.*?)\s*$/u.exec(lines[cursor]!);
      if (!directory) continue;
      const value = directory[1]!.replace(/\s+#.*$/u, "").trim().replace(/^['"]|['"]$/gu, "");
      // Absolute, parent-traversing, and expression-derived paths require a
      // runtime observation; only an owned literal directory has fixed meaning.
      if (!value || /\$\{\{|^\/|(?:^|\/)\.\.(?:\/|$)/u.test(value) || !/^[A-Za-z0-9._/-]+$/u.test(value)) return null;
      return clean(value);
    }
    return undefined;
  };
  const workflowRunBase = (runIndex: number, runIndent: number): { workingDirectory?: string | null; repositoryRelative: boolean } => {
    const stepDirectory = stepWorkingDirectory(runIndex, runIndent);
    if (stepDirectory !== undefined) return { workingDirectory: stepDirectory, repositoryRelative: false };
    let stepStart = runIndex;
    for (let cursor = runIndex - 1; cursor >= 0; cursor--) {
      const candidate = lines[cursor]!, candidateIndent = candidate.match(/^\s*/u)?.[0].length ?? 0;
      if (candidateIndent < runIndent && /^\s*-\s+/u.test(candidate)) { stepStart = cursor; break; }
    }
    let jobStart = -1;
    for (let cursor = stepStart - 1; cursor >= 0; cursor--) if (/^ {2}[A-Za-z][A-Za-z0-9_-]*:\s*(?:#.*)?$/u.test(lines[cursor]!)) { jobStart = cursor; break; }
    const defaultDirectory = (start: number, end: number, ownerIndent: number): string | null | undefined => {
      for (let cursor = start; cursor < end; cursor++) {
        if ((lines[cursor]!.match(/^\s*/u)?.[0].length ?? 0) !== ownerIndent + 2 || !/^\s*defaults:\s*$/u.test(lines[cursor]!)) continue;
        let hasRun = false;
        for (let nested = cursor + 1; nested < end; nested++) {
          const line = lines[nested]!, indent = line.match(/^\s*/u)?.[0].length ?? 0;
          if (line.trim() && indent <= ownerIndent + 2) break;
          if (indent === ownerIndent + 4 && /^\s*run:\s*$/u.test(line)) { hasRun = true; continue; }
          const match = hasRun && indent === ownerIndent + 6 ? /^\s*working-directory:\s*(.*?)\s*$/u.exec(line) : null;
          if (!match) continue;
          const value = match[1]!.replace(/\s+#.*$/u, "").trim().replace(/^['"]|['"]$/gu, "");
          return !value || /\$\{\{|^\/|(?:^|\/)\.\.(?:\/|$)/u.test(value) || !/^[A-Za-z0-9._/-]+$/u.test(value) ? null : clean(value);
        }
      }
      return undefined;
    };
    if (jobStart >= 0) {
      let jobEnd = lines.length;
      for (let cursor = jobStart + 1; cursor < lines.length; cursor++) if (/^ {2}[A-Za-z][A-Za-z0-9_-]*:\s*(?:#.*)?$/u.test(lines[cursor]!)) { jobEnd = cursor; break; }
      const jobDirectory = defaultDirectory(jobStart, jobEnd, 2);
      if (jobDirectory !== undefined) return { workingDirectory: jobDirectory, repositoryRelative: false };
    }
    const workflowDirectory = defaultDirectory(0, jobStart >= 0 ? jobStart : lines.length, 0);
    if (workflowDirectory !== undefined) return { workingDirectory: workflowDirectory, repositoryRelative: false };
    return { repositoryRelative: true };
  };
  const inspectCommand = (command: string, workingDirectory?: string | null, repositoryRelative = false): void => {
    const text = command.trim();
    if (!text || text.startsWith("#")) return;
    if (/\$\{\{|\$\(|`|\$[A-Za-z_{]/u.test(text)) { dynamicBoundaryReasons.push("GitHub Actions shell command contains runtime substitution."); return; }
    for (const segment of text.split(/(?:&&|;|\|\|)/u)) {
      const match = /^\s*(?:env\s+\w+=(?:[^\s]+)\s+)*(?:node|nodejs|python3?|bash|sh|zsh)\s+([^\s]+)/u.exec(segment);
      const direct = /^\s*(\.\.?\/[^\s]+)/u.exec(segment);
      const script = match?.[1] ?? direct?.[1];
      if (!script) continue;
      if (workingDirectory === null) {
        dynamicBoundaryReasons.push("GitHub Actions shell command has a non-literal working-directory.");
      } else if (repositoryRelative && script.startsWith("../")) dynamicBoundaryReasons.push("GitHub Actions repository-root command escapes the workspace.");
      else addLocal(script, repositoryRelative, workingDirectory);
    }
  };
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!, indent = line.match(/^\s*/u)?.[0].length ?? 0;
    // GitHub Actions permits a job-level `container: image` and service
    // entries under `services:` with `image: image`.  These two literal forms
    // are stable declarations; expressions and all other YAML forms remain
    // runtime boundaries instead of being guessed.
    const container = /^\s*container:\s*(.*?)\s*$/u.exec(line);
    if (container && container[1]!.trim() && container[1]!.trim() !== "#") addCiImage(index, container[1]!, "GitHub Actions container", "github-actions-container-declaration");
    const image = /^\s*image:\s*(.*?)\s*$/u.exec(line);
    if (image && withinContainerOrServices(index, indent)) addCiImage(index, image[1]!, "GitHub Actions service image", "github-actions-service-image-declaration");
    const uses = /^\s*(?:-\s*)?uses:\s*(.*?)\s*$/u.exec(line);
    if (uses) {
      const target = uses[1]!.replace(/\s+#.*$/u, "").trim();
      if (/\$\{\{/u.test(target)) dynamicBoundaryReasons.push("GitHub Actions `uses` target is selected dynamically.");
      else if (target.startsWith("./") || target.startsWith("../")) addLocal(target, true);
      else if (target) imports.push({ specifier: target, candidates: [], externalKind: "github-action" });
      continue;
    }
    const main = /^\s*main:\s*([^#\s]+)\s*(?:#.*)?$/u.exec(line);
    if (main && /(?:^|\/)\.github\/actions\//u.test(path)) { addLocal(main[1]!); continue; }
    const using = /^\s*using:\s*['"]?([^'"\s#]+)['"]?/u.exec(line);
    if (using && /(?:^|\/)\.github\/actions\//u.test(path) && !/^node\d+(?:\.\d+)?$/iu.test(using[1]!)) dynamicBoundaryReasons.push(`GitHub Action runtime '${using[1]}' needs a dedicated execution adapter.`);
    if (/^\s*(?:container|services):\s*(?:$|#)/u.test(line)) dynamicBoundaryReasons.push("GitHub Actions container/service configuration uses an object form that requires runtime topology observation.");
    const run = /^\s*run:\s*(.*?)\s*$/u.exec(line);
    if (!run) continue;
    const runBase = /(?:^|\/)\.github\/workflows\//u.test(path)
      ? workflowRunBase(index, indent)
      : /(?:^|\/)\.github\/actions\//u.test(path)
        // Composite-action shell steps execute in the caller workspace.  Its
        // action.yaml `main` entry remains action-directory-relative above.
        ? (() => { const directory = stepWorkingDirectory(index, indent); return directory === undefined ? { repositoryRelative: true } : { workingDirectory: directory, repositoryRelative: false }; })()
        : { repositoryRelative: false };
    const value = run[1]!.trim();
    if (!["|", ">", "|-", ">-"].includes(value)) { inspectCommand(value, runBase.workingDirectory, runBase.repositoryRelative); continue; }
    for (index += 1; index < lines.length; index++) {
      const nested = lines[index]!, nestedIndent = nested.match(/^\s*/u)?.[0].length ?? 0;
      if (nested.trim() && nestedIndent <= indent) { index -= 1; break; }
      inspectCommand(nested, runBase.workingDirectory, runBase.repositoryRelative);
    }
  }
  return { imports: uniqueBy(imports, item => `${item.specifier}:${item.candidates.join("|")}`), resources,
    dynamicBoundaryReasons: [...new Set(dynamicBoundaryReasons)].sort(), analysisGaps: [...new Set(analysisGaps)].sort() };
}

function isResolveEventRoutes(body: string): boolean {
  try { parseDeclarativeEventRoutesSource(body); return true; } catch { return false; }
}

function isDefensiblyInertStaticData(path: string): boolean {
  const cleanPath = path.replace(/\\/gu, "/").toLowerCase();
  return /(?:^|\/)(?:__fixtures__|fixtures|testdata|__snapshots__|snapshots)(?:\/|$)/u.test(cleanPath)
    || /\.(?:fixture|snapshot)\.(?:json|ya?ml)$/u.test(cleanPath);
}

function isEcmaProjectConfiguration(path: string): boolean {
  return /(?:^|\/)(?:tsconfig|jsconfig)(?:\.[^/]+)?\.json$/iu.test(path.replace(/\\/gu, "/"));
}

export function extractSourceTopology(context: TopologyPackContext, packs: readonly TopologyCapabilityPack[] = BUILTIN_TOPOLOGY_PACKS): TopologySourceObservation {
  const selected = packs.filter((pack) => pack.matches(context.path, context.body));
  const enriched = codeExtensions.has(extname(context.path).toLowerCase()) && !context.ecmaSourceFile
    ? { ...context, ecmaSourceFile: ts.createSourceFile(context.path, context.body, ts.ScriptTarget.Latest, true, ecmaScriptKind(context.path)) }
    : extname(context.path).toLowerCase() === ".go" && !context.goLexicalSource
      ? { ...context, goLexicalSource: goLexicalSource(context.body) } : context;
  const observations = selected.map((pack) => {
    const observation = pack.extract(enriched);
    const namespace: NonNullable<TopologyImport["externalKind"]> = pack.id === "ecmascript-modules" || pack.id === "mdx-imports" ? "node-package"
      : pack.id === "go-modules" ? "go-package" : pack.id === "python-modules" ? "python-module"
      : pack.id === "rust-modules" ? "rust-module" : pack.id === "jvm-modules" ? "jvm-import" : "generic-module";
    return { ...observation, imports: observation.imports.map(imported => ({ ...imported, externalKind: imported.externalKind ?? namespace })) };
  });
  const dynamicBoundaries = uniqueBy<TopologyDynamicBoundary>(observations.flatMap((observation) => observation.dynamicBoundaries
    ?? observation.dynamicBoundaryReasons.map((reason) => ({ reason }))), (item) => `${item.reason}:${item.propagation ?? "bidirectional"}:${item.sourceSymbol ?? "file"}:${JSON.stringify(item.importedCall ?? null)}`);
  return {
    packIds: selected.map(({ id, version }) => `${id}@${version}`),
    imports: uniqueBy(observations.flatMap(({ imports }) => imports), (item) => `${item.phase ?? "runtime"}:${item.resolutionMode ?? "default"}:${item.externalKind ?? "module"}:${item.specifier}:${item.candidates.join("|")}`),
    resources: uniqueBy(observations.flatMap(({ resources }) => resources), resourceReferenceKey),
    dynamicBoundaryReasons: [...new Set(dynamicBoundaries.map(({ reason }) => reason))].sort(),
    dynamicBoundaries: dynamicBoundaries.sort((left, right) => `${left.reason}:${left.propagation ?? "bidirectional"}:${left.sourceSymbol ?? ""}`.localeCompare(`${right.reason}:${right.propagation ?? "bidirectional"}:${right.sourceSymbol ?? ""}`)),
    analysisGaps: [...new Set(observations.flatMap(({ analysisGaps }) => analysisGaps ?? []))].sort(),
    symbols: uniqueBy(observations.flatMap(({ symbols }) => symbols ?? []), (item) => `${item.name}:${item.startLine}:${item.endLine}`),
    localSymbolReferences: mergeSymbolReferences(observations.flatMap(({ localSymbolReferences }) => localSymbolReferences ?? []), (item) => `${item.from}:${item.to}`),
    importedSymbolReferences: mergeSymbolReferences(observations.flatMap(({ importedSymbolReferences }) => importedSymbolReferences ?? []), (item) => `${item.from}:${item.specifier}:${item.imported}`),
  };
}

/** ECMAScript parsing is source-local; only extensionless relative resolution
 * depends on the current repository inventory. Keep that cheap resolution out
 * of content-addressed syntax shards so one added file cannot invalidate every
 * JS/TS parse in a monorepo. */
export function resolveEcmaImportCandidates(path: string, imports: readonly TopologyImport[], sourcePaths: ReadonlySet<string>): TopologyImport[] {
  return imports.map((item) => item.specifier.startsWith(".")
    ? { ...item, candidates: relativeCandidates(path, stripQuery(item.specifier), sourcePaths, [...codeExtensions]) }
    : { ...item, candidates: [] });
}

export function isTopologyManifestPath(path: string): boolean {
  const name = basename(path).toLowerCase();
  return ["package.json", "pyproject.toml", "setup.cfg", "cargo.toml", "go.mod", "pom.xml", "build.gradle", "build.gradle.kts"].includes(name) || /\.csproj$/u.test(name);
}

export function extractTopologyComponent(path: string, body: string): TopologyComponent | null {
  const name = basename(path).toLowerCase(), owner = clean(dirname(path));
  if (name === "package.json") {
    const value = JSON.parse(body) as { name?: string; dependencies?: Record<string, string>; peerDependencies?: Record<string, string>; optionalDependencies?: Record<string, string> };
    // Dev-only packages are regression/tooling surfaces, not production data-
    // flow consumers. Conflating them with runtime dependencies turns a
    // package graph into a whole-monorepo blast radius.
    return component("javascript", value.name ?? owner, owner, path, Object.keys({ ...value.dependencies, ...value.peerDependencies, ...value.optionalDependencies }));
  }
  if (name === "pyproject.toml" || name === "setup.cfg") {
    const projectName = first(body, name === "pyproject.toml" ? /(?:^|\n)name\s*=\s*["']([^"']+)["']/u : /(?:^|\n)name\s*=\s*([^\r\n]+)/u) ?? owner;
    const dependencies = [...body.matchAll(/^[ \t]*([A-Za-z0-9_.-]+)\s*(?:[<>=~!^]|$)/gmu)].map((match) => match[1]!).filter((dependency) => dependency !== "name");
    return component("python", projectName, owner, path, dependencies);
  }
  if (name === "cargo.toml") {
    const project = section(body, "package"), projectName = first(project, /(?:^|\n)name\s*=\s*["']([^"']+)["']/u) ?? owner;
    return component("rust", projectName, owner, path, tableKeys(section(body, "dependencies")));
  }
  if (name === "go.mod") {
    const moduleName = first(body, /(?:^|\n)module\s+([^\s]+)/u) ?? owner;
    const dependencies = [
      ...[...body.matchAll(/^[ \t]*require\s+([A-Za-z0-9_.~/-]+)\s+v\d/gmu)].map((match) => match[1]!),
      ...[...body.matchAll(/^[ \t]*([A-Za-z0-9_.~/-]+)\s+v\d/gmu)].map((match) => match[1]!),
    ];
    return component("go", moduleName, owner, path, dependencies);
  }
  if (name === "pom.xml") {
    const artifact = first(body, /<artifactId>\s*([^<]+)\s*<\/artifactId>/u) ?? owner;
    const group = first(body, /<groupId>\s*([^<]+)\s*<\/groupId>/u);
    const dependencies = [...body.matchAll(/<dependency>[\s\S]*?<groupId>\s*([^<]+)\s*<\/groupId>[\s\S]*?<artifactId>\s*([^<]+)\s*<\/artifactId>[\s\S]*?<\/dependency>/gu)].map((match) => `${match[1]}:${match[2]}`);
    return component("maven", group ? `${group}:${artifact}` : artifact, owner, path, dependencies);
  }
  if (name === "build.gradle" || name === "build.gradle.kts") {
    const projectName = first(body, /(?:rootProject\.name|archivesBaseName)\s*=\s*["']([^"']+)["']/u) ?? owner;
    const dependencies = [...body.matchAll(/\b(?:implementation|api|compileOnly|runtimeOnly)\s*\(?["']([^:"']+):([^:"']+):/gu)].map((match) => `${match[1]}:${match[2]}`);
    return component("gradle", projectName, owner, path, dependencies);
  }
  if (/\.csproj$/u.test(name)) {
    const projectName = first(body, /<AssemblyName>\s*([^<]+)\s*<\/AssemblyName>/u) ?? basename(path).replace(/\.csproj$/iu, "");
    const dependencyPaths = [...body.matchAll(/<ProjectReference\s+Include=["']([^"']+)["']/gu)].map((match) => clean(join(owner, match[1]!)));
    return component("dotnet", projectName, owner, path, [], dependencyPaths);
  }
  return null;
}

export function topologyAdapterForManifest(path: string): string {
  const name = basename(path).toLowerCase();
  if (name === "package.json") return "javascript";
  if (["pyproject.toml", "setup.cfg"].includes(name)) return "python";
  if (name === "cargo.toml") return "rust";
  if (name === "go.mod") return "go";
  if (name === "pom.xml") return "maven";
  if (name.startsWith("build.gradle")) return "gradle";
  if (name.endsWith(".csproj")) return "dotnet";
  return "unknown";
}

function ecmaModuleObservation(path: string, body: string, sourcePaths: ReadonlySet<string>, ecmaSourceFile?: ts.SourceFile): Pick<TopologyPackObservation, "imports" | "dynamicBoundaryReasons" | "dynamicBoundaries" | "analysisGaps"> {
  const source = ecmaSourceFile ?? ts.createSourceFile(path, body, ts.ScriptTarget.Latest, true, ecmaScriptKind(path));
  const specifiers = new Map<string, Pick<TopologyImport, "specifier" | "phase" | "resolutionMode">>(), dynamicBoundaries: TopologyDynamicBoundary[] = [];
  const importedNames = new Map<string, Set<string>>();
  const importKey = (specifier: string, phase?: "type", mode?: TopologyImport["resolutionMode"]) => `${phase ?? "runtime"}\0${mode ?? "default"}\0${specifier}`;
  const resolutionMode = (node: ts.Node): TopologyImport["resolutionMode"] => {
    if (ts.isImportEqualsDeclaration(node) && node.isTypeOnly) return "require";
    const attributes = ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isImportTypeNode(node) ? node.attributes : undefined;
    const mode = attributes?.elements.find(item => item.name.text === "resolution-mode")?.value;
    return mode && ts.isStringLiteralLike(mode) && (mode.text === "import" || mode.text === "require") ? mode.text : undefined;
  };
  const bind = (specifier: string, names: string[], phase?: "type", mode?: TopologyImport["resolutionMode"]): void => { const key = importKey(specifier, phase, mode); importedNames.set(key, new Set([...(importedNames.get(key) ?? []), ...names])); };
  const generatedClientBindings = new Map<string, { specifier: string; imported: string }>();
  for (const statement of source.statements) if (ts.isImportDeclaration(statement) && ts.isStringLiteralLike(statement.moduleSpecifier) && /(?:^|[/_-])(?:generated|sdk|api-client)(?:[/_.-]|$)/iu.test(statement.moduleSpecifier.text) && statement.importClause && !statement.importClause.isTypeOnly) {
    if (statement.importClause.name) generatedClientBindings.set(statement.importClause.name.text, {specifier: statement.moduleSpecifier.text, imported: "default"});
    const bindings = statement.importClause.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings)) generatedClientBindings.set(bindings.name.text, {specifier: statement.moduleSpecifier.text, imported: "*"});
    else if (bindings && ts.isNamedImports(bindings)) for (const binding of bindings.elements) generatedClientBindings.set(binding.name.text, {specifier: statement.moduleSpecifier.text, imported: binding.propertyName?.text ?? binding.name.text});
  }
  // A spelling match is insufficient when a local declaration shadows the
  // imported name. Keep the conservative hint in that case.
  const shadowed = new Set<string>();
  const findShadows = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && generatedClientBindings.has(node.text) && isDeclarationName(node)
      && !ts.isImportSpecifier(node.parent) && !ts.isImportClause(node.parent) && !ts.isNamespaceImport(node.parent)) shadowed.add(node.text);
    ts.forEachChild(node, findShadows);
  };
  findShadows(source);
  for (const statement of source.statements) {
    if (ts.isImportDeclaration(statement) && ts.isStringLiteralLike(statement.moduleSpecifier)) {
      const names: string[] = [], clause = statement.importClause;
      if (!clause) names.push("*");
      else {
        if (clause.name) names.push("default");
        if (clause.namedBindings && ts.isNamespaceImport(clause.namedBindings)) names.push("*");
        if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) for (const item of clause.namedBindings.elements) names.push(item.propertyName?.text ?? item.name.text);
      }
      bind(statement.moduleSpecifier.text, names.length ? names : ["*"], clause?.isTypeOnly ? "type" : undefined, resolutionMode(statement));
    } else if (ts.isExportDeclaration(statement) && statement.moduleSpecifier && ts.isStringLiteralLike(statement.moduleSpecifier)) {
      const names = statement.exportClause && ts.isNamedExports(statement.exportClause)
        ? statement.exportClause.elements.map((item) => item.propertyName?.text ?? item.name.text)
        : ["*"];
      bind(statement.moduleSpecifier.text, names, statement.isTypeOnly ? "type" : undefined, resolutionMode(statement));
    }
  }
  const addDynamic = (reason: string, node: ts.Node): void => {
    const sourceSymbol = enclosingEcmaSymbol(node);
    dynamicBoundaries.push({ reason, ...(sourceSymbol ? { sourceSymbol } : {}) });
  };
  const addExpression = (expression: ts.Expression, owner: ts.Node = expression, phase?: "type"): void => {
    const value = staticModuleSpecifier(expression);
    const mode = resolutionMode(owner);
    if (value !== null) specifiers.set(importKey(value, phase, mode), { specifier: value, ...(phase ? { phase } : {}), ...(mode ? { resolutionMode: mode } : {}) });
    else addDynamic("A module is selected dynamically and its consumer set cannot be resolved statically.", owner);
  };
  const visit = (node: ts.Node): void => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isExpression(node.moduleSpecifier)) addExpression(node.moduleSpecifier, node, (ts.isImportDeclaration(node) ? node.importClause?.isTypeOnly : node.isTypeOnly) ? "type" : undefined);
    else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference) && node.moduleReference.expression) addExpression(node.moduleReference.expression, node, node.isTypeOnly ? "type" : undefined);
    else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteralLike(node.argument.literal)) addExpression(node.argument.literal, node, "type");
    else if (ts.isCallExpression(node)) {
      const dynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const requireCall = ts.isIdentifier(node.expression) && node.expression.text === "require";
      const requireResolveCall = ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.expression) && node.expression.expression.text === "require" && node.expression.name.text === "resolve";
      if (dynamicImport || requireCall || requireResolveCall) {
        if (node.arguments[0]) addExpression(node.arguments[0], node);
        else addDynamic("A module load has no statically inspectable target.", node);
      }
      const root = callRootIdentifier(node.expression);
      if (root && generatedClientBindings.has(root) && !staticRpcClientRoute(node.expression)) {
        const sourceSymbol = enclosingEcmaSymbol(node);
        dynamicBoundaries.push({ reason: "A generated client call requires an explicit contract/topology adapter to identify its remote boundary.", ...(sourceSymbol ? {sourceSymbol} : {}), ...(ts.isIdentifier(node.expression) && !shadowed.has(root) ? { importedCall: generatedClientBindings.get(root)! } : {}) });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  const parseDiagnostics = (source as ts.SourceFile & { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics ?? [];
  return {
    // An explicit extension resolves through the raw candidate. Extensionless
    // ECMAScript imports must not guess CSS/assets that merely share a basename.
    imports: [...specifiers.values()].map((item) => ({ ...item, candidates: item.specifier.startsWith(".") ? relativeCandidates(path, stripQuery(item.specifier), sourcePaths, [...codeExtensions]) : [], importedNames: [...(importedNames.get(importKey(item.specifier, item.phase, item.resolutionMode)) ?? ["*"])].sort() })),
    dynamicBoundaryReasons: [...new Set(dynamicBoundaries.map(({ reason }) => reason))],
    dynamicBoundaries: uniqueBy(dynamicBoundaries, (item) => `${item.reason}:${item.sourceSymbol ?? "file"}:${JSON.stringify(item.importedCall ?? null)}`),
    analysisGaps: parseDiagnostics.map((diagnostic) => `ECMAScript module parser error at ${source.getLineAndCharacterOfPosition(diagnostic.start ?? 0).line + 1}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, " ")}`),
  };
}

function rpcContractObservation(path: string, body: string, ecmaSourceFile?: ts.SourceFile): TopologyPackObservation {
  const source = ecmaSourceFile ?? ts.createSourceFile(path, body, ts.ScriptTarget.Latest, true, ecmaScriptKind(path));
  const resources: TopologyResourceReference[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      // Receiver spelling and import style are not protocol semantics. Retain
      // operation-shape candidates for local factory results and aliases too.
      // These ports have no authority; compiler inspection must establish the
      // protocol and target before any remote dispatch relationship is added.
      const route = staticRpcClientRoute(node.expression);
      if (route) {
        const access = ecmaResourceAccess(path, source, node, "rpc-client-call", node.expression);
        resources.push(...withSourceSymbol(rpcBoundaryReferences(route, "caller"), enclosingEcmaSymbol(node)).map((resource) => ({ ...resource, access })));
      }
    }
    if (ts.isPropertyAssignment(node)) {
      const procedure = staticPropertyName(node.name);
      if (procedure && isRpcProcedureBuilder(node.initializer)) {
        const symbol = enclosingEcmaSymbol(node);
        // Construction ownership is not a mounted protocol path. A filename
        // guess aliases sibling/nested routers and invents dispatch names.
        // Unnamed expressions retain an exact source-local syntax offset;
        // neither form grants service identity or remote caller linkage.
        const identity = symbol ?? `$expression@${node.getStart(source)}`;
        const access = ecmaResourceAccess(path, source, node, "rpc-handler-definition", node.name);
        resources.push(...withSourceSymbol(rpcBoundaryReferences(identity, "handler"), symbol).map((resource) => ({ ...resource, access })));
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { imports: [], resources: uniqueBy(resources, (item) => `${item.name}:${item.direction}:${item.edge}:${item.sourceSymbol ?? "file"}`), dynamicBoundaryReasons: [] };
}

function withSourceSymbol(resources: TopologyResourceReference[], sourceSymbol: string | null): TopologyResourceReference[] {
  return sourceSymbol ? resources.map((resource) => ({ ...resource, sourceSymbol })) : resources;
}

/** Mirror the symbol index's stable qualified names for boundary operations. */
/** Exact source coordinate, not an assertion that passing a callback executes it.
 * Offset identity is paired with the file digest everywhere it crosses a receipt. */
export function inlineEcmaCallbackSymbol(node: ts.Node): string | null {
  if ((!ts.isArrowFunction(node) && !ts.isFunctionExpression(node)) || !node.parent
    || !ts.isCallExpression(node.parent) || !node.parent.arguments.includes(node)) return null;
  // Top-level registration without a declared owner (for example a test
  // suite callback) keeps its module envelope. Giving it an unconnected symbol
  // would incorrectly remove the module's unresolved effects from the cone.
  let owner:ts.Node|undefined=node.parent;
  while(owner){
    if((ts.isFunctionDeclaration(owner)||ts.isClassDeclaration(owner))&&ts.isSourceFile(owner.parent))break;
    if(ts.isVariableDeclaration(owner)&&owner.parent?.parent&&ts.isVariableStatement(owner.parent.parent)&&ts.isSourceFile(owner.parent.parent.parent))break;
    owner=owner.parent;
  }
  return owner ? `$callback@${node.getStart(node.getSourceFile())}` : null;
}

export function enclosingEcmaSymbol(node: ts.Node): string | null {
  let current: ts.Node | undefined = node;
  while (current) {
    const callback = inlineEcmaCallbackSymbol(current);
    if (callback) return callback;
    if ((ts.isPropertyAssignment(current) || ts.isMethodDeclaration(current) || ts.isGetAccessorDeclaration(current) || ts.isSetAccessorDeclaration(current)) && current.name) {
      const member = propertyName(current.name);
      if (member) {
        let ancestor: ts.Node | undefined = current.parent;
        while (ancestor && !ts.isVariableDeclaration(ancestor) && !ts.isClassDeclaration(ancestor)) ancestor = ancestor.parent;
        if (ancestor && ts.isVariableDeclaration(ancestor) && ts.isIdentifier(ancestor.name)) {
          const argument = objectArgumentIndex(ancestor, current.parent);
          const statement = ancestor.parent?.parent;
          if (statement && ts.isVariableStatement(statement) && ts.isSourceFile(statement.parent)
            && (current.parent === ancestor.initializer || argument !== null)) return `${ancestor.name.text}.${argument === null ? "" : `$arg${argument}.`}${member}`;
        }
        if (ancestor && ts.isClassDeclaration(ancestor) && ancestor.name && current.parent === ancestor) return `${ancestor.name.text}.${member}`;
      }
    }
    if (ts.isFunctionDeclaration(current) && current.name && ts.isSourceFile(current.parent)) return current.name.text;
    if (ts.isVariableDeclaration(current) && ts.isIdentifier(current.name)) {
      // Symbol facts index only top-level variables. A local temporary such as
      // `const response = client.router.method.mutate(...)` is a datum inside
      // its owning callable, not an independently addressable production
      // boundary. Returning the temporary name here made the resource fall
      // back to the whole file and disconnected exact member anchors.
      const statement = current.parent?.parent;
      if (statement && ts.isVariableStatement(statement) && ts.isSourceFile(statement.parent)) return current.name.text;
    }
    current = current.parent;
  }
  return null;
}

function staticRpcClientRoute(expression: ts.LeftHandSideExpression, allowedRoots?: ReadonlySet<string>): string | null {
  const parts: string[] = [];
  let current: ts.Expression = expression;
  while (ts.isPropertyAccessExpression(current)) { parts.unshift(current.name.text); current = current.expression; }
  if (!ts.isIdentifier(current)) return null;
  parts.unshift(current.text);
  if (allowedRoots && !allowedRoots.has(parts[0]!)) return null;
  const operation = parts.at(-1)?.toLowerCase();
  if (!operation || !["mutate", "query", "subscribe"].includes(operation) || parts.length < 3) return null;
  return parts.slice(1, -1).join(".");
}

function isRpcProcedureBuilder(node: ts.Expression): boolean {
  if (!ts.isCallExpression(node)) return false;
  const names: string[] = [];
  let current: ts.Expression = node.expression;
  while (true) {
    if (ts.isCallExpression(current)) { current = current.expression; continue; }
    if (ts.isPropertyAccessExpression(current)) { names.unshift(current.name.text); current = current.expression; continue; }
    if (ts.isIdentifier(current)) names.unshift(current.text);
    break;
  }
  const operation = names.at(-1)?.toLowerCase();
  return Boolean(operation && ["mutation", "query", "subscription"].includes(operation) && names.includes("input") && names.some((name) => /procedure/iu.test(name)));
}

// Route segments are protocol data. Suffixes such as `Ext` are routinely used
// to distinguish two mounted routers; stripping them silently aliases distinct
// services and invents blast-radius edges. Preserve case and every segment.

function rpcBoundaryReferences(route: string, role: "caller" | "handler"): TopologyResourceReference[] {
  // A procedure name is not a service identity. Two services routinely expose
  // the same router/procedure tuple, and merging them invents causal paths.
  // Keep RPC ports source-local until a host attestation or authenticated
  // runtime trace binds transport + service + contract version.
  const name = `${role === "handler" ? "rpc-handler" : "rpc"}:${route}`, authority = null;
  if (role === "caller") return [
    { kind: "endpoint", name: `${name}#request`, authority, direction: "produce", edge: "calls" },
    { kind: "endpoint", name: `${name}#response`, authority, direction: "consume", edge: "returns" },
    { kind: "endpoint", name: `${name}#error`, authority, direction: "consume", edge: "returns" },
  ];
  return [
    { kind: "endpoint", name: `${name}#request`, authority, direction: "consume", edge: "receives" },
    { kind: "endpoint", name: `${name}#response`, authority, direction: "produce", edge: "serves" },
    { kind: "endpoint", name: `${name}#error`, authority, direction: "produce", edge: "serves" },
  ];
}

function callRootIdentifier(expression: ts.LeftHandSideExpression): string | null {
  let current: ts.Expression = expression;
  while (ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current)) current = current.expression;
  return ts.isIdentifier(current) ? current.text : null;
}

function ecmaImports(path: string, body: string, sourcePaths: ReadonlySet<string>): TopologyImport[] { return ecmaModuleObservation(path, body, sourcePaths).imports; }
function ecmaScriptKind(path: string): ts.ScriptKind { return /\.tsx$/iu.test(path) ? ts.ScriptKind.TSX : /\.jsx$/iu.test(path) ? ts.ScriptKind.JSX : /\.(?:js|mjs|cjs)$/iu.test(path) ? ts.ScriptKind.JS : ts.ScriptKind.TS; }
function objectArgumentIndex(declaration: ts.VariableDeclaration, object: ts.Node): number | null {
  if (!declaration.initializer || !ts.isCallExpression(declaration.initializer) || !ts.isObjectLiteralExpression(object)) return null;
  const index = declaration.initializer.arguments.indexOf(object);
  return index < 0 ? null : index;
}
function staticModuleSpecifier(expression: ts.Expression): string | null {
  if (ts.isStringLiteralLike(expression)) return expression.text;
  if (ts.isNoSubstitutionTemplateLiteral(expression)) return expression.text;
  return null;
}

export function extractEcmaSymbolFacts(path: string, body: string): Pick<TopologySourceObservation, "analysisGaps" | "symbols" | "localSymbolReferences" | "importedSymbolReferences"> {
  const source = ts.createSourceFile(path, body, ts.ScriptTarget.Latest, true, ecmaScriptKind(path));
  const parseDiagnostics = (source as ts.SourceFile & { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics ?? [];
  const definitions: Array<{ name: string; localName: string; parentName: string | null; exportedName: string | null; node: ts.Node; startLine: number; endLine: number }> = [];
  const add = (name: string, node: ts.Node, exportedName: string | null, parentName: string | null = null, localName = name): void => {
    const startLine = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1, endLine = source.getLineAndCharacterOfPosition(node.end).line + 1;
    definitions.push({ name, localName, parentName, exportedName, node, startLine, endLine });
  };
  for (const statement of source.statements) {
    const exported = hasModifier(statement, ts.SyntaxKind.ExportKeyword), defaulted = hasModifier(statement, ts.SyntaxKind.DefaultKeyword);
    if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement) || ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement) || ts.isEnumDeclaration(statement)) && statement.name) {
      add(statement.name.text, statement, defaulted ? "default" : exported ? statement.name.text : null);
      if (ts.isClassDeclaration(statement)) for (const member of statement.members) if (member.name && (ts.isMethodDeclaration(member) || ts.isGetAccessorDeclaration(member) || ts.isSetAccessorDeclaration(member))) {
        const memberName = propertyName(member.name); if (memberName) add(`${statement.name.text}.${memberName}`, member, exported ? `${statement.name.text}.${memberName}` : null);
      }
    } else if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) if (ts.isIdentifier(declaration.name)) add(declaration.name.text, declaration, exported ? declaration.name.text : null);
    }
  }
  // Object-literal handlers are production callables too. Treating only the
  // exported object as a symbol made one property change absorb every sibling
  // route and RPC in a large handler registry. Give every statically named
  // top-level property its own qualified symbol, including framework builder
  // expressions whose eventual callable is installed by the framework.
  for (const definition of [...definitions]) {
    if (!ts.isVariableDeclaration(definition.node) || !definition.node.initializer) continue;
    const initializer = definition.node.initializer;
    const objects = ts.isObjectLiteralExpression(initializer) ? [initializer]
      : ts.isCallExpression(initializer) ? initializer.arguments.filter(ts.isObjectLiteralExpression) : [];
    for (const object of objects) for (const property of object.properties) {
      if (!ts.isPropertyAssignment(property) && !ts.isMethodDeclaration(property) && !ts.isGetAccessorDeclaration(property) && !ts.isSetAccessorDeclaration(property)) continue;
      const memberName = propertyName(property.name);
      const argument = objectArgumentIndex(definition.node, object);
      // This is a source address for an input handler, not an assertion that
      // an arbitrary factory returns the same object or exports that member.
      const localName = `${argument === null ? "" : `$arg${argument}.`}${memberName}`;
      if (memberName) add(`${definition.name}.${localName}`, property, argument === null && definition.exportedName ? `${definition.exportedName}.${memberName}` : null, definition.name, localName);
    }
  }
  // A whole function is often much larger than the datum a patch changes.
  // Index bindings in its lexical body as qualified symbols so the graph can
  // begin at an exact derived value without absorbing every sibling import or
  // component. Callback scopes stay inside the owning binding until closure
  // instances can be distinguished soundly.
  for (const definition of [...definitions]) {
    const callable = ts.isFunctionDeclaration(definition.node) || ts.isMethodDeclaration(definition.node) || ts.isGetAccessorDeclaration(definition.node) || ts.isSetAccessorDeclaration(definition.node)
      ? definition.node
      : ts.isVariableDeclaration(definition.node) && definition.node.initializer && (ts.isArrowFunction(definition.node.initializer) || ts.isFunctionExpression(definition.node.initializer))
        ? definition.node.initializer
        : null;
    if (!callable) continue;
    const visit = (node: ts.Node): void => {
      if (node !== callable && (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node) || ts.isMethodDeclaration(node))) return;
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) add(`${definition.name}.${node.name.text}`, node, null, definition.name, node.name.text);
      ts.forEachChild(node, visit);
    };
    ts.forEachChild(callable, visit);
  }
  for (const statement of source.statements) if (ts.isExportDeclaration(statement) && statement.exportClause && ts.isNamedExports(statement.exportClause) && !statement.moduleSpecifier) for (const element of statement.exportClause.elements) {
    const local = element.propertyName?.text ?? element.name.text, definition = definitions.find(({ name }) => name === local); if (definition) definition.exportedName = element.name.text;
  }
  // Retained inline call arguments need an address independent of their
  // surrounding router/object. Nested callbacks receive distinct coordinates.
  const inlineOwners = new Map<string, string>();
  const collectInline = (node: ts.Node): void => {
    const name = inlineEcmaCallbackSymbol(node);
    if (name) {
      const owner = enclosingEcmaSymbol(node.parent);
      add(name, node, null, owner, name);
      if (owner) inlineOwners.set(name, owner);
    }
    ts.forEachChild(node, collectInline);
  };
  collectInline(source);
  const imported = new Map<string, { specifier: string; imported: string }>();
  for (const statement of source.statements) if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier) && statement.importClause) {
    const specifier = statement.moduleSpecifier.text;
    if (statement.importClause.name) imported.set(statement.importClause.name.text, { specifier, imported: "default" });
    const bindings = statement.importClause.namedBindings;
    if (bindings && ts.isNamedImports(bindings)) for (const element of bindings.elements) imported.set(element.name.text, { specifier, imported: element.propertyName?.text ?? element.name.text });
    else if (bindings && ts.isNamespaceImport(bindings)) imported.set(bindings.name.text, { specifier, imported: "*" });
  }
  const importedType = (node: ts.TypeNode | undefined): { specifier: string; imported: string } | null => {
    if (!node) return null;
    if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName)) {
      const binding = imported.get(node.typeName.text);
      return binding && binding.imported !== "*" ? binding : null;
    }
    if (ts.isUnionTypeNode(node) || ts.isIntersectionTypeNode(node)) return node.types.map(importedType).find((binding) => binding !== null) ?? null;
    if (ts.isParenthesizedTypeNode(node)) return importedType(node.type);
    if (ts.isArrayTypeNode(node)) return importedType(node.elementType);
    return null;
  };
  // A typed object literal is a source-level implementation of each declared
  // interface member. Preserve that relation so a selected implementation can
  // reach the contract member that mounts or consumes it. This is not a module
  // evaluation edge: it only records the exact declared conformance already
  // present in TypeScript, and it works for any imported interface/type alias.
  const typedObjectMembers = new Map<string, { specifier: string; imported: string }>();
  for (const statement of source.statements) if (ts.isVariableStatement(statement)) for (const declaration of statement.declarationList.declarations) {
    if (!ts.isIdentifier(declaration.name) || !declaration.initializer || !ts.isObjectLiteralExpression(declaration.initializer)) continue;
    const contract = importedType(declaration.type);
    if (!contract) continue;
    for (const property of declaration.initializer.properties) {
      if (!ts.isPropertyAssignment(property) && !ts.isMethodDeclaration(property) && !ts.isGetAccessorDeclaration(property) && !ts.isSetAccessorDeclaration(property)) continue;
      const member = propertyName(property.name);
      if (member) typedObjectMembers.set(`${declaration.name.text}.${member}`, { specifier: contract.specifier, imported: `${contract.imported}.${member}` });
    }
  }
  const classReceivers = new Map<string, Map<string, { specifier: string; imported: string }>>();
  for (const statement of source.statements) if (ts.isClassDeclaration(statement) && statement.name) {
    const receivers = new Map<string, { specifier: string; imported: string }>();
    for (const member of statement.members) {
      if (ts.isPropertyDeclaration(member) && ts.isIdentifier(member.name)) {
        const binding = importedType(member.type); if (binding) receivers.set(member.name.text, binding);
      }
      if (ts.isConstructorDeclaration(member)) for (const parameter of member.parameters) if (ts.isIdentifier(parameter.name)) {
        const binding = importedType(parameter.type); if (binding) receivers.set(parameter.name.text, binding);
      }
    }
    classReceivers.set(statement.name.text, receivers);
  }
  const topLevelLocals = new Map(definitions.filter(({ parentName }) => parentName === null).map(({ localName, name }) => [localName, name]));
  const scopedLocals = new Map<string, Map<string, string>>();
  const nestedNodesByParent = new Map<string, Set<ts.Node>>();
  for (const definition of definitions) if (definition.parentName) {
    scopedLocals.set(definition.parentName, new Map([...(scopedLocals.get(definition.parentName) ?? []), [definition.localName, definition.name]]));
    nestedNodesByParent.set(definition.parentName, new Set([...(nestedNodesByParent.get(definition.parentName) ?? []), definition.node]));
  }
  const localSymbolReferences: TopologySourceObservation["localSymbolReferences"] = [], importedSymbolReferences: TopologySourceObservation["importedSymbolReferences"] = [];
  const position = (node: ts.Node): { line: number; column: number } => {
    const { line, character } = source.getLineAndCharacterOfPosition(node.getStart(source));
    return { line: line + 1, column: character + 1 };
  };
  const sites = (node: ts.Node, use?: TopologyReferenceSite["use"]): TopologyReferenceSite[] => {
    let expression = node;
    while (expression.parent && (ts.isParenthesizedExpression(expression.parent) || ts.isAsExpression(expression.parent) || ts.isNonNullExpression(expression.parent) || ts.isTypeAssertionExpression(expression.parent) || ts.isSatisfiesExpression(expression.parent))) expression = expression.parent;
    const parent = expression.parent;
    let callable = node.parent;
    while (callable && !ts.isFunctionLike(callable)) callable = callable.parent;
    return [{ ...position(node), use: use ?? (parent && ts.isCallExpression(parent) && parent.expression === expression ? "direct-call" : parent && ts.isNewExpression(parent) && parent.expression === expression ? "construction" : "value-reference"), enclosingCallable: callable ? position(callable) : null }];
  };
  for (const [callback, owner] of inlineOwners) {
    const definition = definitions.find(item => item.name === callback)!;
    localSymbolReferences.push({ from: owner, to: callback, sites: sites(definition.node, "callback-argument") });
  }
  // Literal import() is common when a CJS consumer loads an ESM producer.
  // Bind named destructuring to the containing callable, keeping its lexical
  // scope instead of adding aliases to the file-global import table. This is
  // a conservative callable dependency even when a binding is not later read.
  const collectAwaitedImports = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name) && node.initializer) {
      let initializer: ts.Expression = node.initializer;
      while (ts.isAwaitExpression(initializer) || ts.isParenthesizedExpression(initializer)) initializer = initializer.expression;
      if (ts.isCallExpression(initializer) && initializer.expression.kind === ts.SyntaxKind.ImportKeyword && initializer.arguments[0]) {
        const specifier = staticModuleSpecifier(initializer.arguments[0]), from = enclosingEcmaSymbol(node);
        if (specifier !== null && from) for (const element of node.name.elements) {
          const importedName = !element.dotDotDotToken && ts.isIdentifier(element.name) ? (element.propertyName ? propertyName(element.propertyName) : element.name.text) : null;
          if (importedName) importedSymbolReferences.push({ from, specifier, imported: importedName, sites: sites(element, "dynamic-import-binding") });
        }
      }
    }
    ts.forEachChild(node, collectAwaitedImports);
  };
  collectAwaitedImports(source);
  const names = new Set(definitions.map(({ name }) => name));
  for (const definition of definitions) {
    const receivers = new Map<string, { specifier: string; imported: string }>();
    let ancestor: ts.Node | undefined = definition.node;
    while (ancestor && !ts.isClassDeclaration(ancestor)) ancestor = ancestor.parent;
    const thisReceivers = ancestor && ts.isClassDeclaration(ancestor) && ancestor.name ? classReceivers.get(ancestor.name.text) : undefined;
    const collectReceivers = (node: ts.Node): void => {
      if ((ts.isParameter(node) || ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node)) && ts.isIdentifier(node.name)) {
        let binding = importedType(node.type);
        if (!binding && ts.isVariableDeclaration(node) && node.initializer && ts.isPropertyAccessExpression(node.initializer) && node.initializer.expression.kind === ts.SyntaxKind.ThisKeyword) binding = thisReceivers?.get(node.initializer.name.text) ?? null;
        if (binding) receivers.set(node.name.text, binding);
      }
      ts.forEachChild(node, collectReceivers);
    };
    collectReceivers(definition.node);
    const typedMember = typedObjectMembers.get(definition.name);
    if (typedMember) importedSymbolReferences.push({ from: definition.name, ...typedMember, sites: sites(definition.node) });
    // `export type Client = ReturnType<typeof createClient>` is a public
    // contract whose concrete method surface is determined by the named local
    // factory. Retain that source relationship for type-contract traversal;
    // it is not a runtime call or a claim that constructing the alias executes
    // the factory.
    if (ts.isTypeAliasDeclaration(definition.node) && ts.isTypeReferenceNode(definition.node.type)
      && ts.isIdentifier(definition.node.type.typeName) && definition.node.type.typeName.text === "ReturnType") {
      const argument = definition.node.type.typeArguments?.[0];
      if (argument && ts.isTypeQueryNode(argument) && ts.isIdentifier(argument.exprName)) {
        const target = topLevelLocals.get(argument.exprName.text);
        if (target && target !== definition.name) localSymbolReferences.push({ from: definition.name, to: target, sites: sites(argument) });
      }
    }
    const visit = (node: ts.Node): void => {
      if (ts.isClassDeclaration(definition.node) && node !== definition.node && (ts.isMethodDeclaration(node) || ts.isConstructorDeclaration(node) || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node))) return;
      if (nestedNodesByParent.get(definition.name)?.has(node)) return;
      if (ts.isPropertyAccessExpression(node)) {
        if (ts.isIdentifier(node.expression)) {
          const namespace = imported.get(node.expression.text);
          if (namespace?.imported === "*") importedSymbolReferences.push({ from: definition.name, specifier: namespace.specifier, imported: node.name.text, sites: sites(node) });
          const receiver = receivers.get(node.expression.text);
          if (receiver) importedSymbolReferences.push({ from: definition.name, specifier: receiver.specifier, imported: `${receiver.imported}.${node.name.text}`, sites: sites(node) });
        } else if (node.expression.kind === ts.SyntaxKind.ThisKeyword && ancestor && ts.isClassDeclaration(ancestor) && ancestor.name) {
          // `this.helper()`: another member of the same class
          const target = `${ancestor.name.text}.${node.name.text}`;
          if (target !== definition.name && names.has(target)) localSymbolReferences.push({ from: definition.name, to: target, sites: sites(node) });
        } else if (ts.isPropertyAccessExpression(node.expression) && node.expression.expression.kind === ts.SyntaxKind.ThisKeyword) {
          const receiver = thisReceivers?.get(node.expression.name.text);
          if (receiver) importedSymbolReferences.push({ from: definition.name, specifier: receiver.specifier, imported: `${receiver.imported}.${node.name.text}`, sites: sites(node) });
        }
      }
      if (ts.isIdentifier(node) && !isTypeNodeChild(node) && !isDeclarationName(node) && !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)) {
        const local = node.text, importedSymbol = imported.get(local);
        if (importedSymbol && importedSymbol.imported !== "*") importedSymbolReferences.push({ from: definition.name, specifier: importedSymbol.specifier, imported: importedSymbol.imported, sites: sites(node) });
        else {
          const scope = definition.parentName ?? definition.name;
          const target = scopedLocals.get(scope)?.get(local) ?? topLevelLocals.get(local);
          if (target && target !== definition.name) localSymbolReferences.push({ from: definition.name, to: target, sites: sites(node) });
        }
      }
      ts.forEachChild(node, visit);
    };
    ts.forEachChild(definition.node, visit);
  }
  const unstableBindings = assignedBindingNames(source);
  return {
    analysisGaps: parseDiagnostics.map((diagnostic) => `ECMAScript parser error at ${source.getLineAndCharacterOfPosition(diagnostic.start ?? 0).line + 1}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, " ")}`),
    symbols: definitions.map(({ name, exportedName, startLine, endLine, node }) => {
      const callable = ts.isFunctionDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node) ? node : ts.isVariableDeclaration(node) && node.initializer && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer)) ? node.initializer : null;
      return { name, exportedName, startLine, endLine, ...(callable?.body && !unstableBindings.has(name) && (!ts.isVariableDeclaration(node) || (ts.isVariableDeclarationList(node.parent) && !!(node.parent.flags & ts.NodeFlags.Const))) ? {callableBody: true as const} : {}) };
    }),
    localSymbolReferences: mergeSymbolReferences(localSymbolReferences, (item) => `${item.from}:${item.to}`),
    importedSymbolReferences: mergeSymbolReferences(importedSymbolReferences, (item) => `${item.from}:${item.specifier}:${item.imported}`),
  };
}
function assignedBindingNames(source: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  const collect = (node: ts.Node): void => { if (ts.isIdentifier(node)) names.add(node.text); else ts.forEachChild(node, collect); };
  const visit = (node: ts.Node): void => {
    if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) collect(node.left);
    if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) && (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)) collect(node.operand);
    ts.forEachChild(node, visit);
  };
  visit(source); return names;
}

function mergeSymbolReferences<T extends { sites?: TopologyReferenceSite[] }>(items: T[], key: (item: T) => string): T[] {
  const merged = new Map<string, T>();
  for (const item of items) {
    const id = key(item), previous = merged.get(id);
    const sites = uniqueBy([...(previous?.sites ?? []), ...(item.sites ?? [])], site => JSON.stringify(site))
      .sort((left, right) => left.line - right.line || left.column - right.column || left.use.localeCompare(right.use));
    merged.set(id, { ...item, ...(sites.length ? { sites } : {}) });
  }
  return [...merged.values()];
}
function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean { return Boolean(ts.canHaveModifiers(node) && ts.getModifiers(node)?.some((modifier) => modifier.kind === kind)); }
function propertyName(node: ts.PropertyName): string | null { return ts.isIdentifier(node) || ts.isStringLiteral(node) || ts.isNumericLiteral(node) ? node.text : null; }
function isTypeNodeChild(node: ts.Node): boolean { return Boolean(node.parent && ts.isTypeNode(node.parent)); }
function isDeclarationName(node: ts.Identifier): boolean {
  const parent = node.parent;
  return (ts.isFunctionDeclaration(parent) || ts.isClassDeclaration(parent) || ts.isInterfaceDeclaration(parent) || ts.isTypeAliasDeclaration(parent) || ts.isEnumDeclaration(parent) || ts.isVariableDeclaration(parent) || ts.isMethodDeclaration(parent) || ts.isParameter(parent) || ts.isImportSpecifier(parent) || ts.isImportClause(parent) || ts.isNamespaceImport(parent)) && parent.name === node;
}

/**
 * File-level PHP `use` imports of classes and functions (grouped or not;
 * `use const` and closure or trait `use` are not imports). Each names its
 * fully qualified name as its imported name. A repository class resolves to
 * the one file whose path ends in the name's trailing segments (PSR-4:
 * `App\\Billing\\Gateway` is `<root>/Billing/Gateway.php`); any other name is a
 * package import whose package is not in the source.
 */
export function phpUseImports(body: string, sourcePaths: ReadonlySet<string>): TopologyImport[] {
  const code = body.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|#(?!\[)[^\n]*/gu, "");
  const result: TopologyImport[] = [];
  for (const match of code.matchAll(/(?:^|[;{}]|<\?php)\s*use\s+(function\s+|const\s+)?([^;(]+);/gmu)) {
    if (match[1]?.trim() === "const") continue;
    const body = match[2]!.trim();
    const group = /^([\\\w]+?)\\?\{([^}]*)\}$/u.exec(body);
    const clauses = group ? group[2]!.split(",").map(item => `${group[1]!.replace(/\\$/u, "")}\\${item.trim()}`) : body.split(",");
    for (const clause of clauses) {
      const name = clause.trim().split(/\s+as\s+/iu)[0]!.trim().replace(/^\\/u, "");
      if (!/^[A-Za-z_][\w]*(?:\\[A-Za-z_][\w]*)*$/u.test(name)) continue;
      const segments = name.split("\\");
      let candidates: string[] = [];
      for (let keep = segments.length - 1; keep >= 1 && !candidates.length; keep -= 1) {
        const tail = `${segments.slice(segments.length - keep).join("/")}.php`;
        candidates = [...sourcePaths].filter(file => file === tail || file.endsWith(`/${tail}`));
        if (candidates.length > 1) candidates = [];
        if (keep === 1) break;
      }
      result.push({ specifier: name, candidates, internal: candidates.length === 1, importedNames: [name] });
    }
  }
  return result;
}

function portableModuleObservation(path: string, body: string, sourcePaths: ReadonlySet<string>, owner: string | null): TopologyPackObservation {
  const extension = extname(path).toLowerCase();
  const imports: TopologyImport[] = [];
  const dynamicBoundaryReasons: string[] = [];
  const add = (specifier: string, internal: boolean, extensions: string[]) => {
    const candidates = internal ? relativeCandidates(path, specifier, sourcePaths, extensions) : suffixImports([specifier], sourcePaths, owner, extensions).flatMap(item => item.candidates);
    imports.push({ specifier, candidates: [...new Set(candidates)].sort(), internal });
  };
  if ([".c", ".h", ".cc", ".cpp", ".cxx", ".hh", ".hpp", ".hxx", ".m", ".mm"].includes(extension)) {
    for (const match of body.matchAll(/^[ \t]*#[ \t]*include[ \t]*([<"])([^">\n]+)[">]/gmu)) {
      const quoted = match[1] === '"', specifier = match[2]!.trim();
      if (specifier) add(specifier, quoted, [".h", ".hh", ".hpp", ".hxx", ".c", ".cc", ".cpp", ".cxx", ".m", ".mm"]);
    }
    if (/\bdlopen\s*\(|\bLoadLibrary(?:Ex)?\s*\(/u.test(body)) dynamicBoundaryReasons.push("A native library is selected at runtime.");
  } else if (extension === ".swift") {
    for (const match of body.matchAll(/^\s*import\s+([A-Za-z_][\w.]*)/gmu)) {
      const specifier = match[1]!;
      const candidates = [...sourcePaths].filter(candidate => candidate.endsWith(`/${specifier}.swift`) || candidate === `${specifier}.swift`);
      imports.push({ specifier, candidates: candidates.sort(), internal: candidates.length > 0 });
    }
    if (/\b(?:NSClassFromString|Bundle\.main\.path|dlopen)\s*\(/u.test(body)) dynamicBoundaryReasons.push("A Swift module or native library is selected at runtime.");
  } else if (extension === ".cs") {
    for (const match of body.matchAll(/^\s*using\s+(?!\()([A-Za-z_][\w.]*)\s*;/gmu)) {
      const specifier = match[1]!, candidates = [...sourcePaths].filter(candidate => candidate.endsWith(`/${specifier.split(".").at(-1)}.cs`) || candidate === `${specifier.split(".").at(-1)}.cs`);
      imports.push({ specifier, candidates: candidates.sort(), internal: candidates.length > 0 });
    }
    if (/\b(?:Assembly\.Load|Type\.GetType)\s*\(/u.test(body)) dynamicBoundaryReasons.push("A .NET assembly or type is selected at runtime.");
  } else if (extension === ".rb") {
    const fileLoads = discoverRubyFileLoads(body);
    for (const item of fileLoads.loads) add(item.value, item.kind === "require_relative" || item.value.startsWith("."), [".rb"]);
    for (const gap of fileLoads.gaps) dynamicBoundaryReasons.push(gap.detail);
  } else if (extension === ".php") {
    for (const match of body.matchAll(/\b(?:require|require_once|include|include_once)\s*\(?\s*["']([^"']+)["']/giu)) add(match[1]!, match[1]!.startsWith("."), [".php"]);
    if (/\b(?:require|include)(?:_once)?\s*\(?\s*\$/iu.test(body)) dynamicBoundaryReasons.push("A PHP file is selected at runtime.");
    for (const imported of phpUseImports(body, sourcePaths)) imports.push(imported);
  } else if (extension === ".lua") {
    for (const match of body.matchAll(/\brequire\s*\(?\s*["']([^"']+)["']/giu)) {
      const raw = match[1]!, specifier = raw.startsWith(".") ? raw : raw.replace(/\./gu, "/");
      const candidates = raw.startsWith(".") ? relativeCandidates(path, specifier, sourcePaths, [".lua"])
        : [...sourcePaths].filter(candidate => candidate === `${specifier}.lua` || candidate.endsWith(`/${specifier}.lua`));
      imports.push({ specifier, candidates: [...new Set(candidates)].sort(), internal: candidates.length > 0 || raw.startsWith(".") });
    }
    if (/\brequire\s*\(?\s*[^'"\s]/u.test(body)) dynamicBoundaryReasons.push("A Lua module is selected at runtime.");
  } else if (extension === ".dart") {
    for (const match of body.matchAll(/^\s*(?:import|export|part)\s+["']([^"']+)["']/gmu)) {
      const specifier = match[1]!, internal = !/^(?:dart:|package:|https?:)/u.test(specifier);
      add(specifier, internal, [".dart"]);
    }
    if (/\b(?:Isolate\.spawnUri|MirrorSystem)\b/u.test(body)) dynamicBoundaryReasons.push("A Dart program boundary is selected at runtime.");
  } else if ([".sh", ".bash", ".zsh", ".fish"].includes(extension)) {
    for (const match of body.matchAll(/(?:^|[;\n])\s*(?:source|\.)\s+([^\s;#]+)/gmu)) {
      const specifier = match[1]!.replace(/^["']|["']$/gu, "");
      if (specifier.includes("$") || specifier.includes("`")) dynamicBoundaryReasons.push("A shell source file is selected dynamically.");
      else add(specifier, specifier.startsWith("."), [".sh", ".bash", ".zsh", ".fish"]);
    }
    if (/\b(?:eval|bash|sh|zsh|fish)\s+[^\n]*[$`]/u.test(body)) dynamicBoundaryReasons.push("A shell command or script is selected dynamically.");
  }
  return { imports: uniqueBy(imports, item => `${item.specifier}:${item.internal}:${item.candidates.join("|")}`), resources: [], dynamicBoundaryReasons: [...new Set(dynamicBoundaryReasons)].sort() };
}

function pythonImports(path: string, body: string, sourcePaths: ReadonlySet<string>, owner: string | null): TopologyImport[] {
  const values: TopologyImport[] = [];
  for (const match of body.matchAll(/^\s*from\s+([.\w]+)\s+import\s+/gmu)) if (match[1]) values.push({ specifier: match[1], candidates: pythonCandidates(path, match[1], sourcePaths, owner) });
  for (const match of body.matchAll(/^\s*import\s+([\w.]+)/gmu)) if (match[1]) values.push({ specifier: match[1], candidates: pythonCandidates(path, match[1], sourcePaths, owner) });
  return values;
}

function pythonDynamicBoundaryReasons(body: string): string[] { return dynamicCallBoundaryReasons(body); }

function dynamicCallBoundaryReasons(body: string, jvm = false): string[] {
  const reasons = new Set<string>();
  const trivia = (offset: number): number => {
    while (offset < body.length) {
      if (/\s/u.test(body[offset]!)) { offset++; continue; }
      if ((!jvm && body[offset] === "#") || (jvm && body.startsWith("//", offset))) { const end = body.indexOf("\n", offset); offset = end < 0 ? body.length : end + 1; continue; }
      if (jvm && body.startsWith("/*", offset)) { const end = body.indexOf("*/", offset + 2); offset = end < 0 ? body.length : end + 2; continue; }
      break;
    }
    return offset;
  };
  const stringEnd = (offset: number): number => {
    const quote = body[offset]!;
    const delimiter = body.slice(offset, offset + 3) === quote.repeat(3) ? quote.repeat(3) : quote;
    for (let at = offset + delimiter.length; at < body.length; at++) {
      if (body[at] === "\\") { at++; continue; }
      if (body.startsWith(delimiter, at)) return at + delimiter.length;
    }
    return body.length + 1;
  };
  // Lex complete arguments: a quoted prefix is not a constant name when
  // concatenation, formatting, indexing or another expression follows it.
  const literal = (start: number, end: number): boolean => {
    let at = trivia(start), found = false;
    while (at < end && (body[at] === "'" || body[at] === '"')) {
      const next = stringEnd(at);
      if (next > end || jvm && body.slice(at, next).includes("$")) return false;
      found = true; at = trivia(next);
    }
    return found && at === end;
  };
  for (let at = 0; at < body.length;) {
    const ch = body[at]!;
    if ((!jvm && ch === "#") || (jvm && (body.startsWith("//", at) || body.startsWith("/*", at)))) { at = trivia(at); continue; }
    if (ch === "'" || ch === '"') { at = stringEnd(at); continue; }
    if (!/[A-Za-z_]/u.test(ch)) { at++; continue; }
    const start = at++;
    while (at < body.length && /[A-Za-z0-9_.]/u.test(body[at]!)) at++;
    const name = (jvm && body[start - 1] === "." ? "." : "") + body.slice(start, at);
    if (!jvm && /^(?:f|fr|rf)$/iu.test(name) && (body[at] === "'" || body[at] === '"')) {
      const end = stringEnd(at), interpolation = body.slice(at, end);
      // F-string interpolation is executable Python, not an inert string.
      // Without parsing its expression grammar, retain reflection uncertainty.
      if (interpolation.includes("{") && /\bgetattr\s*\(/u.test(interpolation)) reasons.add("Python reflection selects a callable or boundary dynamically.");
      if (interpolation.includes("{") && /\b(?:importlib\.import_module|__import__)\s*\(/u.test(interpolation)) reasons.add("A Python module is selected dynamically and its consumer set cannot be resolved statically.");
      at = end; continue;
    }
    const reflection = jvm ? /\.(?:getMethod|getDeclaredMethod|invoke)$/u.test(name) : name === "getattr" || name.endsWith(".getattr");
    const moduleLoad = jvm ? /(?:^|\.)(?:Class\.forName|ServiceLoader\.load)$/u.test(name) : name === "__import__" || name === "importlib.import_module";
    const target = reflection ? (jvm ? 0 : 1) : moduleLoad ? 0 : -1;
    if (target < 0) continue;
    const open = trivia(at);
    if (body[open] !== "(") continue;
    if (jvm && body[trivia(open + 1)] === ")") continue;
    const stack = [")"]; let argument = 0, argumentStart = open + 1, value: boolean | undefined;
    for (let cursor = open + 1; cursor < Math.min(body.length, open + 65536); cursor++) {
      const current = body[cursor]!;
      if ((!jvm && current === "#") || (jvm && (body.startsWith("//", cursor) || body.startsWith("/*", cursor)))) { cursor = trivia(cursor) - 1; continue; }
      if (current === "'" || current === '"') { cursor = stringEnd(cursor) - 1; continue; }
      if (current === "(" || current === "[" || current === "{") { if (stack.length >= 256) break; stack.push(current === "(" ? ")" : current === "[" ? "]" : "}"); continue; }
      if (current === "," && stack.length === 1 || current === ")" && stack.length === 1) {
        if (argument === target) { value = literal(argumentStart, cursor); break; }
        argument++; argumentStart = cursor + 1;
      }
      if (current === ")" || current === "]" || current === "}") {
        if (stack.pop() !== current || !stack.length) break;
      }
    }
    if (value !== true || jvm && /\.invoke$/u.test(name)) reasons.add(jvm ? (reflection ? "JVM reflective dispatch selects a callable dynamically." : "JVM reflection or service loading selects a component dynamically.") : (reflection ? "Python reflection selects a callable or boundary dynamically." : "A Python module is selected dynamically and its consumer set cannot be resolved statically."));
  }
  return [...reasons];
}

function pythonCandidates(path: string, specifier: string, sourcePaths: ReadonlySet<string>, owner: string | null): string[] {
  const dots = specifier.match(/^\.+/u)?.[0].length ?? 0, module = specifier.slice(dots).replaceAll(".", "/");
  let base = dots ? dirname(path) : owner ?? ".";
  for (let index = 1; index < dots; index += 1) base = dirname(base);
  return existing([clean(join(base, module)), clean(join(owner ?? ".", module))].flatMap((candidate) => [`${candidate}.py`, `${candidate}.pyi`, `${candidate}/__init__.py`]), sourcePaths);
}

interface GoLexicalSource {
  /** Same UTF-16 offsets/newlines as source, with comments and literal contents
   * blanked. Delimiters remain so a literal argument does not become dynamic. */
  code: string;
  imports: Array<{ specifier: string; alias: string }>;
  gaps: string[];
}

/** Go raw strings frequently hold generated declarations or documentation.
 * They are data, not Go call sites. This lexical view is deliberately not a
 * type/call resolver: compiler facts still own aliases, targets and effects. */
function goLexicalSource(body: string): GoLexicalSource {
  const characters = body.split(""), literals: Array<{ start: number; end: number; quote: string }> = [], gaps: string[] = [];
  const blank = (start: number, end: number): void => {
    for (let offset = start; offset < end; offset++) if (characters[offset] !== "\n" && characters[offset] !== "\r") characters[offset] = " ";
  };
  let offset = 0;
  while (offset < body.length) {
    const start = offset, quote = body[offset]!;
    if (body.startsWith("//", offset)) {
      const end = body.indexOf("\n", offset + 2); offset = end < 0 ? body.length : end; blank(start, offset); continue;
    }
    if (body.startsWith("/*", offset)) {
      const end = body.indexOf("*/", offset + 2); offset = end < 0 ? body.length : end + 2; blank(start, offset);
      if (end < 0) gaps.push("Go source contains an unterminated block comment; executable topology is incomplete.");
      continue;
    }
    if (quote !== '"' && quote !== "'" && quote !== "`") { offset++; continue; }
    offset++;
    let closed = false;
    while (offset < body.length) {
      if (body[offset] === quote) { offset++; closed = true; break; }
      if (quote !== "`" && body[offset] === "\n") break;
      if (quote !== "`" && body[offset] === "\\") offset = Math.min(body.length, offset + 2);
      else offset++;
    }
    blank(start + 1, closed ? offset - 1 : offset);
    if (!closed) gaps.push("Go source contains an unterminated quoted literal; executable topology is incomplete.");
    literals.push({ start, end: offset, quote });
  }
  const code = characters.join(""), imports: GoLexicalSource["imports"] = [];
  for (const match of code.matchAll(/(?<![\p{L}\p{Nd}_])import(?![\p{L}\p{Nd}_])\s*/gu)) {
    const start = match.index + match[0].length, block = code[start] === "(";
    const end = block ? code.indexOf(")", start + 1) : code.indexOf("\n", start);
    const limit = end < 0 ? body.length : end;
    for (const literal of literals) {
      if (literal.start < start || literal.end > limit || literal.quote === "'") continue;
      const prefix = code.slice(block ? Math.max(start + 1, code.lastIndexOf("\n", literal.start) + 1, code.lastIndexOf(";", literal.start) + 1) : start, literal.start).trim();
      if (prefix && !/^(?:[\p{L}_][\p{L}\p{N}_]*|\.)$/u.test(prefix)) continue;
      let specifier = body.slice(literal.start + 1, literal.end - 1);
      try { if (literal.quote === '"') specifier = JSON.parse(body.slice(literal.start, literal.end)) as string; }
      catch { gaps.push("A Go import literal could not be decoded; module topology is incomplete."); continue; }
      imports.push({ specifier, alias: prefix || specifier.split("/").at(-1)! });
      if (!block) break;
    }
  }
  return { code, imports, gaps: [...new Set(gaps)].sort() };
}

function goModuleObservation(body: string, sourcePaths: ReadonlySet<string>, owner: string | null, lexical = goLexicalSource(body)): TopologyPackObservation {
  const reasons: string[] = [];
  const callsPackage = (specifier: string, operation: string): boolean => lexical.imports.some(({ specifier: imported, alias }) => {
    if (imported !== specifier || alias === "_") return false;
    const qualifier = alias === "." ? "" : `${alias.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}\\s*\\.\\s*`;
    return new RegExp(`(?<![\\p{L}\\p{Nd}_])${qualifier}(?:${operation})\\s*\\(`, "u").test(lexical.code);
  });
  if (callsPackage("plugin", "Open")) reasons.push("A Go plugin is loaded through a runtime-selected shared-object boundary.");
  if (callsPackage("os/exec", "Command|CommandContext") || callsPackage("os", "StartProcess") || callsPackage("syscall", "Exec|ForkExec|StartProcess")) {
    reasons.push("Go constructs or invokes a subprocess boundary; the selected executable, embedded script and process effects require separate execution evidence.");
  }
  // A string stays inert unless executable syntax passes it to an interpreter.
  // Bind method spellings to an imported runtime's constructor or receiver
  // type, rather than treating every RunString/Run call as an interpreter.
  // These are possible boundaries, not a claim that the receiver or script's
  // complete effects have been resolved by this lexical adapter.
  const interpreters = [
    { specifier: "github.com/dop251/goja", constructors: "New", types: "Runtime", operations: "RunString|RunScript|RunProgram" },
    { specifier: "github.com/robertkrimen/otto", constructors: "New", types: "Otto", operations: "Run" },
    { specifier: "github.com/yuin/gopher-lua", constructors: "NewState", types: "LState", operations: "DoString|DoFile|CallByParam" },
    { specifier: "github.com/traefik/yaegi/interp", constructors: "New", types: "Interpreter", operations: "Eval|EvalPath|EvalWithContext" },
  ];
  const escape = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const identifier = "[\\p{L}_][\\p{L}\\p{N}_]*";
  for (const interpreter of interpreters) {
    for (const { specifier, alias } of lexical.imports) {
      if (specifier !== interpreter.specifier || alias === "_") continue;
      const qualifier = alias === "." ? "" : `${escape(alias)}\\s*\\.\\s*`;
      const constructor = `${qualifier}(?:${interpreter.constructors})\\s*\\(`;
      const receivers = new Set<string>();
      for (const match of lexical.code.matchAll(new RegExp(`(?<![\\p{L}\\p{Nd}_])((?:${identifier}\\s*,\\s*)*${identifier})\\s+\\*?\\s*${qualifier}(?:${interpreter.types})(?![\\p{L}\\p{Nd}_])`, "gu"))) for (const receiver of match[1]!.split(",")) receivers.add(receiver.trim());
      for (const match of lexical.code.matchAll(new RegExp(`(?<![\\p{L}\\p{Nd}_])(${identifier})\\s*(?::=|=)\\s*${constructor}`, "gu"))) receivers.add(match[1]!);
      let invokes = [...receivers].some(receiver => new RegExp(`(?<![\\p{L}\\p{Nd}_])${escape(receiver)}\\s*\\.\\s*(?:${interpreter.operations})\\s*\\(`, "u").test(lexical.code));
      if (!invokes) for (const match of lexical.code.matchAll(new RegExp(`(?<![\\p{L}\\p{Nd}_])${constructor}`, "gu"))) {
        let offset = match.index + match[0].length, depth = 1;
        while (offset < lexical.code.length && depth > 0) {
          if (lexical.code[offset] === "(") depth++;
          else if (lexical.code[offset] === ")") depth--;
          offset++;
        }
        if (depth === 0 && new RegExp(`^\\s*\\.\\s*(?:${interpreter.operations})\\s*\\(`, "u").test(lexical.code.slice(offset))) { invokes = true; break; }
      }
      if (invokes) reasons.push("A Go source candidate may cross an embedded interpreter boundary; receiver identity, script imports, callbacks and effects require compiler/runtime evidence.");
    }
  }
  if (callsPackage("github.com/robertkrimen/otto", "Run") || callsPackage("go.starlark.net/starlark", "ExecFile|ExecREPLChunk")) {
    reasons.push("A Go source candidate may cross an embedded interpreter boundary; receiver identity, script imports, callbacks and effects require compiler/runtime evidence.");
  }
  // Constructing reflective callables or calling a reflect.Value can cross a
  // runtime-selected target. TypeOf/MethodByName alone only inspect metadata;
  // they must not turn a declaration generator into a phantom injected client.
  if (callsPackage("reflect", "MakeFunc") || (lexical.imports.some(({ specifier, alias }) => specifier === "reflect" && alias !== "_") && /\.\s*Call(?:Slice)?\s*\(/u.test(lexical.code))) {
    reasons.push("Go reflection constructs or invokes a callable whose complete target and effect set requires compiler or runtime evidence.");
  }
  return { imports: suffixImports(lexical.imports.map(({ specifier }) => specifier), sourcePaths, owner, [".go"]), resources: [], dynamicBoundaryReasons: reasons, analysisGaps: lexical.gaps };
}

/** Cargo's declared/default same-package library target, never an inferred
 * workspace dependency. Unsupported manifest syntax leaves resolution open. */
export function rustLibraryTarget(manifestPath: string, body: string, sourcePaths: ReadonlySet<string>): TopologyPackContext["rustLibrary"] | null {
  if (basename(manifestPath).toLowerCase() !== "cargo.toml") return null;
  if ([...body.matchAll(/^\[package\]\s*(?:#.*)?$/gmu)].length !== 1 || [...body.matchAll(/^\[lib\]\s*(?:#.*)?$/gmu)].length > 1) return null;
  const pkg = section(body, "package"), lib = section(body, "lib");
  const value = (table: string, key: string): string | null => {
    const rows = [...table.matchAll(new RegExp(`^\\s*${key}\\s*=([^\\n]*)`, "gmu"))];
    if (rows.length !== 1) return null;
    const raw = rows[0]![1]!.trim();
    return raw.match(/^"([^"\\]*)"\s*(?:#.*)?$/u)?.[1] ?? raw.match(/^'([^']*)'\s*(?:#.*)?$/u)?.[1] ?? null;
  };
  const packageName = value(pkg, "name");
  if (!packageName || !/^[A-Za-z_][A-Za-z0-9_-]*$/u.test(packageName)) return null;
  const hasLib = /^\[lib\]\s*(?:#.*)?$/mu.test(body);
  const autolib = [...pkg.matchAll(/^\s*autolib\s*=([^\n]*)/gmu)];
  if (autolib.length > 1 || autolib.length === 1 && !/^\s*(?:true|false)\s*(?:#.*)?$/u.test(autolib[0]![1]!)) return null;
  if (!hasLib && autolib.length === 1 && /^\s*false\b/u.test(autolib[0]![1]!)) return null;
  const customName = /^\s*name\s*=/mu.test(lib), customPath = /^\s*path\s*=/mu.test(lib);
  const name = customName ? value(lib, "name") : packageName.replaceAll("-", "_");
  const rawPath = customPath ? value(lib, "path") : "src/lib.rs";
  if (!name || !/^[A-Za-z_]\w*$/u.test(name) || !rawPath || rawPath.startsWith("/") || rawPath.includes("\\")) return null;
  const path = clean(join(dirname(manifestPath), rawPath));
  if (path === ".." || path.startsWith("../") || !sourcePaths.has(path)) return null;
  return { name, path, manifestPath };
}

export function rustLexicalCode(body: string): string {
  const chunks: string[] = []; let retained = 0;
  const mask = (start: number, end: number) => {
    chunks.push(body.slice(retained, start), body.slice(start, end).replace(/[^\n]/g, " "));
    retained = end;
  };
  for (let at = 0; at < body.length;) {
    const start = at;
    if (body.startsWith("//", at)) { const end = body.indexOf("\n", at); at = end < 0 ? body.length : end; mask(start, at); continue; }
    if (body.startsWith("/*", at)) {
      let depth = 1; at += 2;
      while (at < body.length && depth) { if (body.startsWith("/*", at)) { depth++; at += 2; } else if (body.startsWith("*/", at)) { depth--; at += 2; } else at++; }
      mask(start, at); continue;
    }
    const raw = /^(?:br|r)(#{0,255})"/u.exec(body.slice(at, at + 259));
    if (raw && (at === 0 || !/[A-Za-z0-9_]/u.test(body[at - 1]!))) {
      const delimiter = '"' + raw[1]!, end = body.indexOf(delimiter, at + raw[0].length);
      at = end < 0 ? body.length : end + delimiter.length; mask(start, at); continue;
    }
    if (body[at] === '"') {
      at++; while (at < body.length) { if (body[at] === "\\") { at += 2; continue; } if (body[at++] === '"') break; }
      mask(start, Math.min(at, body.length)); continue;
    }
    if (body[at] === "'") {
      const char = /^'(?:\\(?:u\{[0-9a-fA-F_]+\}|x[0-9a-fA-F]{2}|.)|[^'\\\n])'/u.exec(body.slice(at, at + 32));
      if (char) { at += char[0].length; mask(start, at); continue; }
    }
    at++;
  }
  chunks.push(body.slice(retained));
  return chunks.join("");
}

function rustImports(path: string, body: string, sourcePaths: ReadonlySet<string>, owner: string | null, library?: TopologyPackContext["rustLibrary"], dependencies?: TopologyPackContext["rustDependencies"]): TopologyImport[] {
  const output: TopologyImport[] = [];
  const lexical = rustLexicalCode(body);
  const shadowed = library && (new RegExp(`\\b(?:mod|type|struct|enum|trait|union)\\s+${library.name}\\b|\\bas\\s+${library.name}\\b`, "u").test(lexical)
    || new RegExp(`\\buse\\s+[^;]*::${library.name}\\s*(?:;|,)`, "u").test(lexical));
  if (library && path !== library.path) for (const match of lexical.matchAll(/^\s*(?:pub(?:\([^)]*\))?\s+)?use\s+([A-Za-z_]\w*)\s*::/gmu)) {
    if (match[1] === library.name) output.push({ specifier: library.name, candidates: shadowed ? [] : [library.path], internal: true, resolutionEvidencePaths: [library.manifestPath], ...(shadowed ? { resolutionDiagnostics: ["A local Rust namespace declaration may shadow the package library target."] } : {}) });
  }
  for (const match of lexical.matchAll(/^\s*(?:pub(?:\([^)]*\))?\s+)?use\s+([A-Za-z_]\w*)\s*::/gmu)) {
    const alias=match[1]!,target=dependencies?.[alias];if(!target)continue;
    const escaped=alias.replace(/[.*+?^${}()|[\]\\]/g,"\\$&");
    const shadow=new RegExp(`\\b(?:mod|type|struct|enum|trait|union)\\s+${escaped}\\b|\\bas\\s+${escaped}\\b`,"u").test(lexical);
    output.push({specifier:alias,candidates:shadow?[]:existing([target.path],sourcePaths),internal:true,resolutionEvidencePaths:target.manifestPaths??[],...((shadow||target.conditional)?{resolutionDiagnostics:[...(shadow?["A local Rust namespace may shadow the observed dependency alias."]:[]),...(target.conditional?["Cargo target or feature conditions remain unproven for this dependency."]:[])]}:{})});
  }
  for (const match of lexical.matchAll(/\bmod\s+([A-Za-z_]\w*)\s*;/gu)) if (match[1]) output.push({ specifier: match[1], candidates: existing([join(dirname(path), `${match[1]}.rs`), join(dirname(path), match[1], "mod.rs")].map(clean), sourcePaths) });
  for (const match of lexical.matchAll(/\buse\s+crate::([A-Za-z0-9_:]+)/gu)) if (match[1]) {
    // `crate::` names the crate root module. Resolve the whole path as a module first; failing that, the last segment
    // as an item inside its parent module, or — for a single-segment `crate::Item` (a type, const or fn declared or
    // re-exported at the crate root) — inside the crate root itself (src/main.rs or src/lib.rs). Without the crate-root
    // fallback an item import from an added module, such as `use crate::ApiError`, resolved to no candidate; because it
    // is an internal import the graph then emitted an unresolved-import gap, which kept the added file out of the
    // change's analyzable scope. Module resolution keeps precedence, so `use crate::rules` still binds src/rules.rs.
    const segments = match[1].split("::").filter(Boolean);
    const full = segments.join("/");
    const parent = segments.slice(0, -1).join("/");
    const asModule = existing([join(owner ?? ".", "src", `${full}.rs`), join(owner ?? ".", "src", full, "mod.rs")].map(clean), sourcePaths);
    const asItem = parent
      ? existing([join(owner ?? ".", "src", `${parent}.rs`), join(owner ?? ".", "src", parent, "mod.rs")].map(clean), sourcePaths)
      : existing([join(owner ?? ".", "src", "main.rs"), join(owner ?? ".", "src", "lib.rs")].map(clean), sourcePaths);
    output.push({ specifier: `crate::${match[1]}`, candidates: asModule.length ? asModule : asItem });
  }
  return output;
}

function jvmSpecifiers(body: string): string[] { return [...body.matchAll(/^\s*import\s+([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+)/gmu)].map((match) => match[1]!); }
function jvmDynamicBoundaryReasons(body: string): string[] { return dynamicCallBoundaryReasons(body, true); }

/** Java and Kotlin source can import an exact class from a sibling build
 * module. Package ownership is a build boundary, not a source-resolution
 * boundary: when the fully-qualified class maps to one owned source file, the
 * dependency is static even if it crosses modules. We deliberately do not
 * infer package ownership from a namespace, and fall back to the owner-scoped
 * resolver for package or ambiguous forms. */
function jvmImports(specifiers: string[], paths: ReadonlySet<string>, owner: string | null, extensions: string[]): TopologyImport[] {
  return specifiers.map((specifier) => {
    const suffix = specifier.replaceAll(".", "/");
    const exact = [...paths].filter((path) => extensions.some((extension) => path.endsWith(`${suffix}${extension}`)));
    if (exact.length === 1) return { specifier, candidates: exact };
    return suffixImports([specifier], paths, owner, extensions)[0]!;
  });
}
function suffixImports(specifiers: string[], paths: ReadonlySet<string>, owner: string | null, extensions: string[]): TopologyImport[] {
  return specifiers.map((specifier) => {
    const suffix = specifier.replaceAll(".", "/");
    const matches = [...paths].filter((path) => (!owner || path.startsWith(`${owner}/`)) && extensions.some((extension) => path.endsWith(`${suffix}${extension}`) || path.includes(`/${suffix}/`)));
    return { specifier, candidates: matches.length === 1 ? matches : [] };
  });
}

function schemaImports(path: string, body: string, sourcePaths: ReadonlySet<string>): TopologyImport[] {
  return [...body.matchAll(/(?:^|\n)\s*(?:#\s*)?import\s+["']([^"']+)["']/gu)].flatMap((match) => match[1] ? [{ specifier: match[1], candidates: relativeCandidates(path, match[1], sourcePaths, [extname(match[1]) || extname(path)]) }] : []);
}
function styleImports(path: string, body: string, sourcePaths: ReadonlySet<string>): TopologyImport[] {
  const specifiers = [
    ...[...body.matchAll(/@import\s+(?:url\(\s*)?["']([^"']+)["']/gu)].map((match) => match[1]!),
    ...[...body.matchAll(/@import\s+url\(\s*([^"')\s][^)]*?)\s*\)/gu)].map((match) => match[1]!),
    ...[...body.matchAll(/@(?:use|forward)\s+["']([^"']+)["']/gu)].map((match) => match[1]!),
    ...[...body.matchAll(/\bcomposes\s*:[^;]*?\bfrom\s+["']([^"']+)["']/gu)].map((match) => match[1]!),
    ...[...body.matchAll(/\burl\(\s*["']?([^"')\s]+)["']?\s*\)/gu)].map((match) => match[1]!).filter((value) => !/^(?:data:|https?:|#)/iu.test(value)),
  ];
  return [...new Set(specifiers)].map((specifier) => ({ specifier, candidates: specifier.startsWith(".") ? relativeCandidates(path, stripQuery(specifier), sourcePaths, [...styleExtensions, ...opaqueAssetExtensions, ".svg"]) : [] }));
}

function sharedBoundaryObservation(path: string, body: string, owner: string | null, ecmaSourceFile?: ts.SourceFile, sourceStrings?: Readonly<Record<string,string>>, goSource?: GoLexicalSource): TopologyPackObservation {
  // Keep the byte range which contained a literal SQL statement all the way
  // to its resource reference.  This is only syntactic provenance: it never
  // supplies an authority, and a sealed collector must still observe the
  // runtime resource before a host can close the gap.
  const sqlUnits: Array<{ unit: SqlLineageUnit; access: TopologyResourceAccess | undefined }> = sqlSegments(path, body, ecmaSourceFile)
    .flatMap((segment: SqlSourceSegment) => extractSqlLineage(segment.text).map((unit: SqlLineageUnit) => ({ unit: { ...unit, dynamicReasons: [...unit.dynamicReasons, ...(segment.dynamicReasons ?? [])] }, access: segment.access })));
  const http = httpBoundaryObservation(path, body, owner, ecmaSourceFile, sourceStrings);
  const orm = ecmaOrmObservation(ecmaSourceFile);
  const executableBody = extname(path).toLowerCase() === ".go" ? (goSource ?? goLexicalSource(body)).code : body;
  const soundnessGaps = boundarySoundnessGaps(executableBody, http.resources, ecmaSourceFile);
  const dynamicBoundaries = uniqueBy<TopologyDynamicBoundary>([
    ...dynamicBoundaryReasons(executableBody).map((reason) => ({ reason })),
    ...ecmaOsDynamicBoundaries(ecmaSourceFile),
    ...orm.dynamicBoundaries,
    ...http.dynamicBoundaries,
    ...sqlUnits.flatMap(({ unit }) => unit.dynamicReasons.map((reason) => ({ reason }))),
    ...soundnessGaps.map((reason) => ({ reason })),
  ], (item) => `${item.reason}:${item.propagation ?? "bidirectional"}:${item.sourceSymbol ?? "file"}`);
  return {
    imports: [],
    resources: sharedResources(path, body, owner, sqlUnits, http.resources, ecmaSourceFile ? orm.resources : undefined, ecmaSourceFile),
    dynamicBoundaryReasons: [...new Set(dynamicBoundaries.map(({ reason }) => reason))].sort(),
    dynamicBoundaries,
    analysisGaps: sqlUnits.flatMap(({ unit }) => unit.gaps.map((gap) => `${unit.statementId}: ${gap}`)),
  };
}

/** Conservative envelope for call shapes the exact extractors intentionally do
 * not resolve. A recognized boundary token may yield either a grounded edge or
 * one of these gaps; aliases/DI/framework indirection must never disappear. */
function boundarySoundnessGaps(body: string, resources: readonly TopologyResourceReference[], source?: ts.SourceFile): string[] {
  const reasons: string[] = [];
  const indirections = source ? ecmaBoundaryIndirections(source) : null;
  if (/\b(?:const|let|var)\s+\w+\s*=\s*(?:fetch|axios(?:\.\w+)?|\w+\.(?:query|execute|publish|subscribe|send|consume)|\w+\.\w+\.(?:find\w*|create\w*|update\w*|delete\w*))\s*(?:;|$)/u.test(body)
    || /\b(?:const|let|var)\s+\w+\s*=\s*(?:async\s*)?\([^)]*\)\s*=>\s*(?:fetch|axios(?:\.\w+)?|\w+\.(?:query|execute|publish|subscribe|send|consume))\s*\(/u.test(body)) reasons.push("A boundary operation is invoked through an alias or wrapper whose destination is not proven exact.");
  const destructuredReceivers = [...body.matchAll(/\b(?:const|let|var)\s*\{[^}]+\}\s*=\s*([A-Za-z_$][\w$]*)\b/gu)].map((match) => match[1]!);
  if (indirections ? indirections.destructuring : destructuredReceivers.some(isBoundaryReceiverIdentifier)) reasons.push("A boundary operation is selected through destructuring whose receiver authority is not proven exact.");
  if (/\b\w*(?:client|http|queue|broker|cache|redis|db|orm)\w*\s*\[[^\]]+\]\s*\(/iu.test(body)) reasons.push("A boundary method is selected through a computed property.");
  if (indirections ? indirections.injection : /(?:\bconstructor\s*\([^)]*\b\w*(?:http|client|db|orm|queue|cache)\w*\b[^)]*\)|\b(?:inject|resolve|getService)\s*\([^)]*\b\w*(?:http|client|db|orm|queue|cache)\w*\b)/iu.test(body)) reasons.push("A dependency-injected boundary has no statically proven concrete authority.");
  if (/@(?:Get|Post|Put|Patch|Delete|Subscribe|On|MessagePattern|EventPattern)\s*\(/u.test(body)) reasons.push("A decorator or framework registry controls a boundary outside the exact extractor.");
  return resources.length ? reasons.filter((reason) => !/alias or wrapper/u.test(reason)) : reasons;
}

/** Inspect the receiver/token itself, never text inside a nested argument or
 * a conditional expression. DTO field names do not constitute injected clients. */
function ecmaBoundaryIndirections(source: ts.SourceFile): { destructuring: boolean; injection: boolean } {
  let destructuring = false, injection = false;
  const unwrap = (node: ts.Expression): ts.Expression => {
    while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node) || ts.isTypeAssertionExpression(node)) node = node.expression;
    return node;
  };
  const boundary = (node: ts.Expression): boolean => {
    node = unwrap(node);
    return ts.isIdentifier(node) ? isBoundaryReceiverIdentifier(node.text)
      : ts.isPropertyAccessExpression(node) ? isBoundaryReceiverIdentifier(node.name.text) || boundary(node.expression)
      : ts.isConditionalExpression(node) ? boundary(node.whenTrue) || boundary(node.whenFalse)
      : ts.isStringLiteralLike(node) ? isBoundaryReceiverIdentifier(node.text) : false;
  };
  const dataType = (type: ts.TypeNode, seen = new Set<string>()): boolean => {
    if ([ts.SyntaxKind.StringKeyword, ts.SyntaxKind.NumberKeyword, ts.SyntaxKind.BooleanKeyword, ts.SyntaxKind.UndefinedKeyword, ts.SyntaxKind.NullKeyword, ts.SyntaxKind.NeverKeyword].includes(type.kind) || ts.isLiteralTypeNode(type)) return true;
    if (ts.isUnionTypeNode(type)) return type.types.every(item => dataType(item, seen));
    if (ts.isTypeReferenceNode(type) && ts.isIdentifier(type.typeName)) {
      const name = type.typeName.text;
      if (seen.has(name) || seen.size > 32) return false;
      const declarations = source.statements.filter(statement => (ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)) && statement.name.text === name);
      if (declarations.length !== 1) return false;
      const declaration = declarations[0]!; const next = new Set(seen).add(name);
      if (ts.isTypeAliasDeclaration(declaration)) return dataType(declaration.type, next);
      if (ts.isInterfaceDeclaration(declaration) && !declaration.heritageClauses?.length) return declaration.members.every(member => ts.isPropertySignature(member) && !!member.type && dataType(member.type, next));
    }
    return false;
  };
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name) && node.initializer && boundary(node.initializer)) destructuring = true;
    if (ts.isConstructorDeclaration(node)) for (const parameter of node.parameters) {
      const name = ts.isIdentifier(parameter.name) ? parameter.name.text : "";
      const type = parameter.type && ts.isTypeReferenceNode(parameter.type) ? parameter.type.typeName.getText(source) : "";
      if (isBoundaryReceiverIdentifier(name) || (isBoundaryReceiverIdentifier(type) && (!parameter.type || !dataType(parameter.type))) || /(?:Database|Connection)$/u.test(type)) injection = true;
    }
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : "";
      const registryReceiver = ts.isPropertyAccessExpression(callee) && /(?:container|injector|registry|provider)/iu.test(callee.expression.getText(source));
      if (["inject", "getService"].includes(name) || (name === "resolve" && (registryReceiver || node.arguments.some(boundary)))) injection = true;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { destructuring, injection };
}

/** Classify a receiver by identifier tokens, never by an arbitrary substring.
 * `planForm` is ordinary UI state; treating its trailing "orm" as an ORM made
 * an unrelated React form a blocking runtime frontier. Camel/snake/kebab token
 * boundaries retain real names such as queryClient and dbReadReplica. */
function isBoundaryReceiverIdentifier(identifier: string): boolean {
  if (identifier.toLowerCase() === "axios") return true;
  const tokens = identifier
    .replace(/([a-z0-9])([A-Z])/gu, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/gu, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter(Boolean);
  return tokens.some((token) => ["http", "client", "queue", "broker", "cache", "redis", "db", "orm"].includes(token));
}

function sharedResources(path: string, body: string, owner: string | null, sqlUnits: Array<{ unit: SqlLineageUnit; access: TopologyResourceAccess | undefined }>, httpResources: TopologyResourceReference[], ormReferences?: TopologyResourceReference[], ecmaSourceFile?: ts.SourceFile): TopologyResourceReference[] {
  const found: TopologyResourceReference[] = [...httpResources];
  // The compatibility recognizers below operate on text, unlike the SQL
  // lineage parser. SQL migration comments often describe application calls
  // such as `tx.learnings.deleteMany`; those are documentation, never an ORM
  // access. Preserve offsets while blanking comments so a comment cannot
  // manufacture an authority frontier.
  const fallbackBody = extname(path).toLowerCase() === ".sql" ? body.replace(/--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\//gu, (match) => match.replace(/[^\n]/gu, " ")) : body;
  const rules: Array<[RegExp, NerveNodeKind, "produce" | "consume", NerveEdgeKind]> = [
    [/\b(?:(?:queue|producer|publisher|pubsub|broker)\.(?:publish|produce|send)|sendToQueue)\s*\(\s*["'`]([^"'`]+)["'`]/giu, "queue", "produce", "publishes"],
    [/\b(?:(?:queue|consumer|subscriber|pubsub|broker)\.(?:subscribe|consume)|onTopic)\s*\(\s*["'`]([^"'`]+)["'`]/giu, "queue", "consume", "subscribes"],
    [/\b(?:cache|redis|memcache)\.(?:set|put|del|delete)\s*\(\s*["'`]([^"'`]+)["'`]/giu, "cache", "produce", "writes"],
    [/\b(?:cache|redis|memcache)\.(?:get|has)\s*\(\s*["'`]([^"'`]+)["'`]/giu, "cache", "consume", "reads"],
    [/\b(?:eventBus|emitter|events)\.(?:emit|dispatch|publish)\s*\(\s*["'`]([^"'`]+)["'`]/giu, "queue", "produce", "publishes"],
    [/\b(?:eventBus|emitter|events)\.(?:on|once|addListener|subscribe)\s*\(\s*["'`]([^"'`]+)["'`]/giu, "queue", "consume", "subscribes"],
  ];
  for (const [pattern, kind, direction, edge] of rules) for (const match of fallbackBody.matchAll(pattern)) if (match[1]) found.push({ kind, name: normalize(kind, match[1]), authority: resourceAuthority(kind, match[1], owner, direction), direction, edge });
  for (const { unit, access } of sqlUnits) {
    const withAccess = (reference: TopologyResourceReference): TopologyResourceReference => access ? { ...reference, access } : reference;
    for (const relation of unit.rowReads) found.push(withAccess({ kind: "database", name: `row:${relation}`, authority: null, direction: "consume", edge: "reads" }));
    for (const relation of unit.rowWrites) found.push(withAccess({ kind: "database", name: `row:${relation}`, authority: null, direction: "produce", edge: "writes" }));
    for (const relation of unit.schemaReads) found.push(withAccess({ kind: "schema", name: `relation:${relation}`, authority: null, direction: "consume", edge: "reads" }));
    for (const relation of unit.schemaWrites) found.push(withAccess({ kind: "schema", name: `relation:${relation}`, authority: null, direction: "produce", edge: "writes" }));
    for (const routine of unit.routineCalls) found.push(...routineBoundaryReferences(routine, "caller").map(withAccess));
    for (const routine of unit.routineDefinitions) found.push(...routineBoundaryReferences(routine, "definition").map(withAccess));
  }
  // Match the operation shape, not a library/type import.  Receiver aliases
  // such as tx, ctx.db and dbReadReplica are common across ORMs and still have
  // a statically enumerable model.  Requiring the call parenthesis prevents a
  // generated RPC chain like dbApiClient.learnings.findMany.query(...) from
  // being mislabeled as a database access.
  if (ormReferences) found.push(...ormReferences);
  else for (const match of fallbackBody.matchAll(/\b(?:(?:ctx\.)?(?:prisma|tx|db|database|dbReadReplica|orm))\.([A-Za-z_][\w]*)\.(find\w*|aggregate|count|create\w*|update\w*|upsert|delete\w*)\s*\(/giu)) if (match[1] && match[2]) {
    const produce = /^(?:create|update|upsert|delete)/iu.test(match[2]); found.push(...databaseRowReferences(match[1], produce ? "produce" : "consume"));
  }
  for (const match of fallbackBody.matchAll(/\bknex\s*\(\s*["'`]([^"'`]+)["'`]\s*\)/giu)) if (match[1]) found.push(...databaseRowReferences(match[1], "consume"));
  // `Buffer.from`, `path.from` and ordinary helper methods are not SQL.  The
  // unqualified Kysely spelling is `selectFrom`; a bare `.from` needs a
  // receiver whose identifier itself denotes a query builder.  This keeps the
  // conservative extractor from manufacturing database authority gaps out of
  // arbitrary test fixtures while preserving the common literal query forms.
  for (const match of fallbackBody.matchAll(/\b(?:selectFrom|(?:db|database|query(?:Builder)?|qb|knex)\.from)\s*\(\s*["'`]([^"'`]+)["'`]\s*\)/giu)) if (match[1]) found.push(...databaseRowReferences(match[1], "consume"));
  for (const match of fallbackBody.matchAll(/\b(?:insertInto|updateTable|deleteFrom)\s*\(\s*["'`]([^"'`]+)["'`]\s*\)/giu)) if (match[1]) found.push(...databaseRowReferences(match[1], "produce"));
  // Text recognizers preserve breadth across languages, but ECMAScript can do
  // better: retain the exact call span for a literal shared-cache or queue
  // operation.  The receiver and operation remain in the witness so a later
  // sealed collector cannot substitute a similarly named call in the file.
  // Computed methods and non-literal keys stay dynamic through the existing
  // soundness rules; this is evidence collection, never inferred authority.
  if (ecmaSourceFile) found.push(...ecmaLiteralSharedResourceReferences(ecmaSourceFile, owner));
  return found;
}

function ecmaLiteralSharedResourceReferences(source: ts.SourceFile, owner: string | null): TopologyResourceReference[] {
  const found: TopologyResourceReference[] = [];
  const sourceSha256 = createHash("sha256").update(source.text).digest("hex");
  const receiverKinds: Record<string, NerveNodeKind> = {
    queue: "queue", producer: "queue", publisher: "queue", pubsub: "queue", broker: "queue",
    eventBus: "queue", emitter: "queue", events: "queue",
    cache: "cache", redis: "cache", memcache: "cache",
  };
  const methods: Record<string, { direction: "produce" | "consume"; edge: NerveEdgeKind }> = {
    publish: { direction: "produce", edge: "publishes" }, produce: { direction: "produce", edge: "publishes" }, send: { direction: "produce", edge: "publishes" }, emit: { direction: "produce", edge: "publishes" }, dispatch: { direction: "produce", edge: "publishes" },
    subscribe: { direction: "consume", edge: "subscribes" }, consume: { direction: "consume", edge: "subscribes" }, on: { direction: "consume", edge: "subscribes" }, once: { direction: "consume", edge: "subscribes" }, addListener: { direction: "consume", edge: "subscribes" },
    set: { direction: "produce", edge: "writes" }, put: { direction: "produce", edge: "writes" }, del: { direction: "produce", edge: "writes" }, delete: { direction: "produce", edge: "writes" },
    get: { direction: "consume", edge: "reads" }, has: { direction: "consume", edge: "reads" },
  };
  const terminalReceiver = (expression: ts.Expression): string | null => {
    if (ts.isIdentifier(expression)) return expression.text;
    // `runtime.events.emit`, `later.publisher.publish`, and `this.cache.get`
    // are still concrete literal boundary operations.  Keep the whole member
    // expression in the witness, but classify only its terminal capability
    // property; arbitrary computed members remain outside this extractor.
    if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
    return null;
  };
  const add = (node: ts.CallExpression, receiver: string, receiverText: string, operation: string, key: string) => {
    const kind = receiverKinds[receiver], semantics = methods[operation];
    if (!kind || !semantics) return;
    const access: TopologyResourceAccess = {
      sourcePath: clean(source.fileName), sourceSha256, offsetUnit: "utf16",
      startOffset: node.getStart(source), endOffset: node.end,
      startLine: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
      endLine: source.getLineAndCharacterOfPosition(node.end).line + 1,
      receiver: { text: receiverText, startOffset: node.expression.getStart(source), endOffset: node.expression.end }, operation,
    };
    found.push({ kind, name: normalize(kind, key), authority: resourceAuthority(kind, key, owner, semantics.direction), direction: semantics.direction, edge: semantics.edge, ...(enclosingEcmaSymbol(node) ? { sourceSymbol: enclosingEcmaSymbol(node)! } : {}), access });
  };
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const key = literalString(node.arguments[0]);
      const receiver = terminalReceiver(node.expression.expression);
      if (key !== null && receiver !== null) add(node, receiver, node.expression.expression.getText(source), node.expression.name.text, key);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** Operation-shape candidates, not a physical-schema or deployment attestation.
 * AST ownership is essential: file-level deduplication loses a writer when an
 * exact callable is selected, and text matches invent operations in fixtures. */
function ecmaOrmObservation(source?: ts.SourceFile): { resources: TopologyResourceReference[]; dynamicBoundaries: TopologyDynamicBoundary[] } {
  const found: TopologyResourceReference[] = [];
  const dynamicBoundaries: TopologyDynamicBoundary[] = [];
  if (!source) return { resources: found, dynamicBoundaries };
  const sourceSha256 = createHash("sha256").update(source.text).digest("hex");
  const unwrap = (expression: ts.Expression): ts.Expression => {
    while (ts.isParenthesizedExpression(expression) || ts.isAsExpression(expression) || ts.isTypeAssertionExpression(expression)
      || ts.isNonNullExpression(expression) || ts.isSatisfiesExpression(expression)) expression = expression.expression;
    return expression;
  };
  const member = (expression: ts.Expression): { receiver: ts.Expression; name: string | null } | null => {
    expression = unwrap(expression);
    if (ts.isPropertyAccessExpression(expression)) return { receiver: unwrap(expression.expression), name: expression.name.text };
    if (ts.isElementAccessExpression(expression)) return { receiver: unwrap(expression.expression), name: literalString(unwrap(expression.argumentExpression)) };
    return null;
  };
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const call = member(node.expression), model = call && member(call.receiver);
      if (call && model && (call.name === null || /^(?:find\w*|aggregate|count|create\w*|update\w*|upsert|delete\w*)$/iu.test(call.name))) {
        const receiver = model.receiver, context = member(receiver);
        // A repository often wraps a concrete client in a fixture or request
        // context (`db.prisma`, `context.dbReadReplica`).  The outer object is
        // not the authority; the literal client property is.  Keep that exact
        // property only when it is one of the reviewed ORM roots.  Arbitrary
        // multi-hop member chains still remain unresolved.
        const name = ts.isIdentifier(receiver) ? receiver.text
          : context && context.name !== null && ts.isIdentifier(context.receiver) && /^(?:prisma|tx|db|database|dbReadReplica|orm)$/iu.test(context.name) ? context.name : null;
        if (name && /^(?:prisma|tx|db|database|dbReadReplica|orm)$/iu.test(name)) {
          if (call.name === null || model.name === null) {
            dynamicBoundaries.push({ reason: "An ORM model or operation is selected dynamically; the physical access set is unresolved.",
              ...(enclosingEcmaSymbol(node) ? { sourceSymbol: enclosingEcmaSymbol(node)! } : {}) });
            ts.forEachChild(node, visit);
            return;
          }
          const operation = call.name;
          const direction = /^(?:create|update|upsert|delete)/iu.test(operation) ? "produce" : "consume";
          const access: TopologyResourceAccess = {
            sourcePath: clean(source.fileName), sourceSha256, offsetUnit: "utf16",
            startOffset: node.getStart(source), endOffset: node.end,
            startLine: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
            endLine: source.getLineAndCharacterOfPosition(node.end).line + 1,
            receiver: { text: receiver.getText(source), startOffset: receiver.getStart(source), endOffset: receiver.end }, operation,
          };
          found.push(...withSourceSymbol(databaseRowReferences(model.name, direction), enclosingEcmaSymbol(node)).map(reference => ({ ...reference, access })));
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { resources: found, dynamicBoundaries };
}

function dynamicBoundaryReasons(body: string): string[] {
  const reasons: string[] = [];
  const dynamicQueue = /(?:\b(?:queue|producer|publisher|consumer|subscriber|pubsub|broker)\.(?:publish|produce|send|subscribe|consume)|\bsendToQueue|\bonTopic)\s*\(\s*(?!["'`])/u.test(body);
  const dynamicRemoteCache = /\b(?:redis|memcache)\.(?:get|set|put|has|delete)\s*\(\s*(?!["'`])/u.test(body);
  const dynamicGenericCache = /\bcache\.(?:get|set|put|has|delete)\s*\(\s*(?!["'`])/u.test(body);
  if (dynamicQueue || dynamicRemoteCache) reasons.push("A topic or externally shared cache resource is selected dynamically.");
  if (dynamicGenericCache) reasons.push("A cache-like call selects a key dynamically, but the receiver identity and local or external effects are unproven.");
  if (/\b(?:eventBus|emitter|events)\.(?:emit|dispatch|publish|on|once|addListener|subscribe)\s*\(\s*(?!["'`])/u.test(body)) reasons.push("An event or callback registry key is selected dynamically.");
  if (/\b(?:handlers?|callbacks?|registry)\s*(?:\[\s*[^"'`\]]|\.get\s*\(\s*[^"'`])/u.test(body)) reasons.push("A callback or handler registry selects its consumer dynamically.");
  // Merely importing an ORM type is not a runtime boundary.  Keep the gap only
  // when source actually invokes an unsupported/dynamic query surface.
  if (/\b(?:sequelize|typeorm|sqlalchemy|django\.db)\s*\.\s*(?:query|execute|raw|find|save|update|delete)\s*\(/iu.test(body)
    || /\bknex\s*\(\s*(?!["'`])/iu.test(body)) reasons.push("An ORM/query-builder boundary lacks a complete physical resource mapping.");
  if (/\b(?:prisma|db|database|orm)\s*\[\s*[^"'`\]]/iu.test(body)) reasons.push("An ORM model or physical relation is selected dynamically.");
  if (/\b(?:db|database|connection|pool|client)\.(?:query|execute|raw)\s*\(\s*(?!["'`])/iu.test(body)) reasons.push("A SQL statement is assembled or selected dynamically, so physical lineage is incomplete.");
  return reasons;
}

function ecmaOsDynamicBoundaries(source: ts.SourceFile | undefined): TopologyDynamicBoundary[] {
  if (!source) return [];
  const namespaces = new Map<string, string>(), named = new Map<string, { module: string; imported: string }>();
  for (const statement of source.statements) if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier) && statement.importClause) {
    const module = statement.moduleSpecifier.text.replace(/^node:/u, "");
    if (statement.importClause.name) namespaces.set(statement.importClause.name.text, module);
    const bindings = statement.importClause.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings)) namespaces.set(bindings.name.text, module);
    if (bindings && ts.isNamedImports(bindings)) for (const binding of bindings.elements) named.set(binding.name.text, { module, imported: binding.propertyName?.text ?? binding.name.text });
  }
  const calls: Array<{ module: string; operation: string; sourceSymbol?: string }> = [];
  const binding = (expression: ts.Expression): { module: string; operation: string } | null => {
    if (ts.isIdentifier(expression)) { const item = named.get(expression.text); return item ? { module: item.module, operation: item.imported } : null; }
    if (ts.isPropertyAccessExpression(expression) && ts.isIdentifier(expression.expression)) { const module = namespaces.get(expression.expression.text); return module ? { module, operation: expression.name.text } : null; }
    return null;
  };
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const item = binding(node.expression);
      if (item) {
        const sourceSymbol = enclosingEcmaSymbol(node);
        calls.push({ ...item, ...(sourceSymbol ? { sourceSymbol } : {}) });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  const selected = (modules: string[], operations: string[], reason: string, propagation: NonNullable<TopologyDynamicBoundary["propagation"]>): TopologyDynamicBoundary[] => calls
    .filter((call) => modules.includes(call.module) && operations.includes(call.operation))
    .map(({ sourceSymbol }) => ({ reason, propagation, ...(sourceSymbol ? { sourceSymbol } : {}) }));
  return uniqueBy([
    ...selected(["fs", "fs/promises"], ["readFile", "readFileSync", "createReadStream", "readdir", "readdirSync", "glob", "globSync"], "A filesystem read has no exact path-to-artifact authority; a static path adapter or runtime trace must bind every file producer.", "input"),
    ...selected(["fs", "fs/promises"], ["exists", "existsSync", "access", "accessSync", "stat", "statSync", "lstat", "lstatSync", "realpath", "realpathSync", "readlink", "readlinkSync"], "A filesystem existence or metadata observation can change control flow without reading content; path, absence, permissions and link-target dependencies require artifact authority.", "input"),
    ...selected(["fs", "fs/promises"], ["writeFile", "writeFileSync", "appendFile", "appendFileSync", "createWriteStream"], "A filesystem write has no exact path-to-artifact authority; a static path adapter or runtime trace must bind every file consumer.", "output"),
    ...selected(["fs", "fs/promises"], ["open", "openSync"], "A filesystem open has no exact path, mode, or artifact authority.", "bidirectional"),
    ...selected(["child_process"], ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"], "A child-process boundary has no exact executable, argv, environment, and inherited-resource authority.", "bidirectional"),
    ...selected(["worker_threads"], ["Worker"], "A worker boundary has no exact entrypoint, message, scheduling, and shared-state authority.", "bidirectional"),
    ...selected(["net", "dns", "dns/promises"], ["connect", "createConnection", "lookup", "resolve", "resolve4", "resolve6"], "A raw network or DNS boundary has no exact destination and resolver authority.", "bidirectional"),
  ], (item) => `${item.reason}:${item.propagation ?? "bidirectional"}:${item.sourceSymbol ?? "file"}`);
}

function httpBoundaryObservation(path: string, body: string, owner: string | null, ecmaSourceFile?: ts.SourceFile, sourceStrings?: Readonly<Record<string,string>>): { resources: TopologyResourceReference[]; dynamicBoundaryReasons: string[]; dynamicBoundaries: TopologyDynamicBoundary[] } {
  if (!codeExtensions.has(extname(path).toLowerCase())) return { resources: [], dynamicBoundaryReasons: [], dynamicBoundaries: [] };
  const resources: TopologyResourceReference[] = [], dynamicBoundaries: TopologyDynamicBoundary[] = [];
  const source = ecmaSourceFile ?? ts.createSourceFile(path, body, ts.ScriptTarget.Latest, true, ecmaScriptKind(path));
  const clientRoots = new Set(["axios"]), handlerRoots = new Set(["app", "router", "server", "fastify"]), routerFactories = new Set(["Router"]);
  const expressFactories = new Set<string>(), expressReceivers = new Set<string>();
  // Narrowing middleware semantics requires a unique source-owned binding.
  // Shadowing or assignment retains the conservative unknown-framework gap.
  const declarations = new Map<string, number>(), reassigned = new Set<string>();
  const declare = (name: ts.BindingName): void => {
    if (ts.isIdentifier(name)) declarations.set(name.text, (declarations.get(name.text) ?? 0) + 1);
    else for (const element of name.elements) if (ts.isBindingElement(element)) declare(element.name);
  };
  const inventoryBindings = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) || ts.isParameter(node)) declare(node.name);
    else if ((ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isClassDeclaration(node) || ts.isClassExpression(node) || ts.isImportClause(node)) && node.name) declare(node.name);
    else if (ts.isImportSpecifier(node) || ts.isNamespaceImport(node)) declare(node.name);
    if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
      let target = node.left;
      while (ts.isPropertyAccessExpression(target) || ts.isElementAccessExpression(target)) target = target.expression;
      if (ts.isIdentifier(target)) reassigned.add(target.text);
    }
    ts.forEachChild(node, inventoryBindings);
  };
  inventoryBindings(source);
  const uniqueBinding = (name: string): boolean => declarations.get(name) === 1 && !reassigned.has(name);
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteralLike(statement.moduleSpecifier) || !statement.importClause) continue;
    const module = statement.moduleSpecifier.text.toLowerCase();
    const clause = statement.importClause;
    if (clause.isTypeOnly) continue;
    if (module === "axios" && clause.name) clientRoots.add(clause.name.text);
    if (["express", "fastify"].includes(module) && clause.name) handlerRoots.add(clause.name.text);
    if (module === "express" && clause.name && uniqueBinding(clause.name.text)) expressFactories.add(clause.name.text);
    if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) for (const binding of clause.namedBindings.elements) {
      const imported = binding.propertyName?.text ?? binding.name.text;
      if (module === "axios") clientRoots.add(binding.name.text);
      if (["express", "fastify"].includes(module) && /^(?:router|fastify)$/iu.test(imported)) routerFactories.add(binding.name.text);
      if (module === "express" && !binding.isTypeOnly && imported === "Router" && uniqueBinding(binding.name.text)) expressFactories.add(binding.name.text);
    }
  }
  const collectReceivers = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const name = node.name.text, initializer = node.initializer;
      if (ts.isIdentifier(initializer)) {
        if (clientRoots.has(initializer.text)) clientRoots.add(name);
        if (handlerRoots.has(initializer.text)) handlerRoots.add(name);
        if (expressReceivers.has(initializer.text) && uniqueBinding(name)) expressReceivers.add(name);
      } else if (ts.isCallExpression(initializer)) {
        if (ts.isPropertyAccessExpression(initializer.expression) && ts.isIdentifier(initializer.expression.expression)) {
          const receiver = initializer.expression.expression.text, factory = initializer.expression.name.text.toLowerCase();
          if (clientRoots.has(receiver) && factory === "create") clientRoots.add(name);
          if (handlerRoots.has(receiver) && ["router", "create", "server"].includes(factory)) handlerRoots.add(name);
          if (expressFactories.has(receiver) && factory === "router" && uniqueBinding(name)) expressReceivers.add(name);
        } else if (ts.isIdentifier(initializer.expression)) {
          if (handlerRoots.has(initializer.expression.text) || routerFactories.has(initializer.expression.text)) handlerRoots.add(name);
          if (expressFactories.has(initializer.expression.text) && uniqueBinding(name)) expressReceivers.add(name);
        }
      }
    }
    ts.forEachChild(node, collectReceivers);
  };
  collectReceivers(source);
  const addDynamic = (reason: string, node: ts.Node, propagation: NonNullable<TopologyDynamicBoundary["propagation"]>): void => {
    const sourceSymbol = enclosingEcmaSymbol(node);
    dynamicBoundaries.push({ reason, propagation, ...(sourceSymbol ? { sourceSymbol } : {}) });
  };
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      if (ts.isIdentifier(node.expression) && node.expression.text === "fetch") addFetch(node);
      else if (ts.isPropertyAccessExpression(node.expression)) addPropertyCall(node, node.expression);
      else if (ts.isElementAccessExpression(node.expression) && ts.isIdentifier(node.expression.expression) && (clientRoots.has(node.expression.expression.text) || handlerRoots.has(node.expression.expression.text))) {
        const caller = clientRoots.has(node.expression.expression.text);
        addDynamic(`An HTTP ${caller ? "request" : "handler"} method is selected dynamically.`, node, "bidirectional");
      }
    }
    ts.forEachChild(node, visit);
  };
  const addRoute = (method: string | null, route: string | null, role: "caller" | "handler", node: ts.Node, dynamicMethod = false): void => {
    const propagation = "bidirectional";
    if (!route) { addDynamic(`An HTTP ${role === "caller" ? "request route" : "handler route"} is selected dynamically.`, node, propagation); return; }
    if (!method || dynamicMethod) addDynamic(`An HTTP ${role === "caller" ? "request method" : "handler method"} is selected dynamically.`, node, propagation);
    // The call/registration expression is the exact source witness for all
    // three protocol ports. Deployment identity remains a separate ledger
    // obligation and is never inferred from this literal route.
    const access = ecmaResourceAccess(path, source, node, `http-${role}-${(method ?? "unknown").toLowerCase()}`);
    resources.push(...withSourceSymbol(httpBoundaryReferences(method ?? "UNKNOWN", route, owner, role), enclosingEcmaSymbol(node)).map((resource) => ({ ...resource, access })));
  };
  const routeValue = (node: ts.Expression | undefined): string | null => node && ts.isIdentifier(node) && uniqueBinding(node.text) ? sourceStrings && Object.hasOwn(sourceStrings, node.text) ? sourceStrings[node.text]! : null : literalUrl(node);
  const addFetch = (call: ts.CallExpression): void => {
    const route = routeValue(call.arguments[0]);
    const method = fetchMethod(call.arguments[1]);
    addRoute(method.value, route, "caller", call, method.dynamic);
  };
  const addPropertyCall = (call: ts.CallExpression, expression: ts.PropertyAccessExpression): void => {
    const method = expression.name.text.toLowerCase();
    if (ts.isIdentifier(expression.expression) && clientRoots.has(expression.expression.text) && ["get", "post", "put", "patch", "delete", "head", "options"].includes(method)) {
      addRoute(method, routeValue(call.arguments[0]), "caller", call); return;
    }
    if (ts.isIdentifier(expression.expression) && handlerRoots.has(expression.expression.text) && ["get", "post", "put", "patch", "delete", "head", "options", "use", "all"].includes(method)) {
      const firstRoute = call.arguments[0];
      if (firstRoute && ts.isArrayLiteralExpression(firstRoute) && expressReceivers.has(expression.expression.text) && method !== "use") {
        const routes = firstRoute.elements.map(item => ts.isSpreadElement(item) ? null : routeValue(item));
        if (routes.length && routes.every((route): route is string => route !== null)) {
          for (const route of routes) addRoute(method === "all" ? "@ALL" : method, route, "handler", call);
          return;
        }
      }
      if (method === "all") {
        // Express app.all enumerates the target runtime's supported methods;
        // Router/Route.all can accept other tokens. @ALL is a conservative
        // domain, not a claim that the host's method catalog closes the target.
        addRoute(expressReceivers.has(expression.expression.text) ? "@ALL" : null, routeValue(call.arguments[0]), "handler", call); return;
      }
      if (method === "use" && expressReceivers.has(expression.expression.text)) {
        const first = call.arguments[0];
        const route = routeValue(first);
        const defaultMount = call.arguments.length === 1 && first && !ts.isSpreadElement(first) && route === null;
        const mount = defaultMount ? "/" : route;
        if (mount !== null && /^\/(?:[A-Za-z0-9_~.@%/-]*)$/u.test(mount)) {
          addRoute("@MOUNT", mount, "handler", call); return;
        }
        addDynamic("An Express middleware mount has a non-literal or unsupported route domain.", call, "bidirectional"); return;
      }
      addRoute(method === "use" ? null : method, routeValue(call.arguments[0]), "handler", call, method === "use"); return;
    }
    if (ts.isCallExpression(expression.expression) && ts.isPropertyAccessExpression(expression.expression.expression) && expression.expression.expression.name.text === "route" && ["get", "post", "put", "patch", "delete", "head", "options", "all"].includes(method)) {
      const receiver = expression.expression.expression.expression;
      if (ts.isIdentifier(receiver) && handlerRoots.has(receiver.text)) addRoute(method === "all" ? (expressReceivers.has(receiver.text) ? "@ALL" : null) : method, routeValue(expression.expression.arguments[0]), "handler", call);
    }
  };
  visit(source);
  const unique = uniqueBy(dynamicBoundaries, (item) => `${item.reason}:${item.propagation ?? "bidirectional"}:${item.sourceSymbol ?? "file"}`);
  return { resources: uniqueBy(resources, resourceReferenceKey), dynamicBoundaryReasons: [...new Set(unique.map(({ reason }) => reason))].sort(), dynamicBoundaries: unique };
}

function resourceReferenceKey(item: TopologyResourceReference): string {
  return `${item.kind}:${item.authority ?? "unknown"}:${item.name}:${item.direction}:${item.edge}:${item.sourceSymbol ?? "file"}:${JSON.stringify(item.access ?? null)}`;
}

/** Exact syntactic provenance for a capability-pack boundary. It is not a
 * deployment claim: the sealed authority collector still has to observe and
 * attest the matching runtime entity before Resolve closes any gap. */
function ecmaResourceAccess(path: string, source: ts.SourceFile, node: ts.Node, operation: string, receiver?: ts.Node): TopologyResourceAccess {
  const startOffset = node.getStart(source), endOffset = node.end, target = receiver ?? node;
  return {
    sourcePath: clean(path), sourceSha256: createHash("sha256").update(source.text).digest("hex"), offsetUnit: "utf16",
    startOffset, endOffset,
    startLine: source.getLineAndCharacterOfPosition(startOffset).line + 1,
    endLine: source.getLineAndCharacterOfPosition(endOffset).line + 1,
    receiver: { text: target.getText(source), startOffset: target.getStart(source), endOffset: target.end }, operation,
  };
}


/** Middleware is a prefix domain; all-method routes still match whole paths.
 * The @ tags cannot collide with valid HTTP method tokens. This adapter adds
 * possible overlap only; unknown peers still require proof. */
function httpResourceOverlaps(resources: readonly TopologyResourceIdentity[]): Array<{ left: string; right: string }> {
  type Domain = { id: string; method: string; segments: string[]; prefix: boolean; allMethods: boolean; pattern: boolean };
  const groups = new Map<string, Domain[]>();
  const variableSegment = (value: string): boolean => /[{}*:[\]()?+]/u.test(value);
  for (const resource of resources) {
    if (resource.kind !== "endpoint" || !resource.authority) continue;
    const match = /^([^:]+):(.+)#(request|response|error)$/u.exec(resource.name);
    if (!match || (!/^[!#$%&'*+.^_`|~0-9A-Z-]+$/u.test(match[1]!) && !["@MOUNT", "@ALL"].includes(match[1]!))) continue;
    const key = JSON.stringify([resource.authority, match[3]]);
    const entries = groups.get(key) ?? [];
    const segments = match[2]!.toLowerCase().split("/").filter(Boolean);
    entries.push({ id: resource.id, method: match[1]!, segments, prefix: match[1] === "@MOUNT", allMethods: ["@MOUNT", "@ALL", "UNKNOWN"].includes(match[1]!), pattern: segments.some(variableSegment) }); groups.set(key, entries);
  }
  const overlaps = new Map<string, { left: string; right: string }>();
  const addPossible = (left: Domain, right: Domain): void => {
    if (left.id === right.id) return;
    // GET handlers can service HEAD; a dynamic method retains its own gap.
    if (!left.allMethods && !right.allMethods && left.method !== right.method
      && !(["GET", "HEAD"].includes(left.method) && ["GET", "HEAD"].includes(right.method))) return;
    let uncertain = false;
    for (let index = 0; index < Math.min(left.segments.length, right.segments.length); index++) {
      // A template is an overapproximation. Its matcher is not interpreted or
      // certified exhaustive here; static prefixes can still prove disjointness.
      if (variableSegment(left.segments[index]!) || variableSegment(right.segments[index]!)) { uncertain = true; break; }
      if (left.segments[index] !== right.segments[index]) return;
    }
    if (!uncertain && left.segments.length !== right.segments.length) {
      const shorter = left.segments.length < right.segments.length ? left : right;
      const longer = shorter === left ? right : left;
      // Normalized templates may represent optional or zero-length splats.
      // Without an exact matcher proof, an unmatched template tail stays open.
      if (!shorter.prefix && !longer.segments.slice(shorter.segments.length).some(variableSegment)) return;
    }
    const pair = [left.id, right.id].sort();
    overlaps.set(JSON.stringify(pair), { left: pair[0]!, right: pair[1]! });
  };
  for (const entries of groups.values()) {
    // Compare only domain patterns/prefixes against the full group. Literal
    // endpoints need comparisons within their canonical-path bucket, not a
    // quadratic scan over every route in a large service.
    const literals = new Map<string, Domain[]>();
    for (const entry of entries) {
      if (entry.prefix || entry.pattern) { for (const other of entries) addPossible(entry, other); continue; }
      const key = JSON.stringify(entry.segments), peers = literals.get(key) ?? [];
      for (const peer of peers) addPossible(entry, peer);
      peers.push(entry); literals.set(key, peers);
    }
  }
  return [...overlaps.values()];
}

function fetchMethod(initializer: ts.Expression | undefined): { value: string | null; dynamic: boolean } {
  if (!initializer || initializer.kind === ts.SyntaxKind.UndefinedKeyword || (ts.isIdentifier(initializer) && initializer.text === "undefined")) return { value: "get", dynamic: false };
  if (!ts.isObjectLiteralExpression(initializer)) return { value: null, dynamic: true };
  let method: string | null = "get", dynamic = false;
  for (const property of initializer.properties) {
    if (ts.isSpreadAssignment(property)) { dynamic = true; continue; }
    if (!ts.isPropertyAssignment(property) && !ts.isShorthandPropertyAssignment(property)) continue;
    if (staticPropertyName(property.name) !== "method") continue;
    if (ts.isPropertyAssignment(property)) {
      const value = literalString(property.initializer);
      if (value) method = value.toLowerCase(); else { method = null; dynamic = true; }
    } else { method = null; dynamic = true; }
  }
  return { value: method, dynamic };
}

function staticPropertyName(name: ts.PropertyName): string | null {
  if (ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name)) return name.text;
  if (ts.isComputedPropertyName(name)) return literalString(name.expression);
  return null;
}

function literalUrl(expression: ts.Expression | undefined): string | null {
  if (!expression) return null;
  const direct = literalString(expression); if (direct !== null) return direct;
  if (ts.isNewExpression(expression) && ts.isIdentifier(expression.expression) && expression.expression.text === "URL") {
    const route = literalString(expression.arguments?.[0]), base = literalString(expression.arguments?.[1]);
    if (route !== null && base !== null) try { return new URL(route, base).toString(); } catch { return null; }
  }
  return null;
}

function literalString(expression: ts.Expression | undefined): string | null {
  if (!expression) return null;
  if (ts.isStringLiteralLike(expression) || ts.isNoSubstitutionTemplateLiteral(expression)) return expression.text;
  if (ts.isParenthesizedExpression(expression)) return literalString(expression.expression);
  if (ts.isBinaryExpression(expression) && expression.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = literalString(expression.left), right = literalString(expression.right); return left === null || right === null ? null : `${left}${right}`;
  }
  return null;
}

interface SqlSourceSegment {
  text: string;
  dynamicReasons?: string[];
  /** The source expression or .sql file which owns this literal statement.
   * Template holes remain opaque; this binds source, never runtime authority. */
  access?: TopologyResourceAccess;
}

function sqlSegments(path: string, body: string, source?: ts.SourceFile): SqlSourceSegment[] {
  if (extname(path).toLowerCase() === ".sql") return body.length ? [{ text: body, access: textSqlAccess(path, body, 0, body.length, "sql-file", "sql-file") }] : [];
  if (source) return staticEcmaSqlSegments(source);
  const segments: SqlSourceSegment[] = [];
  // SQL-tagged fragments are frequently identifiers, predicates, or ORDER BY
  // clauses composed into a complete statement later.  Feeding each fragment
  // to the statement parser manufactured an "unknown SQL" blocker.  A partial
  // fragment contributes no independently addressable relation; only complete
  // statement-shaped templates are lineage units.
  for (const match of body.matchAll(/(?:\bsql|\$queryRaw|\$executeRaw)(?:\.raw)?\s*(?:\(\s*)?`([\s\S]*?)`/gu)) if (match[1] && looksLikeSqlStatement(match[1])) {
    const start = match.index + match[0].indexOf("`");
    segments.push({ text: match[1], access: textSqlAccess(path, body, start, start + match[0].slice(match[0].indexOf("`")).length, "sql", "sql-literal") });
  }
  for (const match of body.matchAll(/\b(?:query|execute|raw)\s*\(\s*["']([\s\S]*?)["']\s*[,)]/gu)) if (match[1] && looksLikeSqlStatement(match[1])) {
    const quote = match[0].match(/["']/u)?.[0] ?? "'", start = match.index + match[0].indexOf(quote);
    segments.push({ text: match[1], access: textSqlAccess(path, body, start, start + match[0].slice(match[0].indexOf(quote)).length, "sql", "sql-literal") });
  }
  return segments;
}

/** JavaScript/TypeScript source needs AST boundaries here. A multiline regex
 * can cross unrelated strings after a `query` identifier and fabricate SQL
 * topology. Literal SQL spans retain their statement skeleton; template holes
 * stay opaque and cannot establish a relation or runtime authority. */
function staticEcmaSqlSegments(source: ts.SourceFile): SqlSourceSegment[] {
  const segments = new Map<string, SqlSourceSegment>();
  const add = (expression: ts.Expression | ts.TemplateLiteral): void => {
    // Tagged SQL may interpolate values while retaining a literal statement
    // skeleton. The parser sees `${…}` as dynamic syntax but can still retain
    // a literal relation named by the surrounding query. The whole tagged
    // expression is the source witness; a dynamic table/statement itself is
    // still rejected below by the lineage parser and dynamic-boundary rules.
    const value = ts.isTemplateExpression(expression)
      ? expression.head.text + expression.templateSpans.map((span) => {
        // Embedded JavaScript is not SQL syntax. Retain opaque source-bound
        // holes, including nested templates, without interpreting their values.
        const digest = createHash("sha256").update(span.expression.getText(source)).digest("hex");
        return "${parameter_" + digest + "}" + span.literal.text;
      }).join("")
      : literalString(expression);
    if (value === null || !looksLikeSqlStatement(value)) return;
    const access = ecmaResourceAccess(clean(source.fileName), source, expression, "sql-literal", expression);
    const dynamicReasons = ts.isTemplateExpression(expression) && expression.templateSpans.some(({ expression: hole }) => !ts.isTemplateExpression(hole) && !ts.isStringLiteralLike(hole) && !ts.isNumericLiteral(hole))
      ? ["SQL interpolation may supply a value or composed fragment; its runtime shape is unresolved."] : [];
    segments.set(`${access.startOffset}:${access.endOffset}`, { text: value, access, dynamicReasons });
  };
  const calleeName = (expression: ts.Expression): string | null => {
    if (ts.isIdentifier(expression)) return expression.text;
    if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
    return null;
  };
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const name = calleeName(node.expression);
      if (name && /^(?:sql|query|execute|raw|\$(?:query|execute)Raw)$/u.test(name) && node.arguments[0] && (ts.isStringLiteralLike(node.arguments[0]) || ts.isNoSubstitutionTemplateLiteral(node.arguments[0]))) add(node.arguments[0]);
    } else if (ts.isTaggedTemplateExpression(node)) {
      const name = calleeName(node.tag);
      if (name && /^(?:sql|\$(?:query|execute)Raw)$/u.test(name) && (ts.isNoSubstitutionTemplateLiteral(node.template) || ts.isTemplateExpression(node.template))) add(node.template);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return [...segments.values()];
}

function textSqlAccess(path: string, body: string, startOffset: number, endOffset: number, receiver: string, operation: string): TopologyResourceAccess {
  const lineAt = (offset: number): number => body.slice(0, offset).split(/\r?\n/u).length;
  return { sourcePath: clean(path), sourceSha256: createHash("sha256").update(body).digest("hex"), offsetUnit: "utf16", startOffset, endOffset,
    startLine: lineAt(startOffset), endLine: lineAt(endOffset), receiver: { text: receiver, startOffset, endOffset }, operation };
}

function looksLikeSqlStatement(value: string): boolean {
  const withoutLeadingComments = value.replace(/^\s*(?:(?:--[^\n]*(?:\n|$))|(?:\/\*[\s\S]*?\*\/))\s*/u, "");
  return /^(?:select|with|insert|update|delete|merge|copy|create|alter|drop|truncate|refresh|call|exec|execute|grant|revoke|comment|explain|begin|commit|rollback|savepoint|release|set|reset|use|declare|do|vacuum|pragma|analyze|attach|detach|reindex|lock)\b/iu.test(withoutLeadingComments);
}

function relativeCandidates(path: string, specifier: string, sourcePaths: ReadonlySet<string>, extensions: string[]): string[] {
  const raw = clean(join(dirname(path), specifier));
  const explicitRuntimeExtension = /\.(?:mjs|cjs|js|jsx)$/iu.test(raw);
  const sourceBase = explicitRuntimeExtension ? raw.replace(/\.(?:mjs|cjs|js|jsx)$/iu, "") : raw;
  // TypeScript's Node-style substitution maps `./trpc.js` to `./trpc.ts`.
  // It does not simultaneously reinterpret that explicit file coordinate as
  // `./trpc/index.ts`. Treating both as candidates created a false unresolved
  // import in otherwise compiler-resolvable projects.
  const candidates = explicitRuntimeExtension
    ? [raw, ...extensions.map((extension) => `${sourceBase}${extension}`)]
    : [raw, ...extensions.map((extension) => `${raw}${extension}`), ...extensions.map((extension) => `${raw}/index${extension}`)];
  return existing(candidates, sourcePaths);
}
function existing(paths: string[], sourcePaths: ReadonlySet<string>): string[] { return [...new Set(paths.filter((path) => sourcePaths.has(path)))]; }
function stripQuery(value: string): string { return value.split(/[?#]/u)[0] ?? value; }
function component(adapter: string, name: string, owner: string, manifestPath: string, dependencies: string[], dependencyPaths: string[] = []): TopologyComponent { return { adapter, name: name.trim(), owner, manifestPath: clean(manifestPath), dependencies: [...new Set(dependencies)].sort(), dependencyPaths: [...new Set(dependencyPaths.map(clean))].sort() }; }
function section(body: string, name: string): string { return body.match(new RegExp(`(?:^|\\n)\\[${name.replace(".", "\\.")}\\]([\\s\\S]*?)(?=\\n\\[|$)`, "u"))?.[1] ?? ""; }
function tableKeys(body: string): string[] { return [...body.matchAll(/^\s*([A-Za-z0-9_-]+)\s*=/gmu)].map((match) => match[1]!); }
function first(body: string, pattern: RegExp): string | null { return body.match(pattern)?.[1]?.trim() ?? null; }
function normalize(kind: NerveNodeKind, name: string): string { return kind === "endpoint" ? normalizeEndpoint(name) : name.toLowerCase(); }
function normalizeEndpoint(name: string): string {
  let route: string;
  try { route = new URL(name).pathname || "/"; } catch { route = name.split(/[?#]/u)[0] || "/"; }
  return route
    .replace(/\/(?:[:][A-Za-z_][\w-]*|\{[^}/]+\}|\[(?:\.{3})?[^\]/]+\])/gu, "/{*}")
    .replace(/\/{2,}/gu, "/");
}
function httpBoundaryReferences(method: string, rawName: string, owner: string | null, role: "caller" | "handler"): TopologyResourceReference[] {
  const normalizedMethod = method.toUpperCase(), route = normalizeEndpoint(rawName), authority = resourceAuthority("endpoint", rawName, owner, role === "handler" ? "produce" : "consume");
  if (role === "caller") return [
    { kind: "endpoint", name: `${normalizedMethod}:${route}#request`, authority, direction: "produce", edge: "calls" },
    { kind: "endpoint", name: `${normalizedMethod}:${route}#response`, authority, direction: "consume", edge: "returns" },
    { kind: "endpoint", name: `${normalizedMethod}:${route}#error`, authority, direction: "consume", edge: "returns" },
  ];
  return [
    { kind: "endpoint", name: `${normalizedMethod}:${route}#request`, authority, direction: "consume", edge: "receives" },
    { kind: "endpoint", name: `${normalizedMethod}:${route}#response`, authority, direction: "produce", edge: "serves" },
    { kind: "endpoint", name: `${normalizedMethod}:${route}#error`, authority, direction: "produce", edge: "serves" },
  ];
}
function databaseRowReferences(name: string, direction: "produce" | "consume"): TopologyResourceReference[] {
  const relation = name.toLowerCase(); return [
    { kind: "database", name: `row:${relation}`, authority: null, direction, edge: direction === "produce" ? "writes" : "reads" },
    { kind: "schema", name: `relation:${relation}`, authority: null, direction: "consume", edge: "reads" },
  ];
}
function routineBoundaryReferences(name: string, role: "caller" | "definition"): TopologyResourceReference[] {
  const routine = name.toLowerCase();
  if (role === "caller" && /^(?:pg_catalog\.)?pg_(?:try_)?advisory_(?:xact_)?(?:lock|unlock)(?:_shared|_all)?$/u.test(routine)) return [
    { kind: "synchronization", name: `sql-lock:${routine}`, authority: null, direction: "produce", edge: "synchronizes" },
  ];
  if (role === "caller") return [
    { kind: "external-system", name: `routine:${routine}#input`, authority: null, direction: "produce", edge: "calls" },
    { kind: "external-system", name: `routine:${routine}#output`, authority: null, direction: "consume", edge: "returns" },
    { kind: "external-system", name: `routine:${routine}#error`, authority: null, direction: "consume", edge: "returns" },
  ];
  return [
    { kind: "external-system", name: `routine:${routine}#input`, authority: null, direction: "consume", edge: "receives" },
    { kind: "external-system", name: `routine:${routine}#output`, authority: null, direction: "produce", edge: "serves" },
    { kind: "external-system", name: `routine:${routine}#error`, authority: null, direction: "produce", edge: "serves" },
  ];
}
function resourceAuthority(kind: NerveNodeKind, rawName: string, owner: string | null, direction: "produce" | "consume"): string | null {
  if (kind !== "endpoint") return null;
  try { return new URL(rawName).origin; } catch { return direction === "produce" ? owner : null; }
}
function uniqueBy<T>(values: T[], key: (value: T) => string): T[] { return [...new Map(values.map((value) => [key(value), value])).values()]; }
function clean(path: string): string { return path.replace(/\\/gu, "/").replace(/^\.\//u, "") || "."; }
