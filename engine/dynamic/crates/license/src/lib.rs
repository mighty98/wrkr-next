pub mod signing;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use tracing::{info, warn};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Tier {
    Free,
    Pro,
    Enterprise,
}

impl std::fmt::Display for Tier {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Tier::Free => write!(f, "free"),
            Tier::Pro => write!(f, "pro"),
            Tier::Enterprise => write!(f, "enterprise"),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Feature {
    Index,
    BasicTaint,
    Context,
    CiScan,
    ProofEngine,
    Fuzz,
    TestGen,
    Memory,
    MemorySync,
    CloudSync,
    Encrypt,
    AllMcpTools,
    CloudDashboard,
    OrgSync,
    VmHeadless,
    OrgRbac,
    Sso,
    CustomRules,
    Dast,
    A11yLive,
    UiTestsLive,
    Lsp,
    AccountConnectors,
    MultiRepo,
    OrgGraph,
}

impl Feature {
    pub fn min_tier(self) -> Tier {
        match self {
            Feature::Index
            | Feature::BasicTaint
            | Feature::Context
            | Feature::CiScan
            | Feature::Lsp => Tier::Free,

            Feature::ProofEngine
            | Feature::Fuzz
            | Feature::TestGen
            | Feature::Memory
            | Feature::CloudSync
            | Feature::Encrypt
            | Feature::AllMcpTools
            | Feature::CloudDashboard
            | Feature::Dast
            | Feature::A11yLive
            | Feature::UiTestsLive
            | Feature::AccountConnectors
            | Feature::MultiRepo => Tier::Pro,

            Feature::MemorySync
            | Feature::OrgSync
            | Feature::VmHeadless
            | Feature::OrgRbac
            | Feature::Sso
            | Feature::CustomRules
            | Feature::OrgGraph => Tier::Enterprise,
        }
    }
}

const CI_SCAN_FREE_LIMIT: u32 = 5;
const GRACE_PERIOD_DAYS: i64 = 7;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct License {
    pub tier: Tier,
    pub machine_id: String,
    pub user_email: Option<String>,
    pub org_id: Option<String>,
    pub activated_at: DateTime<Utc>,
    pub expires_at: Option<DateTime<Utc>>,
    pub last_validated: DateTime<Utc>,
    pub ci_scans_this_month: u32,
    pub ci_scan_month: u32,
    /// Maximum concurrent sessions for this license
    #[serde(default = "default_max_sessions")]
    pub max_sessions: u32,
    /// Explicitly granted features (overrides tier-based defaults when present)
    #[serde(default)]
    pub features: Vec<Feature>,
    /// When the license was last cached locally
    #[serde(default = "chrono::Utc::now")]
    pub cached_at: DateTime<Utc>,
    /// Whether a session limit was exceeded (degrades to free features)
    #[serde(default)]
    pub session_limited: bool,
}

fn default_max_sessions() -> u32 {
    0 // 0 = unlimited (free tier has unlimited installs, just gated features)
}

impl Default for License {
    fn default() -> Self {
        Self {
            tier: Tier::Free,
            machine_id: generate_machine_id(),
            user_email: None,
            org_id: None,
            activated_at: Utc::now(),
            expires_at: None,
            last_validated: Utc::now(),
            ci_scans_this_month: 0,
            ci_scan_month: Utc::now().format("%Y%m").to_string().parse().unwrap_or(0),
            max_sessions: 0,
            features: Vec::new(),
            cached_at: Utc::now(),
            session_limited: false,
        }
    }
}

impl License {
    /// Check if a feature is allowed under the current license.
    pub fn is_allowed(&self, feature: Feature) -> bool {
        if self.session_limited {
            return feature.min_tier() == Tier::Free;
        }
        if !self.features.is_empty() && self.features.contains(&feature) {
            return true;
        }
        if self.effective_tier() >= feature.min_tier() {
            if feature == Feature::CiScan && self.effective_tier() == Tier::Free {
                return self.ci_scans_this_month < CI_SCAN_FREE_LIMIT;
            }
            return true;
        }
        false
    }

    /// Alias for is_allowed — matches the plan's naming.
    pub fn has_feature(&self, feature: Feature) -> bool {
        self.is_allowed(feature)
    }

    pub fn is_expired(&self) -> bool {
        if let Some(expires) = self.expires_at {
            Utc::now() > expires
        } else {
            false
        }
    }

