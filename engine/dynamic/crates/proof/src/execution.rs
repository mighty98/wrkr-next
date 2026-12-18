//! Execution environment selector — decides WHERE to run each test type based on what's available.
//!
//! Scans the system for Docker, Playwright, test frameworks, coverage tools, and configured
//! remote targets. Routes each test type to Local, Sandbox, RemoteTarget, or Cloud.

use crate::docker_sandbox;
use crate::scenario::TestType;
use wrkr_parser::Language;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::Path;
use std::process::Command;
use tracing::debug;

// ── Execution Environment ───────────────────────────────────────────────────

/// Where a test type runs.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum ExecutionEnv {
    /// wrkr process, no network needed
    Local,
    /// Docker container on user's machine
    Sandbox,
    /// Customer's staging/CI via URL
    RemoteTarget,
    /// wrkr cloud infra (Phase 2, always returns unavailable for now)
    Cloud,
}

impl ExecutionEnv {
    /// Cloud is Phase 2 — always unavailable.
    pub fn is_available(&self, caps: &EnvironmentCapabilities) -> bool {
        match self {
            ExecutionEnv::Local => true,
            ExecutionEnv::Sandbox => caps.docker_available,
            ExecutionEnv::RemoteTarget => !caps.remote_targets.is_empty(),
            ExecutionEnv::Cloud => false,
        }
    }
}

// ── Capabilities & Remote Target ──────────────────────────────────────────────

/// What's available on this machine for test execution.
#[derive(Debug, Clone, Default)]
pub struct EnvironmentCapabilities {
    pub docker_available: bool,
    pub docker_version: Option<String>,
    pub playwright_available: bool,
    pub test_frameworks: HashMap<Language, Vec<String>>,
    pub coverage_tools: HashMap<Language, Vec<String>>,
    pub languages: Vec<Language>,
    pub remote_targets: Vec<RemoteTarget>,
}

/// A configured remote URL for staging/CI/production.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RemoteTarget {
    pub name: String,
    pub url: String,
    pub kind: RemoteTargetKind,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum RemoteTargetKind {
    Staging,
    CI,
    Production,
}

// ── Setup Requirement ────────────────────────────────────────────────────────

/// What's missing and how to fix it.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SetupRequirement {
    pub description: String,
    pub install_command: Option<String>,
    /// Can't proceed without this
    pub blocking: bool,
}

// ── Test Type Availability (unified report) ──────────────────────────────────

/// Per-test-type availability for UI/CLI.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TestTypeAvailability {
    pub test_type: TestType,
    pub available: bool,
    pub environment: ExecutionEnv,
    pub missing: Vec<SetupRequirement>,
}

// ── Config from .wrkr.toml ───────────────────────────────────────────────────

#[derive(Debug, Clone, Default, Deserialize)]
struct ConfigToml {
    #[serde(default)]
    testing: TestingToml,
}

