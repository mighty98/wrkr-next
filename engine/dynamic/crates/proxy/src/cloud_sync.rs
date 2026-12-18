use crate::state::AppState;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use parking_lot::RwLock;
use tracing::{info, warn};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SyncDataType {
    Issues,
    Proofs,
    Memories,
    Stats,
    Config,
    Graph,
}

impl SyncDataType {
    pub fn as_str(&self) -> &'static str {
        match self {
            SyncDataType::Issues => "issues",
            SyncDataType::Proofs => "proofs",
            SyncDataType::Memories => "memories",
            SyncDataType::Stats => "stats",
            SyncDataType::Config => "config",
            SyncDataType::Graph => "graph",
        }
    }

    pub fn all() -> &'static [SyncDataType] {
        &[
            SyncDataType::Issues,
            SyncDataType::Proofs,
            SyncDataType::Memories,
            SyncDataType::Stats,
            SyncDataType::Config,
            SyncDataType::Graph,
        ]
    }

    pub fn local_filename(&self) -> &'static str {
        match self {
            SyncDataType::Issues => "issues.json",
            SyncDataType::Proofs => "proofs.bin",
            SyncDataType::Memories => "memories.json",
            SyncDataType::Stats => "stats.json",
            SyncDataType::Config => "config.json",
            SyncDataType::Graph => "graph.json",
        }
    }
}

/// Cloud sync engine. Pushes/pulls project data to the wrkr cloud API.
/// Only activates when the license includes the CloudSync feature.
pub struct SyncEngine {
    api_base: String,
    auth_token: RwLock<Option<String>>,
    project_id: String,
    project_data_dir: PathBuf,
    etags: RwLock<HashMap<String, String>>,
    enabled: bool,
}

impl SyncEngine {
    pub fn new(
        api_base: &str,
        project_id: &str,
        project_data_dir: &Path,
        license: &wrkr_license::License,
    ) -> Self {
        let enabled = license.has_feature(wrkr_license::Feature::CloudSync);
        if enabled {
            info!(project = project_id, "cloud sync enabled");
        }
        Self {
            api_base: api_base.to_string(),
            auth_token: RwLock::new(None),
            project_id: project_id.to_string(),
            project_data_dir: project_data_dir.to_path_buf(),
            etags: RwLock::new(HashMap::new()),
            enabled,
        }
    }

    /// Set the Firebase auth token for API calls.
    pub fn set_auth_token(&self, token: &str) {
        *self.auth_token.write() = Some(token.to_string());
    }

    /// Update enabled state based on current license and sync policy.
    pub fn update_license(&mut self, license: &wrkr_license::License) {
        self.enabled = license.has_feature(wrkr_license::Feature::CloudSync);
    }

    /// Apply sync policy: respects tier gating + per-repo approval for Enterprise.
    /// Returns true if sync is allowed for the given repo.
    pub fn is_sync_allowed(
        &self,
        license: &wrkr_license::License,
        sync_enabled: bool,
        approved_repos: &[String],
        repo_url: &str,
    ) -> bool {
        if !self.enabled {
            return false;
        }
        if !sync_enabled {
            return false;
        }
        // Enterprise: only approved repos can sync
        if license.tier == wrkr_license::Tier::Enterprise && !approved_repos.is_empty() {
            let normalized = repo_url.trim_end_matches(".git").to_lowercase();
            let allowed = approved_repos.iter().any(|r| {
                let norm_r = r.trim_end_matches(".git").to_lowercase();
                normalized.contains(&norm_r) || norm_r.contains(&normalized)
            });
            if !allowed {
                warn!(repo = repo_url, "repo not in approved list — sync blocked");
                return false;
            }
        }
        true
    }

