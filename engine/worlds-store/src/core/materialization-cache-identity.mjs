import {MAX_GENERATED_RECIPE_BYTES} from './source-build-limits.mjs';
import { createHash } from 'node:crypto';

const canonical = value => JSON.stringify(value, (_, entry) => entry && typeof entry === 'object' && !Array.isArray(entry) ? Object.fromEntries(Object.keys(entry).sort().map(key => [key, entry[key]])) : entry);
const digest = value => `sha256:${createHash('sha256').update(canonical(value)).digest('hex')}`;
const hash = value => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value);

/**
 * Identity for reusable immutable materializations. Build networking is not an
 * artifact identity dimension: a retained OCI archive is already the exact
 * output of its recorded build, and the source receipt preserves whether that
 * original build had explicit network access. Deliberately omits secrets,
 * world IDs, ports and mutable provider/database state. A caller can reuse an
 * entry only after validating the exact retained artifact separately.
 */
export function compileMaterializationCacheIdentity(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Materialization cache input required');
  const allowed = ['sourceCommit', 'sourceTree', 'discoveryDigest', 'runtime', 'generatedDockerfile', 'targetPlatform', 'buildNetworkPolicy', 'materializerVersion', 'buildkitImage'];
  if (Object.keys(input).some(key => !allowed.includes(key))) throw new Error('Unknown materialization cache identity field');
  if (typeof input.sourceCommit !== 'string' || !/^[a-f0-9]{40,64}$/.test(input.sourceCommit)) throw new Error('Pinned source commit required');
  if (typeof input.sourceTree !== 'string' || !/^[a-f0-9]{40,64}$/.test(input.sourceTree)) throw new Error('Pinned source tree required');
  if (!hash(input.discoveryDigest)) throw new Error('Discovery digest required');
  if (typeof input.runtime !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/.test(input.runtime)) throw new Error('Runtime identity required');
  if (typeof input.generatedDockerfile !== 'string' || !input.generatedDockerfile) throw new Error('Generated Dockerfile required');
  if (Buffer.byteLength(input.generatedDockerfile) > MAX_GENERATED_RECIPE_BYTES) throw new Error('Generated Dockerfile exceeds recipe byte limit');
  if (typeof input.targetPlatform !== 'string' || !/^[a-z0-9]+\/[a-z0-9]+(?:\/[a-z0-9]+)?$/.test(input.targetPlatform)) throw new Error('Target platform required');
  if (!['none', 'explicit', 'artifact-identity-only'].includes(input.buildNetworkPolicy)) throw new Error('Build network policy required');
  if (!Number.isSafeInteger(input.materializerVersion) || input.materializerVersion < 1) throw new Error('Materializer version required');
  if (input.buildkitImage !== undefined && (typeof input.buildkitImage !== 'string' || !/^[a-z0-9./_-]+@sha256:[a-f0-9]{64}$/.test(input.buildkitImage))) throw new Error('Pinned BuildKit image required when supplied');
  // A commit object and its tree are separately observed at intake. Keep both
  // in the global immutable-artifact key: a cache must never turn a malformed
  // or substituted source attestation into cross-repository reuse merely
  // because its commit string happens to match.
  const body = { kind: 'MaterializationCacheIdentity', version: 2, sourceCommit: input.sourceCommit, sourceTree: input.sourceTree, discoveryDigest: input.discoveryDigest, runtime: input.runtime, generatedDockerfileDigest: digest(input.generatedDockerfile), targetPlatform: input.targetPlatform, buildNetworkPolicy: input.buildNetworkPolicy, materializerVersion: input.materializerVersion, buildkitImage: input.buildkitImage ?? null };
  return Object.freeze({ ...body, digest: digest(body) });
}