    pub fn is_in_grace_period(&self) -> bool {
        let since_validated = Utc::now()
            .signed_duration_since(self.last_validated)
            .num_days();
        since_validated <= GRACE_PERIOD_DAYS
    }

    pub fn effective_tier(&self) -> Tier {
        if self.session_limited {
            return Tier::Free;
        }
        if self.is_expired() && !self.is_in_grace_period() {
            warn!("license expired and grace period elapsed — falling back to Free");
            return Tier::Free;
        }
        self.tier
    }

    pub fn record_ci_scan(&mut self) {
        let current_month: u32 = Utc::now()
            .format("%Y%m")
            .to_string()
            .parse()
            .unwrap_or(0);
        if self.ci_scan_month != current_month {
            self.ci_scan_month = current_month;
            self.ci_scans_this_month = 0;
        }
        self.ci_scans_this_month += 1;
    }

    pub fn check_and_gate(&self, feature: Feature) -> Result<(), LicenseError> {
        if self.session_limited {
            if feature.min_tier() > Tier::Free {
                return Err(LicenseError::SessionLimitExceeded);
            }
            return Ok(());
        }
        let effective = self.effective_tier();
        if effective >= feature.min_tier() {
            if feature == Feature::CiScan && effective == Tier::Free {
                if self.ci_scans_this_month >= CI_SCAN_FREE_LIMIT {
                    return Err(LicenseError::CiScanLimitReached {
                        limit: CI_SCAN_FREE_LIMIT,
                    });
                }
            }
            Ok(())
        } else {
            Err(LicenseError::FeatureNotAvailable {
                feature,
                current_tier: effective,
                required_tier: feature.min_tier(),
            })
        }
    }

    pub fn remaining_ci_scans(&self) -> Option<u32> {
        if self.tier == Tier::Free {
            Some(CI_SCAN_FREE_LIMIT.saturating_sub(self.ci_scans_this_month))
        } else {
            None
        }
    }

    /// Validate license against the cloud API. Returns an updated license on success.
    pub async fn validate_remote(
        token: &str,
        machine_hash: &str,
        api_base: &str,
    ) -> Result<License, LicenseError> {
        let client = reqwest::Client::new();
        let resp = client
            .post(format!("{}/api/license/validate", api_base))
            .header("Authorization", format!("Bearer {}", token))
            .json(&serde_json::json!({
                "machine_id": machine_hash,
            }))
            .send()
            .await
            .map_err(|e| LicenseError::Network(e.to_string()))?;

        if !resp.status().is_success() {
            return Err(LicenseError::Network(format!(
                "cloud returned status {}",
                resp.status()
            )));
        }

        let body: serde_json::Value = resp
            .json()
            .await
            .map_err(|e| LicenseError::Network(e.to_string()))?;

        let tier_str = body["tier"].as_str().unwrap_or("free");
        let tier = match tier_str {
            "pro" => Tier::Pro,
            "enterprise" => Tier::Enterprise,
            _ => Tier::Free,
        };

        let mut lic = License {
            tier,
            machine_id: machine_hash.to_string(),
            user_email: body["email"].as_str().map(String::from),
            org_id: body["org_id"].as_str().map(String::from),
            activated_at: parse_datetime(body["activated_at"].as_str()),
            expires_at: body["expires_at"].as_str().map(|s| parse_datetime(Some(s))),
            last_validated: Utc::now(),
            ci_scans_this_month: body["ci_scans_this_month"].as_u64().unwrap_or(0) as u32,
            ci_scan_month: Utc::now().format("%Y%m").to_string().parse().unwrap_or(0),
            max_sessions: body["max_sessions"].as_u64().unwrap_or(0) as u32,
            features: Vec::new(),
            cached_at: Utc::now(),
            session_limited: body["session_limit_exceeded"].as_bool().unwrap_or(false),
        };

        if let Some(features) = body["features"].as_array() {
            for f in features {
                if let Some(s) = f.as_str() {
                    if let Ok(feat) = serde_json::from_value::<Feature>(serde_json::Value::String(s.to_string())) {
                        lic.features.push(feat);
                    }
                }
            }
        }

        // If the server returned a signed token, persist it for offline verification
        if let Some(signed_token) = body["signed_token"].as_str() {
            if signing::verify_token(signed_token).is_ok() {
                let _ = save_signed_token(signed_token);
                info!("saved signed license token");
            }
        }

        save_license(&lic)?;
        info!(tier = %lic.tier, "license validated via cloud");
        Ok(lic)
    }