    /// Push a data file to the cloud. Uses ETag for conflict detection.
    pub async fn push(&self, data_type: SyncDataType) -> Result<(), SyncError> {
        if !self.enabled {
            return Ok(());
        }

        let token = self.auth_token.read().clone()
            .ok_or(SyncError::NoAuth)?;

        let local_path = self.project_data_dir.join(data_type.local_filename());
        if !local_path.exists() {
            return Ok(());
        }

        let body = std::fs::read_to_string(&local_path)
            .map_err(|e| SyncError::Io(e.to_string()))?;

        if body.is_empty() {
            return Ok(());
        }

        let url = format!(
            "{}/api/sync/{}/{}",
            self.api_base, self.project_id, data_type.as_str()
        );

        let client = reqwest::Client::new();
        let mut req = client
            .put(&url)
            .header("Authorization", format!("Bearer {}", token))
            .header("Content-Type", "application/json")
            .body(body);

        // Include ETag for optimistic concurrency
        if let Some(etag) = self.etags.read().get(data_type.as_str()) {
            req = req.header("If-Match", etag.as_str());
        }

        let resp = req.send().await
            .map_err(|e| SyncError::Network(e.to_string()))?;

        if resp.status() == reqwest::StatusCode::CONFLICT {
            return Err(SyncError::Conflict(data_type.as_str().to_string()));
        }
        if !resp.status().is_success() {
            return Err(SyncError::Network(format!("push failed: {}", resp.status())));
        }

        let body: serde_json::Value = resp.json().await
            .map_err(|e| SyncError::Network(e.to_string()))?;

        if let Some(etag) = body["etag"].as_str() {
            self.etags.write().insert(data_type.as_str().to_string(), etag.to_string());
        }

        info!(data_type = data_type.as_str(), "pushed to cloud");
        Ok(())
    }

    /// Pull data from the cloud. Uses If-None-Match for efficient no-change detection.
    pub async fn pull(&self, data_type: SyncDataType) -> Result<bool, SyncError> {
        if !self.enabled {
            return Ok(false);
        }

        let token = self.auth_token.read().clone()
            .ok_or(SyncError::NoAuth)?;

        let url = format!(
            "{}/api/sync/{}/{}",
            self.api_base, self.project_id, data_type.as_str()
        );

        let client = reqwest::Client::new();
        let mut req = client
            .get(&url)
            .header("Authorization", format!("Bearer {}", token));

        if let Some(etag) = self.etags.read().get(data_type.as_str()) {
            req = req.header("If-None-Match", etag.as_str());
        }

        let resp = req.send().await
            .map_err(|e| SyncError::Network(e.to_string()))?;

        if resp.status() == reqwest::StatusCode::NOT_MODIFIED {
            return Ok(false);
        }
        if resp.status() == reqwest::StatusCode::NOT_FOUND {
            return Ok(false);
        }
        if !resp.status().is_success() {
            return Err(SyncError::Network(format!("pull failed: {}", resp.status())));
        }

        if let Some(etag) = resp.headers().get("etag").and_then(|v| v.to_str().ok()) {
            self.etags.write().insert(data_type.as_str().to_string(), etag.to_string());
        }

        let body = resp.text().await
            .map_err(|e| SyncError::Network(e.to_string()))?;

        let local_path = self.project_data_dir.join(data_type.local_filename());
        if let Some(parent) = local_path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        std::fs::write(&local_path, &body)
            .map_err(|e| SyncError::Io(e.to_string()))?;

        info!(data_type = data_type.as_str(), "pulled from cloud");
        Ok(true)
    }

    /// Pull the base branch config from cloud org_repos for the active project.
    /// Matches by git remote URL against org_repos.full_name.
    pub async fn sync_repo_config(&self, registry: &crate::registry::ProjectRegistry) {
        if !self.enabled {
            return;
        }

        let token = match self.auth_token.read().clone() {
            Some(t) => t,
            None => return,
        };

        let active_id = match registry.active_id() {
            Some(id) => id,
            None => return,
        };
        let entry = match registry.get(&active_id) {
            Some(e) => e,
            None => return,
        };

        // Skip if base_branch is already explicitly set
        if entry.base_branch.is_some() {
            return;
        }

        let git_remote = match entry.git_remote.as_deref() {
            Some(r) if !r.is_empty() => r,
            _ => return,
        };

        // Determine org_id from license
        let org_id = match std::env::var("WRKR_ORG_ID").ok() {
            Some(id) if !id.is_empty() => id,
            _ => return,
        };

        let url = format!("{}/api/org/{}/repos", self.api_base, org_id);
        let client = reqwest::Client::new();
        let resp = match client
            .get(&url)
            .header("Authorization", format!("Bearer {}", token))
            .send()
            .await
        {
            Ok(r) if r.status().is_success() => r,
            _ => return,
        };

        let repos: Vec<serde_json::Value> = match resp.json().await {
            Ok(v) => v,
            _ => return,
        };

        // Match by normalizing git URLs
        let normalized_local = git_remote.trim_end_matches(".git").to_lowercase();
        for repo in &repos {
            let full_name = repo["full_name"].as_str().unwrap_or("");
            let normalized_remote = full_name.to_lowercase();
            if normalized_local.contains(&normalized_remote) || normalized_remote.contains(&normalized_local.split('/').last().unwrap_or("")) {
                if let Some(branch) = repo["default_branch"].as_str() {
                    if !branch.is_empty() {
                        registry.update_base_branch(&active_id, branch);
                        info!(
                            project = %active_id,
                            branch = branch,
                            "synced base_branch from cloud org_repos"
                        );
                    }
                }
                break;
            }
        }
    }

