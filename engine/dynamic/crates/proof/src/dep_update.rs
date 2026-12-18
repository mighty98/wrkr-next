//! Dependency update PR generation.
//!
//! For vulnerable dependencies, creates a branch with the version
//! bump, commits, pushes, and opens a PR.

use serde::{Deserialize, Serialize};
use std::path::Path;

/// A proposed dependency update.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DepUpdate {
    pub package: String,
    pub ecosystem: String,
    pub current_version: String,
    pub fixed_version: String,
    pub manifest_file: String,
    pub vuln_ids: Vec<String>,
    pub severity: String,
}

/// Result of attempting a dependency update.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateResult {
    pub package: String,
    pub success: bool,
    pub pr_url: Option<String>,
    pub branch: Option<String>,
    pub error: Option<String>,
}

/// Generate a version bump patch for a manifest file.
pub fn generate_manifest_patch(
    manifest_content: &str,
    manifest_file: &str,
    package: &str,
    current_version: &str,
    new_version: &str,
) -> Option<(String, String)> {
    let ext = Path::new(manifest_file).file_name()?.to_str()?;

    let (old_text, new_text) = match ext {
        "Cargo.toml" => {
            // Match patterns like: package = "version" or package = { version = "version" }
            let pattern1 = format!("{} = \"{}\"", package, current_version);
            let replace1 = format!("{} = \"{}\"", package, new_version);
            if manifest_content.contains(&pattern1) {
                (pattern1, replace1)
            } else {
                let pattern2 = format!("version = \"{}\"", current_version);
                let replace2 = format!("version = \"{}\"", new_version);
                if let Some(pkg_pos) = manifest_content.find(package) {
                    let section = &manifest_content[pkg_pos..];
                    if section.contains(&pattern2) {
                        (pattern2, replace2)
                    } else {
                        return None;
                    }
                } else {
                    return None;
                }
            }
        }
        "package.json" => {
            let pattern = format!("\"{}\": \"{}\"", package, current_version);
            let replace = format!("\"{}\": \"{}\"", package, new_version);
            if manifest_content.contains(&pattern) {
                (pattern, replace)
            } else {
                let pattern_caret = format!("\"{}\": \"^{}\"", package, current_version);
                let replace_caret = format!("\"{}\": \"^{}\"", package, new_version);
                if manifest_content.contains(&pattern_caret) {
                    (pattern_caret, replace_caret)
                } else {
                    let pattern_tilde = format!("\"{}\": \"~{}\"", package, current_version);
                    let replace_tilde = format!("\"{}\": \"~{}\"", package, new_version);
                    if manifest_content.contains(&pattern_tilde) {
                        (pattern_tilde, replace_tilde)
                    } else {
                        return None;
                    }
                }
            }
        }
        "requirements.txt" | "requirements-dev.txt" => {
            let pattern = format!("{}=={}", package, current_version);
            let replace = format!("{}=={}", package, new_version);
            if manifest_content.contains(&pattern) {
                (pattern, replace)
            } else {
                let pattern_gte = format!("{}>={}", package, current_version);
                let replace_gte = format!("{}>={}", package, new_version);
                if manifest_content.contains(&pattern_gte) {
                    (pattern_gte, replace_gte)
                } else {
                    return None;
                }
            }
        }
        "go.mod" => {
            let pattern = format!("{} v{}", package, current_version);
            let replace = format!("{} v{}", package, new_version);
            if manifest_content.contains(&pattern) {
                (pattern, replace)
            } else {
                return None;
            }
        }
        _ => return None,
    };

    let patched = manifest_content.replace(&old_text, &new_text);
    if patched == manifest_content {
        return None;
    }

    Some((old_text, new_text))
}

/// Apply a dependency update to the project on disk.
/// Creates a git branch, modifies the manifest, commits, and pushes.
pub fn apply_update(project_root: &Path, update: &DepUpdate) -> Result<String, String> {
    let manifest_path = project_root.join(&update.manifest_file);
    let content = std::fs::read_to_string(&manifest_path)
        .map_err(|e| format!("failed to read {}: {}", update.manifest_file, e))?;

    let patch = generate_manifest_patch(
        &content,
        &update.manifest_file,
        &update.package,
        &update.current_version,
        &update.fixed_version,
    )
    .ok_or_else(|| {
        format!(
            "could not generate patch for {} in {}",
            update.package, update.manifest_file
        )
    })?;

    let branch_name = format!("wrkr/update-{}-{}", update.package, update.fixed_version)
        .replace('/', "-")
        .replace('@', "");

    // Create branch
    let git_branch = std::process::Command::new("git")
        .args(["checkout", "-b", &branch_name])
        .current_dir(project_root)
        .output()
        .map_err(|e| format!("git checkout failed: {}", e))?;

    if !git_branch.status.success() {
        // Branch might exist already
        let _ = std::process::Command::new("git")
            .args(["checkout", &branch_name])
            .current_dir(project_root)
            .output();
    }

    // Apply patch
    let patched = content.replace(&patch.0, &patch.1);
    std::fs::write(&manifest_path, &patched)
        .map_err(|e| format!("failed to write {}: {}", update.manifest_file, e))?;

    // Commit
    let _ = std::process::Command::new("git")
        .args(["add", &update.manifest_file])
        .current_dir(project_root)
        .output();

    let commit_msg = format!(
        "fix(deps): update {} from {} to {}\n\nAddresses: {}",
        update.package,
        update.current_version,
        update.fixed_version,
        update.vuln_ids.join(", ")
    );

    let _ = std::process::Command::new("git")
        .args(["commit", "-m", &commit_msg])
        .current_dir(project_root)
        .output();

    // Push
    let push = std::process::Command::new("git")
        .args(["push", "-u", "origin", &branch_name])
        .current_dir(project_root)
        .output()
        .map_err(|e| format!("git push failed: {}", e))?;

    if !push.status.success() {
        let stderr = String::from_utf8_lossy(&push.stderr);
        return Err(format!("push failed: {}", stderr));
    }

    // Switch back
    let _ = std::process::Command::new("git")
        .args(["checkout", "-"])
        .current_dir(project_root)
        .output();

    Ok(branch_name)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn patch_cargo_toml() {
        let manifest = "[dependencies]\nserde = \"1.0.100\"\ntokio = \"1.0\"";
        let result =
            generate_manifest_patch(manifest, "Cargo.toml", "serde", "1.0.100", "1.0.200");
        assert!(result.is_some());
        let (old, new) = result.unwrap();
        assert!(old.contains("1.0.100"));
        assert!(new.contains("1.0.200"));
    }

    #[test]
    fn patch_package_json() {
        let manifest = r#"{"dependencies": {"lodash": "^4.17.15"}}"#;
        let result =
            generate_manifest_patch(manifest, "package.json", "lodash", "4.17.15", "4.17.21");
        assert!(result.is_some());
    }

    #[test]
    fn patch_requirements_txt() {
        let manifest = "flask==2.0.0\nrequests==2.25.0\n";
        let result = generate_manifest_patch(
            manifest,
            "requirements.txt",
            "requests",
            "2.25.0",
            "2.31.0",
        );
        assert!(result.is_some());
    }
}