#[derive(Debug, Clone, Default, Deserialize)]
struct TestingToml {
    #[serde(default)]
    remote_targets: Vec<RemoteTargetToml>,
    #[serde(default)]
    preferred_env: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
struct RemoteTargetToml {
    name: String,
    url: String,
    #[serde(default)]
    kind: String,
}

fn load_testing_config(project_root: &Path) -> TestingToml {
    let path = project_root.join(".wrkr.toml");
    if !path.exists() {
        return TestingToml::default();
    }
    let contents = match std::fs::read_to_string(&path) {
        Ok(c) => c,
        Err(_) => return TestingToml::default(),
    };
    match toml::from_str::<ConfigToml>(&contents) {
        Ok(config) => config.testing,
        Err(_) => TestingToml::default(),
    }
}

fn parse_remote_targets(toml: &TestingToml) -> Vec<RemoteTarget> {
    toml.remote_targets
        .iter()
        .map(|r| {
            let kind = match r.kind.to_lowercase().as_str() {
                "ci" => RemoteTargetKind::CI,
                "production" | "prod" => RemoteTargetKind::Production,
                _ => RemoteTargetKind::Staging,
            };
            RemoteTarget {
                name: r.name.clone(),
                url: r.url.clone(),
                kind,
            }
        })
        .collect()
}

// ── Detection ─────────────────────────────────────────────────────────────────

/// Detect what's available on this machine. Scans the system and project.
pub fn detect_capabilities(project_root: &Path) -> EnvironmentCapabilities {
    let mut caps = EnvironmentCapabilities::default();

    // Docker
    caps.docker_available = docker_sandbox::is_available();
    caps.docker_version = docker_sandbox::version();

    // Playwright: config or node_modules/.bin/playwright
    caps.playwright_available = detect_playwright(project_root);

    // Test frameworks
    caps.test_frameworks = detect_test_frameworks(project_root);

    // Coverage tools
    caps.coverage_tools = detect_coverage_tools(project_root);

    // Languages (compilers/runtimes in PATH)
    caps.languages = detect_languages();

    // Remote targets from .wrkr.toml
    let testing = load_testing_config(project_root);
    caps.remote_targets = parse_remote_targets(&testing);

    debug!(
        docker = caps.docker_available,
        playwright = caps.playwright_available,
        langs = ?caps.languages,
        "detected capabilities"
    );

    caps
}

fn detect_playwright(project_root: &Path) -> bool {
    // playwright.config.*
    for name in ["playwright.config.ts", "playwright.config.js", "playwright.config.mjs"] {
        if project_root.join(name).exists() {
            return true;
        }
    }
    // node_modules/.bin/playwright
    let bin = project_root.join("node_modules/.bin/playwright");
    bin.exists() || project_root.join("node_modules/playwright").exists()
}

fn detect_test_frameworks(project_root: &Path) -> HashMap<Language, Vec<String>> {
    let mut out: HashMap<Language, Vec<String>> = HashMap::new();

    // pytest
    if project_root.join("pytest.ini").exists()
        || project_root.join("setup.cfg").exists()
        || project_root.join("pyproject.toml").exists()
    {
        out.entry(Language::Python)
            .or_default()
            .push("pytest".into());
    }

    // vitest / jest
    let pkg = project_root.join("package.json");
    if pkg.exists() {
        if let Ok(s) = std::fs::read_to_string(&pkg) {
            if s.contains("\"vitest\"") || s.contains("vitest") {
                out.entry(Language::TypeScript)
                    .or_default()
                    .push("vitest".into());
                out.entry(Language::Tsx).or_default().push("vitest".into());
            }
            if s.contains("\"jest\"") || s.contains("jest") {
                out.entry(Language::TypeScript)
                    .or_default()
                    .push("jest".into());
                out.entry(Language::Tsx).or_default().push("jest".into());
            }
        }
    }
    for name in ["vitest.config.ts", "vitest.config.js", "jest.config.js", "jest.config.ts"] {
        if project_root.join(name).exists() {
            out.entry(Language::TypeScript)
                .or_default()
                .push("vitest".into());
            break;
        }
    }

    // Cargo (cargo test)
    if project_root.join("Cargo.toml").exists() {
        out.entry(Language::Rust)
            .or_default()
            .push("cargo".into());
    }

    // Go
    if project_root.join("go.mod").exists() {
        out.entry(Language::Go).or_default().push("go test".into());
    }

    // JUnit (Maven/Gradle)
    if project_root.join("pom.xml").exists() || project_root.join("build.gradle").exists() {
        out.entry(Language::Java)
            .or_default()
            .push("junit".into());
    }

    out
}

fn detect_coverage_tools(project_root: &Path) -> HashMap<Language, Vec<String>> {
    let mut out: HashMap<Language, Vec<String>> = HashMap::new();

    // Rust: tarpaulin or llvm
    if project_root.join("Cargo.toml").exists() {
        let mut tools = Vec::new();
        if Command::new("cargo")
            .args(["tarpaulin", "--version"])
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false)
        {
            tools.push("tarpaulin".into());
        }
        if Command::new("rustup")
            .args(["component", "list", "--installed"])
            .output()
            .map(|o| String::from_utf8_lossy(&o.stdout).contains("llvm-tools"))
            .unwrap_or(false)
        {
            tools.push("llvm-cov".into());
        }
        if !tools.is_empty() {
            out.insert(Language::Rust, tools);
        }
    }

    // Python: coverage.py
    if Command::new("python3")
        .args(["-m", "coverage", "--version"])
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
    {
        out.entry(Language::Python)
            .or_default()
            .push("coverage.py".into());
    }

