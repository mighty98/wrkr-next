import { constants, copyFile, lstat, mkdir, open, realpath, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';

const digestFile = async file => { const hash = createHash('sha256'); const handle = await open(file, 'r'); try { for await (const chunk of handle.createReadStream()) hash.update(chunk); } finally { await handle.close(); } return `sha256:${hash.digest('hex')}`; };
const regular = async file => { const entry = await lstat(file); if (!entry.isFile() || entry.isSymbolicLink()) throw new Error('State fork requires a regular non-symlink checkpoint file'); return entry; };

/** Create one independently mutable state child from an immutable owned checkpoint. */
export async function forkOwnedStateFile({ source, destination, expectedDigest, maxBytes = 1024 * 1024 * 1024, allowCopyFallback = true } = {}) {
  if (typeof source !== 'string' || !path.isAbsolute(source) || typeof destination !== 'string' || !path.isAbsolute(destination) || source === destination) throw new Error('Distinct absolute state paths required');
  if (typeof expectedDigest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(expectedDigest) || !Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new Error('Valid state identity and byte ceiling required');
  const sourcePath = await realpath(source), sourceStat = await regular(sourcePath); if (sourceStat.size > maxBytes) throw new Error('State checkpoint exceeds fork byte ceiling');
  if (await digestFile(sourcePath) !== expectedDigest) throw new Error('State checkpoint identity mismatch');
  const parent = await realpath(path.dirname(destination)), destinationPath = path.join(parent, path.basename(destination));
  try { await lstat(destinationPath); throw new Error('State fork destination already exists'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  let strategy = 'reflink';
  try { await copyFile(sourcePath, destinationPath, constants.COPYFILE_FICLONE_FORCE); }
  catch (error) { if (!allowCopyFallback) throw Object.assign(new Error('Copy-on-write state fork unavailable'), { cause: error }); strategy = 'bounded-copy'; await copyFile(sourcePath, destinationPath, constants.COPYFILE_EXCL); }
  const child = await regular(destinationPath); if (child.size !== sourceStat.size || await digestFile(destinationPath) !== expectedDigest) throw new Error('State fork output identity mismatch');
  return Object.freeze({ kind: 'OwnedStateFork', version: 1, source: sourcePath, destination: destinationPath, digest: expectedDigest, bytes: sourceStat.size, strategy });
}

async function stateTree(root, maxBytes, maxFiles) {
  const rootPath = await realpath(root); const rootEntry = await lstat(rootPath);
  if (!rootEntry.isDirectory() || rootEntry.isSymbolicLink()) throw new Error('State tree requires an owned non-symlink directory');
  const entries = []; let totalBytes = 0;
  async function visit(directory, relative = '') {
    const children = await (await import('node:fs/promises')).readdir(directory, { withFileTypes: true });
    for (const child of children.sort((a, b) => a.name.localeCompare(b.name))) {
      const childRelative = relative ? `${relative}/${child.name}` : child.name, childPath = path.join(directory, child.name);
      if (child.isSymbolicLink()) throw new Error('State tree cannot contain symlinks');
      if (child.isDirectory()) { entries.push({ relative: childRelative, type: 'directory' }); await visit(childPath, childRelative); continue; }
      if (!child.isFile()) throw new Error('State tree contains unsupported entry');
      const info = await lstat(childPath); totalBytes += info.size;
      if (totalBytes > maxBytes || entries.length >= maxFiles) throw new Error('State tree exceeds fork bounds');
      entries.push({ relative: childRelative, type: 'file', bytes: info.size, digest: await digestFile(childPath) });
    }
  }
  await visit(rootPath); return { rootPath, entries, bytes: totalBytes, digest: `sha256:${createHash('sha256').update(JSON.stringify(entries)).digest('hex')}` };
}
/**
 * Fork an owned state directory with a validated manifest. It makes no claim
 * that a filesystem supports COW: every file records whether reflink or the
 * bounded-copy fallback was used. Callers still restore domain-specific state
 * semantics after the byte-safe fork.
 */
export async function forkOwnedStateTree({ source, destination, expectedDigest, maxBytes = 1024 * 1024 * 1024, maxFiles = 10_000, allowCopyFallback = true } = {}) {
  if (typeof source !== 'string' || !path.isAbsolute(source) || typeof destination !== 'string' || !path.isAbsolute(destination) || source === destination) throw new Error('Distinct absolute state tree paths required');
  if (!/^sha256:[a-f0-9]{64}$/.test(expectedDigest ?? '') || !Number.isSafeInteger(maxBytes) || maxBytes < 1 || !Number.isSafeInteger(maxFiles) || maxFiles < 1) throw new Error('Valid state tree identity and bounds required');
  const baseline = await stateTree(source, maxBytes, maxFiles); if (baseline.digest !== expectedDigest) throw new Error('State tree identity mismatch');
  const parent = await realpath(path.dirname(destination)), target = path.join(parent, path.basename(destination));
  try { await lstat(target); throw new Error('State tree fork destination already exists'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  await mkdir(target, { mode: 0o700 }); const strategies = new Set();
  try {
    for (const entry of baseline.entries) {
      const output = path.join(target, entry.relative);
      if (entry.type === 'directory') { await mkdir(output, { mode: 0o700 }); continue; }
      await mkdir(path.dirname(output), { recursive: true, mode: 0o700 });
      try { await copyFile(path.join(baseline.rootPath, entry.relative), output, constants.COPYFILE_FICLONE_FORCE | constants.COPYFILE_EXCL); strategies.add('reflink'); }
      catch (error) { if (!allowCopyFallback) throw Object.assign(new Error('Copy-on-write state tree fork unavailable'), { cause: error }); await copyFile(path.join(baseline.rootPath, entry.relative), output, constants.COPYFILE_EXCL); strategies.add('bounded-copy'); }
    }
    const child = await stateTree(target, maxBytes, maxFiles); if (child.digest !== expectedDigest) throw new Error('State tree fork output identity mismatch');
    return Object.freeze({ kind: 'OwnedStateTreeFork', version: 1, source: baseline.rootPath, destination: target, digest: expectedDigest, bytes: baseline.bytes, files: baseline.entries.filter(x => x.type === 'file').length, strategy: strategies.size === 1 ? [...strategies][0] : 'mixed' });
  } catch (error) { await (await import('node:fs/promises')).rm(target, { recursive: true, force: true }); throw error; }
}
export async function ownedStateTreeIdentity({ source, maxBytes = 1024 * 1024 * 1024, maxFiles = 10_000 } = {}) { const tree = await stateTree(source, maxBytes, maxFiles); return Object.freeze({ digest: tree.digest, bytes: tree.bytes, files: tree.entries.filter(x => x.type === 'file').length }); }
