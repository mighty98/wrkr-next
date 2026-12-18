//! Vulnerability scanning via OSV.dev API.
//! Re-scans manifests when they change and stores issues in the issue store.

use wrkr_core::graph::{DepInfo, Graph};
use wrkr_core::issue::{AnalysisLevel, Category, Issue, Severity};
use wrkr_models::OsvClient;
use wrkr_parser::{is_manifest, parse_manifest};
use wrkr_proxy::AppState;
use std::path::{Path, PathBuf};
use tracing::{info, warn};

/// Run OSV scan on graph dependencies. Assumes graph already has deps set.
/// Returns total vulnerability count. Populates OSV cache for store_vuln_issues.
pub async fn run_osv_scan(graph: &Graph, root: &Path) -> usize {
    let deps = graph.dependencies();
    if deps.is_empty() {
        return 0;
    }

    let cache_dir = root.join(".wrkr");
    let _ = std::fs::create_dir_all(&cache_dir);

    let batch: Vec<(String, String, String)> = deps
        .iter()
        .map(|d| (d.ecosystem.clone(), d.name.clone(), d.version.clone()))
        .collect();

    let mut client = OsvClient::new(&cache_dir);
    let results = client.check_batch(&batch, false).await;
    let total: usize = results.iter().map(|(_, v)| v.len()).sum();
    info!(deps = deps.len(), vulns = total, "OSV scan complete");
    total
}

/// Store vulnerability issues from OSV cache into the issue store.
/// Clears existing VulnScan issues first, then adds new ones.
pub async fn store_vuln_issues(graph: &Graph, state: &AppState) {
    let deps = graph.dependencies();
    if deps.is_empty() {
        return;
    }

    let cache_dir = state.project_root().join(".wrkr");
    let mut client = OsvClient::new(&cache_dir);
    let batch: Vec<(String, String, String)> = deps
        .iter()
        .map(|d| (d.ecosystem.clone(), d.name.clone(), d.version.clone()))
        .collect();
    let results = client.check_batch(&batch, false).await;

    state.issues().clear_level(AnalysisLevel::VulnScan);

    let manifest_by_package: std::collections::HashMap<String, String> = deps
        .iter()
        .filter_map(|d| {
            d.manifest_file
                .as_ref()
                .map(|m| (d.name.clone(), m.clone()))
        })
        .collect();

    let mut by_file: std::collections::HashMap<String, Vec<Issue>> =
        std::collections::HashMap::new();

    for (package, vulns) in results {
        let manifest = manifest_by_package
            .get(&package)
            .map(|s| s.as_str())
            .unwrap_or("Cargo.toml");

        for v in vulns {
            let severity = severity_from_str(&v.severity);
            let issue = Issue {
                file: manifest.to_string(),
                line: 1,
                col: 0,
                end_line: 1,
                end_col: 10,
                severity,
                code: "DIM900",
                message: format!("{}|{}: {} ({})", package, v.id, v.summary, v.severity),
                category: Category::Vulnerability,
                level: AnalysisLevel::VulnScan,
                fix: None,
            };
            by_file
                .entry(manifest.to_string())
                .or_default()
                .push(issue);
        }
    }

    for (file, issues) in by_file {
        let existing = state.issues().get_file(&file);
        let mut merged = existing
            .into_iter()
            .filter(|i| i.level != AnalysisLevel::VulnScan)
            .collect::<Vec<_>>();
        merged.extend(issues);
        state.issues().set_file(file, merged);
    }
}

fn severity_from_str(s: &str) -> Severity {
    match s.to_uppercase().as_str() {
        "CRITICAL" | "HIGH" => Severity::Error,
        "MEDIUM" => Severity::Warning,
        "LOW" | "NONE" => Severity::Info,
        _ => Severity::Warning,
    }
}

/// Re-scan manifests when they change (e.g. Cargo.toml, package.json).
/// Collects manifests, parses deps, updates graph, runs OSV scan, stores issues.
pub async fn run_vuln_rescan(state: &AppState, root: &Path, ignored_dirs: &[String]) {
    info!("manifest change detected — running vulnerability re-scan");

    let manifests = collect_manifests(root, ignored_dirs);
    if manifests.is_empty() {
        return;
    }

    let mut all_deps = Vec::new();
    for manifest in &manifests {
        let content = match std::fs::read_to_string(manifest) {
            Ok(c) => c,
            Err(e) => {
                warn!(path = %manifest.display(), err = %e, "failed to read manifest");
                continue;
            }
        };
        let rel_manifest = manifest
            .strip_prefix(root)
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_else(|_| manifest.to_string_lossy().to_string());

        match parse_manifest(manifest, &content) {
            Ok(deps) => {
                for dep in deps {
                    all_deps.push(DepInfo {
                        name: dep.name,
                        version: dep.version,
                        ecosystem: dep.ecosystem,
                        dev_only: dep.dev_only,
                        manifest_file: Some(rel_manifest.clone()),
                    });
                }
            }
            Err(e) => {
                warn!(path = %manifest.display(), err = %e, "failed to parse manifest");
            }
        }
    }

    if all_deps.is_empty() {
        return;
    }

    state.graph().set_dependencies(all_deps);
    let _ = run_osv_scan(&state.graph(), root).await;
    store_vuln_issues(&state.graph(), state).await;
}

fn collect_manifests(root: &Path, ignored_dirs: &[String]) -> Vec<PathBuf> {
    let mut out = Vec::new();
    collect_manifests_recursive(root, root, &mut out, ignored_dirs);
    out
}

fn collect_manifests_recursive(
    root: &Path,
    dir: &Path,
    out: &mut Vec<PathBuf>,
    ignored_dirs: &[String],
) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };

    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name();
        let name_str = name.to_string_lossy();

        if name_str.starts_with('.') {
            continue;
        }
        if ignored_dirs.iter().any(|d| name_str == *d) {
            continue;
        }
        let rel = path.strip_prefix(root).unwrap_or(&path);
        let rel_str = rel.to_string_lossy();
        if rel_str.contains("/node_modules/")
            || rel_str.contains("/target/")
            || rel_str.contains("/__pycache__/")
            || rel_str.contains("/.git/")
        {
            continue;
        }

        if path.is_dir() {
            collect_manifests_recursive(root, &path, out, ignored_dirs);
        } else if is_manifest(&path) {
            out.push(path);
        }
    }
}
