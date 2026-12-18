//! Visual asset cloud storage — abstraction over wrkr cloud, S3, GCS, Azure Blob.
//! Handles upload/download of baselines, screenshots, diffs, and reports.

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use tracing::info;

// ═══════════════════════════════════════════════════════════════════════════
//  Configuration
// ═══════════════════════════════════════════════════════════════════════════

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StorageConfig {
    #[serde(default = "default_provider")]
    pub provider: StorageProvider,
    pub bucket: Option<String>,
    pub region: Option<String>,
    pub prefix: Option<String>,
    pub wrkr_api_url: Option<String>,
    pub wrkr_api_key: Option<String>,
    /// AWS access key (or set AWS_ACCESS_KEY_ID env var)
    pub access_key: Option<String>,
    /// AWS secret key (or set AWS_SECRET_ACCESS_KEY env var)
    pub secret_key: Option<String>,
    /// GCS service account JSON path (or set GOOGLE_APPLICATION_CREDENTIALS)
    pub gcs_credentials_path: Option<String>,
    /// Azure storage account name (or set AZURE_STORAGE_ACCOUNT)
    pub azure_account: Option<String>,
    /// Azure storage account key (or set AZURE_STORAGE_KEY)
    pub azure_key: Option<String>,
}

fn default_provider() -> StorageProvider { StorageProvider::Local }

