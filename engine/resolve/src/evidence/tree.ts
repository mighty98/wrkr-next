import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readFile, readlink } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

/** Digest all proof-relevant Git source state, including untracked file bytes. */
export async function gitWorktreeDigest(workspace: string): Promise<string> {
  const baseTree = (await git(workspace, ["rev-parse", "--verify", "HEAD^{tree}"])).trim();
  if (!/^[a-f0-9]{40,64}$/u.test(baseTree)) throw new Error("Git source baseline did not resolve to a tree object.");
  const [status, diff, untracked] = await Promise.all([
    git(workspace, ["status", "--porcelain=v1", "-z"]),
    git(workspace, ["diff", "--binary", "--no-ext-diff", baseTree]),
    git(workspace, ["ls-files", "--others", "--exclude-standard", "-z"]),
  ]);
  // An empty diff is shared by every clean checkout. Bind the immutable
  // committed tree, not only the changes, and separate this from legacy IDs.
  const digest = createHash("sha256").update("resolve-git-worktree-v3\0").update(baseTree).update("\0").update(status).update("\0").update(diff).update("\0");
  for (const path of untracked.split("\0").filter(Boolean).sort()) {
    const full = join(workspace, path), details = await lstat(full);
    digest.update(path).update("\0").update(String(details.mode)).update("\0");
    if (details.isSymbolicLink()) digest.update("symlink\0").update(await readlink(full));
    else if (details.isFile()) digest.update("file\0").update(await readFile(full));
    else digest.update(`special:${details.isDirectory() ? "directory" : "other"}\0`);
    digest.update("\0");
  }
  if ((await git(workspace, ["rev-parse", "--verify", "HEAD^{tree}"])).trim() !== baseTree) throw new Error("Git source baseline changed while its proof coordinate was being captured.");
  return digest.digest("hex");
}

async function git(workspace: string, argv: string[]): Promise<string> {
  return (await exec("git", ["-C", workspace, ...argv], { encoding: "utf8", maxBuffer: 128 * 1024 * 1024 })).stdout;
}
