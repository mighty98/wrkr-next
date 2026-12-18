//! GitHub Issues connector — create issues from wrkr findings.
//!
//! Maps wrkr analysis results (vulnerabilities, coverage gaps, quality gate
//! failures) to GitHub Issues with proper labels and assignees.

use serde::{Deserialize, Serialize};
use tracing::info;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GitHubIssuesConfig {
    pub token: String,
    pub repo: String,
    #[serde(default)]
    pub base_url: Option<String>,
    #[serde(default)]
    pub labels: Vec<String>,
    #[serde(default)]
    pub assignees: Vec<String>,
    #[serde(default = "default_true")]
    pub auto_create: bool,
}

fn default_true() -> bool {
    true
}

impl Default for GitHubIssuesConfig {
    fn default() -> Self {
        Self {
            token: String::new(),
            repo: String::new(),
            base_url: None,
            labels: vec!["wrkr".into()],
            assignees: Vec::new(),
            auto_create: true,
        }
    }
}

impl GitHubIssuesConfig {
    pub fn is_configured(&self) -> bool {
        !self.token.is_empty() && !self.repo.is_empty()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IssuePayload {
    pub title: String,
    pub body: String,
    pub labels: Vec<String>,
    pub assignees: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreatedIssue {
    pub number: u64,
    pub html_url: String,
    pub title: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IssueResult {
    pub created: Vec<CreatedIssue>,
    pub errors: Vec<String>,
}

/// Create a GitHub issue from a wrkr finding.
pub async fn create_issue(
    config: &GitHubIssuesConfig,
    payload: &IssuePayload,
) -> Result<CreatedIssue, String> {
    let base = config.base_url.as_deref().unwrap_or("https://api.github.com");
    let url = format!("{}/repos/{}/issues", base, config.repo);
    let client = reqwest::Client::new();

    let mut labels = payload.labels.clone();
    for l in &config.labels {
        if !labels.contains(l) {
            labels.push(l.clone());
        }
    }

    let mut assignees = payload.assignees.clone();
    for a in &config.assignees {
        if !assignees.contains(a) {
            assignees.push(a.clone());
        }
    }

    let body = serde_json::json!({
        "title": payload.title,
        "body": payload.body,
        "labels": labels,
        "assignees": assignees,
    });

    let resp = client
        .post(&url)
        .header("Authorization", format!("Bearer {}", config.token))
        .header("Accept", "application/vnd.github.v3+json")
        .header("User-Agent", "wrkr")
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("GitHub request failed: {}", e))?;

    if !resp.status().is_success() {
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        return Err(format!("GitHub API {} - {}", status, text));
    }

    let data: serde_json::Value = resp
        .json()
        .await
        .map_err(|e| format!("parse error: {}", e))?;

    info!(
        repo = %config.repo,
        number = data["number"].as_u64().unwrap_or(0),
        "GitHub issue created"
    );

    Ok(CreatedIssue {
        number: data["number"].as_u64().unwrap_or(0),
        html_url: data["html_url"].as_str().unwrap_or("").to_string(),
        title: data["title"].as_str().unwrap_or("").to_string(),
    })
}

/// List open wrkr-labeled issues to avoid duplicates.
pub async fn list_wrkr_issues(config: &GitHubIssuesConfig) -> Result<Vec<CreatedIssue>, String> {
    let base = config.base_url.as_deref().unwrap_or("https://api.github.com");
    let url = format!(
        "{}/repos/{}/issues?labels=wrkr&state=open&per_page=100",
        base, config.repo
    );
    let client = reqwest::Client::new();

    let resp = client
        .get(&url)
        .header("Authorization", format!("Bearer {}", config.token))
        .header("Accept", "application/vnd.github.v3+json")
        .header("User-Agent", "wrkr")
        .send()
        .await
        .map_err(|e| format!("GitHub request failed: {}", e))?;

    if !resp.status().is_success() {
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        return Err(format!("GitHub API {} - {}", status, text));
    }

    let data: Vec<serde_json::Value> = resp
        .json()
        .await
        .map_err(|e| format!("parse error: {}", e))?;

    Ok(data
        .iter()
        .map(|issue| CreatedIssue {
            number: issue["number"].as_u64().unwrap_or(0),
            html_url: issue["html_url"].as_str().unwrap_or("").to_string(),
            title: issue["title"].as_str().unwrap_or("").to_string(),
        })
        .collect())
}

/// Create issues from wrkr analysis issues (deduplicating against existing).
pub async fn create_from_findings(
    config: &GitHubIssuesConfig,
    findings: &[wrkr_core::Issue],
) -> IssueResult {
    let existing = list_wrkr_issues(config).await.unwrap_or_default();
    let mut created = Vec::new();
    let mut errors = Vec::new();

    for finding in findings {
        let title = format!(
            "[wrkr] {} — {}:{} ({})",
            finding.code,
            finding.file,
            finding.line,
            format!("{:?}", finding.severity)
        );

        if existing.iter().any(|e| e.title == title) {
            continue;
        }

        let severity_label =
            format!("severity:{}", format!("{:?}", finding.severity).to_lowercase());
        let category_label =
            format!("category:{}", format!("{:?}", finding.category).to_lowercase());

        let payload = IssuePayload {
            title: title.clone(),
            body: format!(
                "## wrkr Finding\n\n**Code:** `{}`\n**File:** `{}:{}`\n**Severity:** {:?}\n**Category:** {:?}\n\n### Description\n\n{}\n\n---\n*Auto-created by wrkr*",
                finding.code,
                finding.file,
                finding.line,
                finding.severity,
                finding.category,
                finding.message
            ),
            labels: vec!["wrkr".into(), severity_label, category_label],
            assignees: vec![],
        };

        match create_issue(config, &payload).await {
            Ok(issue) => created.push(issue),
            Err(e) => errors.push(e),
        }
    }

    IssueResult { created, errors }
}

/// Set a GitHub commit status (used by the conductor to block PRs).
///
/// `state` must be one of: `pending`, `success`, `failure`, `error`.
/// `context` is the status check name (e.g. "wrkr/qa").
pub async fn set_commit_status(
    config: &GitHubIssuesConfig,
    sha: &str,
    state: &str,
    description: &str,
    context: &str,
) -> Result<(), String> {
    let base = config.base_url.as_deref().unwrap_or("https://api.github.com");
    let url = format!("{}/repos/{}/statuses/{}", base, config.repo, sha);
    let client = reqwest::Client::new();

    let body = serde_json::json!({
        "state": state,
        "description": description,
        "context": context,
        "target_url": format!("{}/repos/{}/actions", base, config.repo),
    });

    let resp = client
        .post(&url)
        .header("Authorization", format!("Bearer {}", config.token))
        .header("Accept", "application/vnd.github.v3+json")
        .header("User-Agent", "wrkr")
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("GitHub request failed: {}", e))?;

    if !resp.status().is_success() {
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        return Err(format!("GitHub API {} — {}", status, text));
    }

    info!(
        repo = %config.repo,
        sha = %sha,
        state = %state,
        context = %context,
        "GitHub commit status set"
    );
    Ok(())
}

/// Result from creating a pull request via the GitHub API.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PrCreateResult {
    pub number: u64,
    pub html_url: String,
    pub title: String,
    pub state: String,
}

/// Create a GitHub pull request from a branch.
///
/// `head` is the branch name, `base` is the target (e.g. "main").
/// Returns the PR number and URL on success.
pub async fn create_pull_request(
    config: &GitHubIssuesConfig,
    head: &str,
    base: &str,
    title: &str,
    body_text: &str,
) -> Result<PrCreateResult, String> {
    let api_base = config.base_url.as_deref().unwrap_or("https://api.github.com");
    let url = format!("{}/repos/{}/pulls", api_base, config.repo);
    let client = reqwest::Client::new();

    let payload = serde_json::json!({
        "title": title,
        "body": body_text,
        "head": head,
        "base": base,
    });

    let resp = client
        .post(&url)
        .header("Authorization", format!("Bearer {}", config.token))
        .header("Accept", "application/vnd.github.v3+json")
        .header("User-Agent", "wrkr")
        .json(&payload)
        .send()
        .await
        .map_err(|e| format!("GitHub request failed: {}", e))?;

    if !resp.status().is_success() {
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        return Err(format!("GitHub API {} — {}", status, text));
    }

    let data: serde_json::Value = resp.json().await.map_err(|e| format!("parse: {}", e))?;

    info!(
        repo = %config.repo,
        head = %head,
        base = %base,
        number = data["number"].as_u64().unwrap_or(0),
        "pull request created"
    );

    Ok(PrCreateResult {
        number: data["number"].as_u64().unwrap_or(0),
        html_url: data["html_url"].as_str().unwrap_or("").to_string(),
        title: data["title"].as_str().unwrap_or("").to_string(),
        state: data["state"].as_str().unwrap_or("open").to_string(),
    })
}

/// Fetch the combined commit status for a given SHA.
/// Returns the overall state and individual check names/states.
pub async fn get_commit_checks(
    config: &GitHubIssuesConfig,
    sha: &str,
) -> Result<serde_json::Value, String> {
    let api_base = config.base_url.as_deref().unwrap_or("https://api.github.com");
    let client = reqwest::Client::new();

    let status_url = format!("{}/repos/{}/commits/{}/status", api_base, config.repo, sha);
    let status_resp = client
        .get(&status_url)
        .header("Authorization", format!("Bearer {}", config.token))
        .header("Accept", "application/vnd.github.v3+json")
        .header("User-Agent", "wrkr")
        .send()
        .await
        .map_err(|e| format!("request failed: {}", e))?;

    let status_data: serde_json::Value = if status_resp.status().is_success() {
        status_resp.json().await.unwrap_or_default()
    } else {
        serde_json::Value::Null
    };

    let checks_url = format!("{}/repos/{}/commits/{}/check-runs", api_base, config.repo, sha);
    let checks_resp = client
        .get(&checks_url)
        .header("Authorization", format!("Bearer {}", config.token))
        .header("Accept", "application/vnd.github.v3+json")
        .header("User-Agent", "wrkr")
        .send()
        .await
        .map_err(|e| format!("request failed: {}", e))?;

    let checks_data: serde_json::Value = if checks_resp.status().is_success() {
        checks_resp.json().await.unwrap_or_default()
    } else {
        serde_json::Value::Null
    };

    let combined_state = status_data["state"].as_str().unwrap_or("unknown").to_string();

    let mut all_checks: Vec<serde_json::Value> = Vec::new();

    if let Some(statuses) = status_data["statuses"].as_array() {
        for s in statuses {
            all_checks.push(serde_json::json!({
                "name": s["context"].as_str().unwrap_or(""),
                "state": s["state"].as_str().unwrap_or(""),
                "description": s["description"].as_str().unwrap_or(""),
                "source": "status",
            }));
        }
    }

    if let Some(runs) = checks_data["check_runs"].as_array() {
        for r in runs {
            let conclusion = r["conclusion"].as_str().unwrap_or("");
            let status = r["status"].as_str().unwrap_or("");
            let state = if status == "completed" {
                if conclusion == "success" { "success" } else { "failure" }
            } else {
                "pending"
            };
            all_checks.push(serde_json::json!({
                "name": r["name"].as_str().unwrap_or(""),
                "state": state,
                "description": r["output"]["title"].as_str().unwrap_or(""),
                "source": "check_run",
            }));
        }
    }

    Ok(serde_json::json!({
        "state": combined_state,
        "total_checks": all_checks.len(),
        "checks": all_checks,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn config_not_configured_when_empty() {
        let config = GitHubIssuesConfig::default();
        assert!(!config.is_configured());
    }

    #[test]
    fn config_configured_with_token_and_repo() {
        let config = GitHubIssuesConfig {
            token: "ghp_test".into(),
            repo: "owner/repo".into(),
            ..Default::default()
        };
        assert!(config.is_configured());
    }
}