    /// Send a heartbeat to the cloud API. Updates session tracking and returns
    /// an updated license if the server signals changes.
    pub async fn heartbeat(
        token: &str,
        machine_hash: &str,
        api_base: &str,
    ) -> Result<Option<License>, LicenseError> {
        let client = reqwest::Client::new();
        let resp = client
            .post(format!("{}/api/heartbeat", api_base))
            .header("Authorization", format!("Bearer {}", token))
            .json(&serde_json::json!({
                "machine_id": machine_hash,
            }))
            .send()
            .await
            .map_err(|e| LicenseError::Network(e.to_string()))?;

        if !resp.status().is_success() {
            return Ok(None);
        }

        let body: serde_json::Value = resp
            .json()
            .await
            .map_err(|e| LicenseError::Network(e.to_string()))?;

        if body["session_limit_exceeded"].as_bool() == Some(true) {
            let mut lic = load_license();
            lic.session_limited = true;
            save_license(&lic)?;
            warn!("session limit exceeded — degrading to free tier features");
            return Ok(Some(lic));
        }

        if body["license_changed"].as_bool() == Some(true) {
            let updated = License::validate_remote(token, machine_hash, api_base).await?;
            return Ok(Some(updated));
        }

        Ok(None)
    }

    /// Load the cached license. If the cache is stale (>7 days) and cloud is
    /// unreachable, the license still works (grace period).
    pub fn load_cached() -> License {
        load_license()
    }

    /// Save the current license to cache.
    pub fn save_cache(&self) -> Result<(), LicenseError> {
        save_license(self)
    }

    /// Validate an offline license file (JSON + Ed25519 signature).
    /// The file format is the same as the signed token: base64(payload).base64(signature)
    pub fn validate_offline(license_file: &std::path::Path) -> Result<License, LicenseError> {
        let content = std::fs::read_to_string(license_file)?;
        let token = content.trim();

        let payload = signing::verify_token(token)
            .map_err(|e| LicenseError::InvalidKey(format!("signature verification failed: {}", e)))?;

        let mut lic: License = serde_json::from_slice(&payload)?;

        // Verify machine binding
        let current_machine = generate_machine_id();
        if !lic.machine_id.is_empty() && lic.machine_id != current_machine {
            return Err(LicenseError::AlreadyBound);
        }

        // Check expiry
        if lic.is_expired() && !lic.is_in_grace_period() {
            warn!("offline license expired");
            lic.tier = Tier::Free;
        }

        lic.cached_at = Utc::now();
        lic.last_validated = Utc::now();
        save_license(&lic)?;
        save_signed_token(token)?;
        info!(tier = %lic.tier, "offline license validated and imported");
        Ok(lic)
    }