    // Node: c8, nyc
    let pkg = project_root.join("package.json");
    if pkg.exists() {
        if let Ok(s) = std::fs::read_to_string(&pkg) {
            let mut tools = Vec::new();
            if s.contains("\"c8\"") || s.contains("\"nyc\"") {
                tools.push("c8".into());
            }
            if s.contains("v8") || s.contains("istanbul") {
                tools.push("nyc".into());
            }
            if !tools.is_empty() {
                out.entry(Language::TypeScript)
                    .or_default()
                    .extend(tools.clone());
                out.entry(Language::Tsx).or_default().extend(tools);
            }
        }
    }

    // Go: go tool cover
    if Command::new("go")
        .args(["tool", "cover", "-help"])
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
    {
        out.entry(Language::Go)
            .or_default()
            .push("go tool cover".into());
    }

    // Java: jacoco (often in pom.xml/build.gradle)
    if project_root.join("pom.xml").exists() || project_root.join("build.gradle").exists() {
        out.entry(Language::Java)
            .or_default()
            .push("jacoco".into());
    }

    out
}

fn detect_languages() -> Vec<Language> {
    let mut langs = Vec::new();
    if Command::new("rustc").arg("--version").output().map(|o| o.status.success()).unwrap_or(false) {
        langs.push(Language::Rust);
    }
    if Command::new("python3").arg("--version").output().map(|o| o.status.success()).unwrap_or(false) {
        langs.push(Language::Python);
    }
    if Command::new("node").arg("--version").output().map(|o| o.status.success()).unwrap_or(false) {
        langs.push(Language::TypeScript);
        langs.push(Language::Tsx);
    }
    if Command::new("go").arg("version").output().map(|o| o.status.success()).unwrap_or(false) {
        langs.push(Language::Go);
    }
    if Command::new("javac").arg("-version").output().map(|o| o.status.success()).unwrap_or(false) {
        langs.push(Language::Java);
    }
    langs
}

// ── Routing Logic ─────────────────────────────────────────────────────────────

/// Select which environment to use for a test type.
/// User preference overrides if that env is available.
pub fn select_environment(
    test_type: &TestType,
    capabilities: &EnvironmentCapabilities,
    preference: Option<ExecutionEnv>,
) -> ExecutionEnv {
    // User preference always overrides if available
    if let Some(pref) = preference {
        if pref.is_available(capabilities) {
            return pref;
        }
    }

    match test_type {
        // Static analysis, generation, contract verify, compile check → always Local
        TestType::Contract | TestType::Property | TestType::EdgeCase | TestType::Regression | TestType::Config => {
            ExecutionEnv::Local
        }

        // Unit test execution → Local if test framework found, else Sandbox
        TestType::Unit => {
            let has_framework = capabilities
                .test_frameworks
                .values()
                .any(|v| !v.is_empty());
            if has_framework {
                ExecutionEnv::Local
            } else {
                ExecutionEnv::Sandbox
            }
        }

        // Integration → Local if framework, else Sandbox
        TestType::Integration => {
            let has_framework = capabilities
                .test_frameworks
                .values()
                .any(|v| !v.is_empty());
            if has_framework {
                ExecutionEnv::Local
            } else {
                ExecutionEnv::Sandbox
            }
        }

        // API test execution → Sandbox if Docker, else RemoteTarget if configured, else Local (best effort)
        TestType::API => {
            if capabilities.docker_available {
                ExecutionEnv::Sandbox
            } else if !capabilities.remote_targets.is_empty() {
                ExecutionEnv::RemoteTarget
            } else {
                ExecutionEnv::Local
            }
        }

        // E2E / UI execution → Sandbox (Playwright Docker) if Docker, else RemoteTarget
        TestType::UI | TestType::Smoke => {
            if capabilities.docker_available {
                ExecutionEnv::Sandbox
            } else if !capabilities.remote_targets.is_empty() {
                ExecutionEnv::RemoteTarget
            } else {
                ExecutionEnv::Local
            }
        }

        // Mutation testing → always Sandbox (must isolate)
        TestType::MutationKiller => ExecutionEnv::Sandbox,

        // Pentest/DAST → Sandbox if Docker, else RemoteTarget
        TestType::Security => {
            if capabilities.docker_available {
                ExecutionEnv::Sandbox
            } else if !capabilities.remote_targets.is_empty() {
                ExecutionEnv::RemoteTarget
            } else {
                ExecutionEnv::Local
            }
        }

        // Accessibility → Sandbox (Playwright + axe) if Docker, else RemoteTarget
        TestType::Accessibility => {
            if capabilities.docker_available {
                ExecutionEnv::Sandbox
            } else if !capabilities.remote_targets.is_empty() {
                ExecutionEnv::RemoteTarget
            } else {
                ExecutionEnv::Local
            }
        }

        // Visual regression → Sandbox if Docker, else Cloud (Phase 2, unavailable)
        TestType::Visual => {
            if capabilities.docker_available {
                ExecutionEnv::Sandbox
            } else {
                ExecutionEnv::Cloud
            }
        }

        // Performance → RemoteTarget if configured, else Cloud (Phase 2)
        TestType::Performance => {
            if !capabilities.remote_targets.is_empty() {
                ExecutionEnv::RemoteTarget
            } else {
                ExecutionEnv::Cloud
            }
        }
    }
}

