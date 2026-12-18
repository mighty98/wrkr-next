//! Git integration — branch, commit, push, diff, status operations.
//!
//! Uses the `git` CLI (not libgit2) to keep dependencies minimal and
//! leverage the user's existing git config (SSH keys, credentials, hooks).
//!
//! All operations are safe: they check state before acting and never force-push.

use std::path::Path;
use std::process::Command;
use tracing::{info, warn};
use serde::{Deserialize, Serialize};

/// Git repository status.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RepoStatus {
    pub is_repo: bool,
    pub branch: String,
    pub clean: bool,
    pub ahead: u32,
    pub behind: u32,
    pub untracked: Vec<String>,
    pub modified: Vec<String>,
    pub staged: Vec<String>,
}

/// Result of a git operation.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GitResult {
    pub success: bool,
    pub message: String,
    pub stdout: String,
    pub stderr: String,
}

/// Check if a directory is a git repository.
pub fn is_repo(root: &Path) -> bool {
    root.join(".git").exists()
        || git_cmd(root, &["rev-parse", "--is-inside-work-tree"]).success
}

/// Get the current branch name.
pub fn current_branch(root: &Path) -> Option<String> {
    let result = git_cmd(root, &["rev-parse", "--abbrev-ref", "HEAD"]);
    if result.success {
        let branch = result.stdout.trim().to_string();
        if !branch.is_empty() && branch != "HEAD" {
            return Some(branch);
        }
    }
    None
}

/// Get full repository status.
pub fn status(root: &Path) -> RepoStatus {
    if !is_repo(root) {
        return RepoStatus {
            is_repo: false,
            branch: String::new(),
            clean: true,
            ahead: 0, behind: 0,
            untracked: vec![], modified: vec![], staged: vec![],
        };
    }

    let branch = current_branch(root).unwrap_or_else(|| "unknown".into());

    let porcelain = git_cmd(root, &["status", "--porcelain=v1"]);
    let mut untracked = Vec::new();
    let mut modified = Vec::new();
    let mut staged = Vec::new();

    for line in porcelain.stdout.lines() {
        if line.len() < 3 { continue; }
        let index = line.as_bytes()[0];
        let worktree = line.as_bytes()[1];
        let file = line[3..].to_string();

        if index == b'?' {
            untracked.push(file);
        } else {
            if index != b' ' && index != b'?' {
                staged.push(file.clone());
            }
            if worktree == b'M' || worktree == b'D' {
                modified.push(file);
            }
        }
    }

    let clean = untracked.is_empty() && modified.is_empty() && staged.is_empty();

    let (ahead, behind) = parse_ahead_behind(root);

    RepoStatus {
        is_repo: true,
        branch,
        clean,
        ahead, behind,
        untracked, modified, staged,
    }
}

/// Create a new branch from the current HEAD.
pub fn create_branch(root: &Path, branch_name: &str) -> GitResult {
    info!(branch = %branch_name, "creating git branch");
    git_cmd(root, &["checkout", "-b", branch_name])
}

/// Switch to an existing branch.
pub fn checkout(root: &Path, branch_name: &str) -> GitResult {
    git_cmd(root, &["checkout", branch_name])
}

/// Stage specific files.
pub fn add(root: &Path, files: &[&str]) -> GitResult {
    let mut args = vec!["add"];
    args.extend(files);
    git_cmd(root, &args)
}

/// Stage all changes.
pub fn add_all(root: &Path) -> GitResult {
    git_cmd(root, &["add", "-A"])
}

/// Commit staged changes.
pub fn commit(root: &Path, message: &str) -> GitResult {
    info!(msg = %message, "git commit");
    git_cmd(root, &["commit", "-m", message])
}

/// Push current branch to origin.
pub fn push(root: &Path) -> GitResult {
    let branch = current_branch(root).unwrap_or_else(|| "HEAD".into());
    info!(branch = %branch, "git push");
    git_cmd(root, &["push", "-u", "origin", &branch])
}

/// Get diff for a file (working tree vs HEAD).
pub fn diff_file(root: &Path, file: &str) -> String {
    let result = git_cmd(root, &["diff", "--", file]);
    if result.success { result.stdout } else { String::new() }
}

/// Get diff for staged changes.
pub fn diff_staged(root: &Path) -> String {
    let result = git_cmd(root, &["diff", "--cached"]);
    if result.success { result.stdout } else { String::new() }
}

/// Get diff between two refs (e.g. main..feature-branch).
pub fn diff_refs(root: &Path, base: &str, head: &str) -> String {
    let range = format!("{}..{}", base, head);
    let result = git_cmd(root, &["diff", &range]);
    if result.success { result.stdout } else { String::new() }
}

