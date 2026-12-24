import { execFileSync } from 'node:child_process';

/**
 * Build hooks and application code can read committed files that are absent
 * from a language import graph. Preserve the immutable tree until a complete
 * build-and-runtime input contract can justify pruning. Snapshot, artifact and
 * dependency-layer reuse remain separate optimizations; missing assets must
 * never be the reason a sandbox appears small.
 */
export function compileMaterializationSourceClosure({ repository, commit, runtime, startCommand, buildCommands = [] } = {}) {
  if (typeof repository !== 'string' || !/^([a-f0-9]{40}|[a-f0-9]{64})$/.test(commit ?? '') || typeof runtime !== 'string' || typeof startCommand !== 'string' || !Array.isArray(buildCommands) || buildCommands.some(command => typeof command !== 'string')) throw new Error('Invalid materialization source closure input');
  // NUL-delimited paths preserve valid filenames containing whitespace or
  // newlines. Git's quoted display form is not an archive path.
  const listing = execFileSync('git', ['-C', repository, 'ls-tree', '-r', '-z', '--name-only', commit], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 32 * 1024 * 1024 });
  return {
    kind: 'MaterializationSourceClosure', version: 1, mode: 'complete-tree',
    reason: runtime === 'container' ? 'repository-native-dockerfile' : 'build-and-runtime-file-closure-unproven',
    paths: listing.split('\0').filter(Boolean).sort(),
  };
}
