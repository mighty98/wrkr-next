import { createHash } from "node:crypto";
import { getGoCallBindings, type GoBindingSite, type GoCompilerSemanticFacts } from "./go-compiler-calls.js";
import { goSourceWorld } from "./go-source-world.js";
import { goEvaluationCallKey, type GoEvaluationExpression, type GoEvaluationMaterializationSite } from "./go-evaluation-provenance.js";

const MAX_RECORDS = 262144;
const MAX_HASH_BYTES = 128 * 1024 * 1024;
const sha = /^sha256:[a-f0-9]{64}$/u;
type Group = { forest: string; conflict: boolean; roots: Set<string> };
type Basis = { digest: string; sites: Map<string, GoBindingSite> };
type Pending = { key: string; caller: string; path: string; onMissing(): void };
export interface GoEvaluationObservationJoin {
  observe(facts: GoCompilerSemanticFacts, version: number, site: GoEvaluationMaterializationSite, expression: GoEvaluationExpression, nodeId: string): void;
  defer(facts: GoCompilerSemanticFacts, version: number, site: GoEvaluationMaterializationSite, actualIndex: number, callerNode: string, onMissing: () => void): void;
  settle(context: { hasNode(nodeId: string): boolean; link(from: string, to: string, path: string): void }): void;
}

/** Source-level DAG presence only, inside one repository graph construction.
 * The caller supplies independently source-admitted facts/expressions and calls
 * observe only after the existing materializer emits the DAG root. Neither a
 * scheduling receipt nor a policy/image match authenticates an expression here.
 * Different extraction policies retain their own nodes and immutable receipts;
 * only matching same-version typed source obligations can share a presence link.
 * Intrinsic unknowns, partial syntax and missing callees are never discharged.
 */
