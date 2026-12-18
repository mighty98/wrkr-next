import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';

const digest = value => 'sha256:' + createHash('sha256').update(value).digest('hex');

/** Prepare a PNPM workspace for a worker platform without requiring a
 * developer-supplied image. The only mutation is reversible and is bound to
 * the exact original bytes; callers must invoke restore before source proof. */
export async function preparePnpmPortableDependencyPlatform({ workspace, platforms = ['linux/arm64'] } = {}) {
  if (typeof workspace !== 'string' || !isAbsolute(workspace) || !Array.isArray(platforms) || !platforms.length || platforms.some(value => value !== 'linux/arm64')) throw Error('Owned workspace and supported worker platforms required');
  const path = join(resolve(workspace), 'pnpm-workspace.yaml');
  let original;
  try { original = await readFile(path, 'utf8'); }
  catch (error) {
    if (error && typeof error === 'object' && error.code === 'ENOENT') return Object.freeze({ kind: 'WorldsPnpmPlatformPreparation', version: 1, status: 'not-applicable', workspace: resolve(workspace), platforms: [], originalDigest: null, mutationDigest: null, async restore() {} });
    throw error;
  }
  const originalDigest = digest(original);
  if (/^supportedArchitectures:/mu.test(original)) return Object.freeze({ kind: 'WorldsPnpmPlatformPreparation', version: 1, status: 'already-declared', workspace: resolve(workspace), platforms: [...platforms], originalDigest, mutationDigest: originalDigest, async restore() {} });
  const portable = original.trimEnd() + '\n\n# Worlds temporary worker-platform dependency closure.\nsupportedArchitectures:\n  os:\n    - current\n    - linux\n  cpu:\n    - current\n    - arm64\n  libc:\n    - current\n    - glibc\n';
  await writeFile(path, portable, { mode: 0o600 });
  const mutationDigest = digest(portable);
  let restored = false;
  return Object.freeze({
    kind: 'WorldsPnpmPlatformPreparation', version: 1, status: 'prepared', workspace: resolve(workspace), platforms: [...platforms], originalDigest, mutationDigest,
    async restore() {
      if (restored) return;
      const current = await readFile(path, 'utf8');
      if (digest(current) !== mutationDigest) throw Error('PNPM platform workspace changed while the wrkr preparation was active');
      await writeFile(path, original, { mode: 0o600 });
      restored = true;
    },
  });
}
