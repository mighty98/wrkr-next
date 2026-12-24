import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { BOUNDARY_INVENTORY_LIMITS, networkBindingAuthority, sealBoundaryInventory } from '@thewrkr/worlds-contracts/boundary-inventory';
import { NETWORK_ENDPOINT_GAP_CODES } from '@thewrkr/worlds-contracts/network-world';
import { analyseEndpointFlow } from '@thewrkr/worlds-intake/network/network-endpoint-flow';
import { configFileKind, readConfigEntries } from '@thewrkr/worlds-intake/core/config-key-reader';

/**
 * Network boundaries proved from committed source and configuration, for any
 * language.
 *
 * A network candidate exists only where the repository proves its authority:
 *
 * - a URL literal (`https://api.example.com/v1/rates`) or a gRPC dial target
 *   (`grpc.Dial("rates.example.com:443")`) in source, including an IPv4
 *   address (`http://10.0.0.4:8080`), which the world answers by its address;
 * - a URL literal under an endpoint-named key of a committed configuration
 *   file (`ledger.url: https://ledger.example.com` in application.yml,
 *   `"BaseUrl": "https://…"` in appsettings.json, `PAYMENTS_URL=https://…` in a
 *   dotenv file, compose or Kubernetes `env`, a Terraform environment map, a
 *   Dockerfile `ENV`);
 * - a configuration key the source proves is an endpoint: data flow (see
 *   network-endpoint-flow) carries the key's read to a client call or client
 *   constructor. The world owns the process environment, so such a key is a
 *   binding: the world sets it, and the call lands where the binding says.
 *   When the code or committed configuration gives the key one public default
 *   (`os.getenv("X", "https://api.foo.com")`, `${X:https://…}`, a dotenv
 *   value), the candidate is that authority and the world sets the key to that
 *   default; otherwise the candidate is a world-owned name under
 *   `.env.worlds.invalid` (a reserved name no real service can hold) and
 *   the world sets the key to it.
 *
 * Nothing here guesses a provider from a package name. An endpoint whose
 * authority no source or configuration proves stays an inventory gap: built
 * at run time from something other than a bindable key, read from a remote
 * configuration or feature-flag service, compiled into the program (`env!`),
 * a framework property no environment variable reaches, or an IPv6 address.
 * Calls to it are refused and named as escapes.
 *
 * Operations are request paths. A URL with a path proves that path; an
 * origin-only URL proves the authority but not its paths, so it proves the
 * wildcard operation `/*`, and so does a URL whose path is built at run time:
 * interpolated (`${id}`, `{id}`, `#{id}`, `$id`), a format string (`%s`) or
 * concatenated (`"…/users/" + id`). A key bound as a base URL proves the
 * literal path its sink appends (`base + "/v1/charges"`). gRPC operations are
 * full method names (`/package.Service/Method`) from committed `.proto` files
 * or from method literals in generated stubs. A protocol carried inside TLS
 * (`tls://`, `rediss://`, `amqps://`, `mqtts://`) is a `tls` authority with
 * the opaque operation `*`; only a recorded exchange can answer it.
 *
 * This is an over-approximation of what one entry point calls (the scan covers
 * every non-test source and configuration file under `roots`). That is safe: a
 * plan cuts only the candidates it needs, and any call the world did not cut
 * is an escape.
 */
export const NETWORK_CAPABILITIES = Object.freeze(['delay', 'fail', 'observe', 'respond']);
export const NETWORK_SOURCE_EXTENSIONS = Object.freeze(['.c', '.cc', '.cpp', '.cs', '.cjs', '.ex', '.exs', '.fs', '.go', '.groovy', '.java', '.js', '.jsx', '.kt', '.kts', '.mjs', '.php', '.py', '.rb', '.rs', '.scala', '.swift', '.ts', '.tsx']);
/** The reserved domain of names the world owns for bound keys without a public default. */
export const NETWORK_BINDING_DOMAIN = 'env.worlds.invalid';
const sha = bytes => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
const IMPLEMENTATION_FILES = Object.freeze(['./network-boundary-discovery.mjs', './network-endpoint-flow.mjs', '../core/config-key-reader.mjs']);
/** The identity of this discovery for standalone network inventories. Its
 * conformance digest is the digest of the golden vectors the test suite runs
 * against this implementation, so either changing breaks the identity. */
export const NETWORK_BOUNDARY_ADAPTER = Object.freeze({
  id: 'network-discovery', version: '1',
  implementationDigest: sha(Buffer.concat(IMPLEMENTATION_FILES.map(file => Buffer.from(`${file}\0${sha(readFileSync(fileURLToPath(new URL(file, import.meta.url))))}\n`)))),
  conformanceDigest: sha(readFileSync(fileURLToPath(new URL('./network-boundary-discovery.vectors.json', import.meta.url)))),
});

