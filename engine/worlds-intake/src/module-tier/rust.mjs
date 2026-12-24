import {parse as parseToml} from 'smol-toml';
import {analyzeRustEntry} from '@thewrkr/worlds-worker/module-tier/rust-analysis';

/**
 * Rust module-boundary discovery: the call sites from the entry's crate into
 * the repository's other crates that the shared analysis proves
 * (@thewrkr/worlds-worker/module-tier/rust-analysis, which the installer re-runs
 * inside the world's build). Comments and strings are lexed away by its own
 * Rust lexer, so `mask` is not used.
 */
export const source = new URL(import.meta.url);

export function discover({entryPath, closure, files, read}) {
  const {candidates, gaps} = analyzeRustEntry({entryPath, closure, files, read, parseToml});
  return {candidates, gaps};
}
