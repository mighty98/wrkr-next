import {rubyProcfileEntry} from '@thewrkr/worlds-intake/ruby/ruby-entrypoint';
import { composerLock } from '@thewrkr/worlds-intake/core/composer-lock';
/**
 * Repository-first intake compiler.  The developer-facing contract is an
 * absolute local repository path and an immutable Git commit.  It reads only
 * blobs from that commit: neither the working tree nor a pre-authored Pack,
 * Docker image, or Compose file is a required input.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { digest } from '@thewrkr/worlds-store/core/persistence';
import { classifyUnmodelledProtocolDependency } from '@thewrkr/worlds-boundary/core/unmodelled-protocol';

export const REPOSITORY_DISCOVERY_VERSION = 7;
const maxBlobBytes = 1024 * 1024;
// A monorepo can legitimately contain generated-but-tracked source trees. The
// compiler only reads selected evidence blobs; this limit bounds path metadata,
// not application size.
const maxFiles = 200_000;
const textFiles = new Set(['package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'yarn.lock', 'poetry.lock', 'uv.lock', 'Pipfile.lock', 'requirements.txt', 'pyproject.toml', 'Pipfile', 'go.mod', 'go.sum', 'Cargo.toml', 'Cargo.lock', 'pom.xml', 'compose.yaml', 'compose.yml', 'docker-compose.yml', 'docker-compose.yaml', 'composer.json', 'composer.lock', 'Gemfile', 'Gemfile.lock', 'app.rb', 'build.gradle', 'build.gradle.kts', 'mix.exs', 'Package.swift', 'firebase.json', 'global.json', 'packages.lock.json']);
textFiles.add('Procfile');
textFiles.add('setup.py');
textFiles.add('__main__.py');
const infrastructureNames = new Set(['Dockerfile', 'dockerfile']);

export class DiscoveryRefusal extends Error {
  constructor(code, message, evidence = []) { super(message); this.name = 'DiscoveryRefusal'; this.code = code; this.evidence = evidence; }
  toJSON() { return { kind: 'RepositoryDiscoveryRefusal', version: REPOSITORY_DISCOVERY_VERSION, status: 'refused', code: this.code, message: this.message, evidence: this.evidence }; }
}

function run(repository, args, maxBuffer = 32 * 1024 * 1024) {
  try { return execFileSync('git', ['-C', repository, ...args], { encoding: 'utf8', maxBuffer, stdio: ['ignore', 'pipe', 'pipe'] }); }
  catch (error) { throw new DiscoveryRefusal('INVALID_REPOSITORY_OR_COMMIT', 'Repository path must be a readable Git repository with the requested pinned commit', [{ kind: 'git', detail: String(error.stderr || error.message).trim().slice(0, 300) }]); }
}
function blob(repository, commit, file) {
  const size = Number(run(repository, ['cat-file', '-s', `${commit}:${file}`]).trim());
  if (!Number.isSafeInteger(size) || size < 0) throw new DiscoveryRefusal('DISCOVERY_BLOB_SIZE_UNREADABLE', 'Pinned repository evidence size could not be read', [{ path: file }]);
  // Lockfiles can be very large in legitimate monorepos.  They remain pinned
  // evidence, but discovery must not parse or load them just to discover the
  // application's runtime topology.
  if (size > maxBlobBytes) return { value: null, size, skipped: 'too-large' };
  let value;
  try { value = execFileSync('git', ['-C', repository, 'show', `${commit}:${file}`], { encoding: 'buffer', maxBuffer: maxBlobBytes + 64 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }); }
  catch (error) { throw new DiscoveryRefusal('DISCOVERY_BLOB_UNREADABLE', 'Pinned repository evidence blob could not be read', [{ path: file, detail: String(error.stderr || error.message).trim().slice(0, 300) }]); }
  if (value.length > maxBlobBytes) return { value: null, size: value.length, skipped: 'too-large' };
  if (value.includes(0)) throw new DiscoveryRefusal('DISCOVERY_BINARY_EVIDENCE', 'Discovery refuses binary manifest evidence', [{ path: file }]);
  return { value: value.toString('utf8'), size };
}
function manifestBlobs(repository, commit, files) {
  const result = new Map();
  const maxBatchBytes = 8 * 1024 * 1024;
  const maxBatchFiles = 512;
  for (let start = 0; start < files.length; start += maxBatchFiles) {
    const group = files.slice(start, start + maxBatchFiles);
    // Git's cat-file batch protocol is line-delimited. Preserve the exact
    // single-object path for unusual but valid Git names containing newlines.
    const regular = group.filter(file => !/[\r\n]/.test(file));
    for (const file of group) if (/[\r\n]/.test(file)) result.set(file, blob(repository, commit, file));
    if (!regular.length) continue;
    const specs = regular.map(file => `${commit}:${file}`);
    const checked = spawnSync('git', ['-C', repository, 'cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)'], {
      input: `${specs.join('\n')}\n`, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024,
    });
    if (checked.status !== 0 || checked.error) {
      for (const file of regular) result.set(file, blob(repository, commit, file));
      continue;
    }
    const lines = checked.stdout.split('\n');
    const pending = [];
    const flush = () => {
      if (!pending.length) return;
      const read = spawnSync('git', ['-C', repository, 'cat-file', '--batch'], {
        input: Buffer.from(`${pending.map(item => item.oid).join('\n')}\n`),
        maxBuffer: maxBatchBytes + pending.length * 128 + 1024 * 1024,
      });
      if (read.status !== 0 || read.error || !Buffer.isBuffer(read.stdout)) {
        for (const item of pending) result.set(item.file, blob(repository, commit, item.file));
      } else {
        let offset = 0;
        for (const item of pending) {
          const end = read.stdout.indexOf(10, offset);
          const header = end < 0 ? '' : read.stdout.subarray(offset, end).toString('utf8');
          const match = /^([0-9a-f]{40,64}) blob (\d+)$/.exec(header);
          if (!match || match[1] !== item.oid || Number(match[2]) !== item.size || end + 1 + item.size >= read.stdout.length) {
            result.set(item.file, blob(repository, commit, item.file));
            continue;
          }
          const value = read.stdout.subarray(end + 1, end + 1 + item.size);
          offset = end + 1 + item.size + 1;
          if (read.stdout[offset - 1] !== 10) {
            result.set(item.file, blob(repository, commit, item.file));
            continue;
          }
          if (value.includes(0)) throw new DiscoveryRefusal('DISCOVERY_BINARY_EVIDENCE', 'Discovery refuses binary manifest evidence', [{ path: item.file }]);
          result.set(item.file, { value: value.toString('utf8'), size: item.size });
        }
      }
      pending.length = 0;
    };
    let pendingBytes = 0;
    for (let i = 0; i < regular.length; i += 1) {
      const match = /^([0-9a-f]{40,64}) blob (\d+)$/.exec(lines[i] ?? '');
      const size = Number(match?.[2]);
      const file = regular[i];
      if (!match || !Number.isSafeInteger(size) || size < 0) {
        result.set(file, blob(repository, commit, file));
      } else if (size > maxBlobBytes) {
        result.set(file, { value: null, size, skipped: 'too-large' });
      } else {
        if (pendingBytes + size > maxBatchBytes) { flush(); pendingBytes = 0; }
        pending.push({ file, oid: match[1], size });
        pendingBytes += size;
      }
    }
    flush();
  }
  return new Map(files.map(file => [file, result.get(file)]));
}
function boundedTextBlobs(repository, commit, files, maxTotalBytes = 16 * 1024 * 1024) {
  // `git show` once per source file made a repository-only admission pass
  // process-bound rather than evidence-bound.  First ask Git for all sizes in
  // one batch, then read a deterministic byte-bounded prefix in one batch.
  // This is deliberately separate from manifest parsing: generic source is
  // supplementary evidence and must never make intake unbounded.
  const specs = files.map(file => `${commit}:${file}`);
  const checked = spawnSync('git', ['-C', repository, 'cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)'], { input: `${specs.join('\n')}\n`, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
  if (checked.status !== 0) return { values: new Map(), selected: 0, eligible: files.length, bytes: 0, capped: files.length > 0 };
  let total = 0, selected = [];
  for (let index = 0; index < files.length; index += 1) {
    const [, type, rawSize] = /^\S+\s+(\S+)\s+(\d+)$/.exec(checked.stdout.split('\n')[index] ?? '') ?? [];
    const size = Number(rawSize);
    if (type !== 'blob' || !Number.isSafeInteger(size) || size > maxBlobBytes || total + size > maxTotalBytes) continue;
    selected.push({ file: files[index], spec: specs[index], size }); total += size;
  }
  if (!selected.length) return { values: new Map(), selected: 0, eligible: files.length, bytes: 0, capped: files.length > 0 };
  const read = spawnSync('git', ['-C', repository, 'cat-file', '--batch'], { input: Buffer.from(`${selected.map(item => item.spec).join('\n')}\n`), maxBuffer: maxTotalBytes + selected.length * 128 + 1024 * 1024 });
  if (read.status !== 0 || !Buffer.isBuffer(read.stdout)) return { values: new Map(), selected: 0, eligible: files.length, bytes: 0, capped: files.length > 0 };
  const values = new Map(); let offset = 0;
  for (const item of selected) {
    const end = read.stdout.indexOf(10, offset);
    if (end < 0) break;
    const header = read.stdout.subarray(offset, end).toString('utf8'); offset = end + 1;
    const match = /^\S+\s+blob\s+(\d+)$/.exec(header); const size = Number(match?.[1]);
    if (!Number.isSafeInteger(size) || offset + size > read.stdout.length) break;
    const value = read.stdout.subarray(offset, offset + size); offset += size + 1;
    if (!value.includes(0)) values.set(item.file, value.toString('utf8'));
  }
  return { values, selected: selected.length, eligible: files.length, bytes: total, capped: selected.length < files.length };
}
function sha(value) { return `sha256:${createHash('sha256').update(value).digest('hex')}`; }
function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map(k => [k, stable(value[k])]));
}
function sortBy(value, field = 'id') { return value.sort((a, b) => String(a[field]).localeCompare(String(b[field]))); }
function sensitive(value) { return /(?:password|passwd|secret|api[_-]?key|token)\s*=|:\/\/[^/\s:@]+:[^@\s]+@|authorization\s*:/i.test(value); }
function safeValue(value) { return sensitive(value) ? { redacted: true, digest: sha(value) } : { value }; }
function commandEvidence(file, command, kind) { return { kind, ...safeValue(command), evidence: [{ path: file }] }; }
function pathIsCandidate(file) { return textFiles.has(path.posix.basename(file)) || /\.(?:csproj|fsproj)$/i.test(file) || file === 'src/main/java/Main.java' || infrastructureNames.has(path.posix.basename(file)) || /(^|\/)(Dockerfile[^/]*)$/.test(file) || /(^|\/)(?:k8s|kubernetes|deploy|manifests)\/.+\.(?:ya?ml|json)$/i.test(file); }
function literalNodeEntry(command) { const match = /^node\s+(?:--[A-Za-z0-9-]+\s+)*([A-Za-z0-9._/-]+\.(?:mjs|cjs|js))(?:\s+--[A-Za-z][A-Za-z0-9-]*(?:=[A-Za-z0-9._/-]+)?)*$/.exec(command ?? ''); return match?.[1] && !path.posix.isAbsolute(match[1]) && !match[1].split('/').includes('..') ? match[1] : null; }
function literalNodeModuleEntry(value) { return typeof value === 'string' && /^[A-Za-z0-9._/-]+\.(?:mjs|cjs|js)$/.test(value) && !path.posix.isAbsolute(value) && !value.split('/').includes('..') ? value : null; }
const nodeSourceFile = file => /\.(?:[cm]?js|jsx|tsx?|mts|cts)$/i.test(file);

// Static Node dependency evidence must be rooted in a declared executable,
// not in every JavaScript-looking blob in a repository.  Test fixtures,
// release scripts and vendored browser bundles frequently contain real URLs
// which are not dependencies of the selected application process.  Follow a
// small, deterministic local-import closure instead. Package imports remain
// runtime-classification work; the wrkr never pretends their internals are
// source owned by the repository.
function nodeExecutableSourceClosure(repository, commit, entries, roots) {
  const available = new Set(entries.filter(nodeSourceFile));
  const queue = [...new Set(roots.filter(file => available.has(file)))].sort();
  const seen = new Set(), selected = [];
  let bytes = 0;
  let incomplete = false;
  const maxFiles = 256, maxBytes = 4 * 1024 * 1024;
  const resolve = (from, request) => {
    if (!request.startsWith('.')) return [];
    const base = path.posix.normalize(path.posix.join(path.posix.dirname(from), request));
    if (base.startsWith('../') || path.posix.isAbsolute(base)) return [];
    const choices = nodeSourceFile(base) ? [base] : [base, ...['.mjs','.cjs','.js','.mts','.cts','.ts','.tsx','.jsx'].map(ext => `${base}${ext}`), ...['index.mjs','index.cjs','index.js','index.mts','index.cts','index.ts','index.tsx','index.jsx'].map(name => `${base}/${name}`)];
    return choices.filter(file => available.has(file));
  };
  while (queue.length && selected.length < maxFiles && bytes < maxBytes) {
    const file = queue.shift(); if (seen.has(file)) continue; seen.add(file);
    let item; try { item = blob(repository, commit, file); } catch { incomplete = true; continue; }
    if (item.value === null || bytes + Buffer.byteLength(item.value) > maxBytes) { incomplete = true; continue; }
    bytes += Buffer.byteLength(item.value); selected.push(file);
    const localImports = new Set();
    for (const match of item.value.matchAll(/(?:\bimport\s+(?:[^'";]+?\s+from\s+)?|\bexport\s+[^'";]*?\s+from\s+|\brequire\s*\(|\bimport\s*\()\s*['"]([^'"]+)['"]/g)) localImports.add(match[1]);
    for (const request of [...localImports].sort()) for (const next of resolve(file, request)) if (!seen.has(next)) queue.push(next);
    queue.sort();
  }
  return Object.freeze({files:selected.sort(),capped:incomplete||queue.some(file=>!seen.has(file)),bytes});
}
// A boundary can be redirected without developer configuration only when the
// source itself proves the endpoint and trust switches. This recognizes the
// common environment access forms across supported runtimes, but deliberately
// emits nothing when a file offers competing candidates.
function staticProtocolEnvironmentBinding(source) {
  const names = new Set();
  for (const match of source.matchAll(/\b(?:process\.env\.([A-Za-z_][A-Za-z0-9_]*)|os\.environ\s*\[\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]\s*\]|(?:os\.)?(?:getenv|Getenv)\s*\(\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]\s*\)|Environment\.GetEnvironmentVariable\s*\(\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]\s*\)|System\.getenv\s*\(\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]\s*\)|env::var\s*\(\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]\s*\)|ENV\s*\[\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]\s*\])/g)) names.add(match[1] ?? match[2] ?? match[3] ?? match[4] ?? match[5] ?? match[6] ?? match[7]);
  const endpoint = [...names].filter(name => /(?:endpoint|base_?url|service_?url|host|origin)$/i.test(name));
  const trust = [...names].filter(name => /(?:ssl_?cert_?file|cert_?file|ca_?(?:file|bundle)|trust_?(?:store|file)|requests_?ca_?bundle|node_?extra_?ca_?certs)$/i.test(name));
  if (endpoint.length !== 1 || trust.length !== 1) return null;
  return Object.freeze({configurationKey: endpoint[0], trustKey: trust[0], confidence: 'source-literal-unique'});
}
function staticNodeProviderEvidence(repository, commit, entries, boundaries) {
  // This is deliberately literal-only. Variables, interpolated URLs, SDK
  // internals and arbitrary source trees remain discovery-required rather than
  // becoming invented contracts.
  for (const file of [...new Set(entries)].sort()) {
    let item; try { item = blob(repository, commit, file); } catch { continue; }
    if (item.value === null) continue;
    const source = item.value;
    for (const match of source.matchAll(/(?:fetch|axios\.(?:get|post|put|patch|delete))\s*\(\s*['"]https:\/\/([^/'"]+)(\/[^'"?\s]*)?/g)) {
      // Each literal HTTPS host is its own source-proven boundary. No provider
      // catalog participates in discovery, so an unknown host cannot vanish
      // merely because it was not preconfigured by the engine.
      const target = match[1].toLowerCase();
      const endpoint = match[2] || '/'; const before = source.slice(Math.max(0, match.index - 120), match.index + match[0].length + 160);
      const axiosMethod = /axios\.get\s*\(/.test(match[0]) ? 'GET' : /axios\.post\s*\(/.test(match[0]) ? 'POST' : /axios\.put\s*\(/.test(match[0]) ? 'PUT' : /axios\.patch\s*\(/.test(match[0]) ? 'PATCH' : /axios\.delete\s*\(/.test(match[0]) ? 'DELETE' : null;
      const fetchCall = /^fetch\s*\(/.test(match[0]);
      const literalMethod = /method\s*:\s*['"](GET|POST|PUT|PATCH|DELETE)['"]/.exec(before)?.[1] ?? null;
      // Fetch defaults to GET only when no method field is present. A dynamic
      // method keeps the provider origin but cannot name an operation.
      const method = axiosMethod ?? (fetchCall ? (literalMethod ?? (/\bmethod\s*:/i.test(before) ? null : 'GET')) : literalMethod);
      const runtimeBinding = staticProtocolEnvironmentBinding(source);
      const evidence = { path: file, digest: sha(source), origin: `https://${match[1]}`, pathTemplate: endpoint, ...(method ? { method } : {}), ...(runtimeBinding ? {runtimeBinding} : {}) };
      boundaries.push({ id: `static-provider:${file}:${target}:${sha(`${endpoint}:${method ?? 'origin'}`).slice(7,19)}`, kind: method ? 'third-party-api-request' : 'third-party-api-origin', target, confidence: method ? 'high' : 'medium', evidence: [evidence], semantics: method ? 'static-literal-http-request' : 'static-literal-http-origin' });
    }
    // A source-declared endpoint override with a literal fallback is equally
    // redirectable.  The fallback names the exact authority while the unique
    // environment binding tells the world composer how to replace it.  This
    // covers the common `SERVICE_URL ?? "https://api.example"` pattern
    // without treating arbitrary interpolation as a dependency contract.
    for (const declaration of source.matchAll(/\b(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*process\.env\.([A-Za-z_][A-Za-z0-9_]*)\s*\?\?\s*['"]https:\/\/([^/'"]+)['"]/g)) {
      const variable = declaration[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const calls = new RegExp(`\\bfetch\\s*\\(\\s*\\x60\\$\\{${variable}\\}((?:\\/[^\\x60?\\s]*)?)`, 'g');
      for (const call of source.matchAll(calls)) {
        const host = declaration[3].toLowerCase(), endpoint = call[1] || '/', target = host, runtimeBinding = staticProtocolEnvironmentBinding(source);
        if (!runtimeBinding || runtimeBinding.configurationKey !== declaration[2]) continue;
        const evidence = {path: file, digest: sha(source), origin: `https://${declaration[3]}`, pathTemplate: endpoint, method: 'GET', runtimeBinding};
        boundaries.push({id: `static-provider-env:${file}:${target}:${sha(`${endpoint}:GET:${declaration[2]}`).slice(7,19)}`, kind: 'third-party-api-request', target, confidence: 'high', evidence: [evidence], semantics: 'static-literal-http-request'});
      }
    }
    // A locally-created Axios client is still a literal operation when both
    // its base URL and its method/path are literals.  Do not follow imports or
    // infer arbitrary wrappers: this narrow case remains source-verifiable.
    for (const created of source.matchAll(/\b(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*axios\.create\s*\(\s*\{[\s\S]{0,240}?\bbaseURL\s*:\s*['"]https:\/\/([^/'"\s]+)['"][\s\S]{0,240}?\}\s*\)/g)) {
      const variable=created[1].replace(/[.*+?^${}()|[\]\\]/g,'\\$&'), calls=new RegExp(`\\b${variable}\\.(get|post|put|patch|delete)\\s*\\(\\s*['"](\\/[^'"?\\s]*)?`,'g');
      for(const call of source.slice(created.index+created[0].length).matchAll(calls)) { const method=call[1].toUpperCase(), endpoint=call[2]||'/', target=created[2].toLowerCase(), runtimeBinding=staticProtocolEnvironmentBinding(source), evidence={path:file,digest:sha(source),origin:`https://${created[2]}`,pathTemplate:endpoint,method,...(runtimeBinding?{runtimeBinding}:{})}; boundaries.push({id:`static-provider-wrapper:${file}:${target}:${sha(`${endpoint}:${method}`).slice(7,19)}`,kind:'third-party-api-request',target,confidence:'high',evidence:[evidence],semantics:'static-literal-http-request'}); }
    }
    // A literal WebSocket endpoint is dependency evidence, but it has no
    // inferred request/response semantics. Preserve the endpoint as an
    // explicit boundary so admission requires a supplied model, recording, or
    // canary rather than silently treating a long-lived protocol as HTTP.
    for (const match of source.matchAll(/\bnew\s+WebSocket\s*\(\s*['"]wss:\/\/([^/'"]+)(\/[^'"?\s]*)?/g)) {
      const host = match[1].toLowerCase(), target = host, endpoint = match[2] || '/';
      boundaries.push({ id: `static-websocket:${file}:${target}:${sha(endpoint).slice(7,19)}`, kind: 'third-party-websocket-request', target, confidence: 'high', evidence: [{ path: file, digest: sha(source), origin: `wss://${match[1]}`, pathTemplate: endpoint }], semantics: 'static-literal-websocket-request' });
    }
    // A statically identified provider origin used through interpolation is
    // meaningful discovery evidence, but not enough to infer an operation.
    // Preserve it as an explicit unresolved boundary so callers schedule
    // discovery rather than silently treating an SDK-like request as absent.
    for (const declaration of source.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*['"]https:\/\/([^/'"]+)['"]/g)) {
      const target = declaration[2].toLowerCase();
      const variable = declaration[1];
      const dynamicUse = new RegExp(`(?:fetch|axios\\.(?:get|post|put|patch|delete))\\s*\\(\\s*\\x60[^\\x60]*\\$\\{${variable}\\}`, 'm').test(source);
      if (!dynamicUse) continue;
      boundaries.push({ id: `dynamic-provider:${file}:${target}:${sha(variable).slice(7,19)}`, kind: 'third-party-api-request', target, confidence: 'medium', evidence: [{ path: file, digest: sha(source), origin: `https://${declaration[2]}`, variable }], semantics: 'static-dynamic-http-request' });
    }
    // Node's HTTP/2 core can speak many protocols.  Classify it as gRPC only
    // when the call itself carries the literal gRPC media type, authority, and
    // method.  This preserves a real protocol boundary without inventing any
    // protobuf schema or state semantics.
    for (const call of source.matchAll(/\b[A-Za-z_$][\w$]*\.request\s*\(\s*\{([\s\S]{0,2048}?)\}\s*\)/g)) {
      const headers = call[1];
      if (!/['"]content-type['"]\s*:\s*['"]application\/grpc(?:[-+][^'"]*)?['"]/i.test(headers)) continue;
      const pathMatch = /['"]:path['"]\s*:\s*['"](\/[A-Za-z][A-Za-z0-9_.]*(?:\/[A-Za-z][A-Za-z0-9_]*)?)['"]/.exec(headers);
      const authorityMatch = /['"]:authority['"]\s*:\s*['"]([A-Za-z0-9.-]+)['"]/.exec(headers);
      if (!pathMatch || !authorityMatch) continue;
      const target = authorityMatch[1].toLowerCase();
      const runtimeBinding = staticProtocolEnvironmentBinding(source);
      boundaries.push({ id: `static-grpc:${file}:${target}:${sha(`${pathMatch[1]}:${authorityMatch[1]}`).slice(7,19)}`, kind: 'unmodelled-protocol-boundary', protocol: 'grpc', target, confidence: 'high', evidence: [{ path: file, digest: sha(source), authority: target, method: pathMatch[1], ...(runtimeBinding ? {runtimeBinding} : {}) }], semantics: 'static-literal-grpc-request' });
    }
  }
}
function literalHttpMethod(source, offset) {
  // A language-neutral origin is weaker than a request. Upgrade only when the
  // enclosing lexical call itself states a literal HTTP verb; never guess from
  // an SDK name or a URL path.
  const before = source.slice(Math.max(0, offset - 320), offset);
  const after = source.slice(offset, Math.min(source.length, offset + 320));
  const direct = /(?:^|[^A-Za-z0-9_])(?:requests|httpx|axios|http)\.(get|post|put|patch|delete)\s*\([^()]{0,240}$/i.exec(before)?.[1];
  if (direct) return direct.toUpperCase();
  if (/\bfetch\s*\([^()]{0,240}$/i.test(before)) {
    const declared = /\bmethod\s*:\s*["'](GET|POST|PUT|PATCH|DELETE)["']/i.exec(after)?.[1];
    // An explicit but dynamic `method:` cannot be reduced to GET.  Absence of
    // that field is the documented fetch default; anything else stays origin-only.
    if (!declared && /\bmethod\s*:/i.test(after)) return null;
    return (declared ?? 'GET').toUpperCase();
  }
  // Go commonly supplies the verb before the URL. A literal method is enough
  // to identify an HTTP operation only when the URL occurs in that same
  // constructor call. Plain URLs in comments, documentation, fixtures, and
  // bundled browser assets are deliberately not dependency evidence.
  const goConstructor = /\bhttp\.NewRequest(?:WithContext)?\s*\(\s*[^,]{0,160},\s*["'](GET|POST|PUT|PATCH|DELETE)["']\s*,\s*["'][^"']*$/i.exec(before)?.[1];
  if (goConstructor) return goConstructor.toUpperCase();
  const goShortcut = /\bhttp\.(Get|Post|PostForm)\s*\(\s*["'][^"']*$/i.exec(before)?.[1];
  if (goShortcut) return goShortcut === 'PostForm' ? 'POST' : goShortcut.toUpperCase();
  return null;
}
function staticExternalOriginEvidence(repository, commit, entries, boundaries, uncertainties) {
  // This supplements the precise Node call parser above.  It is deliberately
  // origin-only: any language can reveal a literal provider URL, but only an
  // adapter or runtime trace can establish its operation semantics.
  const limit = 512, selected = [...new Set(entries)].sort().slice(0, limit);
  const batch = boundedTextBlobs(repository, commit, selected);
  if (entries.length > limit || batch.capped) uncertainties.push({ code: 'STATIC_PROVIDER_SOURCE_SCAN_CAPPED', message: 'External-origin scan examined a deterministic file and byte bounded subset; runtime observation remains required for complete boundary closure', evidence: [{ scannedFiles: batch.selected, eligibleFiles: entries.length, scannedBytes: batch.bytes }] });
  for (const [file, source] of batch.values) {
    for (const match of source.matchAll(/https:\/\/([^/'"\s]+)(\/[^'"?\s]*)?/g)) {
      const target=match[1].toLowerCase();
      const endpoint=match[2] || '/', method=literalHttpMethod(source, match.index ?? 0);
      // A URL literal alone describes content, not an external dependency.
      // Emitting an obligation for it would make comments and static assets
      // contaminate the causal graph. The runtime sensor covers operations
      // whose source shape is outside these deliberately narrow parsers.
      if (!method) continue;
      const runtimeBinding=staticProtocolEnvironmentBinding(source);
      const evidence={path:file,digest:sha(source),origin:`https://${match[1]}`,pathTemplate:endpoint,...(method?{method}:{}),...(runtimeBinding?{runtimeBinding}:{})};
      boundaries.push({ id:`static-provider-origin:${file}:${target}:${sha(`${method ?? 'origin'}:${endpoint}`).slice(7,19)}`, kind:method?'third-party-api-client':'third-party-api-origin', target, confidence:method?'high':'medium', evidence:[evidence], semantics:method?'static-literal-http-request':'static-literal-http-origin' });
    }
    // WebSocket construction is language-neutral source evidence. Unlike a
    // plain URL literal, the constructor proves an outbound protocol boundary
    // while deliberately leaving message semantics for measured observation.
    for (const match of source.matchAll(/\bnew\s+WebSocket\s*\(\s*['"]wss:\/\/([^/'"]+)(\/[^'"?\s]*)?/g)) {
      const target = match[1].toLowerCase(), endpoint = match[2] || '/';
      boundaries.push({ id: `static-websocket:${file}:${target}:${sha(endpoint).slice(7,19)}`, kind: 'third-party-websocket-request', target, confidence: 'high', evidence: [{ path: file, digest: sha(source), origin: `wss://${match[1]}`, pathTemplate: endpoint }], semantics: 'static-literal-websocket-request' });
    }
    // A raw TLS socket with a literal SNI is a real outbound boundary even
    // when its higher protocol is proprietary.  Classify only this narrow
    // source shape as opaque binary transport; replay starts exact and a
    // stateful contract is still required before semantic simulation.
    if (/\bsocket\.create_connection\s*\(/.test(source) && /\bwrap_socket\s*\(/.test(source)) for (const match of source.matchAll(/\bserver_hostname\s*=\s*['"]([A-Za-z0-9.-]+)['"]/g)) {
      const target = match[1].toLowerCase();
      const runtimeBinding = staticProtocolEnvironmentBinding(source);
      boundaries.push({ id: `static-tls-socket:${file}:${target}:${sha(target).slice(7,19)}`, kind: 'unmodelled-protocol-boundary', target, protocol: 'binary', confidence: 'high', evidence: [{ path: file, digest: sha(source), authority: target, ...(runtimeBinding ? {runtimeBinding} : {}) }], semantics: 'static-literal-tls-socket' });
    }
    // Go's standard TLS dialer is similarly source-verifiable when both the
    // TCP authority and SNI are literal.  Preserve only the opaque transport
    // class; it cannot reveal message or delivery semantics.
    if (/\btls\.Dial(?:WithDialer)?\s*\(/.test(source)) for (const match of source.matchAll(/\btls\.Dial(?:WithDialer)?\s*\(\s*['"]tcp['"]\s*,\s*['"]([A-Za-z0-9.-]+)(?::\d+)?['"]/g)) {
      const target = match[1].toLowerCase();
      const sni = new RegExp(String.raw`\bServerName\s*:\s*['"]${target.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')}['"]`).test(source);
      if (!sni) continue;
      const runtimeBinding = staticProtocolEnvironmentBinding(source);
      boundaries.push({ id: `static-go-tls:${file}:${target}:${sha(target).slice(7,19)}`, kind: 'unmodelled-protocol-boundary', target, protocol: 'binary', confidence: 'high', evidence: [{ path: file, digest: sha(source), authority: target, ...(runtimeBinding ? {runtimeBinding} : {}) }], semantics: 'static-literal-go-tls-dial' });
    }
  }
}

function parsePackage(file, source, runtimeCandidates, buildCandidates, startCandidates, ports, stateCandidates, boundaries, uncertainties) {
  let value;
  try { value = JSON.parse(source); } catch { uncertainties.push({ code: 'MALFORMED_PACKAGE_JSON', message: 'package.json is not valid JSON', evidence: [{ path: file }] }); return; }
  const applicationRoot = file === 'package.json';
  const packageManager = typeof value.packageManager === 'string' ? value.packageManager : null;
  runtimeCandidates.push({ id: `node:${file}`, runtime: 'node', confidence: applicationRoot ? 'high' : 'medium', applicationRoot, packageManager, evidence: [{ path: file, digest: sha(source) }] });
  for (const [name, command] of Object.entries(value.scripts || {}).sort(([a], [b]) => a.localeCompare(b))) {
    if (typeof command !== 'string') continue;
    const item = commandEvidence(file, command, 'npm-script'); item.id = `npm:${file}:${name}`; item.name = name;
    if (item.redacted) uncertainties.push({ code: 'SENSITIVE_COMMAND_REDACTED', message: 'A build or start candidate contains credential-like syntax and requires reviewed resolution', evidence: [{ path: file, script: name, digest: item.digest }] });
    item.confidence = applicationRoot ? 'high' : 'low'; item.applicationRoot = applicationRoot;
    // `prepare` is an npm lifecycle hook, commonly used for Husky or generated
    // metadata.  The worker installs with lifecycle scripts disabled, so it is
    // neither an independent application build nor a competing executable
    // interpretation.  A repository's explicit build/compile/bundle command
    // remains the only source-derived build candidate.
    if (/^(build|compile|bundle)(:|$)/i.test(name)) buildCandidates.push(item);
    if (/^(start|serve|dev|preview)(:|$)/i.test(name) || /^(?:firebase-emulators|dev-all)$/i.test(name)) startCandidates.push(item);
    for (const match of command.matchAll(/(?:--port[ =]|PORT=)(\d{2,5})\b/g)) ports.push({ port: Number(match[1]), protocol: 'tcp', confidence: 'medium', evidence: [{ path: file }] });
  }
  for (const dependency of Object.keys({ ...(value.dependencies || {}), ...(value.devDependencies || {}) }).sort()) {
    const protocol = classifyUnmodelledProtocolDependency(dependency);
    if (protocol) {
      // The package name is enough to identify a protocol family which v1
      // refuses, but never enough to invent its delivery or message semantics.
      boundaries.push({ id: `unmodelled-protocol:${file}:${dependency}`, kind: 'unmodelled-protocol-boundary', target: dependency, protocol: protocol.protocol, confidence: 'high', evidence: [{ path: file, digest: sha(source), dependency }], semantics: 'unmodelled-protocol-refusal' });
      continue;
    }
    if (/^(pg|postgres|mysql|mongodb|mongoose|redis|ioredis|prisma|typeorm|sequelize)$/i.test(dependency)) {
      boundaries.push({ id: `package:${file}:${dependency}`, kind: 'data-client', target: dependency, confidence: 'low', evidence: [{ path: file }], semantics: 'unresolved' });
      stateCandidates.push({ id: `package-state:${file}:${dependency}`, domain: dependency, kind: 'application-data-client', confidence: 'low', evidence: [{ path: file }], restoration: 'unresolved' });
    }
  }
}
function parseFirebase(file, source, components, ports, stateCandidates, boundaries, uncertainties) {
  let value;
  try { value = JSON.parse(source); } catch { uncertainties.push({ code: 'MALFORMED_FIREBASE_JSON', message: 'firebase.json is not valid JSON', evidence: [{ path: file }] }); return; }
  const emulators = value.emulators;
  if (!emulators || typeof emulators !== 'object') {
    uncertainties.push({ code: 'FIREBASE_EMULATOR_TOPOLOGY_UNRESOLVED', message: 'firebase.json has no emulator topology; managed Firebase access requires a reviewed boundary contract', evidence: [{ path: file }] });
    return;
  }
  const stateful = new Set(['auth', 'firestore', 'storage', 'database', 'pubsub']);
  for (const name of Object.keys(emulators).sort()) {
    const config = emulators[name];
    if (!config || typeof config !== 'object') continue;
    const numericPort = Number(config.port);
    const hasPort = Number.isInteger(numericPort) && numericPort > 0 && numericPort < 65536;
    const evidence = [{ path: file }];
    components.push({ id: `firebase-emulator:${name}`, name, kind: 'firebase-emulator-service', confidence: hasPort ? 'high' : 'medium', evidence, launch: null });
    if (hasPort) ports.push({ port: numericPort, protocol: 'tcp', confidence: 'high', evidence: [{ path: file, service: name }] });
    if (stateful.has(name)) {
      stateCandidates.push({ id: `firebase-state:${name}`, domain: `firebase-${name}`, kind: 'firebase-emulator-state', confidence: 'high', evidence, restoration: 'firebase-native-import-export', adapter: 'firebase-emulator-state-v1' });
      boundaries.push({ id: `firebase-boundary:${name}`, kind: 'firebase-emulator', target: name, confidence: 'high', evidence, semantics: 'repository-declared-local-emulator' });
    }
  }
  if (value.functions) boundaries.push({ id: 'firebase-boundary:functions', kind: 'firebase-functions', target: 'functions-emulator', confidence: 'medium', evidence: [{ path: file }], semantics: 'repository-declared-local-emulator' });
  if (value.hosting) components.push({ id: 'firebase-hosting', kind: 'firebase-hosting-emulator', confidence: 'medium', evidence: [{ path: file }], launch: null });
}
function lockedPythonRequirements(source) {
  // `pip --require-hashes` is the small, portable dependency contract we can
  // validate without running an ecosystem-specific resolver.  Keep the
  // accepted grammar intentionally narrow: indexes, nested requirement files,
  // URLs, editable installs, environment markers, and unpinned ranges all
  // need a different adapter because they can change the resolved bytes.
  const dependencies = new Map();
  const lines = source.split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith('#'));
  if (!lines.length) return { dependencies, valid: true };
  for (const line of lines) {
    const match = /^([A-Za-z0-9][A-Za-z0-9_.-]*)==([A-Za-z0-9][A-Za-z0-9_.!+-]*)(?:\s+--hash=sha256:[a-fA-F0-9]{64})+$/.exec(line);
    if (!match) return null;
    const name = match[1].toLowerCase().replaceAll('_', '-'), version = match[2];
    if (dependencies.has(name) || /(?:;|@|\[|\])/.test(line)) return null;
    dependencies.set(name, version);
  }
  return { dependencies, valid: true };
}
function exactPep621Dependencies(source) {
  const body = /^\s*dependencies\s*=\s*\[([\s\S]*?)\]/m.exec(source)?.[1] ?? '';
  const values = [...body.matchAll(/["']([^"']+)["']/g)].map(match => match[1]).filter(Boolean);
  const dependencies = new Map();
  for (const value of values) {
    const match = /^([A-Za-z0-9][A-Za-z0-9_.-]*)==([A-Za-z0-9][A-Za-z0-9_.!+-]*)$/.exec(value);
    if (!match) return { values, dependencies: null };
    const name = match[1].toLowerCase().replaceAll('_', '-');
    if (dependencies.has(name)) return { values, dependencies: null };
    dependencies.set(name, match[2]);
  }
  return { values, dependencies };
}
function samePythonDependencies(left, right) {
  return left.size === right.size && [...left].every(([name, version]) => right.get(name) === version);
}
/** Extract only TOML's declared Python entrypoint sections.  A broad
 * `name = "value"` scan also matches `[project.urls]` (for example FastAPI's
 * `Homepage = "https://..."`) and turns documentation metadata into a fake
 * executable.  Keep parsing deliberately small and source-bound: project
 * scripts and Poetry scripts use the same literal `module:function` form.
 */
