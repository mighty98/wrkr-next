import { assuranceDigest, canonicalAssuranceJson } from "./assurance-json.mjs";

/**
 * A boundary inventory is the deterministic list of boundaries a language
 * adapter proved from source for one entry point. Every later step (the AI
 * world author, plan admission, receipts) may refer only to its candidate ids.
 */
export const BOUNDARY_TIERS = Object.freeze(["process", "network", "storage", "filesystem", "module"]);
/**
 * What a cut on the boundary may do:
 * observe (record calls or writes), supply (provide a static input such as an
 * env value, file or stdin), respond (answer calls), fail (inject failures),
 * delay (hold or reorder completions), seed (fix randomness or seed storage),
 * time (fix or step the clock).
 */
export const BOUNDARY_CAPABILITIES = Object.freeze(["delay", "fail", "observe", "respond", "seed", "supply", "time"]);
export const COORDINATE_TIERS = Object.freeze({
  process: "process", clock: "process", random: "process",
  filesystem: "filesystem", network: "network", storage: "storage", module: "module",
});
export const COORDINATE_KINDS = Object.freeze(Object.keys(COORDINATE_TIERS));
export const PROCESS_CHANNELS = Object.freeze(["argv", "env", "exit", "stderr", "stdin", "stdout"]);
/** `dns` is a name resolution itself (authority `name:53`): the only coordinate
 * a network world can record for a name that was resolved but never connected
 * to on a port the world listens on. `icmp` is an ICMP or ICMPv6 message the
 * world observed and refused; its authority is `address:type`, where the port
 * position carries the ICMP message type (8 is an IPv4 echo, 128 an IPv6 echo). */
export const NETWORK_PROTOCOLS = Object.freeze(["dns", "grpc", "http", "https", "tcp", "tls", "udp", "icmp"]);
export const STORAGE_ENGINES = Object.freeze(["gcs", "kafka", "mongodb", "mysql", "postgres", "rabbitmq", "redis", "s3", "sqlite"]);
/** Where a program's randomness comes from: a seeded pseudo-random generator,
 * the system's secure source, or the language runtime's own internal
 * generator (map order, select choices, hash seeds). */
export const RANDOM_SOURCES = Object.freeze(["pseudo", "runtime", "secure"]);
export const MODULE_LANGUAGES = Object.freeze(["dotnet", "ecmascript", "go", "jvm", "php", "python", "ruby", "rust"]);
export const BOUNDARY_INVENTORY_LIMITS = Object.freeze({
  candidates: 256, anchors: 32, operations: 64, openFindings: 16, gaps: 256, bindings: 16, bytes: 1024 * 1024,
});
/**
 * Where a network binding is installed. A binding is a configuration key the
 * source proves is used as the endpoint of this network candidate; the world
 * owns the process environment, so it sets the key to `value` and the call
 * lands on the authority the candidate names. `env` is the only source: every
 * configuration system discovery binds (dotenv files, Spring relaxed binding,
 * the .NET environment provider, Rails and Laravel `env` lookups) reads the
 * environment ahead of its files.
 */
export const NETWORK_BINDING_SOURCES = Object.freeze(["env"]);
/** The URL schemes a binding value may carry, by the protocol the world serves. */
export const NETWORK_BINDING_SCHEMES = Object.freeze({ http: Object.freeze(["http"]), https: Object.freeze(["https"]), grpc: Object.freeze(["https"]), tls: Object.freeze(["tls"]) });
const DEFAULT_PORTS = Object.freeze({ http: 80, https: 443, grpc: 443 });

const digestPattern = /^sha256:[a-f0-9]{64}$/u;
const idPattern = /^BND-[a-f0-9]{32}$/u;
const codePattern = /^[a-z][a-z0-9-]{1,63}$/u;
const envPattern = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u;
const operationPattern = /^[\x21-\x7e](?:[\x20-\x7e]{0,126}[\x21-\x7e])?$/u;
/** One export, or a dotted, colon or `::`-separated path (a Ruby constant path). */
const exportPattern = /^(?:\*|[A-Za-z_$][\w$]*(?:(?:::|[.:])[A-Za-z_$][\w$]*){0,7})$/u;
const hostPattern = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*|\[[0-9a-f:.]{2,45}\]):([0-9]{1,5})$/u;

