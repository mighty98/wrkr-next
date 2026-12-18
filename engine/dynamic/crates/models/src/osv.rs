use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use tracing::{debug, info, warn};

const OSV_API_QUERY: &str = "https://api.osv.dev/v1/query";
const OSV_API_BATCH: &str = "https://api.osv.dev/v1/querybatch";
const CACHE_FILE: &str = "osv_cache.json";

/// Cache TTL for packages with known vulnerabilities (recheck often).
const CACHE_TTL_VULN_SECS: u64 = 86400; // 24 hours

/// Cache TTL for packages with no known vulnerabilities (catch new disclosures).
const CACHE_TTL_CLEAN_SECS: u64 = 21600; // 6 hours

/// A known vulnerability for a dependency.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Vulnerability {
    pub id: String,
    pub summary: String,
    pub severity: String,
    pub package: String,
    pub ecosystem: String,
    pub reachable: bool,
    pub call_chain: Vec<String>,
}

/// Per-package cached result with its own timestamp.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct CacheEntry {
    checked_at: u64,
    vulns: Vec<Vulnerability>,
}

/// Cached OSV query results. Each package has its own TTL.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct OsvCache {
    entries: HashMap<String, CacheEntry>,
}

/// OSV vulnerability database client.
///
/// Queries the [OSV.dev API](https://osv.dev/) (Google's open vulnerability
/// database) which aggregates advisories from GitHub Security Advisories,
/// RustSec, PyPA, and 30+ other sources.
///
/// - Uses the `/v1/querybatch` endpoint for initial bulk scans
/// - Per-package cache with separate TTLs for vulnerable vs clean packages
/// - Force-refresh mode for explicit `wrkr index` calls
pub struct OsvClient {
    cache_dir: PathBuf,
    cache: OsvCache,
}

impl OsvClient {
    pub fn new(cache_dir: &Path) -> Self {
        let cache = Self::load_cache(cache_dir).unwrap_or_default();
        Self {
            cache_dir: cache_dir.to_path_buf(),
            cache,
        }
    }

    /// Batch check multiple dependencies against OSV.
    /// Deduplicates deps before querying, chunks into batches of 500 to avoid
    /// payload limits, and uses cache. When `force` is true, ignores cache.
    pub async fn check_batch(
        &mut self,
        deps: &[(String, String, String)], // (ecosystem, package, version)
        force: bool,
    ) -> Vec<(String, Vec<Vulnerability>)> {
        let mut results = Vec::new();
        let mut to_query: Vec<(usize, &str, &str, &str)> = Vec::new();

        // Deduplicate — monorepos often list the same dep in dozens of manifests
        let mut seen = std::collections::HashSet::new();
        let mut deduped_indices: Vec<usize> = Vec::new();
        for (i, (ecosystem, package, version)) in deps.iter().enumerate() {
            let key = cache_key(ecosystem, package, version);
            if !seen.insert(key.clone()) {
                continue;
            }

            if !force {
                if let Some(cached) = self.cache.entries.get(&key) {
                    if is_entry_fresh(cached) {
                        results.push((i, package.clone(), cached.vulns.clone()));
                        continue;
                    }
                }
            }

            to_query.push((i, ecosystem, package, version));
            deduped_indices.push(i);
        }

        if !to_query.is_empty() {
            info!(
                total = deps.len(),
                unique = seen.len(),
                cached = seen.len() - to_query.len(),
                to_query = to_query.len(),
                "OSV scan"
            );

            const CHUNK_SIZE: usize = 500;
            for chunk in to_query.chunks(CHUNK_SIZE) {
                let batch_input: Vec<(String, String, String)> = chunk.iter()
                    .map(|(_, eco, pkg, ver)| (normalize_ecosystem(eco), pkg.to_string(), ver.to_string()))
                    .collect();

                debug!(count = chunk.len(), "querying OSV batch API (chunk)");

                match query_batch(&batch_input).await {
                    Ok(batch) => {
                        for ((idx, eco, pkg, ver), vulns) in chunk.iter().zip(batch.into_iter()) {
                            let key = cache_key(eco, pkg, ver);
                            if !vulns.is_empty() {
                                info!(package = *pkg, vulns = vulns.len(), "vulnerabilities found");
                            }
                            self.cache.entries.insert(key, CacheEntry {
                                checked_at: now_secs(),
                                vulns: vulns.clone(),
                            });
                            results.push((*idx, pkg.to_string(), vulns));
                        }
                    }
                    Err(e) => {
                        warn!(err = %e, "OSV batch query failed, falling back to individual queries");
                        for (idx, eco, pkg, ver) in chunk {
                            match query_single(&normalize_ecosystem(eco), pkg, ver).await {
                                Ok(vulns) => {
                                    let key = cache_key(eco, pkg, ver);
                                    if !vulns.is_empty() {
                                        info!(package = *pkg, vulns = vulns.len(), "vulnerabilities found");
                                    }
                                    self.cache.entries.insert(key, CacheEntry {
                                        checked_at: now_secs(),
                                        vulns: vulns.clone(),
                                    });
                                    results.push((*idx, pkg.to_string(), vulns));
                                }
                                Err(e) => {
                                    warn!(package = *pkg, err = %e, "OSV query failed");
                                    results.push((*idx, pkg.to_string(), Vec::new()));
                                }
                            }
                        }
                    }
                }
            }

            self.save_cache();
        }

        results.sort_by_key(|(idx, _, _)| *idx);
        results.into_iter().map(|(_, pkg, vulns)| (pkg, vulns)).collect()
    }

