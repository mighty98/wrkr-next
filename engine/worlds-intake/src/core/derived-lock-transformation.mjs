import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
const sha = value => `sha256:${createHash('sha256').update(value).digest('hex')}`;
const digest = value => `sha256:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`;
const hash = value => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value);
const plain = value => value && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
const exact = (value, keys, label) => { if (!plain(value) || Object.keys(value).some(key => !keys.includes(key))) throw new Error(`Invalid ${label}`); };
function regular(file, label) { const stat = lstatSync(file); if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 64 * 1024 * 1024) throw new Error(`${label} must be a bounded regular file`); return readFileSync(file); }
function git(repository, args) { return execFileSync('git', ['-C', repository, ...args], { encoding: null, maxBuffer: 80 * 1024 * 1024 }); }
/**
 * Binds a derived package-manager lock to immutable source bytes and the exact
 * local transformer binary. It deliberately attests bytes and transform identity;
 * it never treats a derived lock as the repository lock or a runtime certificate.
 */
export function attestDerivedLockTransformation({ repository, source, sourceLockPath, derivedLockPath, target, transform, cleanup, expected } = {}) {
 if (typeof repository !== 'string' || !path.isAbsolute(repository) || !plain(source) || !/^[a-f0-9]{40,64}$/i.test(source.commit) || !/^[a-f0-9]{40,64}$/i.test(source.tree) || typeof sourceLockPath !== 'string' || !sourceLockPath || path.isAbsolute(sourceLockPath) || sourceLockPath.includes('..') || typeof derivedLockPath !== 'string' || !path.isAbsolute(derivedLockPath) || typeof target !== 'string' || !target || target.length > 512) throw new Error('Pinned repository source, lock paths, and target required');
 exact(transform, ['engine', 'version', 'command', 'binaryPath', 'binaryDigest'], 'derived-lock transform');
 if (!/^[a-z0-9._-]+$/i.test(transform.engine) || typeof transform.version !== 'string' || !transform.version || !Array.isArray(transform.command) || !transform.command.length || transform.command.some(value => typeof value !== 'string' || !value || value.length > 1024) || typeof transform.binaryPath !== 'string' || !path.isAbsolute(transform.binaryPath) || !hash(transform.binaryDigest)) throw new Error('Exact transform identity required');
 exact(cleanup, ['processAbsent', 'temporaryStageAbsent', 'retainedOutput'], 'transform cleanup');
 if (cleanup.processAbsent !== true || cleanup.temporaryStageAbsent !== true || cleanup.retainedOutput !== true) throw new Error('Completed transform cleanup evidence required');
 let commit; try { commit = git(repository, ['rev-parse', `${source.commit}^{commit}`]).toString().trim(); } catch { throw new Error('Pinned source commit unavailable'); }
 if (commit !== source.commit) throw new Error('Pinned source commit mismatch');
 let sourceBytes; try { sourceBytes = git(repository, ['show', `${source.commit}:${sourceLockPath}`]); } catch { throw new Error('Pinned source lock blob unavailable'); }
 const sourceLockDigest = sha(sourceBytes), derivedBytes = regular(derivedLockPath, 'Derived lock'), derivedLockDigest = sha(derivedBytes), binaryDigest = sha(regular(transform.binaryPath, 'Transform binary'));
 if (binaryDigest !== transform.binaryDigest) throw new Error('Transform binary digest mismatch');
 if (expected !== undefined) { exact(expected, ['sourceLockDigest', 'derivedLockDigest', 'transformBinaryDigest'], 'expected transform identity'); if (!hash(expected.sourceLockDigest) || !hash(expected.derivedLockDigest) || !hash(expected.transformBinaryDigest) || expected.sourceLockDigest !== sourceLockDigest || expected.derivedLockDigest !== derivedLockDigest || expected.transformBinaryDigest !== binaryDigest) throw new Error('Derived lock or transformer differs from expected identity'); }
 const body = { kind: 'SourceDerivedLockTransformationAttestation', version: 1, source: { commit: source.commit, tree: source.tree }, sourceLock: { path: sourceLockPath, bytes: sourceBytes.length, digest: sourceLockDigest }, derivedLock: { path: derivedLockPath, bytes: derivedBytes.length, digest: derivedLockDigest }, target, transform: { engine: transform.engine, version: transform.version, command: [...transform.command], binaryDigest }, cleanup: { ...cleanup }, scope: 'dependency-closure-provenance-only' };
 return Object.freeze({ ...body, digest: digest(body) });
}
