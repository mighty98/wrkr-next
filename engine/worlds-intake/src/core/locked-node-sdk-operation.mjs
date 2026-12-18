/**
 * Provider-neutral bridge for Node SDKs whose endpoint is hidden behind an
 * installed dependency.  A lockfile proves which SDK artifact was selected;
 * a private gateway observation proves one concrete wire operation.  Neither
 * fact alone is allowed to infer the other.
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';

const sha = value => `sha256:${createHash('sha256').update(value).digest('hex')}`;
const json = value => JSON.stringify(value, Object.keys(value ?? {}).sort());
const hash = value => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/i.test(value);
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
const packageName = value => typeof value === 'string' && /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i.test(value);
const refusal = (source, code, message, evidence = []) => Object.freeze({ kind: 'LockedNodeSdkOperationCandidate', version: 1, status: 'insufficient-evidence', source: source ?? null, refusal: { code, message, evidence }, digest: sha(json({ kind: 'LockedNodeSdkOperationCandidate', version: 1, status: 'insufficient-evidence', source: source ?? null, refusal: { code, message, evidence } })) });
function git(repository, args) { return execFileSync('git', ['-C', repository, ...args], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }); }
function gitBlob(repository, commit, file) { try { return git(repository, ['show', `${commit}:${file}`]); } catch { return null; } }
function safeRelative(value) { return typeof value === 'string' && value && !path.isAbsolute(value) && !value.split(/[\\/]/).includes('..') && !value.includes('\0'); }

/**
 * Returns a source+lock+installed-artifact bound candidate after a worker has
 * captured a request via its private domain-preserving gateway.  The caller
 * supplies no provider protocol name: operation identity is only hostname,
 * method, path and raw transcript hashes.  A malformed/missing artifact or
 * an unsealed observation produces a typed refusal suitable for a ledger.
 */
export function deriveLockedNodeSdkOperationCandidate({ repository, commit, source, lockfilePath, package: name, installedPackagePath, observation } = {}) {
  if (typeof repository !== 'string' || !path.isAbsolute(repository) || typeof commit !== 'string' || !/^[a-f0-9]{40,64}$/i.test(commit) || !plain(source) || !safeRelative(source.path) || !hash(source.digest) || !safeRelative(lockfilePath) || !packageName(name)) throw new Error('Pinned repository, source evidence, npm lockfile and SDK package are required');
  let current; try { current = git(repository, ['rev-parse', `${commit}^{commit}`]).trim(); } catch { return refusal({ commit, tree: null }, 'SDK_SOURCE_UNAVAILABLE', 'Pinned repository commit is unavailable.'); }
  if (current !== commit) return refusal({ commit, tree: null }, 'SDK_SOURCE_COMMIT_MISMATCH', 'Requested SDK source does not name the pinned commit.');
  const sourceBytes = gitBlob(repository, commit, source.path);
  if (sourceBytes === null || sha(sourceBytes) !== source.digest) return refusal({ commit, tree: null }, 'SDK_IMPORT_SOURCE_MISMATCH', 'Source import evidence is unavailable or differs from the pinned source blob.', [{ path: source.path }]);
  const lockBytes = gitBlob(repository, commit, lockfilePath);
  if (lockBytes === null) return refusal({ commit, tree: null }, 'SDK_LOCKFILE_UNAVAILABLE', 'Pinned npm lockfile is unavailable.', [{ path: lockfilePath }]);
  let lock; try { lock = JSON.parse(lockBytes); } catch { return refusal({ commit, tree: null }, 'SDK_LOCKFILE_MALFORMED', 'Pinned npm lockfile is not valid JSON.', [{ path: lockfilePath, digest: sha(lockBytes) }]); }
  const entry = lock?.packages?.[`node_modules/${name}`];
  if (!plain(entry) || typeof entry.version !== 'string' || !entry.version || typeof entry.integrity !== 'string' || !entry.integrity.startsWith('sha')) return refusal({ commit, tree: null }, 'SDK_LOCK_ENTRY_MISSING', 'Pinned lockfile has no integrity-bound direct SDK artifact entry.', [{ path: lockfilePath, package: name }]);
  if (typeof installedPackagePath !== 'string' || !path.isAbsolute(installedPackagePath)) return refusal({ commit, tree: null }, 'SDK_ARTIFACT_UNAVAILABLE', 'A materialized SDK package directory is required for artifact identity.', [{ package: name, version: entry.version }]);
  const manifestPath = path.join(installedPackagePath, 'package.json'); let manifestBytes, manifest;
  try { if (!lstatSync(manifestPath).isFile()) throw new Error('not regular'); manifestBytes = readFileSync(manifestPath); manifest = JSON.parse(manifestBytes); } catch { return refusal({ commit, tree: null }, 'SDK_ARTIFACT_UNREADABLE', 'Materialized SDK package manifest is unavailable.', [{ package: name }]); }
  if (manifest.name !== name || manifest.version !== entry.version) return refusal({ commit, tree: null }, 'SDK_ARTIFACT_LOCK_MISMATCH', 'Materialized SDK manifest does not match the pinned lockfile artifact.', [{ package: name, expectedVersion: entry.version }]);
  const sourceCoordinate = { commit, tree: git(repository, ['rev-parse', `${commit}^{tree}`]).trim(), path: source.path, digest: source.digest };
  const artifact = { package: name, version: entry.version, integrity: entry.integrity, lockfile: { path: lockfilePath, digest: sha(lockBytes) }, manifestDigest: sha(manifestBytes) };
  if (!plain(observation) || observation.kind !== 'DomainPreservingGatewayRequestObservation' || observation.sealed !== true || observation.sourceBinding?.commit !== commit || observation.sourceBinding?.tree !== sourceCoordinate.tree || observation.sourceBinding?.sourceDigest !== source.digest || observation.sdkArtifact?.package !== name || observation.sdkArtifact?.manifestDigest !== artifact.manifestDigest || typeof observation.hostname !== 'string' || !/^[a-z0-9.-]+$/i.test(observation.hostname) || !['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(observation.method) || typeof observation.path !== 'string' || !observation.path.startsWith('/') || !hash(observation.requestTranscriptSha256) || !hash(observation.responseTranscriptSha256) || observation.cleanupVerified !== true || observation.privateNetwork !== true) return refusal({ commit, tree: sourceCoordinate.tree }, 'SDK_GATEWAY_OBSERVATION_REQUIRED', 'A sealed private-gateway request bound to this exact source and installed SDK artifact is required.', [{ package: name, lockDigest: artifact.lockfile.digest }]);
  const operation = { hostname: observation.hostname.toLowerCase(), method: observation.method, path: observation.path, requestTranscriptSha256: observation.requestTranscriptSha256, responseTranscriptSha256: observation.responseTranscriptSha256 };
  const body = { kind: 'LockedNodeSdkOperationCandidate', version: 1, status: 'observed', source: sourceCoordinate, artifact, operation, privateGateway: { sealed: true, privateNetwork: true, cleanupVerified: true } };
  return Object.freeze({ ...body, digest: sha(json(body)) });
}