// ── Missing Requirements ─────────────────────────────────────────────────────

/// What's missing for a test type and how to fix it.
pub fn missing_requirements(
    test_type: &TestType,
    capabilities: &EnvironmentCapabilities,
) -> Vec<SetupRequirement> {
    let mut out = Vec::new();

    match test_type {
        TestType::Unit | TestType::Integration => {
            let has_framework = capabilities
                .test_frameworks
                .values()
                .any(|v| !v.is_empty());
            if !has_framework {
                out.push(SetupRequirement {
                    description: "No test framework detected (pytest, vitest, jest, cargo, go, junit)".into(),
                    install_command: Some("Install a test framework for your language".into()),
                    blocking: true,
                });
            }
        }

        TestType::API => {
            if !capabilities.docker_available && capabilities.remote_targets.is_empty() {
                out.push(SetupRequirement {
                    description: "API tests need Docker or a configured remote target".into(),
                    install_command: Some("docker info  # or add [[testing.remote_targets]] to .wrkr.toml".into()),
                    blocking: true,
                });
            }
        }

        TestType::UI | TestType::Visual | TestType::Accessibility | TestType::Smoke => {
            if !capabilities.docker_available && capabilities.remote_targets.is_empty() {
                out.push(SetupRequirement {
                    description: "E2E/Visual/A11y tests need Docker or a remote target".into(),
                    install_command: Some("Install Docker or add remote_targets to .wrkr.toml [testing]".into()),
                    blocking: true,
                });
            }
            if !capabilities.playwright_available && capabilities.docker_available {
                out.push(SetupRequirement {
                    description: "Playwright not detected for browser tests".into(),
                    install_command: Some("npm install -D @playwright/test && npx playwright install".into()),
                    blocking: false,
                });
            }
        }

        TestType::MutationKiller => {
            if !capabilities.docker_available {
                out.push(SetupRequirement {
                    description: "Mutation testing requires Docker for isolation".into(),
                    install_command: Some("Install Docker".into()),
                    blocking: true,
                });
            }
        }

        TestType::Security => {
            if !capabilities.docker_available && capabilities.remote_targets.is_empty() {
                out.push(SetupRequirement {
                    description: "Pentest/DAST needs Docker or a remote target".into(),
                    install_command: Some("Install Docker or add remote_targets to .wrkr.toml".into()),
                    blocking: true,
                });
            }
        }

        TestType::Performance => {
            if capabilities.remote_targets.is_empty() {
                out.push(SetupRequirement {
                    description: "Performance tests need a remote target (Cloud Phase 2)".into(),
                    install_command: Some("Add [[testing.remote_targets]] to .wrkr.toml".into()),
                    blocking: true,
                });
            }
        }

        TestType::Contract | TestType::Property | TestType::EdgeCase | TestType::Regression | TestType::Config => {}
    }

    out
}

// ── Assess All Types ──────────────────────────────────────────────────────────

