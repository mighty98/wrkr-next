import { assuranceDigest } from "@thewrkr/worlds";

const digestPattern = /^sha256:[a-f0-9]{64}$/u;
const tracePattern = /^[a-f0-9]{32}$/u;
const spanPattern = /^[a-f0-9]{16}$/u;

export interface VerifiedServiceSourceObservation {
  kind: "ResolveServiceSourceObservation";
  version: 1;
  observation: "request-included-file";
  revision: string;
  traceId: string;
  sessionDigest: string;
  observerDigest: string;
  requestSpans: Array<{ spanId: string; includedPaths: string[] }>;
  paths: Array<{ path: string; sha256: string; analysis: "matched" | "unmapped" }>;
  /** Name is runtime display context, not a resolved source symbol. */
  functionEntries: Array<{ spanId: string; requestSpanId: string; path: string; sha256: string; name: string; analysis: "matched" | "unmapped" }>;
  gaps: string[];
}

type Obj = Record<string, unknown>;
const obj = (value: unknown): Obj | null => value && typeof value === "object" && !Array.isArray(value) ? value as Obj : null;
const attrs = (value: unknown): Map<string, string> => {
  if (value === undefined) return new Map();
  if (!Array.isArray(value) || value.length > 32) throw new Error("Service source observation attributes are invalid.");
  const result = new Map<string, string>();
  for (const item of value) {
    const entry = obj(item), key = entry?.key, content = obj(entry?.value)?.stringValue;
    if (typeof key !== "string" || typeof content !== "string" || result.has(key)) throw new Error("Service source observation attributes are invalid.");
    result.set(key, content);
  }
  return result;
};
const safePath = (path: string): boolean => path.length > 0 && path.length <= 1024 && !path.startsWith("/") && !path.includes("\\") && !path.includes("\0")
  && path.split("/").every(part => part !== "" && part !== "." && part !== "..");

/**
 * Read only the PHP inclusion marker from a source-bound Worlds service
 * packet. Included files are neither function entries nor executed lines.
 * The collector sits on the service network, so an emitted marker is still
 * observational rather than an independently authenticated guest event.
 */
