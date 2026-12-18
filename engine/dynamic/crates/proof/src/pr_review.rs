//! PR Review Integration — post inline review comments on GitHub/GitLab PRs.
//!
//! Given a list of issues and a PR diff, produces review comments positioned
//! on the exact changed lines. Supports both GitHub REST API and GitLab API.

use wrkr_core::issue::{Issue, Severity};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PrReviewConfig {
    pub provider: PrProvider,
    pub token: String,
    pub repo: String,
    pub pr_number: u64,
    #[serde(default)]
    pub base_url: Option<String>,
    #[serde(default)]
    pub base_sha: Option<String>,
    #[serde(default)]
    pub head_sha: Option<String>,
    #[serde(default = "default_true")]
    pub inline_comments: bool,
    #[serde(default = "default_true")]
    pub summary_comment: bool,
    #[serde(default)]
    pub fail_on_error: bool,
}

fn default_true() -> bool { true }

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum PrProvider {
    GitHub,
    GitLab,
    Bitbucket,
    AzureDevOps,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PrReviewComment {
    pub path: String,
    pub line: u32,
    pub body: String,
    pub severity: String,
    pub code: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PrReviewResult {
    pub comments_posted: usize,
    pub summary_posted: bool,
    pub issues_in_diff: usize,
    pub issues_outside_diff: usize,
    pub errors: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct DiffHunk {
    pub file: String,
    pub added_lines: Vec<u32>,
}

/// Parse a unified diff to extract which lines were added in each file.
pub fn parse_diff(diff: &str) -> Vec<DiffHunk> {
    let mut hunks = Vec::new();
    let mut current_file: Option<String> = None;
    let mut current_lines: Vec<u32> = Vec::new();
    let mut line_num: u32 = 0;

    for line in diff.lines() {
        if line.starts_with("+++ b/") {
            if let Some(ref file) = current_file {
                if !current_lines.is_empty() {
                    hunks.push(DiffHunk {
                        file: file.clone(),
                        added_lines: std::mem::take(&mut current_lines),
                    });
                }
            }
            current_file = Some(line[6..].to_string());
            current_lines = Vec::new();
        } else if line.starts_with("@@ ") {
            if let Some(new_start) = parse_hunk_header(line) {
                line_num = new_start;
            }
        } else if let Some(ref _file) = current_file {
            if line.starts_with('+') && !line.starts_with("+++") {
                current_lines.push(line_num);
                line_num += 1;
            } else if line.starts_with('-') && !line.starts_with("---") {
                // deleted line — don't increment new-file line counter
            } else {
                line_num += 1;
            }
        }
    }

    if let Some(file) = current_file {
        if !current_lines.is_empty() {
            hunks.push(DiffHunk { file, added_lines: current_lines });
        }
    }

    hunks
}

fn parse_hunk_header(line: &str) -> Option<u32> {
    // @@ -old_start,old_count +new_start,new_count @@ ...
    let plus_idx = line.find('+').unwrap_or(0);
    let rest = &line[plus_idx + 1..];
    let end = rest.find(|c: char| c == ',' || c == ' ').unwrap_or(rest.len());
    rest[..end].parse().ok()
}

/// Filter issues to only those on changed lines.
pub fn issues_on_diff(issues: &[Issue], hunks: &[DiffHunk]) -> (Vec<Issue>, Vec<Issue>) {
    let changed: HashMap<&str, &[u32]> = hunks
        .iter()
        .map(|h| (h.file.as_str(), h.added_lines.as_slice()))
        .collect();

    let mut in_diff = Vec::new();
    let mut outside = Vec::new();

    for issue in issues {
        let file = issue.file.as_str();
        if let Some(lines) = changed.get(file) {
            if lines.contains(&issue.line) || lines.iter().any(|l| *l >= issue.line && *l <= issue.end_line) {
                in_diff.push(issue.clone());
            } else {
                outside.push(issue.clone());
            }
        } else {
            outside.push(issue.clone());
        }
    }

    (in_diff, outside)
}

/// Build review comments from issues.
pub fn build_comments(issues: &[Issue]) -> Vec<PrReviewComment> {
    issues.iter().map(|issue| {
        let emoji = match issue.severity {
            Severity::Error => "🔴",
            Severity::Warning => "🟡",
            Severity::Info => "🔵",
            Severity::Hint => "💡",
        };

        PrReviewComment {
            path: issue.file.clone(),
            line: issue.line,
            body: format!(
                "{} **{}** `{}`\n\n{}\n\n*Category: {:?} | Level: {:?}*",
                emoji,
                format!("{:?}", issue.severity),
                issue.code,
                issue.message,
                issue.category,
                issue.level,
            ),
            severity: format!("{:?}", issue.severity),
            code: issue.code.to_string(),
        }
    }).collect()
}

/// Build a summary comment body with issue statistics.
pub fn build_summary(
    issues_in_diff: &[Issue],
    issues_outside: &[Issue],
    quality_grade: Option<&str>,
) -> String {
    let total = issues_in_diff.len() + issues_outside.len();
    let errors = issues_in_diff.iter().filter(|i| i.severity == Severity::Error).count();
    let warnings = issues_in_diff.iter().filter(|i| i.severity == Severity::Warning).count();
    let infos = issues_in_diff.iter().filter(|i| i.severity == Severity::Info).count();

    let mut body = String::from("## wrkr Analysis\n\n");

    if let Some(grade) = quality_grade {
        body.push_str(&format!("**Quality Grade: {}**\n\n", grade));
    }

    body.push_str("| Severity | In PR | Total |\n|---|---|---|\n");
    body.push_str(&format!(
        "| 🔴 Error | {} | {} |\n",
        errors,
        issues_in_diff.iter().chain(issues_outside.iter()).filter(|i| i.severity == Severity::Error).count()
    ));
    body.push_str(&format!(
        "| 🟡 Warning | {} | {} |\n",
        warnings,
        issues_in_diff.iter().chain(issues_outside.iter()).filter(|i| i.severity == Severity::Warning).count()
    ));
    body.push_str(&format!(
        "| 🔵 Info | {} | {} |\n",
        infos,
        issues_in_diff.iter().chain(issues_outside.iter()).filter(|i| i.severity == Severity::Info).count()
    ));
    body.push_str(&format!("| **Total** | **{}** | **{}** |\n\n", issues_in_diff.len(), total));

    if !issues_in_diff.is_empty() {
        body.push_str("### Findings in Changed Files\n\n");
        for issue in issues_in_diff.iter().take(15) {
            let emoji = match issue.severity {
                Severity::Error => "🔴",
                Severity::Warning => "🟡",
                Severity::Info => "🔵",
                Severity::Hint => "💡",
            };
            body.push_str(&format!(
                "- {} `{}:{}` **{}** — {}\n",
                emoji, issue.file, issue.line, issue.code, issue.message
            ));
        }
        if issues_in_diff.len() > 15 {
            body.push_str(&format!("\n*... and {} more*\n", issues_in_diff.len() - 15));
        }
    } else {
        body.push_str("No issues found in changed files.\n");
    }

    body
}

/// Post a review to GitHub using the REST API.
pub async fn post_github_review(
    config: &PrReviewConfig,
    comments: &[PrReviewComment],
    summary: &str,
) -> Result<PrReviewResult, String> {
    let base = config.base_url.as_deref().unwrap_or("https://api.github.com");
    let client = reqwest::Client::new();
    let mut errors = Vec::new();
    let mut comments_posted = 0;

    if config.inline_comments && !comments.is_empty() {
        let review_comments: Vec<serde_json::Value> = comments.iter().map(|c| {
            serde_json::json!({
                "path": c.path,
                "line": c.line,
                "body": c.body,
            })
        }).collect();

        let review_body = serde_json::json!({
            "body": "wrkr automated review",
            "event": "COMMENT",
            "comments": review_comments,
        });

        let url = format!("{}/repos/{}/pulls/{}/reviews", base, config.repo, config.pr_number);
        match client.post(&url)
            .header("Authorization", format!("Bearer {}", config.token))
            .header("Accept", "application/vnd.github.v3+json")
            .header("User-Agent", "wrkr")
            .json(&review_body)
            .send()
            .await
        {
            Ok(resp) => {
                if resp.status().is_success() {
                    comments_posted = comments.len();
                } else {
                    let status = resp.status();
                    let body = resp.text().await.unwrap_or_default();
                    errors.push(format!("GitHub review API: {} - {}", status, body));
                }
            }
            Err(e) => errors.push(format!("GitHub review request failed: {}", e)),
        }
    }

    let mut summary_posted = false;
    if config.summary_comment {
        let url = format!("{}/repos/{}/issues/{}/comments", base, config.repo, config.pr_number);
        let body = serde_json::json!({ "body": summary });
        match client.post(&url)
            .header("Authorization", format!("Bearer {}", config.token))
            .header("Accept", "application/vnd.github.v3+json")
            .header("User-Agent", "wrkr")
            .json(&body)
            .send()
            .await
        {
            Ok(resp) => {
                if resp.status().is_success() {
                    summary_posted = true;
                } else {
                    let status = resp.status();
                    let text = resp.text().await.unwrap_or_default();
                    errors.push(format!("GitHub comment API: {} - {}", status, text));
                }
            }
            Err(e) => errors.push(format!("GitHub comment request failed: {}", e)),
        }
    }

    Ok(PrReviewResult {
        comments_posted,
        summary_posted,
        issues_in_diff: comments.len(),
        issues_outside_diff: 0,
        errors,
    })
}

/// Post a review to GitLab using the REST API.
pub async fn post_gitlab_review(
    config: &PrReviewConfig,
    comments: &[PrReviewComment],
    summary: &str,
) -> Result<PrReviewResult, String> {
    let base = config.base_url.as_deref().unwrap_or("https://gitlab.com/api/v4");
    let client = reqwest::Client::new();
    let mut errors = Vec::new();
    let mut comments_posted = 0;

    let encoded_repo = config.repo.replace('/', "%2F");

    if config.inline_comments {
        for comment in comments {
            let url = format!(
                "{}/projects/{}/merge_requests/{}/discussions",
                base, encoded_repo, config.pr_number
            );
            let body = serde_json::json!({
                "body": comment.body,
                "position": {
                    "base_sha": config.base_sha.as_deref().unwrap_or(""),
                    "head_sha": config.head_sha.as_deref().unwrap_or(""),
                    "start_sha": config.base_sha.as_deref().unwrap_or(""),
                    "position_type": "text",
                    "new_path": comment.path,
                    "new_line": comment.line,
                }
            });
            match client.post(&url)
                .header("PRIVATE-TOKEN", &config.token)
                .json(&body)
                .send()
                .await
            {
                Ok(resp) => {
                    if resp.status().is_success() {
                        comments_posted += 1;
                    } else {
                        let status = resp.status();
                        let text = resp.text().await.unwrap_or_default();
                        errors.push(format!("GitLab discussion API: {} - {}", status, text));
                    }
                }
                Err(e) => errors.push(format!("GitLab request failed: {}", e)),
            }
        }
    }

    let mut summary_posted = false;
    if config.summary_comment {
        let url = format!(
            "{}/projects/{}/merge_requests/{}/notes",
            base, encoded_repo, config.pr_number
        );
        let body = serde_json::json!({ "body": summary });
        match client.post(&url)
            .header("PRIVATE-TOKEN", &config.token)
            .json(&body)
            .send()
            .await
        {
            Ok(resp) => {
                if resp.status().is_success() {
                    summary_posted = true;
                } else {
                    let status = resp.status();
                    let text = resp.text().await.unwrap_or_default();
                    errors.push(format!("GitLab note API: {} - {}", status, text));
                }
            }
            Err(e) => errors.push(format!("GitLab note request failed: {}", e)),
        }
    }

    Ok(PrReviewResult {
        comments_posted,
        summary_posted,
        issues_in_diff: comments.len(),
        issues_outside_diff: 0,
        errors,
    })
}

/// Post a review to Bitbucket Cloud using the REST API.
pub async fn post_bitbucket_review(
    config: &PrReviewConfig,
    comments: &[PrReviewComment],
    summary: &str,
) -> Result<PrReviewResult, String> {
    let base = config.base_url.as_deref().unwrap_or("https://api.bitbucket.org/2.0");
    let client = reqwest::Client::new();
    let mut errors = Vec::new();
    let mut comments_posted = 0;

    if config.inline_comments {
        for comment in comments {
            let url = format!(
                "{}/repositories/{}/pullrequests/{}/comments",
                base, config.repo, config.pr_number
            );
            let body = serde_json::json!({
                "content": { "raw": comment.body },
                "inline": {
                    "path": comment.path,
                    "to": comment.line,
                }
            });
            match client.post(&url)
                .header("Authorization", format!("Bearer {}", config.token))
                .header("Content-Type", "application/json")
                .json(&body)
                .send()
                .await
            {
                Ok(resp) => {
                    if resp.status().is_success() {
                        comments_posted += 1;
                    } else {
                        let status = resp.status();
                        let text = resp.text().await.unwrap_or_default();
                        errors.push(format!("Bitbucket comment API: {} - {}", status, text));
                    }
                }
                Err(e) => errors.push(format!("Bitbucket request failed: {}", e)),
            }
        }
    }

    let mut summary_posted = false;
    if config.summary_comment {
        let url = format!(
            "{}/repositories/{}/pullrequests/{}/comments",
            base, config.repo, config.pr_number
        );
        let body = serde_json::json!({
            "content": { "raw": summary }
        });
        match client.post(&url)
            .header("Authorization", format!("Bearer {}", config.token))
            .header("Content-Type", "application/json")
            .json(&body)
            .send()
            .await
        {
            Ok(resp) => {
                if resp.status().is_success() {
                    summary_posted = true;
                } else {
                    let status = resp.status();
                    let text = resp.text().await.unwrap_or_default();
                    errors.push(format!("Bitbucket summary API: {} - {}", status, text));
                }
            }
            Err(e) => errors.push(format!("Bitbucket summary request failed: {}", e)),
        }
    }

    Ok(PrReviewResult {
        comments_posted,
        summary_posted,
        issues_in_diff: comments.len(),
        issues_outside_diff: 0,
        errors,
    })
}

/// Post a review to Azure DevOps using the REST API.
pub async fn post_azure_devops_review(
    config: &PrReviewConfig,
    comments: &[PrReviewComment],
    summary: &str,
) -> Result<PrReviewResult, String> {
    // config.repo format: "org/project/repo"
    let parts: Vec<&str> = config.repo.splitn(3, '/').collect();
    if parts.len() < 3 {
        return Err("Azure DevOps repo format must be org/project/repo".into());
    }
    let (org, project, repo) = (parts[0], parts[1], parts[2]);

    let base = config.base_url.as_deref().unwrap_or("https://dev.azure.com");
    let client = reqwest::Client::new();
    let mut errors = Vec::new();
    let mut comments_posted = 0;

    if config.inline_comments {
        for comment in comments {
            let url = format!(
                "{}/{}/{}/_apis/git/repositories/{}/pullRequests/{}/threads?api-version=7.1",
                base, org, project, repo, config.pr_number
            );
            let body = serde_json::json!({
                "comments": [{
                    "content": comment.body,
                    "commentType": 1,
                }],
                "threadContext": {
                    "filePath": format!("/{}", comment.path),
                    "rightFileStart": { "line": comment.line, "offset": 1 },
                    "rightFileEnd": { "line": comment.line, "offset": 1 },
                },
                "status": "active",
            });
            match client.post(&url)
                .basic_auth("", Some(&config.token))
                .header("Content-Type", "application/json")
                .json(&body)
                .send()
                .await
            {
                Ok(resp) => {
                    if resp.status().is_success() {
                        comments_posted += 1;
                    } else {
                        let status = resp.status();
                        let text = resp.text().await.unwrap_or_default();
                        errors.push(format!("Azure DevOps thread API: {} - {}", status, text));
                    }
                }
                Err(e) => errors.push(format!("Azure DevOps request failed: {}", e)),
            }
        }
    }

    let mut summary_posted = false;
    if config.summary_comment {
        let url = format!(
            "{}/{}/{}/_apis/git/repositories/{}/pullRequests/{}/threads?api-version=7.1",
            base, org, project, repo, config.pr_number
        );
        let body = serde_json::json!({
            "comments": [{
                "content": summary,
                "commentType": 1,
            }],
            "status": "closed",
        });
        match client.post(&url)
            .basic_auth("", Some(&config.token))
            .header("Content-Type", "application/json")
            .json(&body)
            .send()
            .await
        {
            Ok(resp) => {
                if resp.status().is_success() {
                    summary_posted = true;
                } else {
                    let status = resp.status();
                    let text = resp.text().await.unwrap_or_default();
                    errors.push(format!("Azure DevOps summary API: {} - {}", status, text));
                }
            }
            Err(e) => errors.push(format!("Azure DevOps summary request failed: {}", e)),
        }
    }

    Ok(PrReviewResult {
        comments_posted,
        summary_posted,
        issues_in_diff: comments.len(),
        issues_outside_diff: 0,
        errors,
    })
}

/// Block or allow a PR based on quality gate results.
/// Sets GitHub commit status to "failure" if the quality gate fails.
pub async fn enforce_quality_gate(
    config: &crate::github_issues::GitHubIssuesConfig,
    sha: &str,
    gate_result: &crate::quality_gate::QualityGateResult,
) -> Result<(), String> {
    let (state, description) = if gate_result.passed {
        ("success", format!("wrkr: {} — {}", gate_result.grade_label(), gate_result.summary_line()))
    } else {
        ("failure", format!("wrkr: {} — {}", gate_result.grade_label(), gate_result.failure_reasons()))
    };

    crate::github_issues::set_commit_status(config, sha, state, &description, "wrkr/quality-gate").await
}

/// Post review using the configured provider.
pub async fn post_review(
    config: &PrReviewConfig,
    comments: &[PrReviewComment],
    summary: &str,
) -> Result<PrReviewResult, String> {
    match config.provider {
        PrProvider::GitHub => post_github_review(config, comments, summary).await,
        PrProvider::GitLab => post_gitlab_review(config, comments, summary).await,
        PrProvider::Bitbucket => post_bitbucket_review(config, comments, summary).await,
        PrProvider::AzureDevOps => post_azure_devops_review(config, comments, summary).await,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use wrkr_core::issue::{AnalysisLevel, Category};

    fn make_issue(file: &str, line: u32, severity: Severity) -> Issue {
        Issue {
            file: file.to_string(),
            line,
            col: 0,
            end_line: line,
            end_col: 10,
            severity,
            code: "DIM-TEST",
            message: "test finding".to_string(),
            category: Category::Bug,
            level: AnalysisLevel::AstPattern,
            fix: None,
        }
    }

    #[test]
    fn parse_unified_diff() {
        let diff = r#"diff --git a/src/main.rs b/src/main.rs
--- a/src/main.rs
+++ b/src/main.rs
@@ -10,3 +10,5 @@
 fn existing() {}
+fn new_function() {
+    println!("added");
+}
 fn another() {}"#;

        let hunks = parse_diff(diff);
        assert_eq!(hunks.len(), 1);
        assert_eq!(hunks[0].file, "src/main.rs");
        assert!(hunks[0].added_lines.contains(&11));
        assert!(hunks[0].added_lines.contains(&12));
        assert!(hunks[0].added_lines.contains(&13));
    }

    #[test]
    fn filter_issues_by_diff() {
        let hunks = vec![DiffHunk {
            file: "src/main.rs".to_string(),
            added_lines: vec![10, 11, 12],
        }];

        let issues = vec![
            make_issue("src/main.rs", 10, Severity::Error),
            make_issue("src/main.rs", 50, Severity::Warning),
            make_issue("src/other.rs", 5, Severity::Info),
        ];

        let (in_diff, outside) = issues_on_diff(&issues, &hunks);
        assert_eq!(in_diff.len(), 1);
        assert_eq!(outside.len(), 2);
        assert_eq!(in_diff[0].line, 10);
    }

    #[test]
    fn build_review_comments() {
        let issues = vec![make_issue("src/main.rs", 10, Severity::Error)];
        let comments = build_comments(&issues);
        assert_eq!(comments.len(), 1);
        assert!(comments[0].body.contains("🔴"));
        assert!(comments[0].body.contains("DIM-TEST"));
    }

    #[test]
    fn summary_format() {
        let in_diff = vec![
            make_issue("a.rs", 1, Severity::Error),
            make_issue("a.rs", 2, Severity::Warning),
        ];
        let outside = vec![make_issue("b.rs", 5, Severity::Info)];
        let summary = build_summary(&in_diff, &outside, Some("B"));
        assert!(summary.contains("Quality Grade: B"));
        assert!(summary.contains("| **Total** | **2** | **3** |"));
    }
}
