use serde::{Deserialize, Serialize};
use std::path::Path;
use tracing::info;

/// Project-level configuration from `.wrkr.toml`.
///
/// All fields are optional — CLI flags and env vars override config values.
/// Missing config file is not an error; defaults are used.
///
/// Configuration hierarchy (lowest to highest priority):
///   wrkr defaults → user config (~/.wrkr/config.toml) → project config (.wrkr.toml) → CLI flags
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct Config {
    #[serde(default)]
    pub proxy: ProxyConfig,
    #[serde(default)]
    pub index: IndexConfig,
    #[serde(default)]
    pub ignore: IgnoreConfig,
    #[serde(default)]
    pub analysis: AnalysisConfig,
    #[serde(default)]
    pub security: SecurityConfig,
    #[serde(default)]
    pub quality: QualityConfig,
    #[serde(default)]
    pub llm: wrkr_proof::LlmConfig,
    #[serde(default)]
    pub jira: wrkr_proof::JiraConfig,
    #[serde(default)]
    pub autonomous: AutonomousTomlConfig,
    #[serde(default)]
    pub notifications: Vec<wrkr_proof::NotificationConfig>,
    #[serde(default)]
    pub github_issues: Option<wrkr_proof::GitHubIssuesConfig>,
    #[serde(default)]
    pub oauth: wrkr_proxy::oauth::OAuthConfig,
    #[serde(default)]
    pub confluence: wrkr_proof::ConfluenceConfig,
    #[serde(default)]
    pub figma: wrkr_proof::FigmaProjectConfig,
    #[serde(default)]
    pub testing: TestingConfig,
    #[serde(default)]
    pub sync: SyncConfig,
    #[serde(default)]
    pub visual: VisualConfig,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VisualConfig {
    /// Cron schedule for visual tests (e.g. "0 2 * * *")
    #[serde(default)]
    pub schedule: Option<String>,
    /// Run visual tests on git push
    #[serde(default)]
    pub run_on_push: bool,
    /// Run visual tests on Figma changes
    #[serde(default = "default_true_fn")]
    pub run_on_figma_change: bool,
    /// Only re-test changed pages/components
    #[serde(default = "default_true_fn")]
    pub diff_aware: bool,
    /// Cloud storage config
    #[serde(default)]
    pub storage: VisualStorageConfig,
    /// Default comparison profile: "strict", "dev", "lenient"
    #[serde(default = "default_dev_profile")]
    pub default_profile: String,
}

fn default_dev_profile() -> String {
    "dev".to_string()
}
fn default_true_fn() -> bool {
    true
}

impl Default for VisualConfig {
    fn default() -> Self {
        Self {
            schedule: None,
            run_on_push: false,
            run_on_figma_change: true,
            diff_aware: true,
            storage: VisualStorageConfig::default(),
            default_profile: "dev".to_string(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct VisualStorageConfig {
    /// Storage provider: "local", "wrkr", "s3", "gcs", "azure"
    #[serde(default)]
    pub provider: String,
    #[serde(default)]
    pub bucket: Option<String>,
    #[serde(default)]
    pub region: Option<String>,
    #[serde(default)]
    pub prefix: Option<String>,
}

/// Cloud sync policy — controls what data leaves the machine.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SyncConfig {
    /// Whether cloud sync is enabled for this project.
    /// Pro: default true, user can disable. Enterprise: default false, admin controls.
    #[serde(default)]
    pub enabled: bool,
    /// Repos approved for sync (Enterprise only). Empty = none approved.
    /// Pro users don't need this — they control sync via the `enabled` flag.
    #[serde(default)]
    pub approved_repos: Vec<String>,
    /// Whether users can override the org sync policy locally (Enterprise).
    #[serde(default)]
    pub allow_local_override: bool,
}

impl Default for SyncConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            approved_repos: Vec::new(),
            allow_local_override: false,
        }
    }
}

/// How and where wrkr generates, verifies, and runs tests.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TestingConfig {
    /// Directory for generated tests. If empty, wrkr infers from language conventions.
    #[serde(default)]
    pub test_dir: String,
    /// Optional path to a separate repo where tests should be written.
    /// Useful for monorepos or integration test repos separate from the main codebase.
    /// If empty, tests are written to the current project's `test_dir`.
    #[serde(default)]
    pub test_repo: String,
    /// Default base branch for PRs (e.g. "main", "develop"). Defaults to "main".
    #[serde(default = "default_base_branch")]
    pub pr_base_branch: String,
    /// Test framework: "vitest", "jest", "pytest", "cargo", "go", "junit", "playwright", "cypress".
    /// If empty, wrkr auto-detects from package.json / Cargo.toml / etc.
    #[serde(default)]
    pub framework: String,
    /// Base URL for API and integration tests.
    #[serde(default = "default_base_url")]
    pub base_url: String,
    /// Database type for integration tests: "postgres", "mysql", "sqlite", "mongo".
    #[serde(default)]
    pub db_type: String,
    /// Run verification against the real project (true) or in isolation (false).
    #[serde(default = "default_true")]
    pub verify_in_project: bool,
    /// Install dependencies before running tests in Docker.
    #[serde(default = "default_true")]
    pub install_deps: bool,
    /// Use Docker sandbox when available.
    #[serde(default)]
    pub use_docker: bool,
    /// Auto-generate mocks for detected 3rd-party service calls.
    #[serde(default = "default_true")]
    pub auto_mock_externals: bool,
    /// Include accessibility tests in every UI test.
    #[serde(default = "default_true")]
    pub include_a11y: bool,
}

