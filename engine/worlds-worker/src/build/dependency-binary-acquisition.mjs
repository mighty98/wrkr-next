import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
const hash = value => `sha256:${createHash('sha256').update(value).digest('hex')}`;
const digestFile = file => hash(readFileSync(file));
const digest = value => hash(JSON.stringify(value));
const sha = /^sha256:[a-f0-9]{64}$/;
/** Attests a bounded, owned network acquisition before the artifact enters an offline closure. */
export function attestOwnedDependencyBinaryAcquisition({ source, lockDigest, dependency, platform, network, artifactPath, checksumPath, binaryPath } = {}) {
  if (!source || !/^[a-f0-9]{40,64}$/i.test(source.commit ?? '') || !/^[a-f0-9]{40,64}$/i.test(source.tree ?? '') || !sha.test(lockDigest ?? '') || !dependency || typeof dependency.name !== 'string' || typeof dependency.version !== 'string' || typeof dependency.url !== 'string' || !/^https:\/\//.test(dependency.url) || !platform || typeof platform.os !== 'string' || typeof platform.arch !== 'string' || !network || network.phase !== 'explicit-owned-bounded' || network.publicEgress !== true || !Number.isInteger(network.maxBytes) || network.maxBytes < 1 || !artifactPath || !checksumPath || !binaryPath) throw Error('Exact source/lock/dependency/platform and bounded owned acquisition required');
  const compressed = statSync(artifactPath); const binary = statSync(binaryPath);
  if (!compressed.isFile() || !binary.isFile() || compressed.size > network.maxBytes || binary.size > network.maxBytes * 8) throw Error('Dependency binary acquisition exceeds bounded artifact policy');
  const checksum = readFileSync(checksumPath, 'utf8').trim().split(/\s+/)[0];
  if (!/^[a-f0-9]{64}$/i.test(checksum) || digestFile(artifactPath) !== `sha256:${checksum.toLowerCase()}`) throw Error('Dependency binary checksum mismatch');
  const body = { kind: 'WorldsOwnedDependencyBinaryAcquisition', version: 1, status: 'acquired', source, lockDigest, dependency, platform, network, artifact: { compressedDigest: digestFile(artifactPath), compressedBytes: compressed.size, binaryDigest: digestFile(binaryPath), binaryBytes: binary.size } };
  return Object.freeze({ ...body, digest: digest(body) });
}