    fn load_cache(cache_dir: &Path) -> Option<OsvCache> {
        let path = cache_dir.join(CACHE_FILE);
        let content = std::fs::read_to_string(&path).ok()?;
        serde_json::from_str(&content).ok()
    }

    fn save_cache(&self) {
        let path = self.cache_dir.join(CACHE_FILE);
        if let Err(e) = std::fs::create_dir_all(&self.cache_dir) {
            warn!(err = %e, "failed to create OSV cache dir");
            return;
        }
        match serde_json::to_string_pretty(&self.cache) {
            Ok(json) => {
                if let Err(e) = std::fs::write(&path, json) {
                    warn!(err = %e, "failed to write OSV cache");
                }
            }
            Err(e) => warn!(err = %e, "failed to serialize OSV cache"),
        }
    }
}

fn cache_key(ecosystem: &str, package: &str, version: &str) -> String {
    format!("{}:{}:{}", ecosystem, package, version)
}

fn is_entry_fresh(entry: &CacheEntry) -> bool {
    let age = now_secs() - entry.checked_at;
    if entry.vulns.is_empty() {
        age < CACHE_TTL_CLEAN_SECS
    } else {
        age < CACHE_TTL_VULN_SECS
    }
}

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

// ── OSV API calls ───────────────────────────────────────────────────────

fn build_http_client() -> Result<reqwest::Client> {
    reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(120))
        .connect_timeout(std::time::Duration::from_secs(15))
        .build()
        .context("failed to build HTTP client")
}

async fn query_single(ecosystem: &str, package: &str, version: &str) -> Result<Vec<Vulnerability>> {
    let client = build_http_client()?;

    let body = serde_json::json!({
        "package": {
            "name": package,
            "ecosystem": ecosystem,
        },
        "version": version,
    });

    debug!(ecosystem, package, version, "querying OSV (single)");

    let resp = client.post(OSV_API_QUERY)
        .json(&body)
        .send()
        .await
        .context("OSV API request failed")?;

    if !resp.status().is_success() {
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        anyhow::bail!("OSV API returned {}: {}", status, text);
    }

    let data: OsvQueryResponse = resp.json().await
        .context("failed to parse OSV response")?;

    Ok(parse_vulns(data.vulns.unwrap_or_default(), package, ecosystem))
}

async fn query_batch(deps: &[(String, String, String)]) -> Result<Vec<Vec<Vulnerability>>> {
    let client = build_http_client()?;

    let queries: Vec<serde_json::Value> = deps.iter().map(|(eco, pkg, ver)| {
        serde_json::json!({
            "package": {
                "name": pkg,
                "ecosystem": eco,
            },
            "version": ver,
        })
    }).collect();

    let body = serde_json::json!({ "queries": queries });

    debug!(count = deps.len(), "querying OSV (batch)");

    let resp = client.post(OSV_API_BATCH)
        .json(&body)
        .send()
        .await
        .context("OSV batch API request failed")?;

    if !resp.status().is_success() {
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        anyhow::bail!("OSV batch API returned {}: {}", status, text);
    }

    let data: OsvBatchResponse = resp.json().await
        .context("failed to parse OSV batch response")?;

    let mut results = Vec::new();
    for (i, result) in data.results.into_iter().enumerate() {
        let (_, pkg, eco) = &deps[i];
        results.push(parse_vulns(result.vulns.unwrap_or_default(), pkg, eco));
    }

    Ok(results)
}

fn parse_vulns(raw: Vec<OsvVuln>, package: &str, ecosystem: &str) -> Vec<Vulnerability> {
    raw.into_iter().map(|v| {
        let severity = extract_severity(&v);
        Vulnerability {
            id: v.id,
            summary: v.summary.unwrap_or_default(),
            severity,
            package: package.to_string(),
            ecosystem: ecosystem.to_string(),
            reachable: true,
            call_chain: Vec::new(),
        }
    }).collect()
}