/** Stable identity of one boundary: its coordinate plus the source anchors that prove it. */
export function boundaryCandidateId(coordinate, anchors) {
  const body = { coordinate: validateBoundaryCoordinate(coordinate), anchors: sortedUnique(list(anchors, 1, BOUNDARY_INVENTORY_LIMITS.anchors, "anchors").map(sourceAnchor), "anchor") };
  return `BND-${assuranceDigest(body).slice("sha256:".length, "sha256:".length + 32)}`;
}

/** Validates one coordinate variant and returns it frozen. */
export function validateBoundaryCoordinate(value) {
  if (!record(value) || !COORDINATE_KINDS.includes(value.kind)) throw new Error("Boundary coordinate kind is invalid.");
  switch (value.kind) {
    case "process":
      exact(value, ["kind", "channel", "name"], "process coordinate");
      if (!PROCESS_CHANNELS.includes(value.channel)) throw new Error("Process coordinate channel is invalid.");
      if (value.channel === "env" ? typeof value.name !== "string" || !envPattern.test(value.name) : value.name !== null)
        throw new Error("Process coordinate name must be an environment variable name for env and null otherwise.");
      return freeze({ kind: "process", channel: value.channel, name: value.name });
    case "filesystem":
      exact(value, ["kind", "path", "access"], "filesystem coordinate");
      if (!["read", "read-write", "write"].includes(value.access)) throw new Error("Filesystem coordinate access is invalid.");
      return freeze({ kind: "filesystem", path: filesystemPath(value.path), access: value.access });
    case "clock":
      exact(value, ["kind", "source"], "clock coordinate");
      if (!["monotonic", "wall"].includes(value.source)) throw new Error("Clock coordinate source is invalid.");
      return freeze({ kind: "clock", source: value.source });
    case "random":
      exact(value, ["kind", "source"], "random coordinate");
      if (!RANDOM_SOURCES.includes(value.source)) throw new Error("Random coordinate source is invalid.");
      return freeze({ kind: "random", source: value.source });
    case "network": {
      exact(value, ["kind", "protocol", "authority"], "network coordinate");
      if (!NETWORK_PROTOCOLS.includes(value.protocol)) throw new Error("Network coordinate protocol is invalid.");
      const match = typeof value.authority === "string" ? hostPattern.exec(value.authority) : null;
      if (!match || Number(match[1]) < 1 || Number(match[1]) > 65535 || value.authority.length > 260) throw new Error("Network coordinate authority must be a lower-case host:port.");
      return freeze({ kind: "network", protocol: value.protocol, authority: value.authority });
    }
    case "storage":
      exact(value, ["kind", "engine", "dsnEnv"], "storage coordinate");
      if (!STORAGE_ENGINES.includes(value.engine)) throw new Error("Storage coordinate engine is invalid.");
      if (typeof value.dsnEnv !== "string" || !envPattern.test(value.dsnEnv)) throw new Error("Storage coordinate dsnEnv must be an environment variable name.");
      return freeze({ kind: "storage", engine: value.engine, dsnEnv: value.dsnEnv });
    default:
      exact(value, ["kind", "language", "importer", "specifier", "exportName"], "module coordinate");
      if (!MODULE_LANGUAGES.includes(value.language)) throw new Error("Module coordinate language is invalid.");
      if (typeof value.specifier !== "string" || !value.specifier || value.specifier.length > 512 || /[\0-\x1f]/u.test(value.specifier)) throw new Error("Module coordinate specifier is invalid.");
      if (typeof value.exportName !== "string" || !exportPattern.test(value.exportName)) throw new Error("Module coordinate exportName is invalid.");
      return freeze({ kind: "module", language: value.language, importer: relativePath(value.importer), specifier: value.specifier, exportName: value.exportName });
  }
}