/// Full workflow: create branch → stage files → commit → optionally push.
/// Returns the branch name and commit hash.
pub fn commit_tests(
    root: &Path,
    files: &[&str],
    branch_name: &str,
    commit_message: &str,
    push_to_remote: bool,
) -> GitResult {
    if !is_repo(root) {
        return GitResult {
            success: false,
            message: "not a git repository".into(),
            stdout: String::new(),
            stderr: String::new(),
        };
    }

    let original_branch = current_branch(root).unwrap_or_default();

    // Create and checkout new branch
    let branch_result = create_branch(root, branch_name);
    if !branch_result.success {
        // Branch may already exist — try checking it out
        let co = checkout(root, branch_name);
        if !co.success {
            return GitResult {
                success: false,
                message: format!("failed to create/checkout branch: {}", branch_result.stderr),
                stdout: branch_result.stdout,
                stderr: branch_result.stderr,
            };
        }
    }

    // Stage files
    let add_result = add(root, files);
    if !add_result.success {
        warn!(err = %add_result.stderr, "git add failed");
    }

    // Commit
    let commit_result = commit(root, commit_message);
    if !commit_result.success {
        // Might be nothing to commit
        if commit_result.stdout.contains("nothing to commit") || commit_result.stderr.contains("nothing to commit") {
            let _ = checkout(root, &original_branch);
            return GitResult {
                success: true,
                message: "nothing to commit — tests may already exist".into(),
                stdout: commit_result.stdout,
                stderr: String::new(),
            };
        }
        let _ = checkout(root, &original_branch);
        return GitResult {
            success: false,
            message: format!("commit failed: {}", commit_result.stderr),
            stdout: commit_result.stdout,
            stderr: commit_result.stderr,
        };
    }

    // Get commit hash
    let hash_result = git_cmd(root, &["rev-parse", "--short", "HEAD"]);
    let commit_hash = hash_result.stdout.trim().to_string();

    // Push if requested
    if push_to_remote {
        let push_result = push(root);
        if !push_result.success {
            return GitResult {
                success: true,
                message: format!("committed {} but push failed: {}", commit_hash, push_result.stderr),
                stdout: format!("branch: {}\ncommit: {}", branch_name, commit_hash),
                stderr: push_result.stderr,
            };
        }
    }

    info!(
        branch = %branch_name,
        commit = %commit_hash,
        files = files.len(),
        pushed = push_to_remote,
        "tests committed"
    );

    GitResult {
        success: true,
        message: format!("committed {} on branch {}", commit_hash, branch_name),
        stdout: format!("branch: {}\ncommit: {}\nfiles: {}", branch_name, commit_hash, files.len()),
        stderr: String::new(),
    }
}

fn git_cmd(root: &Path, args: &[&str]) -> GitResult {
    match Command::new("git")
        .args(args)
        .current_dir(root)
        .output()
    {
        Ok(output) => {
            let stdout = String::from_utf8_lossy(&output.stdout).to_string();
            let stderr = String::from_utf8_lossy(&output.stderr).to_string();
            GitResult {
                success: output.status.success(),
                message: if output.status.success() { "ok".into() } else { stderr.lines().next().unwrap_or("").to_string() },
                stdout,
                stderr,
            }
        }
        Err(e) => GitResult {
            success: false,
            message: format!("git not found: {}", e),
            stdout: String::new(),
            stderr: e.to_string(),
        },
    }
}

fn parse_ahead_behind(root: &Path) -> (u32, u32) {
    let result = git_cmd(root, &["status", "--branch", "--porcelain=v2"]);
    let mut ahead = 0;
    let mut behind = 0;
    for line in result.stdout.lines() {
        if line.starts_with("# branch.ab") {
            for part in line.split_whitespace() {
                if let Some(n) = part.strip_prefix('+') {
                    ahead = n.parse().unwrap_or(0);
                } else if let Some(n) = part.strip_prefix('-') {
                    behind = n.parse().unwrap_or(0);
                }
            }
        }
    }
    (ahead, behind)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn non_repo_returns_false() {
        let tmp = std::env::temp_dir().join("wrkr_git_test_nonrepo");
        let _ = std::fs::create_dir_all(&tmp);
        assert!(!is_repo(&tmp));
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn status_non_repo() {
        let tmp = std::env::temp_dir().join("wrkr_git_test_status");
        let _ = std::fs::create_dir_all(&tmp);
        let st = status(&tmp);
        assert!(!st.is_repo);
        let _ = std::fs::remove_dir_all(&tmp);
    }
}
