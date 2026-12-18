use std::collections::HashMap;
use std::process::Command;
use std::path::Path;
use tracing::{debug, warn};

/// Analyzes git log to find files that frequently change together.
/// Returns pairs of (file_a, file_b, count) where count is how many
/// commits changed both files.
pub fn detect(root: &Path, min_count: usize) -> Vec<(String, String, usize)> {
    let commits = match git_log(root) {
        Ok(c) => c,
        Err(e) => {
            warn!(err = %e, "git log failed, skipping co-change detection");
            return Vec::new();
        }
    };

    // Count how many commits each pair of files appears in together
    let mut pair_counts: HashMap<(String, String), usize> = HashMap::new();

    for files in &commits {
        // For each commit, every pair of changed files is a co-change
        let files: Vec<&String> = files.iter().collect();
        for i in 0..files.len() {
            for j in (i + 1)..files.len() {
                let a = files[i].clone();
                let b = files[j].clone();
                let key = if a < b { (a, b) } else { (b, a) };
                *pair_counts.entry(key).or_default() += 1;
            }
        }
    }

    let mut results: Vec<(String, String, usize)> = pair_counts
        .into_iter()
        .filter(|(_, count)| *count >= min_count)
        .map(|((a, b), count)| (a, b, count))
        .collect();

    results.sort_by(|a, b| b.2.cmp(&a.2));

    debug!(pairs = results.len(), commits = commits.len(), "co-change analysis complete");
    results
}

/// Parse git log to get list of files changed per commit.
/// Limited to last 500 commits for performance.
fn git_log(root: &Path) -> Result<Vec<Vec<String>>, String> {
    let output = Command::new("git")
        .args(["log", "--name-only", "--pretty=format:", "--no-merges", "-500"])
        .current_dir(root)
        .output()
        .map_err(|e| format!("git not found: {}", e))?;

    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).to_string());
    }

    let text = String::from_utf8_lossy(&output.stdout);
    let mut commits = Vec::new();
    let mut current: Vec<String> = Vec::new();

    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() {
            if !current.is_empty() {
                commits.push(std::mem::take(&mut current));
            }
        } else {
            current.push(line.to_string());
        }
    }
    if !current.is_empty() {
        commits.push(current);
    }

    Ok(commits)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pair_counting() {
        // Simulate commit data directly
        let commits = vec![
            vec!["a.rs".to_string(), "b.rs".to_string()],
            vec!["a.rs".to_string(), "b.rs".to_string(), "c.rs".to_string()],
            vec!["b.rs".to_string(), "c.rs".to_string()],
        ];

        let mut pair_counts: HashMap<(String, String), usize> = HashMap::new();
        for files in &commits {
            let files: Vec<&String> = files.iter().collect();
            for i in 0..files.len() {
                for j in (i + 1)..files.len() {
                    let a = files[i].clone();
                    let b = files[j].clone();
                    let key = if a < b { (a, b) } else { (b, a) };
                    *pair_counts.entry(key).or_default() += 1;
                }
            }
        }

        assert_eq!(pair_counts[&("a.rs".into(), "b.rs".into())], 2);
        assert_eq!(pair_counts[&("b.rs".into(), "c.rs".into())], 2);
        assert_eq!(pair_counts[&("a.rs".into(), "c.rs".into())], 1);
    }
}
