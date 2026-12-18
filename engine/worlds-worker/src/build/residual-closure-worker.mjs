import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, readFile, readlink, realpath } from 'node:fs/promises';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { issueResidualClosureBatchObservation, verifyResidualClosureSchedule } from '@thewrkr/worlds-intake/core/residual-closure-schedule';

const sha = bytes => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const path = value => typeof value === 'string' && value && !isAbsolute(value) && !value.split('/').some(part => !part || part === '.' || part === '..');
const canonical = value => JSON.stringify(stable(value));
const stable = value => Array.isArray(value) ? value.map(stable) : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, stable(item)])) : value;
const blocker = value => sha(Buffer.from(canonical(value)));

function git(root, args) { return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024 }).trim(); }

/**
 * Execute one residual closure batch inside a clean, pinned source world.
 * Collectors are Worlds/platform adapters keyed by mechanism, never a
 * developer-provided test fixture. A missing or failed collector produces an
 * explicit signed frontier record, so a universal run advances without
 * manufacturing a success claim.
 */
export async function executeResidualClosureBatch({ schedule, batchDigest, sourceRoot, collectors = {}, issuer, issuedAt, expiresAt, privateKey } = {}) {
  const verified = verifyResidualClosureSchedule(schedule);
  const batch = verified.batches.find(item => item.digest === batchDigest);
  if (!batch || typeof sourceRoot !== 'string' || !sourceRoot || !plain(collectors)) throw Error('Residual closure execution needs a scheduled batch, clean source root, and collector registry');
  const root = resolve(sourceRoot);
  if (git(root, ['rev-parse', 'HEAD']) !== verified.source.revision || git(root, ['status', '--porcelain=v1']) !== '') throw Error('Residual closure execution refuses a source world that is not the pinned clean Git revision');
  const observations = await Promise.all(batch.entries.map(async target => {
    const witness = await sourceWitness(root, target.evidence.path);
    if (witness.sha256 !== target.evidence.sourceSha256) throw Error(`Residual closure source witness differs at '${target.evidence.path}'`);
    const collector = collectors[target.mechanism];
    if (typeof collector !== 'function') return { target, status: 'unresolved', blockerDigest: blocker({ kind: 'missing-residual-collector-v1', mechanism: target.mechanism, source: target.evidence }) };
    try {
      const result = await collector(Object.freeze({ target, source: Object.freeze({ root, path: target.evidence.path, absolutePath: witness.kind === 'file' ? join(root, target.evidence.path) : null, resolvedPath: witness.resolvedPath, linkTarget: witness.linkTarget, kind: witness.kind, sha256: witness.sha256 }) }));
      if (!plain(result) || !['satisfied', 'unresolved'].includes(result.status)) return { target, status: 'unresolved', blockerDigest: blocker({ kind: 'invalid-residual-collector-result-v1', mechanism: target.mechanism, source: target.evidence }) };
      return result.status === 'satisfied' ? { target, status: 'satisfied', evidence: result.evidence } : { target, status: 'unresolved', blockerDigest: typeof result.blockerDigest === 'string' ? result.blockerDigest : blocker({ kind: 'collector-unresolved-v1', mechanism: target.mechanism, source: target.evidence }) };
    } catch (error) {
      return { target, status: 'unresolved', blockerDigest: blocker({ kind: 'residual-collector-failed-v1', mechanism: target.mechanism, source: target.evidence, error: error instanceof Error ? error.name : typeof error }) };
    }
  }));
  return issueResidualClosureBatchObservation({ schedule: verified, batchDigest: batch.digest, sealedTraceDigest: traceDigest(verified, batch, observations), observations, issuer, issuedAt, expiresAt, privateKey });
}

async function sourceWitness(root, relativePath) {
  if (!path(relativePath)) throw Error('Residual closure source witness path is unsafe');
  const full = join(root, relativePath), info = await lstat(full);
  if (info.isSymbolicLink()) {
    const target = await readlink(full);
    const rootPhysical = await realpath(root), resolved = await realpath(full).catch(() => null);
    // The link itself is source evidence, but a collector may dereference it
    // only when its resolved endpoint stays inside this isolated world.
    const resolvedPath = resolved && (resolved === rootPhysical || resolved.startsWith(`${rootPhysical}${sep}`)) ? resolved : null;
    return { kind: 'symlink', linkTarget: target, resolvedPath, sha256: sha(Buffer.from(`resolve-symlink-v1\0${target}`)) };
  }
  if (!info.isFile()) throw Error('Residual closure source witness is not a regular file or symbolic link');
  return { kind: 'file', linkTarget: null, resolvedPath: null, sha256: sha(await readFile(full)) };
}

function traceDigest(schedule, batch, observations) {
  return blocker({ kind: 'worlds-residual-closure-execution-trace-v1', scheduleDigest: schedule.digest, batchDigest: batch.digest, source: schedule.source, observations });
}