const nonNetworkHosts = /(?:^|\.)(?:w3\.org|xmlsoap\.org|json-schema\.org|purl\.org|schemas\.microsoft\.com|schemas\.android\.com|xmlns\.com|openxmlformats\.org|apache\.org|opensource\.org|gnu\.org|mozilla\.org|creativecommons\.org|spdx\.org)$/u;
const testPathPattern = /(?:^|\/)(?:test|tests|__tests__|spec|specs|testdata|fixtures|examples?|docs?|vendor|node_modules|third_party|\.git)(?:\/|$)|(?:_test\.go|_test\.py|\.test\.[cm]?[jt]sx?|\.spec\.[cm]?[jt]sx?|Test\.java|Tests\.cs|_spec\.rb)$|(?:^|\/)test_[^/]*\.py$/u;
/** A test, fixture, example or vendored path. A JVM package named `example` (`src/main/java/com/example/…`) is source. */
const testPath = { test: path => testPathPattern.test(path.replace(/(\/src\/main\/(?:java|kotlin|scala|groovy|resources)\/(?:[^/]+\/)*?)examples?\//u, '$1pkg/').replace(/^(src\/main\/(?:java|kotlin|scala|groovy|resources)\/(?:[^/]+\/)*?)examples?\//u, '$1pkg/')) };
const commentLine = /^\s*(?:\/\/|#(?!\[)|\*|\/\*|--|;)/u;
const urlLiteral = /(["'`])(https?|grpcs?|tls|rediss|amqps|mqtts):\/\/([^"'`\s/?#]*)(\/[^"'`\s?#]*)?[^"'`\s]*\1/gu;
/** Schemes of protocols carried inside TLS whose bytes the world replays opaquely, with their default ports (tls:// has none). */
const TLS_SCHEMES = Object.freeze({ tls: null, rediss: 6379, amqps: 5671, mqtts: 8883 });
const grpcToken = /\bgrpc\b|\btonic\b|ManagedChannel|GrpcChannel|insecure_channel|secure_channel|Channel::from|Endpoint::from|NewClient|\bDial(?:Context)?\(/u;
const hostPortLiteral = /(["'`])([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+):([0-9]{1,5})\1/giu;
const grpcMethodLiteral = /(["'`])(\/[A-Za-z_][\w]*(?:\.[A-Za-z_][\w]*)*\.[A-Za-z_]\w*\/[A-Za-z_]\w*)\1/gu;
const environmentEndpoint = /(?:getenv|Getenv|environ(?:\.get)?|process\.env|ENV|env::var|GetEnvironmentVariable|System\.getenv|os\.Getenv)\s*[([.]?\s*["'`]?([A-Z][A-Z0-9_]*(?:URL|URI|ENDPOINT|HOST|ADDR|ADDRESS|BASE|ORIGIN|SERVER)[A-Z0-9_]*)/u;

/** A string concatenation operator right after a literal (`+`, Ruby `<<`, PHP `.`, Lua `..`). */
const concatenation = /^\s*(?:\+|<<|\.\.|\.\s|\.(?=\$))/u;
/** A printf-style verb (`%s`, `%d`, `%v`), which is not a percent-encoded byte (`%20`). */
const formatVerb = /%(?![0-9a-f]{2})[-+# 0-9.]*[a-z]/iu;
const publicHostname = value => /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/u.test(value) && !/(?:^|\.)(?:localhost|local|internal|invalid|test)$/u.test(value);
const ipLiteral = value => /^\[?[0-9a-f:.]+\]?$/iu.test(value) && /[.:]/u.test(value);

/**
 * Scan committed source at one revision. Returns candidate and gap bodies in the
 * shape `sealBoundaryInventory` accepts, so they can be merged with other tiers.
 */
export function discoverNetworkBoundaryCandidates({ repository, revision, roots = [''], files, observed = [] } = {}) {
  if (typeof repository !== 'string' || !repository || typeof revision !== 'string' || !/^[a-f0-9]{40,64}$/u.test(revision)) throw new Error('Network discovery needs a repository and an exact revision');
  if (!Array.isArray(roots) || !roots.length || roots.some(root => typeof root !== 'string' || root.startsWith('/') || root.split('/').includes('..'))) throw new Error('Network discovery roots must be repository-relative');
  const tracked = files ?? execFileSync('git', ['-C', repository, 'ls-tree', '-r', '--name-only', '-z', revision], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\0').filter(Boolean);
  const inRoots = path => roots.some(root => root === '' || path === root || path.startsWith(root.endsWith('/') ? root : `${root}/`));
  const sources = tracked.filter(path => inRoots(path) && !testPath.test(path) && NETWORK_SOURCE_EXTENSIONS.some(extension => path.endsWith(extension)));
  const configs = tracked.filter(path => inRoots(path) && !testPath.test(path) && configFileKind(path) !== null);
  const protos = tracked.filter(path => path.endsWith('.proto') && !/(?:^|\/)(?:vendor|node_modules|third_party)\//u.test(path));
  const buildFiles = tracked.filter(path => inRoots(path) && /(?:^|\/)(?:pom\.xml|build\.gradle(?:\.kts)?)$/u.test(path));
  const found = new Map(), gaps = [], grpcMethods = new Map(), texts = new Map(), digests = new Map();
  const reviewed = reviewedObservations(observed);
  const add = (coordinate, anchor, operation, binding) => {
    const key = `${coordinate.protocol} ${coordinate.authority}`;
    const entry = found.get(key) ?? { coordinate, anchors: new Map(), operations: new Set(), bindings: new Map(), observation: null };
    for (const item of [anchor].flat()) entry.anchors.set(`${item.path}:${item.startLine}`, item);
    if (operation) entry.operations.add(operation);
    if (binding) entry.bindings.set(binding.key, binding.value);
    found.set(key, entry);
  };
  const gap = (code, detail, anchor) => { const anchors = [anchor].flat(); if (gaps.length < BOUNDARY_INVENTORY_LIMITS.gaps && !gaps.some(item => item.code === code && item.anchors[0]?.path === anchors[0]?.path && item.anchors[0]?.startLine === anchors[0]?.startLine)) gaps.push({ code, detail, anchors: anchors.slice(0, BOUNDARY_INVENTORY_LIMITS.anchors) }); };
  const anchorAt = (path, line) => ({ path, startLine: line, endLine: line, sourceDigest: digests.get(path) });
  const blobs = readBlobs(repository, revision, [...new Set([...protos, ...sources, ...configs, ...buildFiles])]);
  for (const path of protos) if (blobs.has(path)) for (const method of protoMethods(blobs.get(path).toString('utf8'))) grpcMethods.set(method, path);
  for (const path of [...sources, ...configs, ...buildFiles]) {
    const bytes = blobs.get(path);
    if (!bytes || bytes.includes(0)) continue;
    texts.set(path, bytes.toString('utf8')); digests.set(path, sha(bytes));
  }
  // Configuration files: what each key is set to, and endpoint literals under endpoint-named keys.
  const envValues = new Map(), propertyValues = new Map(), configLiterals = [], consumed = new Set();
  for (const path of configs) {
    if (!texts.has(path)) continue;
    for (const entry of readConfigEntries({ path, text: texts.get(path) })) {
      const anchor = anchorAt(path, entry.line);
      if (entry.keyKind === 'env') remember(envValues, entry.key, { value: entry.value, anchor });
      else remember(propertyValues, propertyKey(entry.key), { value: entry.value, anchor, placeholder: entry.placeholder ?? null });
      if (entry.placeholder?.default) remember(envValues, entry.placeholder.env, { value: entry.placeholder.default, anchor });
      const literal = entry.placeholder ? entry.placeholder.default : entry.value;
      if (literal && endpointKey.test(entry.key)) { const endpoint = literalEndpoint(literal, 'url'); if (endpoint?.public) configLiterals.push({ entry, endpoint, anchor }); }
    }
  }
  // Source lines: URL literals, gRPC targets and the line-level gaps.
  const lineGaps = [], lineLiterals = [];
  for (const path of sources) {
    if (!texts.has(path)) continue;
    texts.get(path).split(/\r?\n/u).forEach((line, index) => {
      if (line.length > 4096 || commentLine.test(line)) return;
      const anchor = anchorAt(path, index + 1);
      const grpcLine = grpcToken.test(line);
      for (const match of line.matchAll(grpcMethodLiteral)) grpcMethods.set(match[2], path);
      for (const segment of interpolationSegments(line)) for (const match of segment.matchAll(urlLiteral)) {
        const [, , scheme, rawAuthority, rawPath = '/'] = match;
        const pathEnd = 1 + scheme.length + 3 + rawAuthority.length + (match[4]?.length ?? 0);
        const concatenated = pathEnd === match[0].length - 1 && concatenation.test(segment.slice(match.index + match[0].length));
        const authority = rawAuthority.toLowerCase();
        if (!authority || /[{}$%<>+()]/u.test(authority) || (concatenated && match[4] === undefined && /[.:-]$/u.test(authority))) { lineGaps.push(['network-authority-dynamic', `The ${scheme} endpoint on this line builds its authority at run time${dynamicSuffix(rawAuthority)}, so no source proves which host it calls.`, anchor]); continue; }
        const [host, port] = splitAuthority(authority, scheme);
        const opaque = Object.hasOwn(TLS_SCHEMES, scheme);
        const protocol = opaque ? 'tls' : scheme.startsWith('grpc') || grpcLine ? 'grpc' : scheme;
        if (ipLiteral(host)) {
          if (!ipv4(host)) { gap('network-authority-ip-literal', `The source calls the IPv6 address ${host} directly; a network world has no IPv6 route, so the call is refused as an escape.`, anchor); continue; }
          if (!outsideAddress(host) || port === null) continue;
          // A plain-HTTP call to an address is routed to its cut by the address; an encrypted one carries no name to present a certificate for.
          if (protocol !== 'http') { gap('network-authority-ip-literal', `The source opens an encrypted ${protocol} connection to the address ${host}; the world can answer a call to an address only over plain HTTP, so this call is refused as an escape.`, anchor); continue; }
        } else if (!publicHostname(host) || nonNetworkHosts.test(host) || port === null) continue;
        // A path built at run time (interpolated, formatted or concatenated) proves its authority but no path, like an origin-only literal.
        const operation = protocol === 'grpc' || opaque ? null : /[{}$]/u.test(rawPath) || formatVerb.test(rawPath) || concatenated ? '/*' : normalisePath(rawPath);
        lineLiterals.push([{ kind: 'network', protocol, authority: `${host}:${port}` }, anchor, operation]);
      }
      if (grpcLine) for (const match of line.matchAll(hostPortLiteral)) {
        const host = match[2].toLowerCase(), port = Number(match[3]);
        if (outsideAddress(host)) { gap('network-authority-ip-literal', `The source dials the gRPC address ${host}:${port} directly; the world can answer a call to an address only over plain HTTP, so this call is refused as an escape.`, anchor); continue; }
        if (!publicHostname(host) || port < 1 || port > 65535) continue;
        add({ kind: 'network', protocol: 'grpc', authority: `${host}:${port}` }, anchor, null);
      }
      const environment = environmentEndpoint.exec(line);
      if (environment) lineGaps.push(['network-authority-from-environment', `The endpoint comes from the environment variable ${environment[1]}; no client call it reaches is proven, so its authority is not proven by source.`, anchor, environment[1]]);
    });
  }
  // Data flow: configuration keys and constants that reach a client call.
  const frameworks = frameworkFacts(buildFiles, texts);
  const { endpoints } = analyseEndpointFlow({ files: sources.filter(path => texts.has(path)).map(path => ({ path, text: texts.get(path) })), frameworks });
  const bound = new Map(), boundLines = new Set(), resolvedLines = new Set(), defaultLines = new Set();
  for (const endpoint of endpoints) {
    const anchors = endpoint.anchors.filter(item => digests.has(item.path)).map(item => anchorAt(item.path, item.line));
    const outcome = classifyEndpoint(endpoint, { frameworks, envValues, propertyValues, anchorAt, consumed });
    if (!outcome) continue;
    if (outcome.gap) { gap(outcome.gap.code, outcome.gap.detail, anchors); continue; }
    if (outcome.literal) { add(outcome.literal.coordinate, anchors, outcome.literal.operation); for (const item of anchors) resolvedLines.add(`${item.path}:${item.startLine}`); continue; }
    for (const binding of outcome.bindings) {
      // A datastore key (its name or a default with a datastore scheme) belongs to the storage tier, which binds its DSN.
      if (DATASTORE_KEY.test(binding.key) || binding.defaults.some(value => DATASTORE_SCHEME.test(value.trim()))) continue;
      const entry = bound.get(binding.key) ?? { forms: new Set(), uses: [] };
      entry.forms.add(binding.form); entry.uses.push({ ...binding, anchors: [...anchors, ...binding.anchors] });
      bound.set(binding.key, entry);
      for (const item of anchors) boundLines.add(`${item.path}:${item.startLine}`);
      for (const item of binding.defaultAnchors) defaultLines.add(`${item.path}:${item.startLine}`);
    }
  }
  for (const [key, entry] of [...bound].sort(([left], [right]) => left < right ? -1 : 1)) {
    if (entry.forms.size > 1) { gap('network-binding-unbindable', `The source uses ${key} both as a ${[...entry.forms].sort().join(' and as a ')}, so no one value of it names one authority.`, entry.uses.flatMap(use => use.anchors)); continue; }
    const target = bindingTarget(key, entry.uses);
    if (target.gap) { gap('network-binding-unbindable', target.gap, entry.uses.flatMap(use => use.anchors)); continue; }
    for (const use of entry.uses) add(target.coordinate, use.anchors, operationOf(target.basePath, use.suffix, target.coordinate.protocol), { key, value: target.value });
  }
  // A literal that is a bound key's default proves its authority, not a request path.
  for (const [coordinate, anchor, operation] of lineLiterals) add(coordinate, anchor, defaultLines.has(`${anchor.path}:${anchor.startLine}`) ? null : operation);
  // A configured endpoint literal is a candidate unless its key is bound: then the binding says where the call goes.
  for (const { entry, endpoint, anchor } of configLiterals) {
    if (consumed.has(entry.keyKind === 'env' ? `env ${entry.key}` : `property ${propertyKey(entry.key)}`) || (entry.placeholder && consumed.has(`env ${entry.placeholder.env}`))) continue;
    add(endpoint.coordinate, anchor, endpoint.operation);
  }
  // A line-level gap stands only where data flow proved nothing about that line.
  for (const [code, detail, anchor, key] of lineGaps) {
    const line = `${anchor.path}:${anchor.startLine}`;
    if (code === 'network-authority-from-environment' ? bound.has(key) || boundLines.has(line) : boundLines.has(line) || resolvedLines.has(line)) continue;
    gap(code, detail, anchor);
  }
  // A refused call a reviewer accepted from a previous run: a candidate only when every caller it names is an
  // unproven endpoint site at this revision and nothing here already proves the authority.
  const endpointSites = new Set(gaps.filter(item => NETWORK_ENDPOINT_GAP_CODES.includes(item.code)).flatMap(item => item.anchors.map(anchor => `${anchor.path}:${anchor.startLine}`)));
  for (const item of reviewed) {
    const key = `${item.protocol} ${item.authority}`;
    if (found.has(key) || !item.callers.every(caller => endpointSites.has(`${caller.path}:${caller.line}`))) continue;
    add({ kind: 'network', protocol: item.protocol, authority: item.authority }, item.callers.map(caller => anchorAt(caller.path, caller.line)), item.protocol === 'http' || item.protocol === 'https' ? '/*' : null);
    found.get(key).observation = { receiptDigest: item.receiptDigest, attempts: item.attempts };
  }
  const methods = [...grpcMethods.keys()].sort();
  const candidates = [...found.values()].map(entry => {
    const openFindings = [];
    let operations = [...entry.operations].sort();
    if (entry.coordinate.protocol === 'grpc') {
      operations = methods;
      if (!operations.length) openFindings.push({ code: 'grpc-methods-unproven', detail: 'No committed .proto service or generated method literal names the methods this gRPC authority serves.' });
    }
    if (operations.length > BOUNDARY_INVENTORY_LIMITS.operations) { openFindings.push({ code: 'operations-exceed-limit', detail: `The source proves ${operations.length} operations, more than one candidate can carry.` }); operations = operations.slice(0, BOUNDARY_INVENTORY_LIMITS.operations); }
    const anchors = [...entry.anchors.values()].sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : left.startLine - right.startLine).slice(0, BOUNDARY_INVENTORY_LIMITS.anchors);
    const bindings = [...entry.bindings].sort(([left], [right]) => left < right ? -1 : 1).slice(0, BOUNDARY_INVENTORY_LIMITS.bindings).map(([key, value]) => ({ source: 'env', key, value }));
    return { tier: 'network', coordinate: entry.coordinate, anchors, operations: operations.length ? operations : ['*'], capabilities: [...NETWORK_CAPABILITIES], completeness: openFindings.length ? 'open' : 'exact', openFindings, ...(bindings.length ? { bindings } : {}), ...(entry.observation ? { observation: entry.observation } : {}) };
  });
  if (candidates.length > BOUNDARY_INVENTORY_LIMITS.candidates) throw new Error(`Network discovery found ${candidates.length} authorities, more than one inventory can carry`);
  return { candidates, gaps };
}

/** A standalone sealed network inventory for one entry point. */
export function discoverNetworkBoundaryInventory({ repository, revision, entry, roots, files, repositoryName, observed } = {}) {
  const { candidates, gaps } = discoverNetworkBoundaryCandidates({ repository, revision, roots, files, observed });
  return sealBoundaryInventory({ source: { repository: repositoryName ?? repository, revision }, entry, adapter: NETWORK_BOUNDARY_ADAPTER, candidates, gaps });
}


/**
 * The committed bytes of `paths` at `revision`, read in one `git cat-file
 * --batch` (a file larger than 8 MiB is left out, as it was never source).
 */
function readBlobs(repository, revision, paths) {
  const wanted = new Set(paths), objects = new Map();
  if (!wanted.size) return objects;
  const listing = execFileSync('git', ['-C', repository, 'ls-tree', '-r', '-z', '--long', revision], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  for (const record of listing.split('\0')) {
    const match = /^\d+ blob ([0-9a-f]{40,64})\s+(\d+|-)\t(.*)$/su.exec(record);
    if (match && wanted.has(match[3]) && Number(match[2]) <= 8 * 1024 * 1024) objects.set(match[3], match[1]);
  }
  const order = [...objects.keys()];
  const blobs = new Map();
  for (let start = 0; start < order.length; start += 2000) {
    const batch = order.slice(start, start + 2000);
    const output = execFileSync('git', ['-C', repository, 'cat-file', '--batch'], { input: batch.map(path => objects.get(path)).join('\n') + '\n', maxBuffer: 1024 * 1024 * 1024 });
    let offset = 0;
    for (const path of batch) {
      const end = output.indexOf(10, offset);
      const header = output.subarray(offset, end).toString('utf8');
      const size = Number(/ blob (\d+)$/u.exec(header)?.[1]);
      if (!Number.isSafeInteger(size)) throw new Error(`Network discovery could not read ${path} at the pinned revision`);
      blobs.set(path, output.subarray(end + 1, end + 1 + size));
      offset = end + 1 + size + 1;
    }
  }
  return blobs;
}

const OBSERVATION_LIMITS = Object.freeze({ observations: 16, callers: 8 });

/**
 * Validates reviewed observations: `{ protocol, authority, receiptDigest,
 * attempts, callers: [{ path, line }] }`, an authority the world can answer
 * (a host name, or an IPv4 address over plain HTTP).
 */
export function reviewedObservations(value) {
  if (!Array.isArray(value) || value.length > OBSERVATION_LIMITS.observations) throw new Error(`Reviewed network observations must be a list of at most ${OBSERVATION_LIMITS.observations}`);
  return value.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item) || Object.keys(item).sort().join(',') !== 'attempts,authority,callers,protocol,receiptDigest') throw new Error('A reviewed network observation is { protocol, authority, receiptDigest, attempts, callers }');
    if (!['grpc', 'http', 'https', 'tls'].includes(item.protocol) || typeof item.authority !== 'string' || !/^sha256:[a-f0-9]{64}$/u.test(item.receiptDigest ?? '') || !Number.isInteger(item.attempts) || item.attempts < 1) throw new Error('A reviewed network observation names an invalid protocol, authority, receipt or attempt count');
    const [host, port] = [item.authority.slice(0, item.authority.lastIndexOf(':')), Number(item.authority.slice(item.authority.lastIndexOf(':') + 1))];
    if (!Number.isInteger(port) || port < 1 || port > 65535 || !(publicHostname(host) || (outsideAddress(host) && item.protocol === 'http'))) throw new Error(`A network world cannot answer an observed ${item.protocol} call to ${item.authority}`);
    if (!Array.isArray(item.callers) || !item.callers.length || item.callers.length > OBSERVATION_LIMITS.callers || item.callers.some(caller => !caller || typeof caller.path !== 'string' || !Number.isInteger(caller.line) || caller.line < 1 || Object.keys(caller).sort().join(',') !== 'line,path')) throw new Error('A reviewed network observation names one to eight caller sites');
    return { protocol: item.protocol, authority: item.authority, receiptDigest: item.receiptDigest, attempts: item.attempts, callers: item.callers.map(caller => ({ path: caller.path, line: caller.line })) };
  });
}

/** Keys and URL schemes of datastores, which the storage tier inventories by their DSN, never the network tier. */
const DATASTORE_KEY = /(?:^|_)(?:DATABASE|DB|DSN|POSTGRES(?:QL)?|PG|MYSQL|MARIADB|MONGO(?:DB)?|REDIS|MEMCACHED?|KAFKA|AMQP|RABBIT(?:MQ)?|NATS|S3|MINIO|GCS|BUCKET|ELASTICSEARCH|OPENSEARCH|CASSANDRA|CLICKHOUSE|SQL)(?:_|$)/iu;
const DATASTORE_SCHEME = /^(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|memcached?|kafka|amqps?|nats|s3|gs|sqlite|mssql|sqlserver|cassandra|clickhouse|jdbc:[a-z]+):/iu;

/** Configuration keys whose values are endpoints by name. */
const endpointKey = /(?:^|[._:-])(?:[a-z0-9]*(?:url|uri|endpoint|host|base|origin|server|address|addr|webhook|callback))$|(?:URL|URI|ENDPOINT|HOST|BASE|ORIGIN|SERVER|ADDR|ADDRESS|WEBHOOK)(?:_[A-Z0-9]+)?$|(?:Url|Uri|Endpoint|Host|BaseAddress|Address|Server)$/u;
function remember(table, key, value) { const list = table.get(key) ?? []; if (list.length < 16) list.push(value); table.set(key, list); }
/** Spring and .NET property names compare case- and separator-insensitively (`base-url`, `baseUrl`, `base_url`). */
function propertyKey(key) { return key.toLowerCase().replace(/[-_]/gu, ''); }
function ipv4(host) { return /^(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/u.test(host); }
/** An IPv4 address outside the process itself: not loopback, unspecified or broadcast. */
function outsideAddress(host) { return ipv4(host) && !/^(?:127\.|0\.)/u.test(host) && host !== '255.255.255.255'; }
/** The literal suffix a dynamic authority keeps (`${tenant}.api.example.com` → ` (*.api.example.com)`), for follow-ups. */
function dynamicSuffix(rawAuthority) {
  const suffix = /[}\]$)]((?:\.[a-z0-9-]+){2,})(?::\d+)?$/iu.exec(rawAuthority);
  return suffix ? ` (*${suffix[1].toLowerCase()})` : '';
}


/** A literal URL (or, for gRPC, `host:port`) as a network coordinate, its path operation and whether its host is outside the process. */
function literalEndpoint(text, form) {
  if (form === 'address') {
    const match = /^([a-z0-9][a-z0-9.-]*):([0-9]{1,5})$/iu.exec(text.trim());
    if (!match) return null;
    const host = match[1].toLowerCase(), port = Number(match[2]);
    if (port < 1 || port > 65535 || !publicHostname(host)) return null;
    return { coordinate: { kind: 'network', protocol: 'grpc', authority: `${host}:${port}` }, operation: null, public: true, named: true, scheme: null, path: '', host };
  }
  const match = /^(https?|grpcs?):\/\/([^/?#\s]+)([^?#\s]*)/u.exec(text.trim());
  if (!match) return null;
  const [host, port] = splitAuthority(match[2].toLowerCase(), match[1]);
  if (port === null || /[^a-z0-9.\-[\]:]/u.test(host)) return null;
  const protocol = match[1].startsWith('grpc') ? 'grpc' : match[1];
  const outside = publicHostname(host) && !nonNetworkHosts.test(host) || (outsideAddress(host) && protocol === 'http');
  return { coordinate: { kind: 'network', protocol, authority: `${host}:${port}` }, operation: protocol === 'grpc' ? null : normalisePath(match[3] || '/'), public: outside, named: publicHostname(host), scheme: match[1], path: match[3].replace(/\/$/u, ''), host, port };
}

/** The literal text of parts up to the first non-literal part; `rest` is null when something dynamic follows. */
function literalPrefix(parts) {
  let text = '', index = 0;
  for (; index < parts.length && parts[index].lit !== undefined; index += 1) text += parts[index].lit;
  return { text, rest: index < parts.length ? parts.slice(index) : [] };
}
/** The literal path a sink appends after a bound key, or null when it is built at run time. */
function appendedPath(parts) {
  const { text, rest } = literalPrefix(parts);
  if (rest.length) return null;
  return text.replace(/[?#].*$/u, '');
}

/**
 * What one endpoint at a sink is: a literal endpoint, a gap, or the
 * configuration keys it is read from (each with its form, the path the sink
 * appends, and the defaults the code and committed configuration give it).
 */
function classifyEndpoint(endpoint, context) {
  const { parts, form } = endpoint;
  const head = parts[0];
  if (!head) return null;
  if (head.remote) return { gap: { code: 'network-authority-from-remote-config', detail: `The endpoint is read at run time from ${head.remote}; the world cannot set it, so a call to it is refused and named as an escape.` } };
  if (head.compiled) return { gap: { code: 'network-binding-unbindable', detail: `The endpoint is compiled into the program from the build environment variable ${head.compiled}, so the world cannot set it at run time.` } };
  if (head.opaque) return null;
  if (head.lit !== undefined) {
    const { text, rest } = literalPrefix(parts);
    if (form === 'address' && !rest.length) { const endpointValue = literalEndpoint(text, 'address'); return endpointValue?.public ? { literal: endpointValue } : null; }
    const origin = /^(https?|grpcs?):\/\/$/u.exec(text);
    // `https://` + key: the key is the whole host only when what follows it starts a port, a path or nothing.
    if (origin && rest[0]?.cfg && (rest.length === 1 || (rest[1]?.lit !== undefined && /^(?::[0-9]{1,5})?(?:[/?#]|$)/u.test(rest[1].lit)))) {
      const port = /^:([0-9]{1,5})(?=\/|$)/u.exec(rest[1]?.lit ?? '');
      const suffix = appendedPath([{ lit: (rest[1]?.lit ?? '').slice(port ? port[0].length : 0) }, ...rest.slice(2)]);
      return keysOf(rest[0].cfg, { form: 'host', protocol: origin[1].startsWith('grpc') ? 'grpc' : origin[1], port: port ? Number(port[1]) : null, suffix }, context);
    }
    // `https://` + something + `.api.example.com`: a host built at run time under a literal domain, named for follow-ups.
    const domain = origin && rest.length > 1 && rest[1]?.lit !== undefined ? /^((?:\.[a-z0-9-]+){2,})(?=[:/?#]|$)/iu.exec(rest[1].lit) : null;
    if (domain) return { gap: { code: 'network-authority-dynamic', detail: `The ${origin[1]} endpoint builds its host at run time under *${domain[1].toLowerCase()}, so no source proves which host it calls.` } };
    const literal = literalEndpoint(text, 'url');
    // The authority is complete only when the literal goes on past it (a path) or nothing follows.
    if (!literal?.public || (rest.length && !/^[a-z]+:\/\/[^/?#]+[/?#]/u.test(text))) return null;
    // Something dynamic after the path (a query or fragment) leaves the path proven.
    const pathComplete = !rest.length || /[?#]/u.test(text.slice(text.indexOf('://') + 3));
    return { literal: { coordinate: literal.coordinate, operation: literal.coordinate.protocol === 'grpc' ? null : pathComplete ? literal.operation : '/*' } };
  }
  if (head.cfg) {
    const suffix = appendedPath(parts.slice(1));
    if (form === 'address') return keysOf(head.cfg, { form: 'host-port', protocol: 'grpc', port: null, suffix: null }, context);
    if (form === 'host-https' || form === 'host-http') return keysOf(head.cfg, { form: 'host', protocol: form.slice(5), port: null, suffix: null }, context);
    return keysOf(head.cfg, { form: 'url', protocol: null, port: null, suffix }, context);
  }
  return null;
}

/**
 * The environment keys a configuration read reaches. An environment variable
 * is itself; a Spring property is the variable its committed placeholder
 * names, else its relaxed-binding variable (`payments.base-url` →
 * `PAYMENTS_BASEURL`); a .NET key `A:B` is `A__B` when the host builder reads
 * the environment; a viper key is its `AutomaticEnv` variable. A property no
 * environment variable reaches is a gap.
 */
function keysOf(cfg, use, { frameworks, envValues, propertyValues, anchorAt, consumed }) {
  const fallback = (cfg.fallback ?? []).filter(value => value.parts.every(part => part.lit !== undefined)).map(value => ({ value: value.parts.map(part => part.lit).join(''), anchors: value.anchors.filter(item => item.line).map(item => anchorAt(item.path, item.line)).filter(item => item.sourceDigest) }));
  if (cfg.keyKind === 'property') consumed.add(`property ${propertyKey(cfg.key)}`);
  const binding = (key, extraDefaults = []) => {
    consumed.add(`env ${key}`);
    const anchors = [...fallback.flatMap(item => item.anchors), ...extraDefaults.map(item => item.anchor), ...(envValues.get(key) ?? []).map(item => item.anchor)];
    return { key, ...use, defaults: [...fallback.map(item => item.value), ...extraDefaults.map(item => item.value), ...(envValues.get(key) ?? []).map(item => item.value)], anchors, defaultAnchors: anchors };
  };
  const fileValues = cfg.keyKind === 'property' ? propertyValues.get(propertyKey(cfg.key)) ?? [] : [];
  const literalValues = fileValues.filter(item => !item.placeholder);
  if (cfg.keyKind === 'env') return { bindings: [binding(cfg.key)] };
  if (cfg.framework === 'spring' || cfg.framework === 'spring-unproven') {
    const placeholders = [...new Set(fileValues.filter(item => item.placeholder).map(item => item.placeholder.env))];
    if (placeholders.length === 1) return { bindings: [binding(placeholders[0], [...literalValues, ...fileValues.filter(item => item.placeholder?.default).map(item => ({ value: item.placeholder.default, anchor: item.anchor }))])].map(item => ({ ...item, anchors: [...item.anchors, ...fileValues.map(value => value.anchor)] })) };
    if (cfg.framework !== 'spring') return { gap: { code: 'network-binding-unbindable', detail: `The endpoint is the Spring property ${cfg.key}, but no Spring Boot application is proven, so no environment variable is known to reach it.` } };
    const relaxed = cfg.key.replace(/\[(\d+)\]/gu, '_$1_').replace(/\./gu, '_').replace(/-/gu, '').toUpperCase();
    return { bindings: [binding(relaxed, literalValues)] };
  }
  if (cfg.framework === 'dotnet') {
    if (!frameworks.dotnetEnvironment) return { gap: { code: 'network-binding-unbindable', detail: `The endpoint is the configuration key ${cfg.key}, but no host builder reading the environment (CreateBuilder, CreateDefaultBuilder, AddEnvironmentVariables) is proven.` } };
    const key = cfg.key.replace(/:/gu, '__');
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/u.test(key)) return { gap: { code: 'network-binding-unbindable', detail: `The configuration key ${cfg.key} has no environment variable name.` } };
    return { bindings: [binding(key, literalValues)] };
  }
  if (cfg.framework === 'viper') {
    const viper = frameworks.viper;
    if (!viper || (cfg.key.includes('.') && !viper.replacesDots)) return { gap: { code: 'network-binding-unbindable', detail: `The endpoint is the viper key ${cfg.key}, but no AutomaticEnv binding that reaches it is proven.` } };
    const key = `${viper.prefix ? `${viper.prefix.toUpperCase()}_` : ''}${cfg.key.toUpperCase().replace(/\./gu, '_')}`;
    return /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u.test(key) ? { bindings: [binding(key, literalValues)] } : null;
  }
  return null;
}

/**
 * The authority one bound key names and the value the world sets it to: its
 * one public default when the code and configuration agree on one, else a
 * world-owned name under NETWORK_BINDING_DOMAIN.
 */
function bindingTarget(key, uses) {
  const form = uses[0].form;
  const protocols = new Set(uses.map(use => use.protocol).filter(Boolean));
  const defaults = [...new Set(uses.flatMap(use => use.defaults))].map(value => {
    if (form === 'url') return literalEndpoint(value, 'url');
    if (form === 'host-port') return literalEndpoint(value, 'address');
    const host = value.trim().toLowerCase();
    return (publicHostname(host) || outsideAddress(host)) ? { host, public: true, named: publicHostname(host) } : null;
  }).filter(Boolean);
  for (const item of defaults) if (form === 'url') protocols.add(item.coordinate.protocol);
  if (protocols.size > 1) return { gap: `The source uses ${key} as an endpoint of more than one protocol (${[...protocols].sort().join(', ')}), so no one value of it names one authority.` };
  const named = defaults.filter(item => item.public && item.named !== false);
  const authorities = new Set(named.map(item => item.coordinate?.authority ?? item.host));
  const protocol = [...protocols][0] ?? (form === 'host-port' ? 'grpc' : 'https');
  const port = uses.find(use => use.port)?.port ?? null;
  if (authorities.size === 1) {
    const chosen = named[0];
    if (form === 'url') {
      const [host, actualPort] = chosen.coordinate.authority.split(/:(?=\d+$)/u);
      const defaultPort = protocol === 'http' ? '80' : '443';
      return { coordinate: chosen.coordinate, value: `${chosen.scheme === 'grpcs' || chosen.scheme === 'grpc' ? 'https' : chosen.scheme}://${host}${actualPort === defaultPort ? '' : `:${actualPort}`}${chosen.path}`, basePath: chosen.path };
    }
    if (form === 'host-port') return { coordinate: chosen.coordinate, value: chosen.coordinate.authority, basePath: '' };
    return { coordinate: { kind: 'network', protocol, authority: `${chosen.host}:${port ?? (protocol === 'http' ? 80 : 443)}` }, value: chosen.host, basePath: '' };
  }
  const name = `${bindingLabel(key)}.${NETWORK_BINDING_DOMAIN}`;
  const effectivePort = port ?? (protocol === 'http' ? 80 : 443);
  const coordinate = { kind: 'network', protocol, authority: `${name}:${effectivePort}` };
  const value = form === 'url' ? `${protocol === 'grpc' ? 'https' : protocol}://${name}` : form === 'host-port' ? `${name}:${effectivePort}` : name;
  networkBindingAuthority(value, protocol);
  return { coordinate, value, basePath: '' };
}

/** A DNS label for a key: `PAYMENTS_URL` → `payments-url`, long or unusual keys suffixed by a digest. */
function bindingLabel(key) {
  const plain = key.toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^-+|-+$/gu, '') || 'key';
  return plain.length > 40 ? `${plain.slice(0, 40).replace(/-+$/u, '')}-${sha(key).slice(7, 13)}` : plain;
}

/** The operation a bound use proves: the default's path and the path the sink appends, or `/*`. */
function operationOf(basePath, suffix, protocol) {
  if (protocol === 'grpc' || protocol === 'tls') return null;
  // Nothing appended: a client base or a whole URL, whose requests the source does not spell out.
  if (suffix === null || suffix === undefined || suffix === '') return '/*';
  const path = `${basePath}${suffix}`.replace(/[?#].*$/u, '');
  if (/[{}$]/u.test(path) || formatVerb.test(path)) return '/*';
  return normalisePath(path.startsWith('/') || !path ? path : `/${path}`);
}

/** Facts about the frameworks a repository uses that decide how a property reaches the environment. */
function frameworkFacts(buildFiles, texts) {
  const read = path => texts.get(path) ?? '';
  const buildText = buildFiles.map(read).join('\n');
  const sources = [...texts.keys()];
  const any = (pattern, filter) => sources.some(path => (!filter || filter.test(path)) && pattern.test(read(path)));
  const goViper = sources.filter(path => path.endsWith('.go')).map(read).join('\n');
  const prefix = /SetEnvPrefix\(\s*"([A-Za-z0-9_]+)"\s*\)/u.exec(goViper)?.[1] ?? null;
  return {
    spring: any(/@SpringBootApplication\b|org\.springframework\.boot\b/u, /\.(?:java|kt|kts|groovy)$/u) || /spring-boot/u.test(buildText),
    dotnetEnvironment: any(/\bWebApplication\.Create(?:Slim)?Builder\b|\bHost\.Create(?:Default|Application)Builder\b|\bWebHost\.CreateDefaultBuilder\b|\.AddEnvironmentVariables\s*\(/u, /\.cs$/u),
    viper: /\bAutomaticEnv\s*\(\s*\)/u.test(goViper) ? { prefix, replacesDots: /SetEnvKeyReplacer\(\s*strings\.NewReplacer\(\s*"\."\s*,\s*"_"/u.test(goViper) } : null,
  };
}

/**
 * The line with each string interpolation (`${…}`, `#{…}`, and `{…}` in
 * f-strings and C# `$"…"`) replaced by `${}`, followed by the code inside
 * each interpolation, so a quoted string inside an interpolation neither
 * hides the literal around it nor the literals within it.
 */
function interpolationSegments(line) {
  if (!/[$#]\{|(?:[fF]|\$@?|@\$)["'{]/u.test(line)) return [line];
  const inner = [], replaced = [];
  // Scans code from `at` to its unmatched `}` (or the end); returns that index.
  const code = (at, top) => {
    for (let depth = 0; at < line.length; at += 1) {
      const char = line[at];
      if (char === '"' || char === "'" || char === '`') at = string(at, top) - 1;
      else if (char === '{') depth += 1;
      else if (char === '}') { if (!depth) return at; depth -= 1; }
    }
    return line.length;
  };
  // Scans the string opening at `at`; returns the index after it.
  const string = (at, top) => {
    const quote = line[at], braces = /(?:[fF][rRbB]?|[rRbB][fF]|\$@?|@\$)$/u.test(line.slice(Math.max(0, at - 2), at));
    for (at += 1; at < line.length && line[at] !== quote; at += 1) {
      if (line[at] === '\\') { at += 1; continue; }
      if (braces && line.startsWith('{{', at)) { at += 1; continue; }
      const open = line.startsWith('${', at) || line.startsWith('#{', at) ? 2 : braces && line[at] === '{' ? 1 : 0;
      if (!open) continue;
      const close = code(at + open, false);
      if (close >= line.length) return line.length;
      if (top) { replaced.push([at, close + 1]); inner.push(line.slice(at + open, close)); }
      at = close;
    }
    return at + 1;
  };
  for (let at = 0; at < line.length; at += 1) if (line[at] === '"' || line[at] === "'" || line[at] === '`') at = string(at, true) - 1;
  let flat = '', from = 0;
  for (const [start, stop] of replaced) { flat += `${line.slice(from, start)}\${}`; from = stop; }
  return [flat + line.slice(from), ...inner.flatMap(interpolationSegments)];
}
function splitAuthority(authority, scheme) {
  const at = authority.lastIndexOf('@');
  const bare = at >= 0 ? authority.slice(at + 1) : authority;
  const match = /^(\[[0-9a-f:.]+\]|[^:]+)(?::([0-9]{1,5}))?$/iu.exec(bare);
  if (!match) return [bare, null];
  const port = match[2] === undefined ? (Object.hasOwn(TLS_SCHEMES, scheme) ? TLS_SCHEMES[scheme] : scheme === 'http' ? 80 : 443) : Number(match[2]);
  if (port === null) return [match[1], null];
  return [match[1], port >= 1 && port <= 65535 ? port : null];
}
function normalisePath(path) {
  const clean = path.replace(/\/{2,}/gu, '/').replace(/(.)\/$/u, '$1');
  if (clean === '/' || clean === '') return '/*';
  return clean.length > 128 ? clean.slice(0, 128) : clean;
}
function protoMethods(text) {
  const withoutComments = text.replace(/\/\*[\s\S]*?\*\//gu, '').replace(/\/\/[^\n]*/gu, '');
  const pkg = /\bpackage\s+([A-Za-z_][\w.]*)\s*;/u.exec(withoutComments)?.[1];
  const methods = [];
  for (const service of withoutComments.matchAll(/\bservice\s+([A-Za-z_]\w*)\s*\{([\s\S]*?)\n\}/gu))
    for (const rpc of service[2].matchAll(/\brpc\s+([A-Za-z_]\w*)\s*\(/gu)) methods.push(`/${pkg ? `${pkg}.` : ''}${service[1]}/${rpc[1]}`);
  return methods;
}
