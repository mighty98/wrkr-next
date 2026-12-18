//! Org Scanner — list repos from a git provider, shallow-clone, index, build the org graph.
//!
//! This is the driver that connects the org_graph engine to real git providers.
//! It handles:
//! - Listing all repos in a GitHub/GitLab/Bitbucket org via REST API
//! - Shallow-cloning repos to a temp directory
//! - Collecting source files and extracting API routes
//! - Building/updating the service catalog with inter-repo connections
//! - Cleaning up cloned repos after indexing

use crate::apitestgen;
use crate::org_graph::{self, ServiceCatalog};
use wrkr_parser::Language;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Command;
use tracing::{info, warn};

// ── Config ──────────────────────────────────────────────────────────────────

#[derive(Debug, Clone)]
pub struct OrgScanConfig {
    pub provider: GitProvider,
    pub org: String,
    pub token: String,
    /// Only scan repos matching these patterns (empty = all).
    pub include: Vec<String>,
    /// Skip repos matching these patterns.
    pub exclude: Vec<String>,
    /// Where to store shallow clones. Defaults to a temp dir.
    pub clone_dir: Option<PathBuf>,
    /// Delete clones after indexing.
    pub cleanup: bool,
    /// Max repos to scan (0 = unlimited).
    pub max_repos: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum GitProvider {
    GitHub,
    GitLab,
    Bitbucket,
}

// ── Discovered Repo ─────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiscoveredRepo {
    pub name: String,
    pub full_name: String,
    pub clone_url: String,
    pub default_branch: String,
    pub private: bool,
    pub language: Option<String>,
    pub description: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OrgScanResult {
    pub org: String,
    pub repos_found: usize,
    pub repos_scanned: usize,
    pub repos_skipped: usize,
    pub total_routes: usize,
    pub catalog: ServiceCatalog,
    pub errors: Vec<String>,
}

// ── List repos from provider ────────────────────────────────────────────────

pub async fn list_repos(config: &OrgScanConfig) -> Result<Vec<DiscoveredRepo>, String> {
    match config.provider {
        GitProvider::GitHub => list_github_repos(&config.org, &config.token).await,
        GitProvider::GitLab => list_gitlab_repos(&config.org, &config.token).await,
        GitProvider::Bitbucket => list_bitbucket_repos(&config.org, &config.token).await,
    }
}

async fn list_github_repos(org: &str, token: &str) -> Result<Vec<DiscoveredRepo>, String> {
    let client = reqwest::Client::new();
    let mut repos = Vec::new();
    let mut page = 1u32;

    loop {
        let url = format!(
            "https://api.github.com/orgs/{}/repos?per_page=100&page={}&type=all",
            org, page
        );
        let resp = client
            .get(&url)
            .header("Authorization", format!("Bearer {}", token))
            .header("Accept", "application/vnd.github+json")
            .header("User-Agent", "wrkr")
            .header("X-GitHub-Api-Version", "2022-11-28")
            .send()
            .await
            .map_err(|e| format!("GitHub API error: {}", e))?;

        if !resp.status().is_success() {
            let status = resp.status();
            let body = resp.text().await.unwrap_or_default();
            return Err(format!("GitHub API {}: {}", status, body));
        }

        let items: Vec<serde_json::Value> = resp
            .json()
            .await
            .map_err(|e| format!("parse error: {}", e))?;

        if items.is_empty() {
            break;
        }

        for item in &items {
            repos.push(DiscoveredRepo {
                name: item["name"].as_str().unwrap_or("").to_string(),
                full_name: item["full_name"].as_str().unwrap_or("").to_string(),
                clone_url: item["clone_url"].as_str().unwrap_or("").to_string(),
                default_branch: item["default_branch"].as_str().unwrap_or("main").to_string(),
                private: item["private"].as_bool().unwrap_or(false),
                language: item["language"].as_str().map(String::from),
                description: item["description"].as_str().map(String::from),
            });
        }

        if items.len() < 100 {
            break;
        }
        page += 1;
    }

    info!(org = org, count = repos.len(), "listed GitHub repos");
    Ok(repos)
}

async fn list_gitlab_repos(org: &str, token: &str) -> Result<Vec<DiscoveredRepo>, String> {
    let client = reqwest::Client::new();
    let mut repos = Vec::new();
    let mut page = 1u32;

    loop {
        let url = format!(
            "https://gitlab.com/api/v4/groups/{}/projects?per_page=100&page={}&include_subgroups=true",
            org, page
        );
        let resp = client
            .get(&url)
            .header("PRIVATE-TOKEN", token)
            .send()
            .await
            .map_err(|e| format!("GitLab API error: {}", e))?;

        if !resp.status().is_success() {
            let status = resp.status();
            let body = resp.text().await.unwrap_or_default();
            return Err(format!("GitLab API {}: {}", status, body));
        }

        let items: Vec<serde_json::Value> = resp
            .json()
            .await
            .map_err(|e| format!("parse error: {}", e))?;

        if items.is_empty() {
            break;
        }

        for item in &items {
            repos.push(DiscoveredRepo {
                name: item["name"].as_str().unwrap_or("").to_string(),
                full_name: item["path_with_namespace"].as_str().unwrap_or("").to_string(),
                clone_url: item["http_url_to_repo"].as_str().unwrap_or("").to_string(),
                default_branch: item["default_branch"].as_str().unwrap_or("main").to_string(),
                private: item["visibility"].as_str() != Some("public"),
                language: None,
                description: item["description"].as_str().map(String::from),
            });
        }

        if items.len() < 100 {
            break;
        }
        page += 1;
    }

    info!(org = org, count = repos.len(), "listed GitLab repos");
    Ok(repos)
}

async fn list_bitbucket_repos(workspace: &str, token: &str) -> Result<Vec<DiscoveredRepo>, String> {
    let client = reqwest::Client::new();
    let mut repos = Vec::new();
    let mut url = format!(
        "https://api.bitbucket.org/2.0/repositories/{}?pagelen=100",
        workspace
    );

    loop {
        let resp = client
            .get(&url)
            .header("Authorization", format!("Bearer {}", token))
            .send()
            .await
            .map_err(|e| format!("Bitbucket API error: {}", e))?;

        if !resp.status().is_success() {
            let status = resp.status();
            let body = resp.text().await.unwrap_or_default();
            return Err(format!("Bitbucket API {}: {}", status, body));
        }

        let body: serde_json::Value = resp
            .json()
            .await
            .map_err(|e| format!("parse error: {}", e))?;

        if let Some(values) = body["values"].as_array() {
            for item in values {
                let clone_url = item["links"]["clone"]
                    .as_array()
                    .and_then(|links| {
                        links.iter().find(|l| l["name"].as_str() == Some("https"))
                    })
                    .and_then(|l| l["href"].as_str())
                    .unwrap_or("")
                    .to_string();

                repos.push(DiscoveredRepo {
                    name: item["name"].as_str().unwrap_or("").to_string(),
                    full_name: item["full_name"].as_str().unwrap_or("").to_string(),
                    clone_url,
                    default_branch: item["mainbranch"]["name"]
                        .as_str()
                        .unwrap_or("main")
                        .to_string(),
                    private: item["is_private"].as_bool().unwrap_or(true),
                    language: item["language"].as_str().map(String::from),
                    description: item["description"].as_str().map(String::from),
                });
            }
        }

        match body["next"].as_str() {
            Some(next) => url = next.to_string(),
            None => break,
        }
    }

    info!(workspace = workspace, count = repos.len(), "listed Bitbucket repos");
    Ok(repos)
}

// ── Shallow clone ───────────────────────────────────────────────────────────

pub fn shallow_clone(
    clone_url: &str,
    branch: &str,
    target_dir: &Path,
    token: &str,
) -> Result<(), String> {
    let url_with_auth = inject_token(clone_url, token);

    let output = Command::new("git")
        .args([
            "clone",
            "--depth", "1",
            "--single-branch",
            "--branch", branch,
            &url_with_auth,
            &target_dir.to_string_lossy(),
        ])
        .output()
        .map_err(|e| format!("git clone failed: {}", e))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("git clone failed: {}", stderr));
    }

    Ok(())
}