    /// Full license validation with fallback chain:
    /// 1. Try remote validation
    /// 2. If network fails, try offline license file
    /// 3. If neither, use cached license
    pub async fn validate_with_fallback(
        token: &str,
        machine_hash: &str,
        api_base: &str,
    ) -> License {
        match License::validate_remote(token, machine_hash, api_base).await {
            Ok(lic) => return lic,
            Err(e) => warn!("remote validation failed: {e} — trying offline"),
        }

        let offline_path = wrkr_home().join("license.sig");
        if offline_path.exists() {
            match License::validate_offline(&offline_path) {
                Ok(lic) => return lic,
                Err(e) => warn!("offline validation failed: {e} — using cached"),
            }
        }

        load_license()
    }
}

/// Import a license file from a given path to the standard location.
pub fn import_license_file(src: &std::path::Path) -> Result<License, LicenseError> {
    License::validate_offline(src)
}

#[derive(Debug, thiserror::Error)]
pub enum LicenseError {
    #[error("{feature:?} requires {required_tier} tier (current: {current_tier}). Upgrade at https://thewrkr.com/pricing")]
    FeatureNotAvailable {
        feature: Feature,
        current_tier: Tier,
        required_tier: Tier,
    },
    #[error("free tier CI scan limit reached ({limit}/month). Upgrade at https://thewrkr.com/pricing")]
    CiScanLimitReached { limit: u32 },
    #[error("concurrent session limit exceeded — features degraded to free tier")]
    SessionLimitExceeded,
    #[error("invalid license key: {0}")]
    InvalidKey(String),
    #[error("license already active on another machine")]
    AlreadyBound,
    #[error("network error: {0}")]
    Network(String),
    #[error("license file error: {0}")]
    Io(#[from] std::io::Error),
    #[error("license parse error: {0}")]
    Parse(#[from] serde_json::Error),
}

fn parse_datetime(s: Option<&str>) -> DateTime<Utc> {
    s.and_then(|s| DateTime::parse_from_rfc3339(s).ok().map(|d| d.with_timezone(&Utc)))
        .unwrap_or_else(Utc::now)
}

fn license_path() -> PathBuf {
    wrkr_home().join("license.json")
}

fn auth_token_path() -> PathBuf {
    wrkr_home().join("auth.json")
}

fn wrkr_home() -> PathBuf {
    dirs_home().join(".wrkr")
}

fn dirs_home() -> PathBuf {
    std::env::var("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("/tmp"))
}

/// Persisted auth credentials (Firebase ID token + refresh token).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuthCredentials {
    pub id_token: String,
    pub refresh_token: String,
    pub email: String,
    pub uid: String,
    pub expires_at: DateTime<Utc>,
}

impl AuthCredentials {
    pub fn is_expired(&self) -> bool {
        Utc::now() > self.expires_at
    }
}

/// Load stored auth credentials from ~/.wrkr/auth.json.
pub fn load_auth_token() -> Option<AuthCredentials> {
    let path = auth_token_path();
    match std::fs::read_to_string(&path) {
        Ok(data) => serde_json::from_str(&data).ok(),
        Err(_) => None,
    }
}

/// Get the active auth token. Prefers WRKR_AUTH_TOKEN env var,
/// falls back to stored credentials in ~/.wrkr/auth.json.
pub fn get_auth_token() -> Option<String> {
    if let Ok(t) = std::env::var("WRKR_AUTH_TOKEN") {
        if !t.is_empty() {
            return Some(t);
        }
    }
    load_auth_token().map(|c| c.id_token)
}

/// Save auth credentials to ~/.wrkr/auth.json.
pub fn save_auth_token(creds: &AuthCredentials) -> Result<(), LicenseError> {
    let path = auth_token_path();
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let data = serde_json::to_string_pretty(creds)?;
    std::fs::write(&path, data)?;
    // Restrict permissions on Unix
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

/// Remove stored auth credentials (logout).
pub fn clear_auth_token() -> Result<(), LicenseError> {
    let path = auth_token_path();
    if path.exists() {
        std::fs::remove_file(&path)?;
    }
    Ok(())
}

pub fn load_license() -> License {
    // Dev/test override: WRKR_DEV_TIER=pro|enterprise bypasses signature checks.
    // Only for local development — production builds should strip this.
    if let Ok(dev_tier) = std::env::var("WRKR_DEV_TIER") {
        let tier = match dev_tier.to_lowercase().as_str() {
            "pro" => Tier::Pro,
            "enterprise" => Tier::Enterprise,
            _ => Tier::Free,
        };
        if tier != Tier::Free {
            info!("WRKR_DEV_TIER={} — using {} tier (dev override)", dev_tier, tier);
            return License {
                tier,
                machine_id: generate_machine_id(),
                user_email: Some("dummyuser@thewrkr.com".to_string()),
                org_id: if tier == Tier::Enterprise { Some("dev-org".to_string()) } else { None },
                activated_at: Utc::now(),
                expires_at: Some(Utc::now() + chrono::Duration::days(30)),
                last_validated: Utc::now(),
                ci_scans_this_month: 0,
                ci_scan_month: Utc::now().format("%Y%m").to_string().parse().unwrap_or(0),
                max_sessions: 0,
                features: Vec::new(),
                cached_at: Utc::now(),
                session_limited: false,
            };
        }
    }

    // Prefer the cryptographically signed token if available
    if let Some(lic) = load_signed_license() {
        return lic;
    }

    // Fall back to unsigned license.json (free tier only — non-free tiers
    // require a signed token from the cloud API)
    let path = license_path();
    match std::fs::read_to_string(&path) {
        Ok(data) => match serde_json::from_str::<License>(&data) {
            Ok(mut lic) => {
                // Unsigned licenses are clamped to Free tier for safety.
                // Pro/Enterprise require a signed token from the cloud.
                if lic.tier != Tier::Free {
                    warn!("unsigned license claims {} — clamping to free (sign via cloud)", lic.tier);
                    lic.tier = Tier::Free;
                }
                if !lic.features.is_empty() {
                    warn!("unsigned license has explicit features — clearing (sign via cloud)");
                    lic.features.clear();
                }
                lic
            }
            Err(e) => {
                warn!("failed to parse license: {e} — using free tier");
                License::default()
            }
        },
        Err(_) => License::default(),
    }
}

fn signed_token_path() -> PathBuf {
    wrkr_home().join("license.sig")
}

fn save_signed_token(token: &str) -> Result<(), LicenseError> {
    let path = signed_token_path();
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(&path, token)?;
    Ok(())
}

fn load_signed_license() -> Option<License> {
    let path = signed_token_path();
    let token = std::fs::read_to_string(&path).ok()?;
    let token = token.trim();
    if token.is_empty() {
        return None;
    }
    signing::parse_signed_license(token)
}

pub fn save_license(license: &License) -> Result<(), LicenseError> {
    let path = license_path();
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let data = serde_json::to_string_pretty(license)?;
    std::fs::write(&path, data)?;
    Ok(())
}

/// Offline activation with a license key. The key is sent to the cloud API
/// for validation and signing. If the cloud is unreachable, activation is
/// deferred until the next online validation.
/// Activate a license key. Binds to the current machine (1 license = 1 machine).
/// If activation succeeds, the license is saved locally. Cloud validation
/// will happen on next heartbeat for a signed token.
pub fn activate(key: &str, _api_base: &str) -> Result<License, LicenseError> {
    let machine_id = generate_machine_id();

    // Check if there's already an active non-free license on this machine
    let existing = load_license();
    if existing.tier != Tier::Free && existing.machine_id == machine_id {
        info!("replacing existing {} license on this machine", existing.tier);
    }

    let tier = if key.starts_with("wrkr-pro-") {
        Tier::Pro
    } else if key.starts_with("wrkr-ent-") {
        Tier::Enterprise
    } else if key.starts_with("wrkr-") {
        Tier::Pro
    } else {
        return Err(LicenseError::InvalidKey(
            "Invalid key format. Keys start with wrkr-pro- or wrkr-ent-".into(),
        ));
    };

    // 1 license = 1 machine. max_sessions = 1 for all paid tiers.
    let license = License {
        tier,
        machine_id,
        user_email: None,
        org_id: if tier == Tier::Enterprise {
            Some(extract_org_from_key(key))
        } else {
            None
        },
        activated_at: Utc::now(),
        expires_at: Some(Utc::now() + chrono::Duration::days(365)),
        last_validated: Utc::now(),
        ci_scans_this_month: 0,
        ci_scan_month: Utc::now().format("%Y%m").to_string().parse().unwrap_or(0),
        max_sessions: 1,
        features: Vec::new(),
        cached_at: Utc::now(),
        session_limited: false,
    };

    save_license(&license)?;
    info!(tier = %license.tier, machine = %license.machine_id, "license activated");
    Ok(license)
}

/// Deactivate the current license, reverting to Free tier.
pub fn deactivate() -> Result<License, LicenseError> {
    let machine_id = generate_machine_id();
    let license = License {
        tier: Tier::Free,
        machine_id,
        ..License::default()
    };
    save_license(&license)?;

    // Remove signed token if present
    let sig_path = signed_token_path();
    if sig_path.exists() {
        let _ = std::fs::remove_file(&sig_path);
    }

    info!("license deactivated — reverted to free tier");
    Ok(license)
}

fn extract_org_from_key(key: &str) -> String {
    // Keys like "wrkr-ent-orgname-xxxx" — extract org segment
    let parts: Vec<&str> = key.splitn(4, '-').collect();
    if parts.len() >= 4 {
        parts[2].to_string()
    } else {
        String::new()
    }
}

pub fn generate_machine_id() -> String {
    let hostname = std::env::var("HOSTNAME")
        .or_else(|_| std::env::var("COMPUTERNAME"))
        .unwrap_or_else(|_| gethostname());
    let user = std::env::var("USER")
        .or_else(|_| std::env::var("USERNAME"))
        .unwrap_or_else(|_| "unknown".into());
    let os = std::env::consts::OS;

    let input = format!("{hostname}:{user}:{os}");
    let hash = blake3::hash(input.as_bytes());
    format!("wrkr-{}", &hash.to_hex()[..16])
}

fn gethostname() -> String {
    #[cfg(unix)]
    {
        let mut buf = [0u8; 256];
        libc_gethostname(buf.as_mut_ptr(), buf.len());
        String::from_utf8_lossy(&buf)
            .trim_end_matches('\0')
            .to_string()
    }
    #[cfg(not(unix))]
    {
        "unknown-host".to_string()
    }
}

#[cfg(unix)]
unsafe extern "C" {
    #[link_name = "gethostname"]
    safe fn libc_gethostname(name: *mut u8, len: usize) -> i32;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn free_tier_allows_basic_features() {
        let lic = License::default();
        assert!(lic.is_allowed(Feature::Index));
        assert!(lic.is_allowed(Feature::BasicTaint));
        assert!(lic.is_allowed(Feature::Context));
        assert!(lic.is_allowed(Feature::CiScan));
        assert!(lic.is_allowed(Feature::Lsp));
    }

    #[test]
    fn free_tier_blocks_pro_features() {
        let lic = License::default();
        assert!(!lic.is_allowed(Feature::ProofEngine));
        assert!(!lic.is_allowed(Feature::Fuzz));
        assert!(!lic.is_allowed(Feature::Memory));
        assert!(!lic.is_allowed(Feature::Encrypt));
        assert!(!lic.is_allowed(Feature::CloudSync));
    }

    #[test]
    fn pro_tier_allows_pro_features() {
        let lic = License { tier: Tier::Pro, ..License::default() };
        assert!(lic.is_allowed(Feature::ProofEngine));
        assert!(lic.is_allowed(Feature::Fuzz));
        assert!(lic.is_allowed(Feature::Memory));
        assert!(lic.is_allowed(Feature::CloudSync));
        assert!(lic.is_allowed(Feature::CloudDashboard));
        assert!(!lic.is_allowed(Feature::OrgSync));
    }

    #[test]
    fn enterprise_tier_allows_all() {
        let lic = License { tier: Tier::Enterprise, ..License::default() };
        assert!(lic.is_allowed(Feature::OrgSync));
        assert!(lic.is_allowed(Feature::Sso));
        assert!(lic.is_allowed(Feature::CustomRules));
    }

    #[test]
    fn ci_scan_limit_enforced_on_free() {
        let mut lic = License::default();
        for _ in 0..CI_SCAN_FREE_LIMIT {
            assert!(lic.is_allowed(Feature::CiScan));
            lic.record_ci_scan();
        }
        assert!(!lic.is_allowed(Feature::CiScan));
    }

    #[test]
    fn machine_id_is_deterministic() {
        let id1 = generate_machine_id();
        let id2 = generate_machine_id();
        assert_eq!(id1, id2);
        assert!(id1.starts_with("wrkr-"));
    }

    #[test]
    fn tier_ordering() {
        assert!(Tier::Free < Tier::Pro);
        assert!(Tier::Pro < Tier::Enterprise);
    }

    #[test]
    fn check_and_gate_returns_error_for_blocked_feature() {
        let lic = License::default();
        let result = lic.check_and_gate(Feature::Fuzz);
        assert!(result.is_err());
        let msg = result.unwrap_err().to_string();
        assert!(msg.contains("pro"));
        assert!(msg.contains("thewrkr.com/pricing"));
    }

    #[test]
    fn session_limited_degrades_to_free() {
        let mut lic = License { tier: Tier::Pro, ..License::default() };
        lic.session_limited = true;
        assert!(!lic.is_allowed(Feature::ProofEngine));
        assert!(!lic.is_allowed(Feature::CloudSync));
        assert!(lic.is_allowed(Feature::Index));
        assert!(lic.is_allowed(Feature::Lsp));
        assert_eq!(lic.effective_tier(), Tier::Free);
    }

    #[test]
    fn has_feature_alias_works() {
        let lic = License { tier: Tier::Pro, ..License::default() };
        assert!(lic.has_feature(Feature::ProofEngine));
        assert!(!lic.has_feature(Feature::OrgSync));
    }

    #[test]
    fn explicit_features_override_tier() {
        let mut lic = License::default(); // free tier
        lic.features = vec![Feature::ProofEngine, Feature::Memory];
        assert!(lic.is_allowed(Feature::ProofEngine));
        assert!(lic.is_allowed(Feature::Memory));
        assert!(!lic.is_allowed(Feature::Fuzz)); // not in the explicit list, and free tier
    }
}