    /// Sync all data types: pull first (to get latest), then push local changes.
    pub async fn sync_all(&self) {
        if !self.enabled {
            return;
        }

        for dt in SyncDataType::all() {
            if let Err(e) = self.pull(*dt).await {
                warn!(data_type = dt.as_str(), err = %e, "pull failed");
            }
        }

        for dt in SyncDataType::all() {
            if let Err(e) = self.push(*dt).await {
                warn!(data_type = dt.as_str(), err = %e, "push failed");
            }
        }
    }
}

/// Spawn the background sync loop. Runs sync_all every 5 minutes.
pub fn spawn_sync_loop(state: Arc<AppState>, sync_engine: Arc<SyncEngine>) {
    tokio::spawn(async move {
        let interval = std::time::Duration::from_secs(5 * 60);

        // Initial pull on startup: sync data + repo config (base branch)
        sync_engine.sync_all().await;
        sync_engine.sync_repo_config(&state.registry).await;

        loop {
            tokio::time::sleep(interval).await;
            let license = state.license.read().clone();
            if !license.has_feature(wrkr_license::Feature::CloudSync) {
                continue;
            }
            state.save_all();
            sync_engine.sync_all().await;
        }
    });
}

/// Spawn the license heartbeat loop. Sends heartbeat every 5 minutes.
/// Includes binary version for update detection and license re-validation.
pub fn spawn_heartbeat_loop(state: Arc<AppState>) {
    tokio::spawn(async move {
        let interval = std::time::Duration::from_secs(5 * 60);
        let binary_version = env!("CARGO_PKG_VERSION");

        loop {
            tokio::time::sleep(interval).await;
            let license = state.license.read().clone();
            if license.user_email.is_none() {
                continue;
            }

            let api_base = std::env::var("WRKR_API_URL")
                .unwrap_or_else(|_| "https://api.thewrkr.com".to_string());

            let token = match wrkr_license::get_auth_token() {
                Some(t) => t,
                None => continue,
            };

            match wrkr_license::License::heartbeat(&token, &license.machine_id, &api_base).await {
                Ok(Some(updated)) => {
                    info!(tier = %updated.tier, "license updated via heartbeat");
                    *state.license.write() = updated;
                }
                Ok(None) => {}
                Err(e) => {
                    warn!(err = %e, "heartbeat failed");
                }
            }

            // Report binary version and check for updates
            check_binary_version(&token, &license.machine_id, binary_version, &api_base).await;
        }
    });
}

async fn check_binary_version(token: &str, machine_id: &str, version: &str, api_base: &str) {
    let client = reqwest::Client::new();
    let resp = client
        .post(format!("{}/api/heartbeat/version", api_base))
        .header("Authorization", format!("Bearer {}", token))
        .json(&serde_json::json!({
            "machine_id": machine_id,
            "binary_version": version,
            "os": std::env::consts::OS,
            "arch": std::env::consts::ARCH,
        }))
        .send()
        .await;

    match resp {
        Ok(r) if r.status().is_success() => {
            if let Ok(body) = r.json::<serde_json::Value>().await {
                if let Some(latest) = body["latest_version"].as_str() {
                    if latest != version {
                        info!(current = version, latest = latest, "update available");
                    }
                }
                if body["force_update"].as_bool() == Some(true) {
                    warn!("server requests mandatory update — some features may be disabled");
                }
            }
        }
        _ => {} // non-critical, silently ignore
    }
}

#[derive(Debug, thiserror::Error)]
pub enum SyncError {
    #[error("no auth token set")]
    NoAuth,
    #[error("network: {0}")]
    Network(String),
    #[error("io: {0}")]
    Io(String),
    #[error("conflict on {0} — pull first")]
    Conflict(String),
}