fn default_base_url() -> String { "http://localhost:3000".into() }
fn default_base_branch() -> String { "main".into() }

impl Default for TestingConfig {
    fn default() -> Self {
        Self {
            test_dir: String::new(),
            test_repo: String::new(),
            pr_base_branch: default_base_branch(),
            framework: String::new(),
            base_url: default_base_url(),
            db_type: String::new(),
            verify_in_project: true,
            install_deps: true,
            use_docker: false,
            auto_mock_externals: true,
            include_a11y: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SecurityConfig {
    #[serde(default = "default_chat_rate_limit")]
    pub chat_rate_limit: u64,
    #[serde(default = "default_expensive_rate_limit")]
    pub expensive_rate_limit: u64,
    #[serde(default = "default_rate_window_secs")]
    pub rate_window_secs: u64,
    #[serde(default = "default_body_limit_mb")]
    pub body_limit_mb: usize,
    #[serde(default = "default_pentest_budget_secs")]
    pub pentest_budget_secs: u64,
}

fn default_chat_rate_limit() -> u64 { 60 }
fn default_expensive_rate_limit() -> u64 { 10 }
fn default_rate_window_secs() -> u64 { 60 }
fn default_body_limit_mb() -> usize { 10 }
fn default_pentest_budget_secs() -> u64 { 120 }

impl Default for SecurityConfig {
    fn default() -> Self {
        Self {
            chat_rate_limit: default_chat_rate_limit(),
            expensive_rate_limit: default_expensive_rate_limit(),
            rate_window_secs: default_rate_window_secs(),
            body_limit_mb: default_body_limit_mb(),
            pentest_budget_secs: default_pentest_budget_secs(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QualityConfig {
    #[serde(default = "default_confidence_threshold")]
    pub confidence_threshold: f64,
    #[serde(default = "default_auto_approve_threshold")]
    pub auto_approve_threshold: f64,
    #[serde(default = "default_context_budget")]
    pub context_budget: usize,
    #[serde(default = "default_max_fuzz_symbols")]
    pub max_fuzz_symbols: usize,
    #[serde(default = "default_max_test_gaps")]
    pub max_test_gaps: usize,
    #[serde(default = "default_fuzz_budget_ms")]
    pub fuzz_budget_ms: u64,
}

fn default_confidence_threshold() -> f64 { 0.6 }
fn default_auto_approve_threshold() -> f64 { 0.85 }
fn default_context_budget() -> usize { 8192 }
fn default_max_fuzz_symbols() -> usize { 50 }
fn default_max_test_gaps() -> usize { 20 }
fn default_fuzz_budget_ms() -> u64 { 2000 }

impl Default for QualityConfig {
    fn default() -> Self {
        Self {
            confidence_threshold: default_confidence_threshold(),
            auto_approve_threshold: default_auto_approve_threshold(),
            context_budget: default_context_budget(),
            max_fuzz_symbols: default_max_fuzz_symbols(),
            max_test_gaps: default_max_test_gaps(),
            fuzz_budget_ms: default_fuzz_budget_ms(),
        }
    }
}

/// Autonomous test intelligence configuration from `.wrkr.toml [autonomous]`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AutonomousTomlConfig {
    #[serde(default)]
    pub auto_trigger: bool,
    #[serde(default = "default_true")]
    pub use_llm: bool,
    #[serde(default = "default_max_retry")]
    pub max_retry: u32,
    #[serde(default = "default_max_surfaces")]
    pub max_surfaces: usize,
    #[serde(default = "default_auto_approve_threshold")]
    pub auto_approve_threshold: f64,
    #[serde(default)]
    pub run_e2e: bool,
}

fn default_max_retry() -> u32 { 3 }
fn default_max_surfaces() -> usize { 10 }

impl Default for AutonomousTomlConfig {
    fn default() -> Self {
        Self {
            auto_trigger: false,
            use_llm: true,
            max_retry: default_max_retry(),
            max_surfaces: default_max_surfaces(),
            auto_approve_threshold: default_auto_approve_threshold(),
            run_e2e: false,
        }
    }
}

/// Analysis-level configuration: severity overrides, enabled checks, thresholds.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AnalysisConfig {
    #[serde(default = "default_min_severity")]
    pub min_severity: String,
    #[serde(default = "default_fail_on")]
    pub fail_on: String,
    #[serde(default)]
    pub disabled_rules: Vec<String>,
    #[serde(default = "default_true")]
    pub enable_learning: bool,
    #[serde(default = "default_true")]
    pub persist_proofs: bool,
}

fn default_min_severity() -> String { "hint".to_string() }
fn default_fail_on() -> String { "error".to_string() }
fn default_true() -> bool { true }

impl Default for AnalysisConfig {
    fn default() -> Self {
        Self {
            min_severity: default_min_severity(),
            fail_on: default_fail_on(),
            disabled_rules: Vec::new(),
            enable_learning: true,
            persist_proofs: true,
        }
    }
}

/// User-level configuration from `~/.wrkr/config.toml`.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct UserConfig {
    #[serde(default)]
    pub proxy: Option<ProxyConfig>,
    #[serde(default)]
    pub analysis: Option<AnalysisConfig>,
    #[serde(default)]
    pub ignore: Option<IgnoreConfig>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProxyConfig {
    #[serde(default = "default_port")]
    pub port: u16,
    #[serde(default = "default_upstream")]
    pub upstream: String,
    pub api_key: Option<String>,
    #[serde(default = "default_context_bytes")]
    pub max_context_bytes: usize,
    #[serde(default = "default_timeout")]
    pub timeout_secs: u64,
    #[serde(default = "default_retries")]
    pub retries: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IndexConfig {
    #[serde(default = "default_budget")]
    pub budget_mb: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct IgnoreConfig {
    #[serde(default)]
    pub dirs: Vec<String>,
    #[serde(default)]
    pub files: Vec<String>,
    #[serde(default)]
    pub extensions: Vec<String>,
}

fn default_port() -> u16 { 4100 }
fn default_upstream() -> String { "https://api.openai.com/v1".into() }
fn default_context_bytes() -> usize { 16_384 }
fn default_timeout() -> u64 { 30 }
fn default_retries() -> u32 { 2 }
fn default_budget() -> usize { 512 }

impl Default for ProxyConfig {
    fn default() -> Self {
        Self {
            port: default_port(),
            upstream: default_upstream(),
            api_key: None,
            max_context_bytes: default_context_bytes(),
            timeout_secs: default_timeout(),
            retries: default_retries(),
        }
    }
}

impl Default for IndexConfig {
    fn default() -> Self {
        Self { budget_mb: default_budget() }
    }
}

impl UserConfig {
    /// Load user config from `~/.wrkr/config.toml`.
    pub fn load() -> Self {
        let dir = dirs::home_dir()
            .unwrap_or_else(|| std::path::PathBuf::from("."))
            .join(".wrkr");
        let path = dir.join("config.toml");
        if !path.exists() {
            return Self::default();
        }
        match std::fs::read_to_string(&path) {
            Ok(contents) => match toml::from_str(&contents) {
                Ok(config) => {
                    info!(path = %path.display(), "loaded user config");
                    config
                }
                Err(e) => {
                    tracing::warn!(path = %path.display(), err = %e, "invalid user config");
                    Self::default()
                }
            },
            Err(_) => Self::default(),
        }
    }
}

impl Config {
    /// Load config with full hierarchy:
    ///   wrkr defaults → user config → account config → project config → CLI flags
    ///
    /// Account-level connectors (`~/.wrkr/account.toml`) provide fallback
    /// credentials for Jira, Jenkins, and Confluence when the project-level
    /// `.wrkr.toml` doesn't configure them.
    pub fn load(root: &Path) -> Self {
        let user = UserConfig::load();
        let mut config = Self::load_project(root);

        // Merge user-level settings as defaults (project overrides user)
        if let Some(ref user_proxy) = user.proxy {
            if config.proxy.api_key.is_none() {
                config.proxy.api_key = user_proxy.api_key.clone();
            }
        }
        if let Some(ref user_ignore) = user.ignore {
            for d in &user_ignore.dirs {
                if !config.ignore.dirs.contains(d) {
                    config.ignore.dirs.push(d.clone());
                }
            }
        }

        // Account-level connector fallback (project-level wins if configured)
        let account = crate::account::AccountConfig::load();
        config.jira = crate::account::resolve_jira(&config.jira, &account);
        config.confluence = crate::account::resolve_confluence(&config.confluence, &account);

        config
    }

    /// Load config from `.wrkr.toml` in the given root directory only.
    fn load_project(root: &Path) -> Self {
        let path = root.join(".wrkr.toml");
        if !path.exists() {
            return Self::default();
        }

        match std::fs::read_to_string(&path) {
            Ok(contents) => match toml::from_str(&contents) {
                Ok(config) => {
                    info!(path = %path.display(), "loaded config");
                    config
                }
                Err(e) => {
                    tracing::warn!(path = %path.display(), err = %e, "invalid config, using defaults");
                    Self::default()
                }
            },
            Err(e) => {
                tracing::warn!(path = %path.display(), err = %e, "cannot read config, using defaults");
                Self::default()
            }
        }
    }

    /// Merge CLI flags over config values. CLI flags take priority when present.
    pub fn merge_port(&self, cli_port: u16) -> u16 {
        if cli_port != default_port() { cli_port } else { self.proxy.port }
    }

    pub fn merge_upstream(&self, cli_upstream: &str) -> String {
        if cli_upstream != default_upstream() {
            cli_upstream.to_string()
        } else {
            self.proxy.upstream.clone()
        }
    }

    pub fn merge_budget(&self, cli_budget: usize) -> usize {
        if cli_budget != default_budget() { cli_budget } else { self.index.budget_mb }
    }

    pub fn merge_key(&self, cli_key: Option<String>) -> Option<String> {
        cli_key.or_else(|| self.proxy.api_key.clone())
    }

    /// Write config to `.wrkr.toml` in the given root directory.
    pub fn save_project(&self, root: &Path) -> Result<(), String> {
        let path = root.join(".wrkr.toml");
        let toml_str = toml::to_string_pretty(self)
            .map_err(|e| format!("serialize config: {e}"))?;
        std::fs::write(&path, toml_str)
            .map_err(|e| format!("write {}: {e}", path.display()))?;
        info!(path = %path.display(), "saved config");
        Ok(())
    }

    /// Directories to ignore during indexing (combined defaults + config).
    pub fn ignored_dirs(&self) -> Vec<&str> {
        let mut dirs: Vec<&str> = vec![
            "node_modules", "target", "__pycache__", "venv", ".venv",
            "dist", "build", ".git", "vendor", "bin", "obj",
        ];
        for d in &self.ignore.dirs {
            dirs.push(d.as_str());
        }
        dirs
    }

    /// Files to ignore during indexing (exact basename matches).
    pub fn ignored_files(&self) -> Vec<&str> {
        self.ignore.files.iter().map(|s| s.as_str()).collect()
    }

    /// Extensions to ignore during indexing (e.g. ".generated.ts").
    pub fn ignored_extensions(&self) -> Vec<&str> {
        self.ignore.extensions.iter().map(|s| s.as_str()).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_are_sane() {
        let cfg = Config::default();
        assert_eq!(cfg.proxy.port, 4100);
        assert_eq!(cfg.index.budget_mb, 512);
        assert_eq!(cfg.proxy.retries, 2);
        assert_eq!(cfg.proxy.timeout_secs, 30);
    }

    #[test]
    fn parse_toml() {
        let toml_str = r#"
[proxy]
port = 8080
upstream = "https://api.anthropic.com/v1"
timeout_secs = 60
retries = 3

[index]
budget_mb = 1024

[ignore]
dirs = ["vendor", "generated"]
"#;
        let config: Config = toml::from_str(toml_str).unwrap();
        assert_eq!(config.proxy.port, 8080);
        assert_eq!(config.proxy.upstream, "https://api.anthropic.com/v1");
        assert_eq!(config.proxy.timeout_secs, 60);
        assert_eq!(config.proxy.retries, 3);
        assert_eq!(config.index.budget_mb, 1024);
        assert_eq!(config.ignore.dirs, vec!["vendor", "generated"]);
    }

    #[test]
    fn merge_cli_overrides() {
        let cfg = Config::default();
        assert_eq!(cfg.merge_port(4100), 4100);
        assert_eq!(cfg.merge_port(9090), 9090);
    }
}
