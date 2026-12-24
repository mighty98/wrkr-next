import { assembleGoCompilerProjectionPages, validateGoCompilerProjectionPages } from '@thewrkr/worlds/go-compiler-projection-pages';

type Digest = string;
type PageReader = (digest: Digest, signal?: AbortSignal) => Promise<unknown>;

/**
 * Materialize a paged compiler projection only from objects named by the
 * source-scoped primary evidence. The returned value has the exact legacy
 * `compilerCalls` shape, so all existing source/effect validators still run.
 */
export async function materializeGoCompilerProjectionPages(evidence: unknown, read: PageReader, signal?: AbortSignal): Promise<unknown> {
  if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) return evidence;
  const record = evidence as Record<string, unknown>;
  if (record.compilerCallsPages === undefined) return evidence;
  if (record.compilerCalls !== undefined) throw new Error('Compiler evidence cannot carry inline and paged projections.');
  const manifest = validateGoCompilerProjectionPages(record.compilerCallsPages);
  const pages: unknown[] = [];
  for (const descriptor of manifest.pages) {
    signal?.throwIfAborted();
    pages.push(await read(descriptor.objectDigest, signal));
  }
  const compilerCalls = assembleGoCompilerProjectionPages(manifest, pages);
  const { compilerCallsPages: _pages, ...rest } = record;
  return { ...rest, compilerCalls };
}