export function createGoEvaluationObservationJoin(): GoEvaluationObservationJoin {
  const bases = new WeakMap<GoCompilerSemanticFacts, Basis | null>();
  const siteDigests = new WeakMap<GoEvaluationMaterializationSite, string>();
  const groups = new Map<string, Group>();
  const pending: Pending[] = [];
  let records = 0, hashedBytes = 0, exhausted = false, settled = false;
  const bound = Symbol("evaluation observation join bound");
  const charge = () => {
    if (exhausted || ++records > MAX_RECORDS) { exhausted = true; return false; }
    return true;
  };
  // Stream the canonical hash, without retaining a second forest/source map.
  const hash = (value: unknown): string => {
    const digest = createHash("sha256");
    const emit = (text: string) => {
      hashedBytes += Buffer.byteLength(text);
      if (hashedBytes > MAX_HASH_BYTES) { exhausted = true; throw bound; }
      digest.update(text);
    };
    const visit = (item: unknown, depth: number): void => {
      if (depth > 128) { exhausted = true; throw bound; }
      if (Array.isArray(item)) {
        emit("[");
        item.forEach((child, index) => { if (index) emit(","); visit(child ?? null, depth + 1); });
        emit("]");
      } else if (item !== null && typeof item === "object") {
        emit("{");
        let first = true;
        for (const key of Object.keys(item).sort()) {
          const child = (item as Record<string, unknown>)[key];
          if (child === undefined) continue;
          if (!first) emit(","); first = false;
          emit(JSON.stringify(key)); emit(":"); visit(child, depth + 1);
        }
        emit("}");
      } else {
        const encoded = JSON.stringify(item);
        if (encoded === undefined) { exhausted = true; throw bound; }
        emit(encoded);
      }
    };
    visit(value, 0);
    return digest.digest("hex");
  };
  const siteDigest = (site: GoEvaluationMaterializationSite) => {
    let value = siteDigests.get(site);
    if (value === undefined) { value = hash(site); siteDigests.set(site, value); }
    return value;
  };
  const basis = (facts: GoCompilerSemanticFacts): Basis | null => {
    const cached = bases.get(facts);
    if (cached !== undefined) return cached;
    bases.set(facts, null);
    if (facts.version < 8 || !("sourceCoordinates" in facts)
      || facts.sourceCoordinates.kind !== "GoSourceCoordinates" || facts.sourceCoordinates.version !== 1
      || facts.sourceCoordinates.scope !== "physical-file-utf8-v1"
      || facts.dependencyInventory?.buildIdentityScope !== "complete-original-source-build-v2"
      || !sha.test(facts.dependencyInventory.buildDigest ?? "")
      || !facts.revision || !facts.compiler || !facts.dependencyInventory.target
      || Object.values(facts.sourceDigests).some(value => !sha.test(value))) return null;
    const digest = hash({ revision: goSourceWorld(facts.revision, facts.dependencyInventory.buildDigest), compiler: facts.compiler,
      target: facts.dependencyInventory.target, buildDigest: facts.dependencyInventory.buildDigest,
      buildIdentityScope: facts.dependencyInventory.buildIdentityScope,
      sourceCoordinates: facts.sourceCoordinates, sourceDigests: facts.sourceDigests });
    const sites = new Map<string, GoBindingSite>();
    for (const site of getGoCallBindings(facts).sites) {
      if (!charge()) return null;
      sites.set(siteDigest(site), site);
    }
    const result = { digest, sites }; bases.set(facts, result); return result;
  };
  const keyFor = (facts: GoCompilerSemanticFacts, version: number, site: GoEvaluationMaterializationSite, actualIndex: number): { key: string; site: GoBindingSite } | null => {
    if (![2, 3].includes(version) || !Number.isSafeInteger(actualIndex) || actualIndex < 0 || actualIndex >= site.actuals.length) return null;
    const source = basis(facts); if (!source) return null;
    const fullSite = siteDigest(site), admittedSite = source.sites.get(fullSite); if (!admittedSite) return null;
    const actual = admittedSite.actuals[actualIndex]!;
    if (!sha.test(facts.sourceDigests[site.path] ?? "") || !actual.type
      || !Number.isSafeInteger(actual.startOffset) || !Number.isSafeInteger(actual.endOffset)
      || actual.startOffset < site.startOffset || actual.endOffset > site.endOffset || actual.endOffset <= actual.startOffset) return null;
    return { key: hash([source.digest, version, fullSite, actualIndex, actual]), site: admittedSite };
  };
  const safely = <T>(operation: () => T, fallback: T): T => {
    try { return operation(); } catch (error) { if (error === bound) return fallback; throw error; }
  };
  return {
    observe(facts, version, site, expression, nodeId) {
      if (settled || !charge()) return;
      safely(() => {
        const binding = keyFor(facts, version, site, expression.actualIndex); if (!binding) return;
        const { key } = binding;
        const actual = binding.site.actuals[expression.actualIndex]!, root = expression.nodes[expression.rootNode];
        if (!nodeId || goEvaluationCallKey(expression.call) !== goEvaluationCallKey(site)
          || expression.sourceDigest !== facts.sourceDigests[site.path] || expression.type !== actual.type
          || !root || root.type !== expression.type || root.source.startOffset !== actual.startOffset
          || root.source.endOffset !== actual.endOffset || root.source.startLine !== actual.line
          || root.source.startColumn !== actual.column || root.source.endLine !== actual.endLine
          || root.source.endColumn !== actual.endColumn) return;
        // Hash the entire expression, including all unknowns and source ranges.
        // A newer policy is not a reason to prefer one conflicting forest.
        const forest = hash(expression), prior = groups.get(key);
        if (prior) {
          if (prior.forest !== forest) prior.conflict = true;
          prior.roots.add(nodeId);
        } else groups.set(key, { forest, conflict: false, roots: new Set([nodeId]) });
      }, undefined);
    },
    defer(facts, version, site, actualIndex, callerNode, onMissing) {
      if (settled || !charge()) { onMissing(); return; }
      const binding = safely(() => keyFor(facts, version, site, actualIndex), null);
      if (!binding || !callerNode) { onMissing(); return; }
      pending.push({ key: binding.key, caller: callerNode, path: site.path, onMissing });
    },
    settle(context) {
      if (settled) return; settled = true;
      for (const item of pending.sort((a, b) => a.key.localeCompare(b.key) || a.caller.localeCompare(b.caller))) {
        const group = exhausted ? undefined : groups.get(item.key);
        const roots = group && !group.conflict ? [...group.roots].sort() : [];
        // An unmaterialized candidate cannot discharge an older obligation.
        if (!group || group.conflict || !roots.length || !context.hasNode(item.caller) || roots.some(root => !context.hasNode(root))) {
          item.onMissing(); continue;
        }
        for (const root of roots) context.link(root, item.caller, item.path);
      }
      pending.length = 0; groups.clear();
    },
  };
}