fn inject_token(url: &str, token: &str) -> String {
    if token.is_empty() {
        return url.to_string();
    }
    if let Some(rest) = url.strip_prefix("https://") {
        format!("https://oauth2:{}@{}", token, rest)
    } else {
        url.to_string()
    }
}

// ── Collect sources from a cloned repo ──────────────────────────────────────

const SKIP_DIRS: &[&str] = &[
    "node_modules", ".git", "dist", "build", "target", ".next",
    "__pycache__", ".venv", "vendor", ".wrkr",
];

pub fn collect_sources(root: &Path) -> HashMap<String, String> {
    let mut sources = HashMap::new();
    collect_sources_recursive(root, root, &mut sources);
    sources
}

fn collect_sources_recursive(
    base: &Path,
    dir: &Path,
    sources: &mut HashMap<String, String>,
) {
    let entries = match std::fs::read_dir(dir) {
        Ok(e) => e,
        Err(_) => return,
    };

    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
            if SKIP_DIRS.contains(&name) {
                continue;
            }
            collect_sources_recursive(base, &path, sources);
        } else if path.is_file() {
            if Language::from_path(&path).is_some() {
                if let Ok(content) = std::fs::read_to_string(&path) {
                    if content.len() < 500_000 {
                        let rel = path
                            .strip_prefix(base)
                            .unwrap_or(&path)
                            .to_string_lossy()
                            .replace('\\', "/"); // canonical forward-slash keys, cross-platform
                        sources.insert(rel, content);
                    }
                }
            }
        }
    }
}

