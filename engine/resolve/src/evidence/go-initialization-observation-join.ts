import { createHash } from "node:crypto";
import { hasGoInitialization, type GoCompilerSemanticFacts } from "./go-compiler-calls.js";
import { goSourceWorld } from "./go-source-world.js";
import { effectiveGoInitializerEvaluation, goInitializationRefinements } from "./go-initialization-callees.js";
import type { GoInitializationPackage } from "./go-dependency-initialization.js";

function canonical(value: unknown): string {
  const stable = (item: unknown): unknown => Array.isArray(item) ? item.map(stable) : item !== null && typeof item === "object"
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, child]) => [key, stable(child)])) : item;
  return JSON.stringify(stable(value));
}
function digest(value: unknown): string { return createHash("sha256").update(canonical(value)).digest("hex"); }

type Initializer = GoInitializationPackage["initializers"][number];
export interface GoInitializationObservationJoin {
  /** Logical source identity only; never an invocation/effect certificate. */
  authority: string;
  /** Positive witnesses remain attached by their own admitted observation. */
  verifiedEvaluation(initializer: Initializer): boolean;
  /** Call only after this observation's verified invocation edges are emitted. */
  markEvaluationEmitted(initializer: Initializer): void;
  /** This covers local startup only, never imported package prerequisites. */
  localStatus: "verified" | "unknown";
}

/** Join only already-admitted and source-verified observations in one repository
 * query. The caller must supply exactly the observations whose initialization
 * graph will be emitted. This function does not authenticate raw envelopes.
 *
 * Acquisition/policy digests remain on the individual effect provenance nodes.
 * They are not identities of source storage or the ordered initializer body.
 * A changed policy cannot discharge a gap by itself: a matching exact baseline
 * record must have a verified effective evaluation in an included observation.
 */
export function createGoInitializationObservationJoin(observations: readonly GoCompilerSemanticFacts[]) {
  const entries = new Map<GoCompilerSemanticFacts, Map<GoInitializationPackage, GoInitializationObservationJoin>>();
  const groups = new Map<string, { verified: Set<string> }>();
  const pending: { facts: GoCompilerSemanticFacts; manifest: GoInitializationPackage; authority: string; group: { verified: Set<string> }; ownVerified: Set<string> }[] = [];
  for (const facts of observations) {
    if (!hasGoInitialization(facts) || facts.initializationInventory.inventory.version !== 4 || facts.version < 8
      || !("sourceCoordinates" in facts) || facts.sourceCoordinates?.scope !== "physical-file-utf8-v1"
      || facts.dependencyInventory.buildIdentityScope !== "complete-original-source-build-v2" || !facts.dependencyInventory.buildDigest) continue;
    const inventory = facts.initializationInventory.inventory;
    const refinements = goInitializationRefinements(facts.initializationInventory);
    // Mirror the graph's actual startup traversal. A verified manifest that is
    // merely present but cannot be attached by an importer must not erase an
    // older gap without its invocation edges being emitted.
    const repositoryPackages = new Set(facts.directState.packages.map(pkg => pkg.package));
    const byPackage = new Map(inventory.packages.map(pkg => [pkg.package, pkg]));
    const reached = new Set<string>(), frontier = facts.directState.packages
      .filter(pkg => pkg.zeroInitializers.length + pkg.variableInitializers.length + pkg.functionInitializers.length > 0)
      .flatMap(pkg => pkg.imports.filter(name => !repositoryPackages.has(name)));
    while (frontier.length) {
      const name = frontier.pop()!;
      if (reached.has(name) || repositoryPackages.has(name)) continue;
      reached.add(name);
      const manifest = byPackage.get(name);
      if (manifest) frontier.push(...manifest.imports);
    }
    for (const manifest of inventory.packages) {
      if (!reached.has(manifest.package)) continue;
      // Incomplete source inventories cannot identify an entire startup order.
      if (manifest.inventoryStatus !== "complete") continue;
      const authority = `go-initialization-source-v1:${digest({
        revision: goSourceWorld(facts.revision, facts.dependencyInventory.buildDigest), compiler: facts.compiler, target: inventory.target,
        buildDigest: facts.dependencyInventory.buildDigest, buildIdentityScope: facts.dependencyInventory.buildIdentityScope,
        sourceCoordinates: facts.sourceCoordinates, inventoryVersion: inventory.version,
        package: manifest.package, receipt: manifest.receipt, imports: manifest.imports, fileOrder: manifest.fileOrder,
        variables: manifest.variables,
        // Read occurrences are part of source semantics. Evaluations and their
        // qualified call receipts are compared separately for proof transfer.
        initializers: manifest.initializers.map(({ evaluation, ...source }) => ({ ...source,
          reads: "reads" in evaluation ? evaluation.reads : null,
          importedReads: "importedReads" in evaluation ? evaluation.importedReads : null,
        })),
      })}`;
      let group = groups.get(authority);
      if (!group) { group = { verified: new Set() }; groups.set(authority, group); }
      const ownVerified = new Set<string>();
      for (const initializer of manifest.initializers) {
        const evaluation = effectiveGoInitializerEvaluation(refinements, manifest.package, initializer);
        if (evaluation.status === "verified" && evaluation.reasons.length === 0 && evaluation.nonlocalState !== "unknown") ownVerified.add(digest(initializer));
      }
      pending.push({ facts, manifest, authority, group, ownVerified });
    }
  }
  for (const { facts, manifest, authority, group, ownVerified } of pending) {
    let packages = entries.get(facts);
    if (!packages) { packages = new Map(); entries.set(facts, packages); }
    // Do not let a caller ask about a sibling/synthetic initializer with a
    // coincidentally matching spelling; only this manifest's exact objects.
    const members = new Set<Initializer>(manifest.initializers);
    const verifiedEvaluation = (initializer: Initializer) => members.has(initializer) && group.verified.has(digest(initializer));
    packages.set(manifest, {
      authority, verifiedEvaluation,
      markEvaluationEmitted(initializer) {
        if (members.has(initializer) && ownVerified.has(digest(initializer))) group.verified.add(digest(initializer));
      },
      get localStatus() { return (manifest.localStatus === "verified" || manifest.initializers.some(initializer => initializer.evaluation.status === "unknown" && verifiedEvaluation(initializer)))
        && !manifest.unknowns.length && manifest.receipt.files.every(file => file.kind === "go")
        && manifest.initializers.every(verifiedEvaluation) ? "verified" : "unknown"; },
    });
  }
  return { package: (facts: GoCompilerSemanticFacts, manifest: GoInitializationPackage) => entries.get(facts)?.get(manifest) };
}