function pythonScriptEntries(source) {
  const entries = [];
  let section = null;
  for (const line of source.split(/\r?\n/u)) {
    const header = /^\s*\[([^\]]+)\]\s*(?:#.*)?$/u.exec(line);
    if (header) { section = header[1].trim(); continue; }
    if (section !== 'project.scripts' && section !== 'tool.poetry.scripts') continue;
    const match = /^\s*([A-Za-z0-9_.-]+)\s*=\s*["']([^"']+)["']\s*(?:#.*)?$/u.exec(line);
    if (match) entries.push([match[1], match[2]]);
  }
  return entries;
}
function parsePython(file, source, runtimeCandidates, buildCandidates, startCandidates, stateCandidates, boundaries, uncertainties, pythonRequirements, hasProjectInDirectory, hasUvLock) {
  const isProject = file.endsWith('pyproject.toml');
  // A requirements-only repository is a legitimate Python project. When a
  // pyproject exists beside it, however, it is one runtime, not two competing
  // source roots.
  if (isProject || !hasProjectInDirectory) runtimeCandidates.push({ id: `python:${file}`, runtime: 'python', confidence: isProject ? 'high' : 'medium', evidence: [{ path: file, digest: sha(source) }] });
  if (file.endsWith('pyproject.toml')) {
    const scripts = pythonScriptEntries(source);
    for (const [name, target] of scripts) if (target.includes(':')) {
      const candidate = { id: `python-entry:${file}:${name}`, kind: 'python-entry-point', ...safeValue(target), evidence: [{ path: file }], confidence: 'medium' };
      if (candidate.redacted) uncertainties.push({ code: 'SENSITIVE_COMMAND_REDACTED', message: 'A Python entry point contains credential-like syntax and requires reviewed resolution', evidence: [{ path: file, script: name, digest: candidate.digest }] });
      startCandidates.push(candidate);
    }
    if (/\b(?:fastapi|flask|django|starlette)\b/i.test(source)) uncertainties.push({ code: 'PYTHON_WEB_START_COMMAND_UNRESOLVED', message: 'Python web framework detected but no authoritative start command was inferred', evidence: [{ path: file }] });
    const requested = exactPep621Dependencies(source);
    const requirements = pythonRequirements.get(path.posix.join(path.posix.dirname(file), 'requirements.txt'));
    if (requested.values.length && !hasUvLock && (!requested.dependencies || !requirements || !samePythonDependencies(requested.dependencies, requirements.dependencies))) {
      uncertainties.push({ code: 'PYTHON_PROJECT_DEPENDENCIES_UNRESOLVED', message: 'pyproject.toml dependencies require a sibling requirements.txt with one exact version and SHA-256 hash set per dependency; measured dependency closure is required', evidence: [{ path: file, dependencies: [...new Set(requested.values)].sort(), ...(requirements ? { requirements: path.posix.join(path.posix.dirname(file), 'requirements.txt') } : {}) }] });
    }
    if (hasUvLock) buildCandidates.push({ id: `python-uv-sync:${file}`, kind: 'python-uv-sync-locked', command: 'uv sync --frozen --no-dev', confidence: 'high', evidence: [{ path: file, digest: sha(source) }, { path: path.posix.join(path.posix.dirname(file), 'uv.lock') }] });
  }
  if (/\b(?:psycopg|sqlalchemy|redis|pymongo|boto3)\b/i.test(source)) { boundaries.push({ id: `python-dependency:${file}`, kind: 'dependency-client', confidence: 'low', evidence: [{ path: file }], semantics: 'unresolved' }); stateCandidates.push({ id: `python-state:${file}`, domain: 'python-dependency-client', kind: 'application-data-client', confidence: 'low', evidence: [{ path: file }], restoration: 'unresolved' }); }
  if (file.endsWith('requirements.txt')) {
    const requirements = pythonRequirements.get(file);
    if (!requirements) uncertainties.push({ code: 'PYTHON_REQUIREMENTS_UNRESOLVED', message: 'requirements.txt must contain exact versions with SHA-256 hashes for every dependency; measured dependency closure is required', evidence: [{ path: file }] });
    else buildCandidates.push({ id: `python-install:${file}`, kind: 'python-install-hashed', command: `python -m pip install --require-hashes -r ${file}`, confidence: 'high', evidence: [{ path: file, digest: sha(source), hashVerified: true }] });
  }
}
// setup.py is executable build metadata. Never evaluate it in discovery or
// pretend its conditional dependencies are a static lock. The owned isolated
// build installs the pinned project and retains pip's resolution report in the
// immutable output image. Exact bytes are reused by image/archive identity.
function parsePythonPackage(file, source, entries, contents, runtimeCandidates, buildCandidates, startCandidates, uncertainties) {
  const directory = path.posix.dirname(file);
  const project = path.posix.basename(file) === 'pyproject.toml';
  if (!project && entries.includes(path.posix.join(directory, 'pyproject.toml'))) return;
  if (!project) runtimeCandidates.push({ id: `python:${file}`, runtime: 'python', confidence: 'high', evidence: [{ path: file, digest: sha(source) }] });
  if (directory !== '.' && !/^[A-Za-z0-9_-][A-Za-z0-9_./-]*$/.test(directory)) {
    uncertainties.push({ code: 'PYTHON_PROJECT_PATH_UNSUPPORTED', message: 'Python project directory cannot be represented by the owned literal build command', evidence: [{ path: file }] });
    return;
  }
  const priorStarts = startCandidates.length;
  for (const entry of entries.filter(candidate => path.posix.basename(candidate) === '__main__.py' && (directory === '.' || candidate.startsWith(directory + '/')))) {
    // The nearest source package owns this entry, not an enclosing monorepo.
    let owner = path.posix.dirname(entry);
    while (owner !== directory && owner !== '.' && !entries.includes(path.posix.join(owner, 'setup.py')) && !entries.includes(path.posix.join(owner, 'pyproject.toml'))) owner = path.posix.dirname(owner);
    if (owner !== directory) continue;
    const entrySource = contents.get(entry);
    if (typeof entrySource !== 'string') continue;
    let packageDirectory = path.posix.dirname(entry);
    const names = [];
    while (entries.includes(path.posix.join(packageDirectory, '__init__.py'))) {
      names.unshift(path.posix.basename(packageDirectory));
      packageDirectory = path.posix.dirname(packageDirectory);
    }
    if (!names.length || names.some(name => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))) continue;
    startCandidates.push({ id: `python-script:${entry}`, kind: 'python-package-script', command: `python -m ${names.join('.')}`, confidence: 'high', evidence: [{ path: file, digest: sha(source) }, { path: entry, digest: sha(entrySource) }] });
  }
  // pyproject.toml can declare only a build backend, with setup.py retaining
  // package metadata. It still owns the package's __main__ entry. Keep one
  // runtime and install the package through the same observed pip build; do
  // not discard a frozen uv build or relax unresolved dependency findings.
  if (!project || startCandidates.length > priorStarts && !entries.includes(path.posix.join(directory, 'uv.lock'))) {
    buildCandidates.push({ id: `python-project-install:${file}`, kind: 'python-project-install-observed', command: `python -m pip install --no-cache-dir --report /opt/worlds/python-install.json ./${directory}`, confidence: 'high', evidence: [{ path: file, digest: sha(source), dependencyResolution: 'observed-build-output-not-source-lock' }] });
  }
}
function parseRuby(file, source, entries, contents, rubyEntryRegular, runtimeCandidates, buildCandidates, startCandidates, uncertainties) {
  // A Gemfile.lock is the Ruby equivalent of a dependency resolution receipt.
  // A single declarative Procfile entry takes precedence over conventions.
  // Ambiguous process metadata never falls back to a convenient root app.
  if (file !== 'Gemfile') return;
  runtimeCandidates.push({ id: `ruby:${file}`, runtime: 'ruby', confidence: entries.includes('Gemfile.lock') ? 'high' : 'medium', evidence: [{ path: file, digest: sha(source) }] });
  if (!entries.includes('Gemfile.lock')) {
    uncertainties.push({ code: 'RUBY_LOCKFILE_REQUIRED', message: 'Gemfile has no committed Gemfile.lock; dependency resolution is not reproducible', evidence: [{ path: file }] });
    return;
  }
  buildCandidates.push({ id: `ruby-bundle:${file}`, kind: 'ruby-bundle-install', command: 'bundle config set path vendor/bundle && bundle install --frozen', confidence: 'high', evidence: [{ path: file }] });
  if (entries.includes('Procfile')) {
    const entry = rubyProcfileEntry(contents.get('Procfile'));
    const script = entry && contents.get(entry.script);
    if (!rubyEntryRegular || !entry || typeof script !== 'string' || typeof contents.get('Gemfile.lock') !== 'string') uncertainties.push({code:'RUBY_PROCFILE_UNRESOLVED',message:'Procfile must declare exactly one literal web Ruby script with committed regular source bytes',evidence:[{path:'Procfile'}]});
    else startCandidates.push({id:`ruby-procfile:${entry.script}`,kind:'ruby-procfile-script',command:entry.command,confidence:'high',evidence:[{path:file,digest:sha(source)},{path:'Gemfile.lock',digest:sha(contents.get('Gemfile.lock') ?? '')},{path:'Procfile',digest:sha(contents.get('Procfile'))},{path:entry.script,digest:sha(script)}]});
    return;
  }
  if (entries.includes('app.rb')) startCandidates.push({ id: `ruby-app:${file}`, kind: 'ruby-root-app', command: 'ruby app.rb', confidence: 'high', evidence: [{ path: file }] });
  else uncertainties.push({ code: 'RUBY_START_UNRESOLVED', message: 'Locked Ruby dependencies were found but no conventional root app.rb launcher is committed', evidence: [{ path: file }] });
}
function parseComposer(file, source, runtimeCandidates, buildCandidates, startCandidates, uncertainties, { applicationRoot = false, contents = new Map() } = {}) {
  let value;
  try { value = JSON.parse(source); } catch { uncertainties.push({ code: 'MALFORMED_COMPOSER_JSON', message: 'composer.json is not valid JSON', evidence: [{ path: file }] }); return; }
  // In a monorepo/framework tree, nested composer manifests describe library
  // packages or fixtures. They are evidence, but not independent application
  // runtimes when the repository has a root Composer project. Treating every
  // one as a runnable PHP target creates false worlds and duplicate work.
  if (!applicationRoot) return;
  const sections = ['require', 'require-dev'];
  const malformedDependencies = sections.some(section => value[section] !== undefined && (!value[section] || typeof value[section] !== 'object' || Array.isArray(value[section])));
  const dependencyNames = sections.flatMap(section => !malformedDependencies && value[section] && typeof value[section] === 'object' && !Array.isArray(value[section]) ? Object.keys(value[section]) : []);
  // A committed composer.lock whose content hash is this manifest's pins the
  // dependency graph; the build installs exactly it (no Composer scripts run).
  const lockPath = path.posix.join(path.posix.dirname(file), 'composer.lock');
  // A project without dependencies still needs Composer for its declared autoloader, from its lock when one is committed.
  const autoloads = !malformedDependencies && !dependencyNames.length && value.autoload && typeof value.autoload === 'object' && Object.keys(value.autoload).length > 0 && contents.get(lockPath) !== undefined;
  const lock = !malformedDependencies && (dependencyNames.length || autoloads) ? composerLock(source, contents.get(lockPath)) : null;
  const dependencyClosure = malformedDependencies ? 'invalid' : !dependencyNames.length ? 'none' : lock.locked ? 'locked' : 'unresolved';
  runtimeCandidates.push({ id: `php:${file}`, runtime: 'php', confidence: dependencyClosure === 'unresolved' || dependencyClosure === 'invalid' ? 'medium' : 'high', dependencyClosure, evidence: [{ path: file, digest: sha(source), dependencyNames: [...new Set(dependencyNames)].sort() }] });
  if (dependencyClosure === 'locked' || (autoloads && lock.locked)) buildCandidates.push({ id: `php-composer:${file}`, kind: 'php-composer-install-locked', command: 'composer install --no-dev --no-interaction --no-progress --no-scripts --prefer-dist', confidence: 'high',
    evidence: [{ path: file, digest: sha(source) }, { path: lockPath, digest: sha(contents.get(lockPath)), packages: lock.packages.map(item => `${item.name}@${item.version}`) }] });
  if (dependencyClosure === 'invalid' || dependencyClosure === 'unresolved') uncertainties.push({ code: malformedDependencies ? 'PHP_DEPENDENCY_DECLARATION_INVALID' : 'PHP_DEPENDENCY_CLOSURE_UNRESOLVED', message: malformedDependencies ? 'Composer dependency sections are malformed and cannot establish a closed PHP dependency graph' : `Composer dependencies need the committed composer.lock of this composer.json: ${lock.reason}`, evidence: [{ path: file }] });
  for (const [name, raw] of Object.entries(value.scripts || {}).sort(([a], [b]) => a.localeCompare(b))) {
    // Composer allows arrays and event hooks. A single explicit command is the
    // only executable evidence accepted by this deliberately narrow adapter.
    if (typeof raw !== 'string') { uncertainties.push({ code: 'PHP_SCRIPT_UNRESOLVED', message: 'A Composer script is not a single executable command and needs review', evidence: [{ path: file, script: name }] }); continue; }
    const item = commandEvidence(file, raw, 'composer-script'); item.id = `composer:${file}:${name}`; item.name = name;
    if (item.redacted) uncertainties.push({ code: 'SENSITIVE_COMMAND_REDACTED', message: 'A Composer script contains credential-like syntax and requires reviewed resolution', evidence: [{ path: file, script: name, digest: item.digest }] });
    if (/^(build|compile|bundle|prepare)(:|$)/i.test(name)) buildCandidates.push(item);
    if (/^(start|serve|dev)(:|$)/i.test(name)) startCandidates.push(item);
  }
}
function parseDotnet(file, source, entries, runtimeCandidates, buildCandidates, startCandidates, uncertainties) {
  const framework = /<TargetFrameworks?\b[^>]*>\s*([^<\s;]+)(?:;[^<]*)?<\/TargetFrameworks?>/i.exec(source)?.[1] ?? null;
  const outputType = /<OutputType\b[^>]*>\s*([^<]+?)\s*<\/OutputType>/i.exec(source)?.[1]?.trim().toLowerCase() ?? null;
  const assembly = /<AssemblyName\b[^>]*>\s*([^<\s]+)\s*<\/AssemblyName>/i.exec(source)?.[1] ?? path.posix.basename(file).replace(/\.(?:csproj|fsproj)$/i, '');
  const packageReferences = [...source.matchAll(/<PackageReference\b/gi)].length;
  const lockPath = path.posix.join(path.posix.dirname(file), 'packages.lock.json');
  const locked = entries.includes(lockPath);
  // An ASP.NET Core project (the Web SDK, or a framework reference to it) runs on the aspnet shared framework.
  const aspnet = /<Project\b[^>]*\bSdk\s*=\s*"Microsoft\.NET\.Sdk\.Web"/i.test(source) || /<FrameworkReference\b[^>]*\bInclude\s*=\s*"Microsoft\.AspNetCore\.App"/i.test(source);
  runtimeCandidates.push({ id: `dotnet:${file}`, runtime: 'dotnet', confidence: framework ? 'high' : 'medium', ...(framework ? { framework } : {}), evidence: [{ path: file, digest: sha(source), packageReferences, locked, ...(aspnet ? { sharedFramework: 'aspnetcore' } : {}) }] });
  if (!framework) {
    uncertainties.push({ code: 'DOTNET_TARGET_FRAMEWORK_UNRESOLVED', message: '.NET project has no literal TargetFramework; bounded runtime measurement must select its SDK.', evidence: [{ path: file }] });
    return;
  }
  if (outputType && !['exe', 'winexe'].includes(outputType)) {
    uncertainties.push({ code: 'DOTNET_OUTPUT_NOT_EXECUTABLE', message: '.NET project declares a non-executable output type; no application launch is inferred.', evidence: [{ path: file, outputType }] });
    return;
  }
  if (packageReferences && !locked) {
    uncertainties.push({ code: 'DOTNET_LOCKFILE_REQUIRED', message: '.NET package references need a sibling packages.lock.json before dependency materialization can be reproduced.', evidence: [{ path: file, packageReferences }] });
    return;
  }
  const buildCommand = packageReferences ? `dotnet build --locked-mode ${file}` : `dotnet build ${file}`;
  buildCandidates.push({ id: `dotnet-build:${file}`, kind: 'dotnet-locked-build', command: buildCommand, confidence: locked || !packageReferences ? 'medium' : 'low', evidence: [{ path: file, digest: sha(source), ...(locked ? { lock: lockPath } : {}) }] });
  startCandidates.push({ id: `dotnet-start:${file}`, kind: 'dotnet-assembly', command: `dotnet .worlds-out/${assembly}.dll`, confidence: 'medium', evidence: [{ path: file, digest: sha(source) }] });
}
function parseGo(file, source, runtimeCandidates, buildCandidates, startCandidates, stateCandidates, boundaries, sources) {
  // The module declares the minimum compiler language version.  Preserve it as
  // source evidence so the worker does not silently compile a newer repository
  // with an older, hard-coded Go toolchain.
  const declared = /^\s*go\s+(1\.[0-9]{1,2})(?:\.[0-9]+)?\s*$/m.exec(source)?.[1] ?? null;
  runtimeCandidates.push({ id: `go:${file}`, runtime: 'go', confidence: declared ? 'high' : 'medium', ...(declared ? { toolchain: `go${declared}` } : {}), evidence: [{ path: file, digest: sha(source), ...(declared ? { goVersion: declared } : {}) }] });
  if (!declared) {
    // Do not guess a compiler version for an old or malformed module file.
    // Review may still select a repository Dockerfile if it has one.
    return;
  }
  // A go.mod alone is not an executable. Discover every source-bound main
  // package under this module, preserving multiple commands instead of
  // guessing that the module root is the product server. This matters for the
  // common cmd/server + cmd/migrate + cmd/seed layout.
  const moduleDirectory = path.posix.dirname(file), prefix = moduleDirectory === '.' ? '' : `${moduleDirectory}/`;
  const mains = [...sources.entries()].filter(([sourcePath, text]) => typeof text === 'string' && sourcePath.endsWith('.go') && !sourcePath.endsWith('_test.go') && (moduleDirectory === '.' || sourcePath.startsWith(prefix)) && /^\s*package\s+main\s*$/m.test(text) && /\bfunc\s+main\s*\(/m.test(text)).map(([sourcePath, text]) => ({ path: sourcePath, text, directory: path.posix.dirname(sourcePath) })).sort((left, right) => left.directory.localeCompare(right.directory));
  for (const main of mains) {
    const relative = main.directory === moduleDirectory ? '.' : path.posix.relative(moduleDirectory, main.directory);
    if (!relative || relative.startsWith('..') || path.posix.isAbsolute(relative)) continue;
    const buildCommand = relative === '.' ? 'go build .' : `go build ./${relative}`;
    const identity = relative === '.' ? 'root' : relative.replaceAll('/','-');
    const evidence = [{ path: file, digest: sha(source) }, { path: main.path, digest: sha(main.text) }];
    buildCandidates.push({ id: `go-build:${file}:${identity}`, kind: 'go-build', command: buildCommand, confidence: 'medium', evidence });
    startCandidates.push({ id: `go-main:${file}:${identity}`, kind: 'go-module-executable', command: './worlds-app', confidence: 'low', evidence });
  }
  // Go has no central package manifest beyond go.mod.  Recognize only
  // unambiguous client modules here; discovery must surface state that would
  // otherwise be hidden behind an environment variable such as DATABASE_URL.
  // This is a closure requirement, never an inferred connection string or a
  // claim that an arbitrary module implements a particular protocol.
  const dataClients = [
    ['postgres', /(?:^|\s)(?:github\.com\/(?:jackc\/pgx(?:\/v\d+)?|lib\/pq)|gorm\.io\/driver\/postgres)(?:\s|$)/m],
    ['mysql', /(?:^|\s)(?:github\.com\/go-sql-driver\/mysql|gorm\.io\/driver\/mysql)(?:\s|$)/m],
    ['mongodb', /(?:^|\s)go\.mongodb\.org\/mongo-driver(?:\s|$)/m],
    ['redis', /(?:^|\s)github\.com\/redis\/go-redis(?:\s|$)/m],
    // Embedded databases are stateful too. A compiled Go binary can start
    // without any external service while writing a durable SQLite file; the
    // absence of a network dependency must not imply stateless execution.
    ['sqlite', /(?:^|\s)(?:modernc\.org\/sqlite|github\.com\/(?:mattn\/go-sqlite3|glebarez\/(?:sqlite|go-sqlite))|gorm\.io\/driver\/sqlite)(?:\s|$)/m],
  ];
  for (const [provider, pattern] of dataClients) if (pattern.test(source)) {
    const evidence = [{ path: file, digest: sha(source), provider }];
    stateCandidates.push({ id: `go-state:${file}:${provider}`, domain: provider, kind: provider === 'sqlite' ? 'embedded-database-state' : 'application-data-client', confidence: 'medium', evidence, restoration: 'unresolved' });
    if (provider !== 'sqlite') boundaries.push({ id: `go-data-boundary:${file}:${provider}`, kind: 'database-client', target: provider, confidence: 'medium', evidence, semantics: 'unresolved' });
  }
}
function parseCargo(file, source, runtimeCandidates, buildCandidates, startCandidates, boundaries, uncertainties, entries) {
  const root = path.posix.dirname(file), defaultMain = path.posix.join(root, 'src/main.rs');
  const explicitBinary = /^\s*\[\[bin\]\]\s*$/m.test(source);
  if (!entries.includes(defaultMain) && !explicitBinary) return;
  runtimeCandidates.push({ id: `rust:${file}`, runtime: 'rust', confidence: 'high', evidence: [{ path: file, digest: sha(source) }] });
  buildCandidates.push({ id: `cargo-build:${file}`, kind: 'cargo-build', command: 'cargo build --locked --release', confidence: 'medium', evidence: [{ path: file }] });
  // This deliberately supports the manifest's default package binary only.
  // Workspace/member selection and custom [[bin]] targets remain unresolved.
  const packageMarker = /^\s*\[package\]\s*$/m.exec(source);
  const packageTail = packageMarker ? source.slice(packageMarker.index + packageMarker[0].length) : '';
  const nextSection = /^\s*\[/m.exec(packageTail);
  const packageBlock = packageTail.slice(0, nextSection?.index ?? packageTail.length);
  const name = /^\s*name\s*=\s*["']([A-Za-z0-9_-]+)["']\s*$/m.exec(packageBlock)?.[1];
  if (!name) {
    uncertainties.push({ code: 'RUST_BINARY_UNRESOLVED', message: 'Cargo manifest has no simple default package binary name; execution needs reviewed adapter support', evidence: [{ path: file }] });
    return;
  }
  startCandidates.push({ id: `rust-package-bin:${file}:${name}`, kind: 'rust-package-binary', command: `./target/release/${name}`, confidence: 'low', evidence: [{ path: file, digest: sha(source) }] });
  // A package manifest can name an SDK without exposing its eventual socket,
  // state store, or protocol in static source.  Preserve every such dependency
  // as a bounded classification candidate.  The dependency fabric later
  // observes the selected target in a sealed world and either binds a learned
  // simulator or records an exact new protocol model; it never treats a crate
  // name as permission to contact a real service or as proof of a provider.
  const dependencyStart = /^\s*\[dependencies\]\s*$/m.exec(source);
  const dependencyTail = dependencyStart ? source.slice(dependencyStart.index + dependencyStart[0].length) : '';
  const nextDependencySection = /^\s*\[/m.exec(dependencyTail);
  const dependencyBlock = dependencyTail.slice(0, nextDependencySection?.index ?? dependencyTail.length);
  // A path dependency is repository source (a workspace or sibling crate), not an SDK.
  const dependencies = [...dependencyBlock.matchAll(/^\s*([A-Za-z0-9_-]+)\s*=([^\n]*)/gm)].filter(match => !/^\s*\{[^}]*\bpath\s*=/u.test(match[2])).map(match => match[1]).sort();
  for (const dependency of dependencies) {
    const evidence = [{ path: file, digest: sha(source), dependency }];
    const protocol = classifyUnmodelledProtocolDependency(dependency);
    // Package evidence identifies a transport family, never messages, methods,
    // endpoints, or emulator behaviour.  A non-HTTP transport therefore enters
    // the fabric as an owned bounded-observation job instead of being silently
    // forced through the HTTP simulator path.
    boundaries.push(protocol
      ? { id: `unmodelled-protocol:${file}:${dependency}`, kind: 'unmodelled-protocol-boundary', target: dependency, protocol: protocol.protocol, confidence: 'high', evidence, semantics: 'owned-protocol-observation-required' }
      : { id: `rust-sdk:${file}:${dependency}`, kind: 'sdk-dependency', target: dependency, confidence: 'low', evidence, semantics: 'runtime-classification-required' });
  }
}
function parseCompose(file, source, components, ports, stateCandidates, boundaries, uncertainties) {
  // Deliberately constrained YAML recognition. It proposes topology evidence;
  // it never treats arbitrary YAML as executable product semantics.
  const serviceBlock = /^services:\s*\n([\s\S]*)$/m.exec(source)?.[1];
  if (!serviceBlock) { uncertainties.push({ code: 'COMPOSE_TOPOLOGY_UNPARSEABLE', message: 'Compose-like file has no simple services block; topology needs review', evidence: [{ path: file }] }); return; }
  const matches = [...serviceBlock.matchAll(/^ {2}([A-Za-z0-9_.-]+):\s*$/gm)];
  if (!matches.length) { uncertainties.push({ code: 'COMPOSE_SERVICES_UNRESOLVED', message: 'Compose service declarations need review', evidence: [{ path: file }] }); return; }
  for (const match of matches) {
    const name = match[1], start = match.index + match[0].length, end = matches[matches.indexOf(match) + 1]?.index ?? serviceBlock.length;
    const block = serviceBlock.slice(start, end);
    const launch = block.match(/^ {4}(?:command|entrypoint):\s*(.+)$/m)?.[1]?.trim();
    const launchValue = launch ? safeValue(launch) : null;
    if (launchValue?.redacted) uncertainties.push({ code: 'SENSITIVE_COMMAND_REDACTED', message: 'A Compose launch command contains credential-like syntax and requires reviewed resolution', evidence: [{ path: file, service: name, digest: launchValue.digest }] });
    components.push({ id: `compose:${file}:${name}`, name, kind: 'service', confidence: 'medium', evidence: [{ path: file }], launch: launchValue });
    for (const port of block.matchAll(/(?:-|\s)(?:["'])?(\d{2,5}):\d{2,5}(?:["'])?/g)) ports.push({ port: Number(port[1]), protocol: 'tcp', confidence: 'medium', evidence: [{ path: file, service: name }] });
    const image = block.match(/^ {4}image:\s*([^\s#]+)/m)?.[1];
    if (image) {
      const target = image.replace(/["']/g, ''), secured = safeValue(target);
      if (secured.redacted) uncertainties.push({ code: 'SENSITIVE_IMAGE_REFERENCE_REDACTED', message: 'Container dependency reference contains credential-like syntax and requires reviewed resolution', evidence: [{ path: file, service: name, digest: secured.digest }] });
      boundaries.push({ id: `compose-image:${file}:${name}`, kind: 'container-dependency', target: secured, confidence: 'medium', evidence: [{ path: file, service: name }], semantics: 'unresolved' });
    }
    if (/\b(?:postgres|mysql|mongo|redis|elasticsearch|kafka|rabbitmq)\b/i.test(`${name}\n${block}`)) stateCandidates.push({ id: `compose-state:${file}:${name}`, domain: name, kind: 'service-volume-or-network-state', confidence: 'low', evidence: [{ path: file, service: name }], restoration: 'unresolved' });
  }
}
function parseKubernetes(file, source, components, ports, stateCandidates, uncertainties) {
  const kinds = [...source.matchAll(/^kind:\s*([^\s#]+)\s*$/gm)].map(m => m[1]);
  if (!kinds.length) return;
  for (const [index, kind] of kinds.entries()) components.push({ id: `kubernetes:${file}:${index}`, kind: `kubernetes-${kind.toLowerCase()}`, confidence: 'low', evidence: [{ path: file }], launch: null });
  for (const match of source.matchAll(/^\s*(?:containerPort|port):\s*(\d{2,5})\s*$/gm)) ports.push({ port: Number(match[1]), protocol: 'tcp', confidence: 'low', evidence: [{ path: file }] });
  if (/\b(?:PersistentVolumeClaim|volumeMounts)\b/.test(source)) stateCandidates.push({ id: `kubernetes-volume:${file}`, domain: 'kubernetes-volume', kind: 'persistent-volume', confidence: 'low', evidence: [{ path: file }], restoration: 'unresolved' });
  uncertainties.push({ code: 'KUBERNETES_EXECUTION_UNRESOLVED', message: 'Kubernetes evidence proposes topology only; no cluster execution plan is inferred', evidence: [{ path: file }] });
}
function parseDockerfile(file, source, components, runtimeCandidates, startCandidates, uncertainties) {
  // A committed Dockerfile is executable repository evidence, but only when it
  // names its own process.  the wrkr builds it from the pinned tree under its
  // normal source/build/network limits; it never accepts an image from the
  // caller.  Remote ADD would make bytes outside the Git revision part of the
  // build, so it remains an explicit refusal rather than a hidden download.
  const lines = source.replace(/\\\r?\n/g, ' ').split(/\r?\n/);
  const instructions = lines.map(line => line.replace(/^\s*#.*$/, '').trim()).filter(Boolean);
  const evidence = [{ path: file, digest: sha(source) }];
  components.push({ id: `dockerfile:${file}`, kind: 'container-build-evidence', confidence: 'high', evidence, launch: null });
  // A syntax directive chooses the Dockerfile frontend before ordinary
  // instructions are interpreted. Treat it like a base image: an unpinned
  // frontend would change build semantics outside the pinned Git revision.
  if (source.split(/\r?\n/).some(line => /^\s*#\s*syntax=(?![^\s]*@sha256:[a-f0-9]{64}\s*$)/i.test(line))) {
    uncertainties.push({ code: 'DOCKERFILE_FRONTEND_UNPINNED', message: 'Dockerfile syntax frontend must be pinned by immutable digest', evidence });
    return;
  }
  if (instructions.some(line => /^ADD\s+(?:--[^\s]+\s+)*https?:\/\//i.test(line))) {
    uncertainties.push({ code: 'DOCKERFILE_REMOTE_SOURCE_REFUSED', message: 'Dockerfile ADD from a remote URL is outside the pinned source revision and cannot be materialized', evidence });
    return;
  }
  if (instructions.some(line => /^RUN\s+--network=(?:host|default)\b/i.test(line))) {
    uncertainties.push({ code: 'DOCKERFILE_NETWORK_OVERRIDE_REFUSED', message: 'Dockerfile requests a per-instruction network override; Worlds owns build network policy', evidence });
    return;
  }
  if (instructions.some(line => /^RUN\s+--security=insecure\b/i.test(line))) {
    uncertainties.push({ code: 'DOCKERFILE_SECURITY_OVERRIDE_REFUSED', message: 'Dockerfile requests insecure build privileges; Worlds will not admit that override', evidence });
    return;
  }
  const fromEntries = instructions.filter(line => /^FROM\s+/i.test(line)).map(line => {
    const tokens = line.replace(/^FROM\s+(?:--platform=[^\s]+\s+)?/i, '').split(/\s+/);
    return { image: tokens[0], alias: /^as$/i.test(tokens[1] ?? '') ? tokens[2] : undefined };
  });
  const stageAliases = new Set(fromEntries.map(entry => entry.alias?.toLowerCase()).filter(Boolean));
  // A later FROM may name a stage defined in this same source blob. It is not
  // a remote base and must not trigger an external-image resolution request.
  const fromImages = fromEntries.filter(entry => !stageAliases.has(entry.image.toLowerCase())).map(entry => entry.image);
  if (!fromImages.length || fromImages.some(image => image.startsWith('$') || image.includes('${'))) {
    uncertainties.push({ code: 'DOCKERFILE_BASE_UNRESOLVED', message: 'Dockerfile uses no concrete immutable base reference that Worlds can resolve before building', evidence });
    return;
  }
  // A Dockerfile without CMD or ENTRYPOINT would inherit an opaque base-image
  // launch contract.  Do not pretend that is an application start command.
  if (!instructions.some(line => /^(?:CMD|ENTRYPOINT)\s+(?!\[\s*\])/i.test(line))) {
    uncertainties.push({ code: 'DOCKERFILE_START_UNRESOLVED', message: 'Dockerfile has no explicit CMD or ENTRYPOINT; image launch is not admitted', evidence });
    return;
  }
  // COPY/ADD --from can fetch a registry image just as FROM can. Keep each
  // physical source coordinate so a later owned resolver cannot accidentally
  // pin an internal stage or a similarly named image at another line.
  const physicalLines = source.split(/\r?\n/);
  const externalCopies = physicalLines.map((line, index) => ({ image: /^\s*(?:COPY|ADD)\s+(?:--[^\s]+\s+)*--from=([^\s]+)/i.exec(line)?.[1], line: index + 1 })).filter(({ image }) => image && !stageAliases.has(image.toLowerCase()) && !/^\d+$/.test(image) && /[/:@]/.test(image));
  const externalImages = [...fromImages, ...externalCopies.map(entry => entry.image)];
  if (externalImages.some(image => image.startsWith('$') || image.includes('${'))) {
    uncertainties.push({ code: 'DOCKERFILE_BASE_UNRESOLVED', message: 'Dockerfile has a dynamic external image reference that cannot be resolved from pinned source', evidence });
    return;
  }
  const basesPinned = externalImages.every(image => image === 'scratch' || /@sha256:[a-f0-9]{64}$/i.test(image));
  if (!basesPinned) {
    const baseEvidence = [
      ...physicalLines.map((line, index) => ({ image: /^\s*FROM\s+(?:--platform=[^\s]+\s+)?([^\s]+)/i.exec(line)?.[1], line: index + 1 })).filter(({ image }) => image && image !== 'scratch' && !stageAliases.has(image.toLowerCase()) && !/@sha256:[a-f0-9]{64}$/i.test(image)).map(({ image, line }) => ({ path: file, digest: sha(source), line, image })),
      ...externalCopies.filter(({ image }) => !/@sha256:[a-f0-9]{64}$/i.test(image)).map(({ image, line }) => ({ path: file, digest: sha(source), line, image })),
    ];
    uncertainties.push({ code: 'DOCKERFILE_BASE_RESOLUTION_REQUIRED', message: 'Dockerfile external image tags require an explicit immutable-digest resolution before build', evidence: baseEvidence });
  }
  runtimeCandidates.push({ id: `container:${file}`, runtime: 'container', confidence: basesPinned ? 'high' : 'medium', baseResolution: basesPinned ? 'already-pinned' : 'worker-required', evidence });
  startCandidates.push({ id: `container-entrypoint:${file}`, kind: 'container-image-entrypoint', command: 'image-config-entrypoint', confidence: 'high', evidence });
}

/**
 * A root Maven project that packages one executable jar: a Spring Boot
 * application (spring-boot-maven-plugin) or a jar whose assembly, shade or
 * (without dependencies) jar plugin names its main class. Returns the jar
 * Maven writes, the main class's committed source file, or null when the
 * pom does not fix them literally (multi-module, another packaging,
 * placeholders, no or several Spring Boot application classes).
 */
function mavenApplication(pom, entries, readSources) {
  const text = pom.replace(/<!--[\s\S]*?-->/g, '');
  const own = text.replace(/<(parent|dependencies|dependencyManagement|build|profiles|reporting|properties)\b[\s\S]*?<\/\1>/g, '');
  const tag = (body, name) => new RegExp(`<${name}>\\s*([^<]*?)\\s*</${name}>`).exec(body)?.[1];
  if (/<modules\b/.test(own) || !['jar', undefined].includes(tag(own, 'packaging'))) return null;
  const plugins = /<build\b[\s\S]*?<\/build>/.exec(text)?.[0] ?? '';
  const boot = /<artifactId>\s*spring-boot-maven-plugin\s*<\/artifactId>/.test(plugins);
  const bundling = /<artifactId>\s*maven-(?:assembly|shade)-plugin\s*<\/artifactId>/.test(plugins);
  const mainClass = tag(plugins, 'mainClass') ?? tag(/<properties\b[\s\S]*?<\/properties>/.exec(text)?.[0] ?? '', 'start-class');
  if (!boot && !(mainClass && (bundling || !/<dependencies\b/.test(text.replace(/<dependencyManagement\b[\s\S]*?<\/dependencyManagement>/g, ''))))) return null;
  const version = tag(own, 'version') ?? tag(/<parent\b[\s\S]*?<\/parent>/.exec(text)?.[0] ?? '', 'version');
  const finalName = tag(plugins, 'finalName'), artifactId = tag(own, 'artifactId');
  const name = finalName ?? (artifactId && version ? `${artifactId}-${version}` : null);
  if (!name || !/^[A-Za-z0-9._-]+$/.test(name)) return null;
  const sources = entries.filter(file => /^src\/main\/(?:java|kotlin)\/.+\.(?:java|kt)$/.test(file));
  if (!mainClass) {
    const texts = readSources(sources);
    const applications = sources.filter(file => /@\s*SpringBootApplication\b/.test(texts.get(file) ?? '') && /\b(?:static\s+void\s+main|fun\s+main)\s*\(/.test(texts.get(file) ?? ''));
    if (applications.length !== 1) return null;
    return { jar: `target/${name}.jar`, entry: applications[0], entryText: texts.get(applications[0]) };
  }
  if (!/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.test(mainClass)) return null;
  const parts = mainClass.split('.'), simple = parts.pop(), base = parts.join('/');
  const join = (root, file) => [root, base, file].filter(Boolean).join('/');
  const entry = [join('src/main/java', `${simple}.java`), join('src/main/kotlin', `${simple.replace(/Kt$/, '')}.kt`), join('src/main/kotlin', `${simple}.kt`)].find(file => entries.includes(file));
  if (!entry) return null;
  const entryText = readSources([entry]).get(entry);
  return entryText === undefined ? null : { jar: `target/${name}.jar`, entry, entryText };
}

/** Compile a deterministic, non-executing repository proposal from committed blobs. */
export function compileRepositoryDiscovery({ repository, commit } = {}) {
  if (typeof repository !== 'string' || !path.isAbsolute(repository)) throw new DiscoveryRefusal('INVALID_REPOSITORY_PATH', 'Repository path must be absolute');
  if (typeof commit !== 'string' || !/^[0-9a-f]{40,64}$/i.test(commit)) throw new DiscoveryRefusal('UNPINNED_COMMIT', 'Repository commit must be a full immutable Git object ID');
  const source = path.resolve(repository);
  const resolvedCommit = run(source, ['rev-parse', `${commit}^{commit}`]).trim();
  if (resolvedCommit !== commit) throw new DiscoveryRefusal('COMMIT_IDENTITY_MISMATCH', 'Pinned commit did not resolve to the supplied immutable ID', [{ supplied: commit, resolved: resolvedCommit }]);
  const entries = run(source, ['ls-tree', '-r', '-z', '--name-only', resolvedCommit]).split('\0').filter(Boolean).sort();
  if (entries.length > maxFiles) throw new DiscoveryRefusal('DISCOVERY_FILE_LIMIT', `Pinned repository has more than ${maxFiles} files`);
  const candidates = entries.filter(pathIsCandidate);
  // Read each selected committed blob once. Large source trees do not turn this
  // metadata compiler into a checkout or a full-file-content scanner.
  const blobs = manifestBlobs(source, resolvedCommit, candidates);
  // Only the one explicitly declared script is read; no Ruby source-tree scan.
  let rubyEntryRegular = false;
  const rubyEntry = rubyProcfileEntry(blobs.get('Procfile')?.value);
  if (rubyEntry && entries.includes(rubyEntry.script)) {
    const mode = run(source, ['ls-tree', resolvedCommit, '--', rubyEntry.script]).split(' ')[0];
    if (mode === '100644' || mode === '100755') {
      rubyEntryRegular = true;
      if (!candidates.includes(rubyEntry.script)) candidates.push(rubyEntry.script);
      blobs.set(rubyEntry.script, blob(source, resolvedCommit, rubyEntry.script));
    }
  }
  const contents = new Map([...blobs].map(([file, item]) => [file, item.value]));
  // Go launchers live in .go source rather than go.mod. Read their bytes in
  // one deterministic, bounded batch solely to discover package-main entry
  // candidates. A cap becomes an explicit measurement frontier, never an
  // invented module-root executable.
  const goSourcePaths = entries.filter(file => file.endsWith('.go') && !file.endsWith('_test.go')).sort();
  const goSourceBatch = boundedTextBlobs(repository, resolvedCommit, goSourcePaths);
  const goSources = new Map([...contents, ...goSourceBatch.values]);
  const evidence = candidates.map(file => {
    const item = blobs.get(file);
    return item.value === null
      ? { path: file, size: item.size, parsing: 'skipped-too-large', digest: sha(`opaque-pinned-blob:${item.size}:${file}`) }
      : { path: file, digest: sha(item.value) };
  });
  const components = [], buildCandidates = [], startCandidates = [], ports = [], stateCandidates = [], boundaryCandidates = [], uncertainties = [], refusals = [];
  let runtimeCandidates = [];
  if (goSourceBatch.capped) uncertainties.push({ code: 'GO_ENTRYPOINT_SOURCE_SCAN_CAPPED', message: 'Go entrypoint discovery examined a deterministic byte-bounded source subset; any unscanned executable package requires bounded runtime measurement.', evidence: [{ scannedFiles: goSourceBatch.selected, eligibleFiles: goSourceBatch.eligible, scannedBytes: goSourceBatch.bytes }] });
  // Parse requirement files before project metadata, regardless of their
  // lexical path order. A PEP 621 dependency declaration is closed only by
  // the exact sibling lock evidence from this immutable commit.
  const pythonRequirements = new Map([...contents].filter(([file, value]) => path.posix.basename(file) === 'requirements.txt' && value !== null).map(([file, value]) => [file, lockedPythonRequirements(value)]).filter(([, value]) => value !== null));
  const pythonProjects = new Set([...contents].filter(([file, value]) => path.posix.basename(file) === 'pyproject.toml' && value !== null).map(([file]) => file));
  const pythonUvLocks = new Set(entries.filter(file => path.posix.basename(file) === 'uv.lock'));
  for (const [file, item] of blobs) if (item.value === null) uncertainties.push({ code: 'DISCOVERY_EVIDENCE_TOO_LARGE', message: `Pinned manifest exceeds ${maxBlobBytes} bytes and was retained as opaque evidence rather than parsed`, evidence: [{ path: file, size: item.size }] });
  for (const file of candidates) {
    const sourceText = contents.get(file);
    if (sourceText === null) continue;
    const base = path.posix.basename(file);
    if (base === 'package.json') parsePackage(file, sourceText, runtimeCandidates, buildCandidates, startCandidates, ports, stateCandidates, boundaryCandidates, uncertainties);
    if (base === 'setup.py') parsePythonPackage(file, sourceText, entries, contents, runtimeCandidates, buildCandidates, startCandidates, uncertainties);
    if (['pyproject.toml', 'requirements.txt', 'Pipfile'].includes(base)) {
      const project = path.posix.join(path.posix.dirname(file), 'pyproject.toml');
      parsePython(file, sourceText, runtimeCandidates, buildCandidates, startCandidates, stateCandidates, boundaryCandidates, uncertainties, pythonRequirements, pythonProjects.has(project), pythonUvLocks.has(path.posix.join(path.posix.dirname(file), 'uv.lock')));
      if (base === 'pyproject.toml') parsePythonPackage(file, sourceText, entries, contents, runtimeCandidates, buildCandidates, startCandidates, uncertainties);
    }
    if (base === 'go.mod') parseGo(file, sourceText, runtimeCandidates, buildCandidates, startCandidates, stateCandidates, boundaryCandidates, goSources);
    if (/\.(?:csproj|fsproj)$/i.test(base)) parseDotnet(file, sourceText, entries, runtimeCandidates, buildCandidates, startCandidates, uncertainties);
    if (base === 'Cargo.toml') parseCargo(file, sourceText, runtimeCandidates, buildCandidates, startCandidates, boundaryCandidates, uncertainties, entries);
    if (base === 'pom.xml') runtimeCandidates.push({ id: `jvm:${file}`, runtime: 'jvm', confidence: 'high', evidence: [{ path: file, digest: sha(sourceText) }] });
    if (base === 'composer.json') parseComposer(file, sourceText, runtimeCandidates, buildCandidates, startCandidates, uncertainties, {applicationRoot: file === 'composer.json' || !entries.includes('composer.json'), contents});
    if (base === 'Gemfile') parseRuby(file, sourceText, entries, contents, rubyEntryRegular, runtimeCandidates, buildCandidates, startCandidates, uncertainties);
    if (base === 'firebase.json') parseFirebase(file, sourceText, components, ports, stateCandidates, boundaryCandidates, uncertainties);
    // A known manifest outside the current source materializer vocabulary is
    // still executable repository evidence. Route it through the same bounded
    // owned measurement lane as an unfamiliar stack; never turn a finite
    // adapter catalogue into a claim that the repository cannot run.
    if (['build.gradle', 'build.gradle.kts', 'mix.exs', 'Package.swift'].includes(base)) {
      runtimeCandidates.push({ id: `measured-manifest:${file}`, runtime: 'measured', confidence: 'medium', evidence: [{ path: file, digest: sha(sourceText) }], measuredDiscoveryRequired: true });
      uncertainties.push({ code: 'RUNTIME_MEASUREMENT_REQUIRED', message: `Repository declares ${base}; Worlds will establish its toolchain and launcher through bounded owned measurement.`, evidence: [{ path: file, digest: sha(sourceText) }] });
    }
    if (/^(?:compose|docker-compose)\.(?:ya?ml)$/i.test(base)) parseCompose(file, sourceText, components, ports, stateCandidates, boundaryCandidates, uncertainties);
    if (/(^|\/)Dockerfile[^/]*$/i.test(file) && !file.endsWith('.dockerignore')) parseDockerfile(file, sourceText, components, runtimeCandidates, startCandidates, uncertainties);
    if (/(^|\/)(?:k8s|kubernetes|deploy|manifests)\/.+\.(?:ya?ml|json)$/i.test(file)) parseKubernetes(file, sourceText, components, ports, stateCandidates, uncertainties);
  }
  // Read only literal local entry files declared by package scripts. This adds
  // request-surface evidence without treating all application code as a
  // discovery input or executing any repository content.
  const nodeEntries = [];
  for (const [file, item] of blobs) if (path.posix.basename(file) === 'package.json' && item.value !== null) {
    try {
      const pkg = JSON.parse(item.value), entries = [];
      for (const command of Object.values(pkg.scripts ?? {})) { const entry = literalNodeEntry(command); if (entry) entries.push(entry); }
      const main = literalNodeModuleEntry(pkg.main); if (main) entries.push(main);
      if (typeof pkg.bin === 'string') { const bin = literalNodeModuleEntry(pkg.bin); if (bin) entries.push(bin); }
      else if (pkg.bin && typeof pkg.bin === 'object' && !Array.isArray(pkg.bin)) for (const value of Object.values(pkg.bin)) { const bin = literalNodeModuleEntry(value); if (bin) entries.push(bin); }
      for (const entry of entries) nodeEntries.push(path.posix.normalize(path.posix.join(path.posix.dirname(file), entry)));
    } catch { /* existing manifest uncertainty covers malformed input */ }
  }
  const nodeSourceClosure=nodeExecutableSourceClosure(source, resolvedCommit, entries, nodeEntries);
  if(nodeSourceClosure.capped)uncertainties.push({code:'NODE_EXECUTABLE_SOURCE_SCAN_CAPPED',message:'Node executable source closure could not be completely inspected; unscanned external boundaries require measured discovery.',evidence:[{scannedFiles:nodeSourceClosure.files.length,scannedBytes:nodeSourceClosure.bytes}]});
  staticNodeProviderEvidence(source, resolvedCommit, nodeSourceClosure.files, boundaryCandidates);
  // Node sources are scanned only through the entry-rooted closure above.
  // Sending every remaining .js/.ts blob through the generic URL scanner
  // would reintroduce false provider obligations from tests and tooling.
  const sourceFiles=entries.filter(file => /\.(?:py|go|rb|php|java|rs|cs|kt|swift)$/i.test(file));
  staticExternalOriginEvidence(source, resolvedCommit, sourceFiles, boundaryCandidates, uncertainties);
  // Maven's pom.xml is committed runtime evidence. The dependency-free JDK
  // convention compiles Main.java alone; otherwise a root project that
  // packages one executable jar is built by Maven and launched with java -jar.
  const pom=contents.get('pom.xml'), main=contents.get('src/main/java/Main.java');
  if (pom !== undefined && main !== undefined) {
    if (/<dependencies\b/i.test(pom)) uncertainties.push({ code: 'JVM_DEPENDENCIES_UNRESOLVED', message: 'Maven dependency resolution needs a dedicated credential and dependency adapter; no JVM command was proposed', evidence: [{ path: 'pom.xml' }] });
    else if (/^\s*package\s+/m.test(main) || !/\b(?:public\s+)?class\s+Main\b/.test(main)) uncertainties.push({ code: 'JVM_MAIN_CONVENTION_UNRESOLVED', message: 'The JDK-only adapter requires a package-free Main class at src/main/java/Main.java', evidence: [{ path: 'src/main/java/Main.java' }] });
    else {
      const evidence=[{ path: 'pom.xml', digest: sha(pom) },{ path: 'src/main/java/Main.java', digest: sha(main) }];
      buildCandidates.push({ id: 'jvm:plain-main:build', kind: 'jvm-plain-main-build', command: 'javac -d .worlds-out src/main/java/Main.java', confidence: 'high', evidence });
      startCandidates.push({ id: 'jvm:plain-main:start', kind: 'jvm-plain-main', command: 'java -cp .worlds-out Main', confidence: 'high', evidence });
    }
  } else if (pom) {
    const maven = mavenApplication(pom, entries, files => boundedTextBlobs(repository, resolvedCommit, files).values);
    if (maven) {
      const evidence = [{ path: 'pom.xml', digest: sha(pom) }, { path: maven.entry, digest: sha(maven.entryText) }];
      buildCandidates.push({ id: 'jvm:maven:build', kind: 'jvm-maven-package', command: 'mvn -B -q -DskipTests package', confidence: 'high', evidence });
      startCandidates.push({ id: 'jvm:maven:start', kind: 'jvm-maven-jar', command: `java -jar ${maven.jar}`, confidence: 'high', evidence });
    }
  }
  // A manifest is not automatically a process. Keep library/package manifests
  // as discovery evidence, but schedule worlds only for runtimes whose pinned
  // manifest participates in at least one independently discovered launcher.
  // This prevents large workspaces from multiplying hundreds of false worlds.
  const launchEvidencePaths = new Set(startCandidates.flatMap(candidate => (candidate.evidence ?? []).map(item => item?.path).filter(path => typeof path === 'string')));
  runtimeCandidates = runtimeCandidates.filter(candidate => (candidate.evidence ?? []).some(item => launchEvidencePaths.has(item?.path)) || candidate.runtime === 'measured');
  // A missing known manifest is not evidence that the repository is
  // unexecutable.  Preserve a bounded, repository-derived measurement lane so
  // an unfamiliar stack reaches worker-owned discovery instead of being
  // rejected by a vocabulary list.  This candidate is deliberately never
  // autonomously launchable: measured discovery must establish its toolchain,
  // build closure, and entrypoint before execution.
  if (!runtimeCandidates.length) {
    const inventoryDigest = digest({ entries: [...entries].sort() });
    runtimeCandidates.push({ id: 'measured:repository-runtime', runtime: 'measured', confidence: 'low', evidence: [{ path: '.worlds/source-inventory', digest: inventoryDigest }], measuredDiscoveryRequired: true });
    uncertainties.push({ code: 'RUNTIME_MEASUREMENT_REQUIRED', message: 'No recognized runtime manifest was found. Worlds will perform bounded repository-derived runtime measurement and will not invent a launcher.', evidence: [{ paths: entries.length, inventoryDigest }] });
  }
  if (!startCandidates.length) uncertainties.push({ code: 'START_COMMAND_UNRESOLVED', message: 'No authoritative application start command was found; no process may be launched from this proposal.', evidence: evidence.map(({ path: file }) => ({ path: file })) });
  if (!components.length && runtimeCandidates.length) components.push({ id: 'repository-application', kind: 'application', confidence: 'low', evidence: runtimeCandidates.flatMap(c => c.evidence), launch: null });
  const proposal = stable({
    kind: 'RepositoryDiscovery', version: REPOSITORY_DISCOVERY_VERSION, status: refusals.length ? 'refused' : 'proposed',
    source: { kind: 'git-pinned-repository', commit: resolvedCommit, tree: run(source, ['rev-parse', `${resolvedCommit}^{tree}`]).trim() },
    runnable: false, executionStatus: 'review-required', evidence: sortBy(evidence, 'path'), components: sortBy(components), runtimeCandidates: sortBy(runtimeCandidates), buildCandidates: sortBy(buildCandidates), startCandidates: sortBy(startCandidates),
    ports: sortBy(ports, 'port'), stateCandidates: sortBy(stateCandidates), boundaryCandidates: sortBy(boundaryCandidates), uncertainties: sortBy(uncertainties, 'code'), refusals: sortBy(refusals, 'code'),
  });
  const capsuleBody = stable({ kind: 'ExecutionCapsule', version: 1, executionStatus: 'review-required', source: proposal.source, discoveryDigest: digest(proposal), components: proposal.components, runtimeCandidates: proposal.runtimeCandidates, buildCandidates: proposal.buildCandidates, startCandidates: proposal.startCandidates, ports: proposal.ports, stateCandidates: proposal.stateCandidates, boundaryCandidates: proposal.boundaryCandidates, uncertainties: proposal.uncertainties });
  return stable({ ...proposal, capsule: refusals.length ? null : { ...capsuleBody, digest: digest(capsuleBody), materializations: [] } });
}