// ── Full org scan ───────────────────────────────────────────────────────────

pub async fn scan_org(config: &OrgScanConfig) -> OrgScanResult {
    let mut result = OrgScanResult {
        org: config.org.clone(),
        repos_found: 0,
        repos_scanned: 0,
        repos_skipped: 0,
        total_routes: 0,
        catalog: ServiceCatalog::load(),
        errors: Vec::new(),
    };

    let repos = match list_repos(config).await {
        Ok(r) => r,
        Err(e) => {
            result.errors.push(format!("failed to list repos: {}", e));
            return result;
        }
    };

    result.repos_found = repos.len();

    let clone_base = config
        .clone_dir
        .clone()
        .unwrap_or_else(|| std::env::temp_dir().join("wrkr-org-scan"));
    let _ = std::fs::create_dir_all(&clone_base);

    let repos_to_scan: Vec<&DiscoveredRepo> = repos
        .iter()
        .filter(|r| should_include(r, &config.include, &config.exclude))
        .collect();

    let limit = if config.max_repos > 0 {
        config.max_repos.min(repos_to_scan.len())
    } else {
        repos_to_scan.len()
    };

    result.repos_skipped = repos.len() - limit;

    for repo in repos_to_scan.iter().take(limit) {
        let clone_dir = clone_base.join(&repo.name);

        info!(repo = %repo.full_name, "scanning");

        if clone_dir.exists() {
            let _ = std::fs::remove_dir_all(&clone_dir);
        }

        if let Err(e) = shallow_clone(&repo.clone_url, &repo.default_branch, &clone_dir, &config.token) {
            warn!(repo = %repo.full_name, err = %e, "clone failed, skipping");
            result.errors.push(format!("{}: {}", repo.full_name, e));
            continue;
        }

        let sources = collect_sources(&clone_dir);
        let project_id = repo.name.clone();
        let routes = org_graph::discover_routes_for_project(&sources, &project_id, &repo.name);

        result.total_routes += routes.len();
        result.catalog.upsert_service(&repo.name, &project_id, routes);
        result.repos_scanned += 1;

        info!(
            repo = %repo.full_name,
            files = sources.len(),
            "indexed"
        );

        if config.cleanup {
            let _ = std::fs::remove_dir_all(&clone_dir);
        }
    }

    // Detect inter-repo connections: for each repo, check if its HTTP calls
    // hit routes served by another repo in the catalog.
    detect_inter_repo_connections(&clone_base, &repos_to_scan, &mut result.catalog, config);

    if let Err(e) = result.catalog.save() {
        result.errors.push(format!("failed to save catalog: {}", e));
    }

    info!(
        org = %config.org,
        scanned = result.repos_scanned,
        routes = result.total_routes,
        "org scan complete"
    );

    result
}

/// Run `link_cross_repo_edges` against a live graph + freshly built catalog.
/// Call this after `scan_org` completes, passing the graph that holds all repos' symbols.
pub fn finalize_cross_repo_edges(
    graph: &wrkr_core::Graph,
    catalog: &org_graph::ServiceCatalog,
) -> org_graph::CrossRepoLinkResult {
    let result = org_graph::link_cross_repo_edges(graph, catalog);
    info!(
        api_calls = result.api_call_edges,
        shared_types = result.shared_type_edges,
        events = result.event_edges,
        "cross-repo edge linking complete"
    );
    result
}

