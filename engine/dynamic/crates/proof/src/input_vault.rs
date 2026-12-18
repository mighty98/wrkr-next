//! Input Vault — secure credential handling for shadow walk replay.
//!
//! During a shadow walk, user input to password/sensitive fields is encrypted
//! via `wrkr-crypto` and stored as vault references. At replay time, values
//! are decrypted from the vault or resolved from environment variables.
//!
//! Non-replayable steps (SSO redirects, 2FA, CAPTCHA) are explicitly flagged
//! so the replay engine can pause and request human intervention.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::Path;

// ---------------------------------------------------------------------------
// Input classification
// ---------------------------------------------------------------------------

/// A captured input value, classified by sensitivity.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum InputValue {
    /// Regular form data, stored plaintext.
    Regular(String),
    /// Sensitive data encrypted in the vault.
    VaultRef(String),
    /// Reference to an environment variable.
    EnvRef(String),
    /// File upload — path reference, file must exist at replay time.
    FileRef(String),
}

impl InputValue {
    /// Resolve the actual value for replay.
    pub fn resolve(&self, vault: &InputVaultStore) -> Result<String, VaultError> {
        match self {
            Self::Regular(v) => Ok(v.clone()),
            Self::VaultRef(ref_id) => vault.decrypt(ref_id),
            Self::EnvRef(var) => std::env::var(var).map_err(|_| VaultError::EnvVarMissing(var.clone())),
            Self::FileRef(path) => {
                if Path::new(path).exists() {
                    Ok(path.clone())
                } else {
                    Err(VaultError::FileMissing(path.clone()))
                }
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Manual step flagging
// ---------------------------------------------------------------------------

/// Reason a step cannot be replayed autonomously.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum ManualStepReason {
    /// SSO/OAuth redirect to a third-party domain.
    SsoRedirect { domain: String },
    /// Time-based one-time password (TOTP/2FA).
    TwoFactorAuth,
    /// CAPTCHA challenge.
    Captcha,
    /// Unknown/custom manual step.
    Custom(String),
}

// ---------------------------------------------------------------------------
// Replay mode classification
// ---------------------------------------------------------------------------

/// How a walk can be replayed, auto-classified based on captured inputs.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum ReplayMode {
    /// No manual steps — fully autonomous replay.
    FullAuto,
    /// Has manual steps — replay pauses at each for human intervention.
    SemiAuto {
        manual_steps: Vec<usize>,
        reasons: Vec<String>,
    },
    /// Skip auth entirely — inject a stored session token/cookie.
    SessionInject {
        token_ref: String,
        ttl_seconds: u64,
    },
}

// ---------------------------------------------------------------------------
// Sensitivity detection
// ---------------------------------------------------------------------------

const SENSITIVE_INPUT_TYPES: &[&str] = &["password"];
const SENSITIVE_NAME_PATTERNS: &[&str] = &[
    "password", "passwd", "pass", "pwd",
    "token", "access_token", "refresh_token",
    "secret", "api_key", "apikey", "api-key",
    "auth", "authorization",
    "credential", "private_key",
];
const SENSITIVE_AUTOCOMPLETE: &[&str] = &[
    "current-password", "new-password", "one-time-code",
    "cc-number", "cc-csc", "cc-exp",
];

/// Detect whether an input field is sensitive based on its attributes.
pub fn is_sensitive_field(
    input_type: Option<&str>,
    name: Option<&str>,
    autocomplete: Option<&str>,
) -> bool {
    if let Some(t) = input_type {
        if SENSITIVE_INPUT_TYPES.contains(&t) {
            return true;
        }
    }
    if let Some(n) = name {
        let lower = n.to_lowercase();
        if SENSITIVE_NAME_PATTERNS.iter().any(|p| lower.contains(p)) {
            return true;
        }
    }
    if let Some(ac) = autocomplete {
        let lower = ac.to_lowercase();
        if SENSITIVE_AUTOCOMPLETE.iter().any(|p| lower.contains(p)) {
            return true;
        }
    }
    false
}

/// Detect if a navigation represents an SSO redirect.
pub fn detect_sso_redirect(current_url: &str, new_url: &str) -> Option<ManualStepReason> {
    let current_host = extract_host(current_url);
    let new_host = extract_host(new_url);

    if current_host == new_host {
        return None;
    }

    let sso_indicators = [
        "okta.com", "auth0.com", "login.microsoftonline.com",
        "accounts.google.com", "sso.", "idp.", "login.",
        "cas.", "adfs.", "pingidentity", "onelogin",
        "keycloak", "cognito", "firebase", "clerk.",
    ];

    if sso_indicators.iter().any(|ind| new_host.contains(ind)) {
        return Some(ManualStepReason::SsoRedirect { domain: new_host.to_string() });
    }

    None
}

/// Detect CAPTCHA presence in a DOM snapshot.
pub fn detect_captcha(dom_text: &str) -> bool {
    let indicators = [
        "g-recaptcha", "h-captcha", "cf-turnstile",
        "captcha", "recaptcha", "hcaptcha",
    ];
    let lower = dom_text.to_lowercase();
    indicators.iter().any(|ind| lower.contains(ind))
}

fn extract_host(url: &str) -> &str {
    let without_scheme = url
        .strip_prefix("https://")
        .or_else(|| url.strip_prefix("http://"))
        .unwrap_or(url);
    without_scheme.split('/').next().unwrap_or("")
}

// ---------------------------------------------------------------------------
// Vault store
// ---------------------------------------------------------------------------

/// Encrypted storage for sensitive input values.
/// Uses `wrkr-crypto` for XChaCha20-Poly1305 encryption.
pub struct InputVaultStore {
    project_root: std::path::PathBuf,
    /// In-memory cache of decrypted values for the session.
    cache: HashMap<String, String>,
}

impl InputVaultStore {
    pub fn new(project_root: &Path) -> Self {
        Self {
            project_root: project_root.to_path_buf(),
            cache: HashMap::new(),
        }
    }

    /// Encrypt a value and store it, returning a vault reference ID.
    pub fn encrypt_and_store(
        &mut self,
        walk_id: &str,
        value: &str,
    ) -> Result<String, VaultError> {
        let ref_id = format!("vault:{}:cred_{}", walk_id, self.cache.len());
        let vault_dir = self.project_root.join(".wrkr").join("vault");
        std::fs::create_dir_all(&vault_dir)
            .map_err(|e| VaultError::Io(e.to_string()))?;

        let file_path = vault_dir.join(format!("{}.enc", sanitize_ref(&ref_id)));
        wrkr_crypto::write_encrypted(&file_path, value.as_bytes())
            .map_err(|e| VaultError::CryptoError(e.to_string()))?;

        self.cache.insert(ref_id.clone(), value.to_string());
        Ok(ref_id)
    }

    /// Decrypt a value from the vault by reference ID.
    pub fn decrypt(&self, ref_id: &str) -> Result<String, VaultError> {
        if let Some(cached) = self.cache.get(ref_id) {
            return Ok(cached.clone());
        }

        let vault_dir = self.project_root.join(".wrkr").join("vault");
        let file_path = vault_dir.join(format!("{}.enc", sanitize_ref(ref_id)));

        let data = wrkr_crypto::read_encrypted(&file_path)
            .map_err(|e| VaultError::CryptoError(e.to_string()))?;

        String::from_utf8(data).map_err(|e| VaultError::CryptoError(e.to_string()))
    }

    /// Delete all vault entries for a specific walk.
    pub fn purge_walk(&self, walk_id: &str) -> Result<(), VaultError> {
        let vault_dir = self.project_root.join(".wrkr").join("vault");
        let prefix = format!("vault_{}_cred_", walk_id.replace(':', "_"));
        if let Ok(entries) = std::fs::read_dir(&vault_dir) {
            for entry in entries.flatten() {
                if let Some(name) = entry.file_name().to_str() {
                    if name.starts_with(&prefix) {
                        let _ = std::fs::remove_file(entry.path());
                    }
                }
            }
        }
        Ok(())
    }

    /// Classify a walk's input values to determine the replay mode.
    pub fn classify_replay_mode(
        &self,
        has_manual_steps: bool,
        manual_step_indices: &[usize],
        manual_reasons: &[String],
    ) -> ReplayMode {
        if has_manual_steps {
            ReplayMode::SemiAuto {
                manual_steps: manual_step_indices.to_vec(),
                reasons: manual_reasons.to_vec(),
            }
        } else {
            ReplayMode::FullAuto
        }
    }
}

#[derive(Debug, Clone)]
pub enum VaultError {
    Io(String),
    CryptoError(String),
    EnvVarMissing(String),
    FileMissing(String),
    RefNotFound(String),
}

impl std::fmt::Display for VaultError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Io(e) => write!(f, "vault I/O error: {}", e),
            Self::CryptoError(e) => write!(f, "vault crypto error: {}", e),
            Self::EnvVarMissing(v) => write!(f, "environment variable not set: {}", v),
            Self::FileMissing(p) => write!(f, "file not found: {}", p),
            Self::RefNotFound(r) => write!(f, "vault reference not found: {}", r),
        }
    }
}

impl std::error::Error for VaultError {}

fn sanitize_ref(ref_id: &str) -> String {
    ref_id.replace(':', "_").replace('/', "_")
}