/**
 * The `host:port` a binding value makes its client call, for the protocol the
 * world serves it as. A value is a URL (`https://host[:port][/path]`, no user,
 * query or fragment), a `host:port`, or a bare `host` (the protocol's default
 * port). Host names must be lower case so the value is the authority exactly.
 */
export function networkBindingAuthority(value, protocol) {
  if (typeof value !== "string" || !value || value.length > 512 || !/^[\x21-\x7e]+$/u.test(value)) throw new Error("A network binding value must be printable ASCII of at most 512 bytes.");
  const url = /^([a-z][a-z0-9+.-]*):\/\/([^/?#@]+)(\/[^?#]*)?$/u.exec(value);
  let authority;
  if (url) {
    if (!(NETWORK_BINDING_SCHEMES[protocol] ?? []).includes(url[1])) throw new Error(`A ${protocol} network binding cannot carry a ${url[1]} URL.`);
    authority = /:[0-9]{1,5}$/u.test(url[2]) && !url[2].endsWith("]") ? url[2] : `${url[2]}:${DEFAULT_PORTS[protocol] ?? 0}`;
  } else if (value.includes("/")) throw new Error("A network binding value is a URL, a host:port or a host.");
  else authority = /:[0-9]{1,5}$/u.test(value) && !value.endsWith("]") ? value : `${value}:${DEFAULT_PORTS[protocol] ?? 0}`;
  const match = hostPattern.exec(authority);
  if (!match || Number(match[1]) < 1 || Number(match[1]) > 65535) throw new Error("A network binding value must name a lower-case host and a port its protocol has.");
  return authority;
}

/** Computes candidate ids, canonical ordering and the digest, then validates the result. */
export function sealBoundaryInventory(body) {
  if (!record(body)) throw new Error("Boundary inventory body is invalid.");
  exact(body, ["source", "entry", "adapter", "candidates", "gaps"], "boundary inventory body");
  const candidates = list(body.candidates, 0, BOUNDARY_INVENTORY_LIMITS.candidates, "candidates").map((candidate) => {
    if (!record(candidate)) throw new Error("Boundary candidate is invalid.");
    const fields = ["tier", "coordinate", "anchors", "operations", "capabilities", "completeness", "openFindings"];
    exact(candidate, [...fields, ...["bindings", "observation"].filter((key) => Object.hasOwn(candidate, key))], "boundary candidate body");
    const anchors = sortedUnique(list(candidate.anchors, 1, BOUNDARY_INVENTORY_LIMITS.anchors, "anchors").map(sourceAnchor), "anchor");
    // A candidate without bindings carries no bindings field, so inventories without them keep their digests.
    const bindings = Array.isArray(candidate.bindings) && candidate.bindings.length ? { bindings: [...candidate.bindings].map((item) => record(item) ? { ...item } : item).sort((left, right) => compare(left?.key, right?.key)) } : {};
    return {
      id: boundaryCandidateId(candidate.coordinate, anchors), tier: candidate.tier, coordinate: candidate.coordinate, anchors,
      operations: sortedStrings(candidate.operations), capabilities: sortedStrings(candidate.capabilities),
      completeness: candidate.completeness, openFindings: sortedUnique(list(candidate.openFindings, 0, BOUNDARY_INVENTORY_LIMITS.openFindings, "openFindings").map(finding), "open finding"),
      ...bindings, ...(Object.hasOwn(candidate, "observation") ? { observation: candidate.observation } : {}),
    };
  }).sort((left, right) => compare(left.id, right.id));
  const gaps = sortedUnique(list(body.gaps, 0, BOUNDARY_INVENTORY_LIMITS.gaps, "gaps").map(gap), "gap");
  const unsealed = { kind: "WorldsBoundaryInventory", version: 1, source: body.source, entry: body.entry, adapter: body.adapter, candidates, gaps };
  return validateBoundaryInventory({ ...unsealed, digest: assuranceDigest(unsealed) });
}

/** Strictly validates an inventory: canonical order, recomputed ids and digest, bounded sizes. */
export function validateBoundaryInventory(value) {
  if (!record(value)) throw new Error("Boundary inventory is invalid.");
  exact(value, ["kind", "version", "source", "entry", "adapter", "candidates", "gaps", "digest"], "boundary inventory");
  if (value.kind !== "WorldsBoundaryInventory" || value.version !== 1) throw new Error("Boundary inventory kind or version is invalid.");
  const encoded = canonicalAssuranceJson(value);
  if (typeof encoded !== "string" || Buffer.byteLength(encoded) > BOUNDARY_INVENTORY_LIMITS.bytes) throw new Error("Boundary inventory exceeds its byte limit.");
  const source = inventorySource(value.source);
  const entry = inventoryEntry(value.entry);
  const adapter = validateBoundaryAdapter(value.adapter);
  const coordinates = new Set();
  const candidates = list(value.candidates, 0, BOUNDARY_INVENTORY_LIMITS.candidates, "candidates").map((candidate) => {
    const valid = boundaryCandidate(candidate);
    const key = canonicalAssuranceJson(valid.coordinate);
    if (coordinates.has(key)) throw new Error(`Boundary inventory lists one coordinate as several candidates: ${valid.id}. Merge their anchors.`);
    coordinates.add(key);
    return valid;
  });
  canonicalOrder(candidates.map((candidate) => candidate.id), "candidates");
  const gaps = list(value.gaps, 0, BOUNDARY_INVENTORY_LIMITS.gaps, "gaps").map(gap);
  canonicalOrder(gaps.map(canonicalAssuranceJson), "gaps");
  const body = { kind: value.kind, version: 1, source, entry, adapter, candidates, gaps };
  if (value.digest !== assuranceDigest(body)) throw new Error("Boundary inventory digest does not match its content.");
  return freeze({ ...body, digest: value.digest });
}

/** Adapter identity shared by inventories and execution receipts. */
export function validateBoundaryAdapter(value) {
  if (!record(value)) throw new Error("Boundary adapter identity is invalid.");
  exact(value, ["id", "version", "implementationDigest", "conformanceDigest"], "boundary adapter identity");
  if (typeof value.id !== "string" || !codePattern.test(value.id) || typeof value.version !== "string" || !/^[\x21-\x7e]{1,64}$/u.test(value.version)
    || !digestPattern.test(value.implementationDigest ?? "") || !digestPattern.test(value.conformanceDigest ?? ""))
    throw new Error("Boundary adapter identity requires an id, version, implementationDigest and conformanceDigest.");
  return freeze({ id: value.id, version: value.version, implementationDigest: value.implementationDigest, conformanceDigest: value.conformanceDigest });
}

function boundaryCandidate(value) {
  if (!record(value)) throw new Error("Boundary candidate is invalid.");
  const fields = ["id", "tier", "coordinate", "anchors", "operations", "capabilities", "completeness", "openFindings"];
  exact(value, [...fields, ...["bindings", "observation"].filter((key) => Object.hasOwn(value, key))], "boundary candidate");
  const coordinate = validateBoundaryCoordinate(value.coordinate);
  if (value.tier !== COORDINATE_TIERS[coordinate.kind]) throw new Error(`Boundary candidate tier must be ${COORDINATE_TIERS[coordinate.kind]} for a ${coordinate.kind} coordinate.`);
  const anchors = list(value.anchors, 1, BOUNDARY_INVENTORY_LIMITS.anchors, "anchors").map(sourceAnchor);
  canonicalOrder(anchors.map(canonicalAssuranceJson), "anchors");
  if (typeof value.id !== "string" || !idPattern.test(value.id) || value.id !== boundaryCandidateId(coordinate, anchors))
    throw new Error("Boundary candidate id does not match its coordinate and anchors.");
  const operations = list(value.operations, 1, BOUNDARY_INVENTORY_LIMITS.operations, "operations");
  if (operations.some((item) => typeof item !== "string" || !operationPattern.test(item))) throw new Error(`Boundary candidate ${value.id} has an invalid operation name.`);
  canonicalOrder(operations, "operations");
  const capabilities = list(value.capabilities, 1, BOUNDARY_CAPABILITIES.length, "capabilities");
  if (capabilities.some((item) => !BOUNDARY_CAPABILITIES.includes(item))) throw new Error(`Boundary candidate ${value.id} has an unknown capability.`);
  canonicalOrder(capabilities, "capabilities");
  if (value.completeness !== "exact" && value.completeness !== "open") throw new Error("Boundary candidate completeness must be exact or open.");
  const openFindings = list(value.openFindings, 0, BOUNDARY_INVENTORY_LIMITS.openFindings, "openFindings").map(finding);
  canonicalOrder(openFindings.map(canonicalAssuranceJson), "openFindings");
  if (value.completeness === "open" && openFindings.length === 0) throw new Error(`Open boundary candidate ${value.id} must say why it is open.`);
  if (value.completeness === "exact" && openFindings.length > 0) throw new Error(`Exact boundary candidate ${value.id} cannot carry open findings.`);
  const bindings = Object.hasOwn(value, "bindings") ? { bindings: networkBindings(value.bindings, coordinate, value.id) } : {};
  const observation = Object.hasOwn(value, "observation") ? { observation: networkObservation(value.observation, coordinate, value.id) } : {};
  return { id: value.id, tier: value.tier, coordinate, anchors, operations: [...operations], capabilities: [...capabilities], completeness: value.completeness, openFindings, ...bindings, ...observation };
}
/**
 * A network candidate a reviewer accepted from a previous run: the world
 * refused a call to this authority (an escape recorded in `receiptDigest`,
 * `attempts` times) and the candidate's anchors are the unproven endpoint
 * sites the reviewer named as its caller. Source does not prove the
 * authority; the run that cuts it shows whether the program calls it.
 */
function networkObservation(value, coordinate, id) {
  if (coordinate.kind !== "network") throw new Error(`Boundary candidate ${id} carries an observation, which only a network candidate has.`);
  if (!record(value)) throw new Error("Network observation is invalid.");
  exact(value, ["receiptDigest", "attempts"], "network observation");
  if (!digestPattern.test(value.receiptDigest ?? "") || !Number.isInteger(value.attempts) || value.attempts < 1 || value.attempts > 1_000_000) throw new Error(`Network observation of ${id} needs the receipt digest that recorded it and its attempt count.`);
  return { receiptDigest: value.receiptDigest, attempts: value.attempts };
}
function networkBindings(value, coordinate, id) {
  if (coordinate.kind !== "network") throw new Error(`Boundary candidate ${id} carries bindings, which only a network candidate has.`);
  const bindings = list(value, 1, BOUNDARY_INVENTORY_LIMITS.bindings, "bindings").map((binding) => {
    if (!record(binding)) throw new Error("Network binding is invalid.");
    exact(binding, ["source", "key", "value"], "network binding");
    if (!NETWORK_BINDING_SOURCES.includes(binding.source) || typeof binding.key !== "string" || !envPattern.test(binding.key)) throw new Error(`Network binding of ${id} needs an env source and an environment variable name.`);
    // A bare host names the host; the port is the one the code dials it on.
    const named = networkBindingAuthority(binding.value, coordinate.protocol);
    const bare = !binding.value.includes("://") && !/:[0-9]{1,5}$/u.test(binding.value);
    if (bare ? named.slice(0, named.lastIndexOf(":")) !== coordinate.authority.slice(0, coordinate.authority.lastIndexOf(":")) : named !== coordinate.authority)
      throw new Error(`Network binding ${binding.key} of ${id} does not name the candidate's authority.`);
    return { source: binding.source, key: binding.key, value: binding.value };
  });
  canonicalOrder(bindings.map((binding) => binding.key), "bindings");
  return bindings;
}
function sourceAnchor(value) {
  if (!record(value)) throw new Error("Source anchor is invalid.");
  exact(value, ["path", "startLine", "endLine", "sourceDigest"], "source anchor");
  if (!Number.isInteger(value.startLine) || value.startLine < 1 || !Number.isInteger(value.endLine) || value.endLine < value.startLine || value.endLine > 10_000_000
    || typeof value.sourceDigest !== "string" || !digestPattern.test(value.sourceDigest))
    throw new Error("Source anchor needs 1-based startLine <= endLine and the sha256 sourceDigest of the file.");
  return { path: relativePath(value.path), startLine: value.startLine, endLine: value.endLine, sourceDigest: value.sourceDigest };
}
function finding(value) {
  if (!record(value)) throw new Error("Open finding is invalid.");
  exact(value, ["code", "detail"], "open finding");
  if (typeof value.code !== "string" || !codePattern.test(value.code) || !boundedText(value.detail, 500)) throw new Error("Open finding needs a kebab-case code and a bounded detail.");
  return { code: value.code, detail: value.detail };
}
function gap(value) {
  if (!record(value)) throw new Error("Inventory gap is invalid.");
  exact(value, ["code", "detail", "anchors"], "inventory gap");
  if (typeof value.code !== "string" || !codePattern.test(value.code) || !boundedText(value.detail, 500)) throw new Error("Inventory gap needs a kebab-case code and a bounded detail.");
  const anchors = list(value.anchors, 0, BOUNDARY_INVENTORY_LIMITS.anchors, "gap anchors").map(sourceAnchor);
  return { code: value.code, detail: value.detail, anchors: sortedUnique(anchors, "gap anchor") };
}
function inventorySource(value) {
  if (!record(value)) throw new Error("Boundary inventory source is invalid.");
  exact(value, ["repository", "revision"], "inventory source");
  if (!boundedText(value.repository, 512) || typeof value.revision !== "string" || !/^[a-f0-9]{40,64}$/u.test(value.revision))
    throw new Error("Boundary inventory source needs a repository and an exact revision.");
  return { repository: value.repository, revision: value.revision };
}
function inventoryEntry(value) {
  if (!record(value)) throw new Error("Boundary inventory entry is invalid.");
  exact(value, ["path", "symbol"], "inventory entry");
  if (value.symbol !== null && (typeof value.symbol !== "string" || !exportPattern.test(value.symbol) || value.symbol === "*"))
    throw new Error("Boundary inventory entry symbol must be a name or null for a process entry.");
  return { path: relativePath(value.path), symbol: value.symbol };
}
function relativePath(value) {
  if (typeof value !== "string" || !value || value.length > 1024 || value.startsWith("/") || /[\\\0]/u.test(value)
    || value.split("/").some((part) => part === "" || part === "." || part === ".."))
    throw new Error("Boundary path must be a normalised repository-relative POSIX path.");
  return value;
}
function filesystemPath(value) {
  if (typeof value === "string" && value.startsWith("/") && value.length > 1) {
    relativePath(value.slice(1));
    return value;
  }
  return relativePath(value);
}
function sortedStrings(value) {
  if (!Array.isArray(value)) throw new Error("Boundary candidate list is invalid.");
  return [...value].sort(compare);
}
function sortedUnique(items, label) {
  const keyed = items.map((item) => [canonicalAssuranceJson(item), item]).sort(([left], [right]) => compare(left, right));
  if (keyed.some(([key], index) => index > 0 && key === keyed[index - 1][0])) throw new Error(`Boundary inventory has a duplicate ${label}.`);
  return keyed.map(([, item]) => item);
}
function canonicalOrder(keys, label) {
  for (let index = 1; index < keys.length; index += 1)
    if (compare(keys[index - 1], keys[index]) >= 0) throw new Error(`Boundary inventory ${label} are duplicated or not in canonical order.`);
}
function list(value, min, max, label) {
  if (!Array.isArray(value) || value.length < min || value.length > max) throw new Error(`Boundary inventory ${label} must be a list of ${min} to ${max} items.`);
  return value;
}
function boundedText(value, max) { return typeof value === "string" && value.trim().length > 0 && value.length <= max; }
function compare(left, right) { return left < right ? -1 : left > right ? 1 : 0; }
function record(value) { return Boolean(value && typeof value === "object" && !Array.isArray(value)); }
function exact(value, keys, label) {
  if (Object.keys(value).sort().join("\0") !== [...keys].sort().join("\0")) throw new Error(`Boundary ${label} has missing or unknown fields.`);
}
function freeze(value) {
  if (value && typeof value === "object") { Object.values(value).forEach(freeze); Object.freeze(value); }
  return value;
}