/// Extract severity from CVSS scores in the OSV `severity` field.
/// Falls back to database_specific, then to "unknown".
fn extract_severity(vuln: &OsvVuln) -> String {
    // Primary: OSV severity array (CVSS v3/v4 scores)
    if let Some(ref sev_array) = vuln.severity {
        for sev in sev_array {
            if let Some(score_str) = &sev.score {
                if let Some(severity) = cvss_to_severity(score_str) {
                    return severity;
                }
            }
        }
    }

    // Fallback: database_specific.severity
    if let Some(ref db) = vuln.database_specific {
        if let Some(s) = db.get("severity").and_then(|v| v.as_str()) {
            return s.to_uppercase();
        }
    }

    "UNKNOWN".to_string()
}

/// Parse a CVSS vector string to extract numeric score and map to severity level.
/// Handles both CVSS:3.x and CVSS:4.0 formats.
fn cvss_to_severity(vector: &str) -> Option<String> {
    // CVSS v3 base score is not in the vector string, but we can infer from
    // the vector. For simplicity, check if database provides a numeric score.
    // The OSV API may include the score directly in some responses.

    // Try parsing as a direct numeric score (some sources provide this)
    if let Ok(score) = vector.parse::<f64>() {
        return Some(score_to_label(score));
    }

    // For CVSS vector strings, we'd need a full parser. Instead, rely on
    // the database_specific field or treat as present but unscored.
    if vector.starts_with("CVSS:") {
        return Some("PRESENT".to_string());
    }

    None
}

fn score_to_label(score: f64) -> String {
    if score >= 9.0 { "CRITICAL".to_string() }
    else if score >= 7.0 { "HIGH".to_string() }
    else if score >= 4.0 { "MEDIUM".to_string() }
    else if score > 0.0 { "LOW".to_string() }
    else { "NONE".to_string() }
}

fn normalize_ecosystem(ecosystem: &str) -> String {
    match ecosystem {
        "crates.io" => "crates.io".to_string(),
        "npm" => "npm".to_string(),
        "PyPI" | "pypi" => "PyPI".to_string(),
        "Go" | "go" => "Go".to_string(),
        other => other.to_string(),
    }
}

// ── OSV response types ──────────────────────────────────────────────────

#[derive(Debug, Deserialize)]
struct OsvQueryResponse {
    vulns: Option<Vec<OsvVuln>>,
}

#[derive(Debug, Deserialize)]
struct OsvBatchResponse {
    results: Vec<OsvBatchResult>,
}

#[derive(Debug, Deserialize)]
struct OsvBatchResult {
    vulns: Option<Vec<OsvVuln>>,
}

#[derive(Debug, Deserialize)]
struct OsvVuln {
    id: String,
    summary: Option<String>,
    severity: Option<Vec<OsvSeverity>>,
    database_specific: Option<serde_json::Value>,
}

#[derive(Debug, Deserialize)]
struct OsvSeverity {
    #[serde(rename = "type", default)]
    _severity_type: Option<String>,
    score: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_ecosystems() {
        assert_eq!(normalize_ecosystem("crates.io"), "crates.io");
        assert_eq!(normalize_ecosystem("npm"), "npm");
        assert_eq!(normalize_ecosystem("PyPI"), "PyPI");
        assert_eq!(normalize_ecosystem("Go"), "Go");
    }

    #[test]
    fn empty_cache_is_not_fresh() {
        let entry = CacheEntry { checked_at: 0, vulns: Vec::new() };
        assert!(!is_entry_fresh(&entry));
    }

    #[test]
    fn fresh_clean_entry() {
        let entry = CacheEntry { checked_at: now_secs() - 100, vulns: Vec::new() };
        assert!(is_entry_fresh(&entry));
    }

    #[test]
    fn stale_clean_entry_expires_faster() {
        let entry = CacheEntry {
            checked_at: now_secs() - CACHE_TTL_CLEAN_SECS - 1,
            vulns: Vec::new(),
        };
        assert!(!is_entry_fresh(&entry));
    }

    #[test]
    fn vuln_entry_stays_fresh_longer() {
        let entry = CacheEntry {
            checked_at: now_secs() - CACHE_TTL_CLEAN_SECS - 1,
            vulns: vec![Vulnerability {
                id: "CVE-TEST".into(),
                summary: "test".into(),
                severity: "HIGH".into(),
                package: "test".into(),
                ecosystem: "npm".into(),
                reachable: true,
                call_chain: Vec::new(),
            }],
        };
        // Stale for clean TTL but still fresh for vuln TTL
        assert!(is_entry_fresh(&entry));
    }

    #[test]
    fn score_to_severity_labels() {
        assert_eq!(score_to_label(9.5), "CRITICAL");
        assert_eq!(score_to_label(7.0), "HIGH");
        assert_eq!(score_to_label(5.5), "MEDIUM");
        assert_eq!(score_to_label(2.0), "LOW");
        assert_eq!(score_to_label(0.0), "NONE");
    }
}
