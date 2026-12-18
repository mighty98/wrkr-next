use crate::state::AppState;
use wrkr_core::issue::{AnalysisLevel, Category};
use serde_json::Value;
use std::sync::Arc;
use tracing::{info, warn};

const DEFAULT_API_URL: &str = "https://api.thewrkr.com";

fn api_url() -> String {
    std::env::var("WRKR_API_URL").unwrap_or_else(|_| DEFAULT_API_URL.to_string())
}

pub async fn push_results(state: &Arc<AppState>) -> Result<Value, String> {
    let org_id = {
        let license = state.license.read();
        if license.effective_tier() == wrkr_license::Tier::Free {
            return Err("cloud sync requires Pro or Enterprise tier".into());
        }
        license.org_id.clone()
    };

    let token = std::env::var("WRKR_AUTH_TOKEN")
        .map_err(|_| "WRKR_AUTH_TOKEN not set — login at https://app.thewrkr.com first".to_string())?;

    let project_root = state.project_root();
    let repo_name = project_root
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "unknown".into());

    let summary = state.proof_store().summary();
    let all_issues = state.issues().query(None, None, None, None);

    let errors = all_issues.iter().filter(|i| i.severity == wrkr_core::issue::Severity::Error).count();
    let warnings = all_issues.iter().filter(|i| i.severity == wrkr_core::issue::Severity::Warning).count();
    let infos = all_issues.len() - errors - warnings;

    let issue_summaries: Vec<Value> = all_issues
        .iter()
        .take(500)
        .map(|i| {
            serde_json::json!({
                "rule_id": i.code,
                "severity": format!("{:?}", i.severity).to_lowercase(),
                "file_path": i.file,
                "line": i.line,
                "message": i.message,
                "category": format!("{:?}", i.category).to_lowercase(),
                "status": "open",
            })
        })
        .collect();

    let payload = serde_json::json!({
        "repo_name": repo_name,
        "org_id": org_id,
        "total_issues": all_issues.len(),
        "errors": errors,
        "warnings": warnings,
        "infos": infos,
        "proven": summary.proven,
        "failed": summary.failed,
        "untested": summary.untested,
        "coverage": summary.avg_coverage,
        "fuzz_enabled": summary.proven + summary.failed > 0,
        "issues": issue_summaries,
    });

    let url = format!("{}/api/results/push", api_url());
    let client = reqwest::Client::new();

    let resp = client
        .post(&url)
        .header("Authorization", format!("Bearer {token}"))
        .json(&payload)
        .send()
        .await
        .map_err(|e| format!("sync failed: {e}"))?;

    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(format!("sync failed ({status}): {body}"));
    }

    let result: Value = resp.json().await.map_err(|e| format!("invalid response: {e}"))?;
    info!("synced {} issues to cloud", all_issues.len());
    Ok(result)
}

/// Lightweight scan snapshot push — available for ALL tiers including free.
/// Sends only aggregate counts (no individual issue details) to the cloud API.
pub async fn push_snapshot(state: &Arc<AppState>) {
    let token = match wrkr_license::get_auth_token() {
        Some(t) => t,
        None => return,
    };

    let project_root = state.project_root();
    let repo_name = project_root
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "unknown".into());

    let graph = state.graph();
    let proof_store = state.proof_store();
    let issues = state.issues();
    let summary = proof_store.summary();
    let all_issues = issues.query(None, None, None, None);

    let errors = all_issues.iter().filter(|i| i.severity == wrkr_core::issue::Severity::Error).count();
    let warnings = all_issues.iter().filter(|i| i.severity == wrkr_core::issue::Severity::Warning).count();
    let infos = all_issues.len() - errors - warnings;

    let vulns = issues.query(
        None, None,
        Some(Category::Vulnerability),
        Some(AnalysisLevel::VulnScan),
    );

    let safety = wrkr_proof::calculate_safety_score(
        &graph,
        &proof_store,
        vulns.len() as u32,
    );

    let org_id = state.license.read().org_id.clone();

    let payload = serde_json::json!({
        "repo_name": repo_name,
        "org_id": org_id,
        "total_issues": all_issues.len(),
        "errors": errors,
        "warnings": warnings,
        "infos": infos,
        "proven": summary.proven,
        "failed": summary.failed,
        "untested": summary.untested,
        "coverage": summary.avg_coverage,
        "safety_score": safety.score,
        "vuln_count": vulns.len(),
        "dep_count": graph.dependencies().len(),
    });

    let url = format!("{}/api/snapshot", api_url());
    let client = reqwest::Client::new();

    match client
        .post(&url)
        .header("Authorization", format!("Bearer {token}"))
        .json(&payload)
        .send()
        .await
    {
        Ok(resp) if resp.status().is_success() => {
            info!(repo = %repo_name, "snapshot pushed to cloud (free tier)");
        }
        Ok(resp) => {
            let status = resp.status();
            warn!(status = %status, "snapshot push failed");
        }
        Err(e) => {
            warn!(err = %e, "snapshot push failed");
        }
    }
}