impl Default for StorageConfig {
    fn default() -> Self {
        Self {
            provider: StorageProvider::Local,
            bucket: None, region: None, prefix: None,
            wrkr_api_url: None, wrkr_api_key: None,
            access_key: None, secret_key: None,
            gcs_credentials_path: None,
            azure_account: None, azure_key: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub enum StorageProvider {
    Local,
    WrkrCloud,
    S3,
    Gcs,
    AzureBlob,
}

// ═══════════════════════════════════════════════════════════════════════════
//  Storage Operations
// ═══════════════════════════════════════════════════════════════════════════

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StoredAsset {
    pub key: String,
    pub local_path: PathBuf,
    pub remote_url: Option<String>,
    pub content_type: String,
    pub size_bytes: u64,
    pub uploaded_at: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum AssetKind {
    Baseline,
    Screenshot,
    Diff,
    Report,
    DomSnapshot,
    FigmaExport,
}

impl AssetKind {
    pub fn dir_name(&self) -> &str {
        match self {
            Self::Baseline => "baselines",
            Self::Screenshot => "screenshots",
            Self::Diff => "diffs",
            Self::Report => "reports",
            Self::DomSnapshot => "dom_snapshots",
            Self::FigmaExport => "figma_exports",
        }
    }
    pub fn content_type(&self) -> &str {
        match self {
            Self::Report => "text/html",
            Self::DomSnapshot => "application/json",
            _ => "image/png",
        }
    }
}

/// Visual asset storage engine.
pub struct VisualStorage {
    config: StorageConfig,
    project_root: PathBuf,
}

impl VisualStorage {
    pub fn new(project_root: &Path, config: StorageConfig) -> Self {
        Self { config, project_root: project_root.to_path_buf() }
    }

    pub fn from_project(project_root: &Path) -> Self {
        let config_path = project_root.join(".wrkr/visual/storage_config.json");
        let config = std::fs::read_to_string(&config_path).ok()
            .and_then(|d| serde_json::from_str(&d).ok())
            .unwrap_or_default();
        Self::new(project_root, config)
    }

    fn local_dir(&self) -> PathBuf {
        self.project_root.join(".wrkr/visual")
    }

    fn asset_local_path(&self, kind: &AssetKind, key: &str) -> PathBuf {
        self.local_dir().join(kind.dir_name()).join(key)
    }

    /// Store an asset locally and optionally upload to cloud.
    pub fn store(&self, kind: AssetKind, key: &str, data: &[u8]) -> StoredAsset {
        let local_path = self.asset_local_path(&kind, key);
        if let Some(parent) = local_path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let _ = std::fs::write(&local_path, data);

        let remote_url = if self.config.provider != StorageProvider::Local {
            self.upload_to_cloud(&kind, key, data)
        } else {
            None
        };

        let uploaded_at = remote_url.as_ref().map(|_| unix_ts());
        StoredAsset {
            key: key.to_string(),
            local_path,
            remote_url,
            content_type: kind.content_type().to_string(),
            size_bytes: data.len() as u64,
            uploaded_at,
        }
    }

    /// Retrieve an asset. Try local first, then cloud.
    pub fn retrieve(&self, kind: &AssetKind, key: &str) -> Option<Vec<u8>> {
        let local_path = self.asset_local_path(kind, key);
        if local_path.exists() {
            return std::fs::read(&local_path).ok();
        }
        // Try cloud download
        if self.config.provider != StorageProvider::Local {
            if let Some(data) = self.download_from_cloud(kind, key) {
                // Cache locally
                if let Some(parent) = local_path.parent() {
                    let _ = std::fs::create_dir_all(parent);
                }
                let _ = std::fs::write(&local_path, &data);
                return Some(data);
            }
        }
        None
    }

    /// List all assets of a kind.
    pub fn list(&self, kind: &AssetKind) -> Vec<String> {
        let dir = self.local_dir().join(kind.dir_name());
        if !dir.exists() { return Vec::new(); }
        std::fs::read_dir(&dir).ok()
            .map(|entries| {
                entries.flatten()
                    .filter_map(|e| e.file_name().to_str().map(|s| s.to_string()))
                    .collect()
            })
            .unwrap_or_default()
    }

    /// Delete an asset locally and from cloud.
    pub fn delete(&self, kind: &AssetKind, key: &str) -> bool {
        let local_path = self.asset_local_path(kind, key);
        let local_deleted = std::fs::remove_file(&local_path).is_ok();
        if self.config.provider != StorageProvider::Local {
            self.delete_from_cloud(kind, key);
        }
        local_deleted
    }

    /// Get a URL for an asset (local file:// or remote https://).
    pub fn asset_url(&self, kind: &AssetKind, key: &str) -> String {
        if self.config.provider != StorageProvider::Local {
            let remote_key = format!("{}/{}", kind.dir_name(), key);
            let prefix = self.config.prefix.as_deref().unwrap_or("wrkr-visual");
            return match &self.config.provider {
                StorageProvider::S3 => {
                    let bucket = self.config.bucket.as_deref().unwrap_or("wrkr-assets");
                    let region = self.config.region.as_deref().unwrap_or("us-east-1");
                    format!("https://{}.s3.{}.amazonaws.com/{}/{}", bucket, region, prefix, remote_key)
                }
                StorageProvider::Gcs => {
                    let bucket = self.config.bucket.as_deref().unwrap_or("wrkr-assets");
                    format!("https://storage.googleapis.com/{}/{}/{}", bucket, prefix, remote_key)
                }
                StorageProvider::AzureBlob => {
                    let bucket = self.config.bucket.as_deref().unwrap_or("wrkrassets");
                    format!("https://{}.blob.core.windows.net/{}/{}", bucket, prefix, remote_key)
                }
                StorageProvider::WrkrCloud => {
                    let api = self.config.wrkr_api_url.as_deref().unwrap_or("https://api.thewrkr.com");
                    format!("{}/visual/assets/{}/{}", api, prefix, remote_key)
                }
                StorageProvider::Local => unreachable!(),
            };
        }
        let local_path = self.asset_local_path(kind, key);
        format!("file://{}", local_path.display())
    }

    fn upload_to_cloud(&self, kind: &AssetKind, key: &str, data: &[u8]) -> Option<String> {
        let remote_key = format!("{}/{}", kind.dir_name(), key);
        let prefix = self.config.prefix.as_deref().unwrap_or("wrkr-visual");
        let full_key = format!("{}/{}", prefix, remote_key);

        match &self.config.provider {
            StorageProvider::S3 => {
                let bucket = self.config.bucket.as_deref().unwrap_or("wrkr-assets");
                let region = self.config.region.as_deref().unwrap_or("us-east-1");
                let s3_uri = format!("s3://{}/{}", bucket, full_key);

                let tmp = match write_temp(data) {
                    Some(p) => p,
                    None => { info!(key = %remote_key, "S3 upload failed — cannot write temp file"); return None; }
                };

                let mut cmd = std::process::Command::new("aws");
                cmd.arg("s3").arg("cp")
                    .arg(tmp.display().to_string())
                    .arg(&s3_uri)
                    .arg("--region").arg(region);

                if let Some(ak) = &self.config.access_key {
                    cmd.env("AWS_ACCESS_KEY_ID", ak);
                }
                if let Some(sk) = &self.config.secret_key {
                    cmd.env("AWS_SECRET_ACCESS_KEY", sk);
                }

                let result = cmd.output();
                let _ = std::fs::remove_file(&tmp);

                match result {
                    Ok(out) if out.status.success() => {
                        info!(key = %remote_key, size = data.len(), "S3 upload OK");
                        Some(self.asset_url(kind, key))
                    }
                    Ok(out) => {
                        let stderr = String::from_utf8_lossy(&out.stderr);
                        info!(key = %remote_key, err = %stderr, "S3 upload failed");
                        None
                    }
                    Err(e) => {
                        info!(key = %remote_key, err = %e, "S3 upload error — is AWS CLI installed?");
                        None
                    }
                }
            }
            StorageProvider::Gcs => {
                let bucket = self.config.bucket.as_deref().unwrap_or("wrkr-assets");
                let gcs_uri = format!("gs://{}/{}", bucket, full_key);

                let tmp = match write_temp(data) {
                    Some(p) => p,
                    None => { info!(key = %remote_key, "GCS upload failed — cannot write temp file"); return None; }
                };

                let mut cmd = std::process::Command::new("gsutil");
                cmd.arg("cp").arg(tmp.display().to_string()).arg(&gcs_uri);

                if let Some(creds) = &self.config.gcs_credentials_path {
                    cmd.env("GOOGLE_APPLICATION_CREDENTIALS", creds);
                }

                let result = cmd.output();
                let _ = std::fs::remove_file(&tmp);

                match result {
                    Ok(out) if out.status.success() => {
                        info!(key = %remote_key, size = data.len(), "GCS upload OK");
                        Some(self.asset_url(kind, key))
                    }
                    Ok(out) => {
                        let stderr = String::from_utf8_lossy(&out.stderr);
                        info!(key = %remote_key, err = %stderr, "GCS upload failed");
                        None
                    }
                    Err(e) => {
                        info!(key = %remote_key, err = %e, "GCS upload error — is gsutil installed?");
                        None
                    }
                }
            }
            StorageProvider::AzureBlob => {
                let acct = self.config.azure_account.as_deref()
                    .map(String::from)
                    .or_else(|| std::env::var("AZURE_STORAGE_ACCOUNT").ok())
                    .unwrap_or_default();
                let container = self.config.bucket.as_deref().unwrap_or("wrkrassets");

                let tmp = match write_temp(data) {
                    Some(p) => p,
                    None => { info!(key = %remote_key, "Azure upload failed — cannot write temp file"); return None; }
                };

                let mut cmd = std::process::Command::new("az");
                cmd.arg("storage").arg("blob").arg("upload")
                    .arg("--file").arg(tmp.display().to_string())
                    .arg("--container-name").arg(container)
                    .arg("--name").arg(&full_key)
                    .arg("--overwrite");

                if !acct.is_empty() {
                    cmd.arg("--account-name").arg(&acct);
                }
                if let Some(az_key) = &self.config.azure_key {
                    cmd.arg("--account-key").arg(az_key);
                }

                let result = cmd.output();
                let _ = std::fs::remove_file(&tmp);

                match result {
                    Ok(out) if out.status.success() => {
                        info!(key = %remote_key, size = data.len(), "Azure upload OK");
                        Some(self.asset_url(kind, key))
                    }
                    Ok(out) => {
                        let stderr = String::from_utf8_lossy(&out.stderr);
                        info!(key = %remote_key, err = %stderr, "Azure upload failed");
                        None
                    }
                    Err(e) => {
                        info!(key = %remote_key, err = %e, "Azure upload error — is Azure CLI installed?");
                        None
                    }
                }
            }
            StorageProvider::WrkrCloud => {
                let api = self.config.wrkr_api_url.as_deref().unwrap_or("https://api.thewrkr.com");
                let api_key = self.config.wrkr_api_key.as_deref()
                    .or_else(|| std::env::var("WRKR_API_KEY").ok().as_deref().map(|_| ""))
                    .unwrap_or("");
                let key_val = if api_key.is_empty() { std::env::var("WRKR_API_KEY").unwrap_or_default() } else { api_key.to_string() };

                if key_val.is_empty() {
                    info!(key = %remote_key, "wrkr cloud upload skipped — no API key");
                    return Some(self.asset_url(kind, key));
                }

                let url = format!("{}/visual/upload", api);
                let content_type = if key.ends_with(".png") { "image/png" } else { "application/octet-stream" };
                let client = reqwest::blocking::Client::new();
                match client.post(&url)
                    .header("Content-Type", content_type)
                    .header("X-Wrkr-Key", &key_val)
                    .header("X-Wrkr-Path", &full_key)
                    .body(data.to_vec())
                    .send()
                {
                    Ok(resp) if resp.status().is_success() => {
                        info!(key = %remote_key, size = data.len(), "wrkr cloud upload OK");
                        Some(self.asset_url(kind, key))
                    }
                    Ok(resp) => {
                        info!(key = %remote_key, status = %resp.status(), "wrkr cloud upload failed");
                        None
                    }
                    Err(e) => {
                        info!(key = %remote_key, err = %e, "wrkr cloud upload error");
                        None
                    }
                }
            }
            StorageProvider::Local => None,
        }
    }

    fn download_from_cloud(&self, kind: &AssetKind, key: &str) -> Option<Vec<u8>> {
        let remote_key = format!("{}/{}", kind.dir_name(), key);
        let prefix = self.config.prefix.as_deref().unwrap_or("wrkr-visual");
        let full_key = format!("{}/{}", prefix, remote_key);

        let tmp_dir = std::env::temp_dir().join("wrkr-visual-download");
        let _ = std::fs::create_dir_all(&tmp_dir);
        let tmp_file = tmp_dir.join(format!("dl_{}", unix_ts()));

        let result = match &self.config.provider {
            StorageProvider::S3 => {
                let bucket = self.config.bucket.as_deref().unwrap_or("wrkr-assets");
                let region = self.config.region.as_deref().unwrap_or("us-east-1");
                std::process::Command::new("aws")
                    .arg("s3").arg("cp")
                    .arg(format!("s3://{}/{}", bucket, full_key))
                    .arg(tmp_file.display().to_string())
                    .arg("--region").arg(region)
                    .output()
            }
            StorageProvider::Gcs => {
                let bucket = self.config.bucket.as_deref().unwrap_or("wrkr-assets");
                std::process::Command::new("gsutil")
                    .arg("cp")
                    .arg(format!("gs://{}/{}", bucket, full_key))
                    .arg(tmp_file.display().to_string())
                    .output()
            }
            StorageProvider::AzureBlob => {
                let container = self.config.bucket.as_deref().unwrap_or("wrkrassets");
                let mut cmd = std::process::Command::new("az");
                cmd.arg("storage").arg("blob").arg("download")
                    .arg("--container-name").arg(container)
                    .arg("--name").arg(&full_key)
                    .arg("--file").arg(tmp_file.display().to_string());
                if let Some(acct) = &self.config.azure_account {
                    cmd.arg("--account-name").arg(acct);
                }
                cmd.output()
            }
            StorageProvider::WrkrCloud => {
                let url = self.asset_url(kind, key);
                let api_key = self.config.wrkr_api_key.as_deref()
                    .map(String::from)
                    .or_else(|| std::env::var("WRKR_API_KEY").ok())
                    .unwrap_or_default();
                let client = reqwest::blocking::Client::new();
                let mut req = client.get(&url);
                if !api_key.is_empty() {
                    req = req.header("X-Wrkr-Key", &api_key);
                }
                match req.send() {
                    Ok(resp) if resp.status().is_success() => {
                        info!(provider = ?self.config.provider, key = %key, "cloud download OK");
                        return resp.bytes().ok().map(|b| b.to_vec());
                    }
                    _ => {}
                }
                return None;
            }
            StorageProvider::Local => return None,
        };

        match result {
            Ok(out) if out.status.success() => {
                let data = std::fs::read(&tmp_file).ok();
                let _ = std::fs::remove_file(&tmp_file);
                info!(provider = ?self.config.provider, key = %key, "cloud download OK");
                data
            }
            _ => {
                let _ = std::fs::remove_file(&tmp_file);
                info!(provider = ?self.config.provider, key = %key, "cloud download failed");
                None
            }
        }
    }

    fn delete_from_cloud(&self, kind: &AssetKind, key: &str) {
        let remote_key = format!("{}/{}", kind.dir_name(), key);
        let prefix = self.config.prefix.as_deref().unwrap_or("wrkr-visual");
        let full_key = format!("{}/{}", prefix, remote_key);

        let result = match &self.config.provider {
            StorageProvider::S3 => {
                let bucket = self.config.bucket.as_deref().unwrap_or("wrkr-assets");
                let region = self.config.region.as_deref().unwrap_or("us-east-1");
                std::process::Command::new("aws")
                    .arg("s3").arg("rm")
                    .arg(format!("s3://{}/{}", bucket, full_key))
                    .arg("--region").arg(region)
                    .output()
            }
            StorageProvider::Gcs => {
                let bucket = self.config.bucket.as_deref().unwrap_or("wrkr-assets");
                std::process::Command::new("gsutil")
                    .arg("rm").arg(format!("gs://{}/{}", bucket, full_key))
                    .output()
            }
            StorageProvider::AzureBlob => {
                let container = self.config.bucket.as_deref().unwrap_or("wrkrassets");
                let mut cmd = std::process::Command::new("az");
                cmd.arg("storage").arg("blob").arg("delete")
                    .arg("--container-name").arg(container)
                    .arg("--name").arg(&full_key);
                if let Some(acct) = &self.config.azure_account {
                    cmd.arg("--account-name").arg(acct);
                }
                cmd.output()
            }
            StorageProvider::WrkrCloud => {
                let url = self.asset_url(kind, key);
                let api_key = self.config.wrkr_api_key.as_deref()
                    .map(String::from)
                    .or_else(|| std::env::var("WRKR_API_KEY").ok())
                    .unwrap_or_default();
                let client = reqwest::blocking::Client::new();
                let mut req = client.delete(&url);
                if !api_key.is_empty() {
                    req = req.header("X-Wrkr-Key", &api_key);
                }
                match req.send() {
                    Ok(resp) if resp.status().is_success() => info!(key = %key, "wrkr cloud delete OK"),
                    _ => info!(key = %key, "wrkr cloud delete failed"),
                }
                return;
            }
            StorageProvider::Local => return,
        };

        match result {
            Ok(out) if out.status.success() => info!(provider = ?self.config.provider, key = %key, "cloud delete OK"),
            _ => info!(provider = ?self.config.provider, key = %key, "cloud delete failed"),
        }
    }

    pub fn save_config(&self) {
        let path = self.local_dir().join("storage_config.json");
        if let Some(parent) = path.parent() { let _ = std::fs::create_dir_all(parent); }
        if let Ok(data) = serde_json::to_string_pretty(&self.config) {
            let _ = std::fs::write(&path, data);
        }
    }
}

fn unix_ts() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

/// Write data to a temp file and return its path (caller should clean up).
fn write_temp(data: &[u8]) -> Option<PathBuf> {
    let dir = std::env::temp_dir().join("wrkr-visual-upload");
    let _ = std::fs::create_dir_all(&dir);
    let name = format!("upload_{}", unix_ts());
    let path = dir.join(name);
    std::fs::write(&path, data).ok()?;
    Some(path)
}
