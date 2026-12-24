import { execFile } from "node:child_process";
import type { Stats } from "node:fs";
import { open, rename } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

/** Host-side OS facts. Guest and container code is Linux by contract and must
 * not use this module; it is only for files, processes, and git checkouts on
 * the operator's machine, which may be Linux, macOS, or Windows. */

/** POSIX privacy is "no group/other bits". Windows has no such bits: Node
 * reports 0o666/0o444 for every file regardless of its ACL, so the mode test
 * would reject every key. Access there is governed by the per-user profile ACL
 * that the operator's state directory inherits. */
export function privateMode(stat: Pick<Stats, "mode">): boolean {
  return process.platform === "win32" || (stat.mode & 0o077) === 0;
}

/** Ownership can be checked only where uids exist (`process.getuid` is
 * undefined on Windows, and Node reports uid 0 for every file there). */
export function ownedByCurrentUser(stat: Pick<Stats, "uid">): boolean {
  return typeof process.getuid !== "function" || stat.uid === process.getuid();
}

/** Prefix for git commands that materialize working-tree bytes. Git for
 * Windows defaults to core.autocrlf=true, which rewrites LF blobs to CRLF on
 * checkout; working-tree digests would then differ from the committed blobs
 * they must equal. Forcing byte-exact checkout is a no-op on Linux/macOS. */
export const GIT_EXACT_BYTES = ["-c", "core.autocrlf=false", "-c", "core.eol=lf"] as const;

/** Minimal environment for a host child process that should see only PATH.
 * Windows processes additionally need SystemRoot (Winsock/crypto init fails
 * without it), TEMP/TMP, and PATHEXT (command resolution). */
export function hostChildEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = { PATH: process.env.PATH ?? "/usr/bin:/bin" };
  if (process.platform === "win32") {
    for (const key of ["SystemRoot", "TEMP", "TMP", "PATHEXT"]) { const value = process.env[key]; if (value !== undefined) env[key] = value; }
  }
  return { ...env, ...extra };
}

export type PythonInterpreter = { command: string; args: string[] };
let python: Promise<PythonInterpreter | null> | undefined;

/** First host Python 3 that actually runs. `python3` is canonical on POSIX;
 * on Windows it is often the Microsoft Store stub (exits 9009), so `python`
 * and the `py -3` launcher are tried too. Cached for the process lifetime. */
export function hostPython(): Promise<PythonInterpreter | null> {
  python ??= (async () => {
    const candidates: PythonInterpreter[] = [{ command: "python3", args: [] }, { command: "python", args: [] }, { command: "py", args: ["-3"] }];
    for (const candidate of candidates) {
      const ok = await new Promise<boolean>(resolve => execFile(candidate.command, [...candidate.args, "--version"], { env: hostChildEnv(), timeout: 5000, windowsHide: true },
        (error, stdout, stderr) => resolve(!error && /^Python 3\./u.test(`${stdout}${stderr}`.trim()))));
      if (ok) return candidate;
    }
    return null;
  })();
  return python;
}

/** Makes a rename into `directory` durable. POSIX needs the directory entry
 * itself flushed; Windows refuses fsync on a directory (EPERM) and NTFS
 * journals the rename, so there is nothing further to flush there. */
export async function syncDirectory(directory: string): Promise<void> {
  if (process.platform === "win32") return;
  const handle = await open(directory, "r");
  try { await handle.sync(); } finally { await handle.close(); }
}

/** Atomically replaces `to` with `from`. Windows refuses a rename onto a file
 * another process (a virus scanner, the indexer, or a concurrent reader) briefly
 * holds open, failing with EPERM/EBUSY/EACCES; that window is retried with a
 * bounded backoff (about 3 s in all). POSIX renames are attempted exactly once,
 * unchanged. */
export async function replaceFile(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try { await rename(from, to); return; }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (process.platform !== "win32" || attempt >= 9 || (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES")) throw error;
      await delay(25 * 2 ** Math.min(attempt, 5));
    }
  }
}