export function verifyServiceSourceObservation(input: {
  evidence: unknown; repositoryId: string; revision: string; traceIds: readonly string[];
  requestCount: number;
}): VerifiedServiceSourceObservation | undefined {
  const evidence = obj(input.evidence), session = obj(evidence?.session), observer = obj(session?.sourceObserver), telemetry = obj(evidence?.telemetry);
  if (!evidence || !session || observer?.kind !== "PhpRequestSourceInclusionObserver") return undefined;
  if (evidence.source !== input.revision || session.revision !== input.revision || !tracePattern.test(String(evidence.traceId))
    || !input.traceIds.includes(evidence.traceId as string) || telemetry?.traceId !== evidence.traceId)
    throw new Error("PHP source inclusion belongs to another service source or proof trace.");
  if (session.kind !== "WorldsRepositoryServiceSession" || session.version !== 1 || !digestPattern.test(String(session.digest))
    || assuranceDigest(Object.fromEntries(Object.entries(session).filter(([key]) => key !== "digest"))) !== session.digest)
    throw new Error("PHP source inclusion lacks its bound service session receipt.");
  if (observer.version !== 1 || observer.scope !== "http-request-included-files" || observer.causalCompleteness !== false
    || observer.sourceMatch !== "committed-byte-identity" || !digestPattern.test(String(observer.guestDigest))
    || !digestPattern.test(String(observer.manifestDigest)) || !digestPattern.test(String(observer.configDigest)))
    throw new Error("PHP source inclusion has no exact observer premise.");
  const functionObserver = obj(observer.functionObserver);
  if (observer.functionObserver !== undefined && (!functionObserver || functionObserver.kind !== "PhpZendUserFunctionObserver"
    || functionObserver.version !== 1 || functionObserver.scope !== "request-user-function-entries"
    || functionObserver.maxEntries !== 1024 || functionObserver.maxEmittedEntries !== 128
    || !digestPattern.test(String(functionObserver.extensionDigest))))
    throw new Error("PHP function entry lacks its native observer premise.");
  if (!telemetry || !Array.isArray(telemetry.packets) || telemetry.packets.length > 64) throw new Error("PHP source inclusion lacks bounded retained telemetry.");
  type Span = { parent: string | null; observed: boolean; attributes: string; path?: string | undefined; sha256?: string | undefined; name?: string | undefined };
  const paths = new Map<string, string>(), spans = new Map<string, Span>(), functionSpans = new Map<string, Span>();
  let count = 0;
  for (const packet of telemetry.packets) {
    const resources = obj(packet)?.resourceSpans;
    if (!Array.isArray(resources) || resources.length > 64) throw new Error("PHP source inclusion telemetry is invalid.");
    for (const resource of resources) {
      const item = obj(resource), resourceAttrs = attrs(obj(item?.resource)?.attributes), scopes = item?.scopeSpans;
      if (resourceAttrs.get("qa.repository.id") !== input.repositoryId || resourceAttrs.get("vcs.ref.head.revision") !== input.revision || !Array.isArray(scopes) || scopes.length > 64)
        throw new Error("PHP source inclusion telemetry differs from the proof revision.");
      const inclusion = resourceAttrs.get("service.name") === "worlds-observed-php-inclusion";
      const functions = resourceAttrs.get("service.name") === "worlds-observed-php-function";
      for (const scope of scopes) {
        const raw = obj(scope)?.spans;
        if (!Array.isArray(raw)) throw new Error("PHP source inclusion spans are invalid.");
        for (const value of raw) {
          if (++count > 2048) throw new Error("PHP source inclusion exceeds the telemetry bound.");
          const span = obj(value), spanAttrs = attrs(span?.attributes), id = span?.spanId, parent = span?.parentSpanId;
          if (span?.traceId !== evidence.traceId || typeof id !== "string" || !spanPattern.test(id)
            || parent !== undefined && (typeof parent !== "string" || !spanPattern.test(parent)))
            throw new Error("PHP source inclusion span differs from the proof trace.");
          const marker = spanAttrs.get("worlds.source.observation");
          if (marker !== undefined && !(inclusion && marker === "include" || functions && marker === "function-entry" && functionObserver))
            throw new Error("PHP source marker has an invalid emitter or meaning.");
          if (!inclusion && !functions) continue;
          const observed = marker !== undefined, target = inclusion ? spans : functionSpans;
          const attributes = JSON.stringify([...spanAttrs].sort(([a], [b]) => a.localeCompare(b)));
          const old = target.get(id);
          if (old && (old.parent !== (parent ?? null) || old.observed !== observed || old.attributes !== attributes)) throw new Error("Conflicting PHP source span identity.");
          const path = spanAttrs.get("code.file.path"), digest = spanAttrs.get("worlds.source.digest"), name = spanAttrs.get("code.function.name");
          target.set(id, { parent: parent as string | undefined ?? null, observed, attributes, ...(observed ? {path, sha256:digest, ...(functions ? {name} : {})} : {}) });
          if (!observed) continue;
          if (typeof path !== "string" || !safePath(path) || !path.endsWith(".php") || typeof digest !== "string" || !digestPattern.test(digest))
            throw new Error("PHP source span lacks a safe committed file and digest.");
          if (functions && (typeof name !== "string" || !name || Buffer.byteLength(name) > 256 || /[\x00-\x1f]/u.test(name)))
            throw new Error("PHP function entry has an invalid display name.");
          if (functions) continue;
          const previous = paths.get(path);
          if (previous && previous !== digest) throw new Error("Conflicting PHP source inclusion bytes.");
          paths.set(path, digest);
        }
      }
    }
  }
  if (telemetry.spanCount !== count) throw new Error("PHP source inclusion span count differs from retained telemetry.");
  for (const [id, span] of spans) if (span.observed && (!span.parent || !spans.has(span.parent) || spans.get(span.parent)?.observed))
    throw new Error(`PHP source inclusion ${id} has no retained request parent.`);
  for (const [id, span] of functionSpans) if (span.observed && (!span.parent || !functionSpans.has(span.parent) || functionSpans.get(span.parent)?.observed))
    throw new Error(`PHP function entry ${id} has no retained request parent.`);
  const requestSpans = [...new Set([...spans.values()].filter(span => span.observed).map(span => span.parent!))].sort().map(spanId => ({
    spanId, includedPaths: [...new Set([...spans.values()].filter(span => span.observed && span.parent === spanId).map(span => span.path!))].sort(),
  }));
  const observed = [...paths].sort(([a], [b]) => a.localeCompare(b)).map(([path, sha256]) => ({ path, sha256, analysis: "unmapped" as const }));
  const functionEntries = [...functionSpans].filter(([, span]) => span.observed).sort(([a], [b]) => a.localeCompare(b)).map(([spanId, span]) => ({
    spanId, requestSpanId: span.parent!, path: span.path!, sha256: span.sha256!, name: span.name!, analysis: "unmapped" as const,
  }));
  if (functionEntries.length > 128 * input.requestCount) throw new Error("PHP function entries exceed the admitted per-request emission bound.");
  return {
    kind: "ResolveServiceSourceObservation", version: 1, observation: "request-included-file", revision: input.revision,
    traceId: evidence.traceId as string, sessionDigest: session.digest as string, observerDigest: assuranceDigest(observer), requestSpans, paths: observed, functionEntries,
    gaps: ["include-is-not-execution", "service-network-emitter-origin-unverified", ...(observed.length ? [] : ["no-request-inclusion-observed"]),
      ...(requestSpans.length !== input.requestCount ? ["request-span-attribution-incomplete"] : []),
      ...(functionEntries.length ? ["compiled-function-source-bytes-unproven", "function-name-not-definition-bound", "function-entry-no-line-or-native-parity"] : [])],
  };
}

/** Compare each claimed include to the source bytes in the exact retained analysis. */
export function anchorServiceSourceObservation(observation: VerifiedServiceSourceObservation, files: ReadonlyMap<string, string | null>): VerifiedServiceSourceObservation {
  const paths = observation.paths.map(item => {
    const analysed = files.get(item.path);
    if (analysed && `sha256:${analysed}` !== item.sha256) throw new Error("PHP source inclusion differs from the analyzed committed bytes.");
    return { ...item, analysis: analysed ? "matched" as const : "unmapped" as const };
  });
  const functionEntries = observation.functionEntries.map(item => {
    const analysed = files.get(item.path);
    if (analysed && `sha256:${analysed}` !== item.sha256) throw new Error("PHP function entry file differs from the analyzed committed bytes.");
    return { ...item, analysis: analysed ? "matched" as const : "unmapped" as const };
  });
  return { ...observation, paths, functionEntries, gaps: [...observation.gaps,
    ...(paths.some(path => path.analysis === "unmapped") ? ["included-source-not-in-analysis"] : []),
    ...(functionEntries.some(entry => entry.analysis === "unmapped") ? ["function-source-not-in-analysis"] : [])] };
}