/// Unified report for UI/CLI: availability of each test type.
pub fn assess_all_types(capabilities: &EnvironmentCapabilities) -> Vec<TestTypeAvailability> {
    let all = [
        TestType::Unit,
        TestType::Integration,
        TestType::API,
        TestType::UI,
        TestType::Visual,
        TestType::Accessibility,
        TestType::Contract,
        TestType::Property,
        TestType::Security,
        TestType::MutationKiller,
        TestType::Performance,
        TestType::EdgeCase,
        TestType::Regression,
        TestType::Smoke,
        TestType::Config,
    ];

    all.iter()
        .map(|tt| {
            let env = select_environment(tt, capabilities, None);
            let missing = missing_requirements(tt, capabilities);
            let available = missing.iter().filter(|r| r.blocking).count() == 0;
            TestTypeAvailability {
                test_type: *tt,
                available,
                environment: env,
                missing,
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn empty_caps() -> EnvironmentCapabilities {
        EnvironmentCapabilities::default()
    }

    fn caps_with_docker() -> EnvironmentCapabilities {
        let mut c = EnvironmentCapabilities::default();
        c.docker_available = true;
        c.docker_version = Some("24.0".into());
        c
    }

    fn caps_with_remote() -> EnvironmentCapabilities {
        let mut c = EnvironmentCapabilities::default();
        c.remote_targets.push(RemoteTarget {
            name: "staging".into(),
            url: "https://staging.example.com".into(),
            kind: RemoteTargetKind::Staging,
        });
        c
    }

    fn caps_with_framework() -> EnvironmentCapabilities {
        let mut c = EnvironmentCapabilities::default();
        c.test_frameworks
            .insert(Language::Rust, vec!["cargo".into()]);
        c
    }

    #[test]
    fn static_types_always_local() {
        let caps = empty_caps();
        assert_eq!(
            select_environment(&TestType::Contract, &caps, None),
            ExecutionEnv::Local
        );
        assert_eq!(
            select_environment(&TestType::Property, &caps, None),
            ExecutionEnv::Local
        );
        assert_eq!(
            select_environment(&TestType::Config, &caps, None),
            ExecutionEnv::Local
        );
    }

    #[test]
    fn unit_local_when_framework() {
        let caps = caps_with_framework();
        assert_eq!(
            select_environment(&TestType::Unit, &caps, None),
            ExecutionEnv::Local
        );
    }

    #[test]
    fn unit_sandbox_when_no_framework() {
        let caps = empty_caps();
        assert_eq!(
            select_environment(&TestType::Unit, &caps, None),
            ExecutionEnv::Sandbox
        );
    }

    #[test]
    fn api_sandbox_when_docker() {
        let caps = caps_with_docker();
        assert_eq!(
            select_environment(&TestType::API, &caps, None),
            ExecutionEnv::Sandbox
        );
    }

    #[test]
    fn api_remote_when_no_docker_but_remote() {
        let caps = caps_with_remote();
        assert_eq!(
            select_environment(&TestType::API, &caps, None),
            ExecutionEnv::RemoteTarget
        );
    }

    #[test]
    fn ui_sandbox_when_docker() {
        let caps = caps_with_docker();
        assert_eq!(
            select_environment(&TestType::UI, &caps, None),
            ExecutionEnv::Sandbox
        );
    }

    #[test]
    fn visual_sandbox_when_docker() {
        let caps = caps_with_docker();
        assert_eq!(
            select_environment(&TestType::Visual, &caps, None),
            ExecutionEnv::Sandbox
        );
    }

    #[test]
    fn mutation_always_sandbox() {
        let caps = caps_with_docker();
        assert_eq!(
            select_environment(&TestType::MutationKiller, &caps, None),
            ExecutionEnv::Sandbox
        );
    }

    #[test]
    fn preference_overrides_when_available() {
        let caps = caps_with_docker();
        assert_eq!(
            select_environment(&TestType::Unit, &caps, Some(ExecutionEnv::Sandbox)),
            ExecutionEnv::Sandbox
        );
    }

    #[test]
    fn preference_ignored_when_unavailable() {
        let caps = empty_caps();
        // Cloud is never available
        assert_eq!(
            select_environment(&TestType::Unit, &caps, Some(ExecutionEnv::Cloud)),
            ExecutionEnv::Sandbox // Unit falls back to Sandbox when no framework
        );
    }

    #[test]
    fn assess_all_returns_all_types() {
        let caps = empty_caps();
        let results = assess_all_types(&caps);
        assert_eq!(results.len(), 15);
        assert!(results.iter().any(|r| r.test_type == TestType::Unit));
        assert!(results.iter().any(|r| r.test_type == TestType::API));
    }

    #[test]
    fn missing_requirements_api_without_docker_or_remote() {
        let caps = empty_caps();
        let missing = missing_requirements(&TestType::API, &caps);
        assert!(!missing.is_empty());
        assert!(missing.iter().any(|m| m.blocking));
    }
}