fn detect_inter_repo_connections(
    clone_base: &Path,
    repos: &[&DiscoveredRepo],
    catalog: &mut ServiceCatalog,
    config: &OrgScanConfig,
) {
    for repo in repos {
        let clone_dir = clone_base.join(&repo.name);
        if !clone_dir.exists() {
            continue;
        }

        let sources = collect_sources(&clone_dir);
        for (_file, content) in &sources {
            for line in content.lines() {
                let lower = line.to_lowercase();
                if !lower.contains("http") && !lower.contains("fetch") && !lower.contains("axios") {
                    continue;
                }

                // Extract URLs from HTTP calls
                for start in ["\"http", "'http", "`http"] {
                    if let Some(pos) = line.find(start) {
                        let url_start = pos + 1; // skip the quote
                        let url: String = line[url_start..]
                            .chars()
                            .take_while(|c| !matches!(c, '"' | '\'' | '`' | ')' | ' '))
                            .collect();

                        let ownership = catalog.classify_route(&url);
                        if let org_graph::RouteOwnership::Internal { service_name, .. } = ownership {
                            if service_name != repo.name {
                                catalog.add_consumer(&service_name, &repo.name);
                            }
                        }
                    }
                }

                // Also check bare path references like fetch('/api/users')
                for start in ["\"/api", "'/api", "`/api"] {
                    if let Some(pos) = line.find(start) {
                        let path_start = pos + 1;
                        let path: String = line[path_start..]
                            .chars()
                            .take_while(|c| !matches!(c, '"' | '\'' | '`' | ')' | ' ' | '?'))
                            .collect();

                        let ownership = catalog.classify_route(&path);
                        if let org_graph::RouteOwnership::Internal { service_name, .. } = ownership {
                            if service_name != repo.name {
                                catalog.add_consumer(&service_name, &repo.name);
                            }
                        }
                    }
                }
            }
        }
    }
}

fn should_include(repo: &DiscoveredRepo, include: &[String], exclude: &[String]) -> bool {
    if !exclude.is_empty()
        && exclude
            .iter()
            .any(|pat| repo.name.contains(pat) || repo.full_name.contains(pat))
    {
        return false;
    }
    if !include.is_empty() {
        return include
            .iter()
            .any(|pat| repo.name.contains(pat) || repo.full_name.contains(pat));
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn should_include_all_when_no_filters() {
        let repo = DiscoveredRepo {
            name: "user-svc".into(),
            full_name: "acme/user-svc".into(),
            clone_url: String::new(),
            default_branch: "main".into(),
            private: false,
            language: None,
            description: None,
        };
        assert!(should_include(&repo, &[], &[]));
    }

    #[test]
    fn should_include_matches_pattern() {
        let repo = DiscoveredRepo {
            name: "user-svc".into(),
            full_name: "acme/user-svc".into(),
            clone_url: String::new(),
            default_branch: "main".into(),
            private: false,
            language: None,
            description: None,
        };
        assert!(should_include(&repo, &["user".into()], &[]));
        assert!(!should_include(&repo, &["order".into()], &[]));
    }

    #[test]
    fn should_exclude_matches_pattern() {
        let repo = DiscoveredRepo {
            name: "legacy-app".into(),
            full_name: "acme/legacy-app".into(),
            clone_url: String::new(),
            default_branch: "main".into(),
            private: false,
            language: None,
            description: None,
        };
        assert!(!should_include(&repo, &[], &["legacy".into()]));
    }

    #[test]
    fn inject_token_into_https() {
        assert_eq!(
            inject_token("https://github.com/acme/repo.git", "tok123"),
            "https://oauth2:tok123@github.com/acme/repo.git"
        );
    }

    #[test]
    fn inject_token_skips_empty() {
        assert_eq!(
            inject_token("https://github.com/acme/repo.git", ""),
            "https://github.com/acme/repo.git"
        );
    }

    #[test]
    fn inject_token_skips_ssh() {
        assert_eq!(
            inject_token("git@github.com:acme/repo.git", "tok123"),
            "git@github.com:acme/repo.git"
        );
    }

    #[test]
    fn collect_sources_from_dir() {
        let tmp = std::env::temp_dir().join("wrkr-test-collect-sources");
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(tmp.join("src")).unwrap();
        std::fs::write(tmp.join("src/main.rs"), "fn main() {}").unwrap();
        std::fs::write(tmp.join("README.md"), "# Hello").unwrap();

        let sources = collect_sources(&tmp);
        assert!(sources.contains_key("src/main.rs"));
        assert!(!sources.contains_key("README.md")); // .md not a recognized language

        let _ = std::fs::remove_dir_all(&tmp);
    }
}
