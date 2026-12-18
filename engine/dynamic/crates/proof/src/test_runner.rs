//! TestRunner — execute any test (unit, integration, E2E) and return structured per-test results.
//!
//! This is the execution backbone. It doesn't generate tests — it runs them and reports
//! what passed, what failed, and why. It handles:
//!
//! - Unit tests: cargo test, pytest, jest/vitest, go test, junit
//! - Integration tests: same runners but with service deps
//! - E2E tests: Playwright, Cypress, or custom commands via E2EOrchestrator
//! - Coverage collection alongside test runs
//!
//! All execution goes through the sandbox for safety.

use crate::sandbox::{self, SandboxConfig};
use wrkr_parser::Language;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::Instant;

/// A single test result with full diagnostics.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TestResult {
    pub name: String,
    pub file_path: String,
    pub status: TestStatus,
    pub duration_ms: u64,
    pub stdout: String,
    pub stderr: String,
    pub error_message: Option<String>,
    pub error_line: Option<u32>,
    pub assertion_failures: Vec<AssertionFailure>,
    pub test_kind: TestRunKind,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum TestStatus {
    Passed,
    Failed,
    Error,
    Skipped,
    TimedOut,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum TestRunKind {
    Unit,
    Integration,
    E2E,
    Api,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AssertionFailure {
    pub expected: String,
    pub actual: String,
    pub message: String,
    pub line: Option<u32>,
}

/// Aggregated run result.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RunResult {
    pub total: usize,
    pub passed: usize,
    pub failed: usize,
    pub errors: usize,
    pub skipped: usize,
    pub timed_out: usize,
    pub duration_ms: u64,
    pub tests: Vec<TestResult>,
    pub coverage: Option<CoverageSnapshot>,
    pub raw_stdout: String,
    pub raw_stderr: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CoverageSnapshot {
    pub line_pct: f64,
    pub branch_pct: f64,
    pub lines_hit: u32,
    pub lines_total: u32,
}

/// Configuration for a test run.
#[derive(Debug, Clone)]
pub struct RunConfig {
    pub project_root: PathBuf,
    pub lang: Language,
    pub kind: TestRunKind,
    pub timeout_secs: u64,
    pub collect_coverage: bool,
    pub test_filter: Option<String>,
    pub env_vars: HashMap<String, String>,
    pub e2e_base_url: Option<String>,
}

impl Default for RunConfig {
    fn default() -> Self {
        Self {
            project_root: PathBuf::from("."),
            lang: Language::Rust,
            kind: TestRunKind::Unit,
            timeout_secs: 120,
            collect_coverage: false,
            test_filter: None,
            env_vars: HashMap::new(),
            e2e_base_url: None,
        }
    }
}

/// Run tests for a project and return structured results.
pub fn run_tests(config: &RunConfig) -> RunResult {
    let start = Instant::now();

    let (cmd, args, env) = build_test_command(config);
    let sandbox_cfg = SandboxConfig {
        timeout: std::time::Duration::from_secs(config.timeout_secs),
        max_output_bytes: 10 * 1024 * 1024,
        ..SandboxConfig::default()
    };

    let extra_env: Vec<(&str, &str)> = env.iter()
        .map(|(k, v)| (k.as_str(), v.as_str()))
        .collect();

    let result = sandbox::exec_sandboxed(
        &cmd,
        &args.iter().map(|s| s.as_str()).collect::<Vec<_>>(),
        config.project_root.to_str().unwrap_or("."),
        &sandbox_cfg,
        &extra_env,
    );

    let raw_stdout = result.stdout.clone();
    let raw_stderr = result.stderr.clone();
    let combined = format!("{}\n{}", raw_stdout, raw_stderr);

    let tests = parse_test_output(&combined, config.lang, config.kind);

    let passed = tests.iter().filter(|t| t.status == TestStatus::Passed).count();
    let failed = tests.iter().filter(|t| t.status == TestStatus::Failed).count();
    let errors = tests.iter().filter(|t| t.status == TestStatus::Error).count();
    let skipped = tests.iter().filter(|t| t.status == TestStatus::Skipped).count();
    let timed_out = if result.timed_out { 1 } else { 0 };

    let coverage = if config.collect_coverage {
        collect_coverage_snapshot(config)
    } else {
        None
    };

    RunResult {
        total: tests.len(),
        passed,
        failed,
        errors,
        skipped,
        timed_out,
        duration_ms: start.elapsed().as_millis() as u64,
        tests,
        coverage,
        raw_stdout,
        raw_stderr,
    }
}

/// Run a single test file in the sandbox and return results.
pub fn run_single_file(file_path: &Path, config: &RunConfig) -> RunResult {
    let start = Instant::now();

    let (cmd, args, env) = build_single_file_command(file_path, config);
    let sandbox_cfg = SandboxConfig {
        timeout: std::time::Duration::from_secs(config.timeout_secs),
        max_output_bytes: 5 * 1024 * 1024,
        ..SandboxConfig::default()
    };

    let extra_env: Vec<(&str, &str)> = env.iter()
        .map(|(k, v)| (k.as_str(), v.as_str()))
        .collect();

    let result = sandbox::exec_sandboxed(
        &cmd,
        &args.iter().map(|s| s.as_str()).collect::<Vec<_>>(),
        config.project_root.to_str().unwrap_or("."),
        &sandbox_cfg,
        &extra_env,
    );

    let combined = format!("{}\n{}", result.stdout, result.stderr);
    let tests = parse_test_output(&combined, config.lang, config.kind);

    let passed = tests.iter().filter(|t| t.status == TestStatus::Passed).count();
    let failed = tests.iter().filter(|t| t.status == TestStatus::Failed).count();
    let errors = tests.iter().filter(|t| t.status == TestStatus::Error).count();
    let skipped = tests.iter().filter(|t| t.status == TestStatus::Skipped).count();

    RunResult {
        total: tests.len(),
        passed,
        failed,
        errors,
        skipped,
        timed_out: if result.timed_out { 1 } else { 0 },
        duration_ms: start.elapsed().as_millis() as u64,
        tests,
        coverage: None,
        raw_stdout: result.stdout,
        raw_stderr: result.stderr,
    }
}

fn build_test_command(config: &RunConfig) -> (String, Vec<String>, Vec<(String, String)>) {
    let mut env: Vec<(String, String)> = config.env_vars.iter()
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();

    let (cmd, args) = match config.lang {
        Language::Rust => {
            let mut a = vec!["test".into()];
            if config.collect_coverage {
                env.push(("RUSTFLAGS".into(), "-C instrument-coverage".into()));
                env.push(("LLVM_PROFILE_FILE".into(), "wrkr-%p-%m.profraw".into()));
            }
            if let Some(ref filter) = config.test_filter {
                a.push(filter.clone());
            }
            a.push("--".into());
            a.push("--nocapture".into());
            ("cargo".into(), a)
        }
        Language::Python => {
            let mut a = vec!["-m".into(), "pytest".into(), "-v".into(), "--tb=short".into()];
            if config.collect_coverage {
                a.extend_from_slice(&["--cov".into(), ".".into(), "--cov-report".into(), "term".into()]);
            }
            if let Some(ref filter) = config.test_filter {
                a.push("-k".into());
                a.push(filter.clone());
            }
            ("python3".into(), a)
        }
        Language::TypeScript | Language::Tsx => {
            let mut a = vec!["test".into(), "--".into(), "--reporter=verbose".into()];
            if config.collect_coverage {
                a.push("--coverage".into());
            }
            if let Some(ref filter) = config.test_filter {
                a.push("-t".into());
                a.push(filter.clone());
            }
            ("npx".into(), a)
        }
        Language::Go => {
            let mut a = vec!["test".into(), "-v".into(), "./...".into()];
            if config.collect_coverage {
                a.push("-coverprofile=coverage.out".into());
            }
            if let Some(ref filter) = config.test_filter {
                a.push("-run".into());
                a.push(filter.clone());
            }
            ("go".into(), a)
        }
        Language::Java => {
            let a = vec!["test".into(), "-pl".into(), ".".into()];
            ("mvn".into(), a)
        }
        _ => {
            ("echo".into(), vec!["no test runner for language".into()])
        }
    };

    if let Some(ref base_url) = config.e2e_base_url {
        env.push(("BASE_URL".into(), base_url.clone()));
        env.push(("PLAYWRIGHT_BASE_URL".into(), base_url.clone()));
    }

    (cmd, args, env)
}

fn build_single_file_command(file: &Path, config: &RunConfig) -> (String, Vec<String>, Vec<(String, String)>) {
    let file_str = file.to_string_lossy().to_string();
    let env: Vec<(String, String)> = config.env_vars.iter()
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();

    let (cmd, args) = match config.lang {
        Language::Rust => {
            ("cargo".into(), vec!["test".into(), "--".into(), "--nocapture".into(), "--test-threads=1".into()])
        }
        Language::Python => {
            ("python3".into(), vec!["-m".into(), "pytest".into(), "-v".into(), file_str])
        }
        Language::TypeScript | Language::Tsx => {
            ("npx".into(), vec!["vitest".into(), "run".into(), file_str, "--reporter=verbose".into()])
        }
        Language::Go => {
            ("go".into(), vec!["test".into(), "-v".into(), "-run".into(), ".".into(), file_str])
        }
        _ => {
            ("echo".into(), vec!["unsupported".into()])
        }
    };

    (cmd, args, env)
}

/// Parse structured test results from raw test runner output.
fn parse_test_output(output: &str, lang: Language, kind: TestRunKind) -> Vec<TestResult> {
    match lang {
        Language::Rust => parse_rust_test_output(output, kind),
        Language::Python => parse_pytest_output(output, kind),
        Language::TypeScript | Language::Tsx => parse_js_test_output(output, kind),
        Language::Go => parse_go_test_output(output, kind),
        _ => vec![],
    }
}

fn parse_rust_test_output(output: &str, kind: TestRunKind) -> Vec<TestResult> {
    let mut results = Vec::new();

    for line in output.lines() {
        let trimmed = line.trim();

        // "test auth::test_login ... ok"  or  "test auth::test_login ... FAILED"
        if trimmed.starts_with("test ") && (trimmed.ends_with("... ok") || trimmed.ends_with("... FAILED") || trimmed.ends_with("... ignored")) {
            let parts: Vec<&str> = trimmed.splitn(3, ' ').collect();
            if parts.len() >= 2 {
                let name = parts[1].trim_end_matches("...");
                let status = if trimmed.ends_with("... ok") {
                    TestStatus::Passed
                } else if trimmed.ends_with("... FAILED") {
                    TestStatus::Failed
                } else {
                    TestStatus::Skipped
                };

                let error_message = if status == TestStatus::Failed {
                    extract_rust_failure_message(output, name)
                } else {
                    None
                };

                results.push(TestResult {
                    name: name.trim().to_string(),
                    file_path: String::new(),
                    status,
                    duration_ms: 0,
                    stdout: String::new(),
                    stderr: String::new(),
                    error_message,
                    error_line: None,
                    assertion_failures: vec![],
                    test_kind: kind,
                });
            }
        }
    }

    results
}

fn extract_rust_failure_message(output: &str, test_name: &str) -> Option<String> {
    let marker = format!("---- {} stdout ----", test_name);
    if let Some(start) = output.find(&marker) {
        let after = &output[start + marker.len()..];
        let end = after.find("----").unwrap_or(after.len().min(500));
        let msg = after[..end].trim();
        if !msg.is_empty() {
            return Some(msg.to_string());
        }
    }
    None
}

fn parse_pytest_output(output: &str, kind: TestRunKind) -> Vec<TestResult> {
    let mut results = Vec::new();

    for line in output.lines() {
        let trimmed = line.trim();

        // "test_auth.py::test_login PASSED" or "test_auth.py::test_login FAILED"
        if trimmed.contains("PASSED") || trimmed.contains("FAILED") || trimmed.contains("ERROR") || trimmed.contains("SKIPPED") {
            let parts: Vec<&str> = trimmed.split_whitespace().collect();
            if parts.len() >= 2 {
                let full_name = parts[0];
                let status_str = parts[parts.len() - 1];

                let (file_path, name) = if full_name.contains("::") {
                    let mut split = full_name.splitn(2, "::");
                    (split.next().unwrap_or("").to_string(), split.next().unwrap_or(full_name).to_string())
                } else {
                    (String::new(), full_name.to_string())
                };

                let status = match status_str {
                    "PASSED" => TestStatus::Passed,
                    "FAILED" => TestStatus::Failed,
                    "ERROR" => TestStatus::Error,
                    "SKIPPED" => TestStatus::Skipped,
                    _ => continue,
                };

                results.push(TestResult {
                    name,
                    file_path,
                    status,
                    duration_ms: 0,
                    stdout: String::new(),
                    stderr: String::new(),
                    error_message: None,
                    error_line: None,
                    assertion_failures: vec![],
                    test_kind: kind,
                });
            }
        }
    }

    results
}

fn parse_js_test_output(output: &str, kind: TestRunKind) -> Vec<TestResult> {
    let mut results = Vec::new();

    for line in output.lines() {
        let trimmed = line.trim();

        // "✓ should authenticate user (5ms)" or "✗ should authenticate user"
        // "✓ test name" or "× test name"
        let (is_pass, is_fail) = (
            trimmed.starts_with('✓') || trimmed.starts_with("✓") || trimmed.contains("✓") || trimmed.starts_with("PASS"),
            trimmed.starts_with('✗') || trimmed.starts_with("✕") || trimmed.starts_with('×') || trimmed.contains("FAIL") || trimmed.starts_with("✗"),
        );

        if is_pass || is_fail {
            let name = trimmed
                .trim_start_matches(|c: char| !c.is_alphanumeric() && c != '_')
                .split(" (")
                .next()
                .unwrap_or(trimmed)
                .to_string();

            if name.is_empty() || name.len() < 3 {
                continue;
            }

            results.push(TestResult {
                name,
                file_path: String::new(),
                status: if is_pass { TestStatus::Passed } else { TestStatus::Failed },
                duration_ms: 0,
                stdout: String::new(),
                stderr: String::new(),
                error_message: None,
                error_line: None,
                assertion_failures: vec![],
                test_kind: kind,
            });
        }
    }

    results
}

fn parse_go_test_output(output: &str, kind: TestRunKind) -> Vec<TestResult> {
    let mut results = Vec::new();

    for line in output.lines() {
        let trimmed = line.trim();

        // "--- PASS: TestLogin (0.01s)" or "--- FAIL: TestLogin (0.02s)"
        if trimmed.starts_with("--- PASS:") || trimmed.starts_with("--- FAIL:") || trimmed.starts_with("--- SKIP:") {
            let status = if trimmed.starts_with("--- PASS:") {
                TestStatus::Passed
            } else if trimmed.starts_with("--- FAIL:") {
                TestStatus::Failed
            } else {
                TestStatus::Skipped
            };

            let after_prefix = trimmed.split(':').nth(1).unwrap_or("").trim();
            let name = after_prefix.split_whitespace().next().unwrap_or("").to_string();

            if !name.is_empty() {
                results.push(TestResult {
                    name,
                    file_path: String::new(),
                    status,
                    duration_ms: 0,
                    stdout: String::new(),
                    stderr: String::new(),
                    error_message: None,
                    error_line: None,
                    assertion_failures: vec![],
                    test_kind: kind,
                });
            }
        }
    }

    results
}

fn collect_coverage_snapshot(config: &RunConfig) -> Option<CoverageSnapshot> {
    match config.lang {
        Language::Rust => collect_rust_coverage(&config.project_root),
        Language::Python => collect_python_coverage(&config.project_root),
        _ => None,
    }
}

/// Public API to collect a coverage snapshot for a project.
pub fn collect_coverage_snapshot_for(project_root: &Path, lang: Language) -> CoverageSnapshot {
    match lang {
        Language::Rust => collect_rust_coverage(project_root),
        Language::Python => collect_python_coverage(project_root),
        _ => None,
    }
    .unwrap_or(CoverageSnapshot { line_pct: 0.0, branch_pct: 0.0, lines_hit: 0, lines_total: 0 })
}

fn collect_rust_coverage(project_root: &Path) -> Option<CoverageSnapshot> {
    let cfg = SandboxConfig {
        timeout: std::time::Duration::from_secs(30),
        max_output_bytes: 1024 * 1024,
        ..SandboxConfig::default()
    };
    let result = sandbox::exec_sandboxed(
        "cargo", &["tarpaulin", "--out", "stdout", "--skip-clean"],
        project_root.to_str().unwrap_or("."), &cfg, &[],
    );
    parse_coverage_from_output(&result.stdout)
}

fn collect_python_coverage(project_root: &Path) -> Option<CoverageSnapshot> {
    let cfg = SandboxConfig {
        timeout: std::time::Duration::from_secs(30),
        max_output_bytes: 1024 * 1024,
        ..SandboxConfig::default()
    };
    let result = sandbox::exec_sandboxed(
        "python3", &["-m", "coverage", "report"],
        project_root.to_str().unwrap_or("."), &cfg, &[],
    );
    parse_coverage_from_output(&result.stdout)
}

fn parse_coverage_from_output(output: &str) -> Option<CoverageSnapshot> {
    for line in output.lines().rev() {
        let trimmed = line.trim();
        // "TOTAL    1234   456  63.05%"  or  "63.05% coverage"
        if trimmed.contains('%') {
            for word in trimmed.split_whitespace() {
                if let Some(pct_str) = word.strip_suffix('%') {
                    if let Ok(pct) = pct_str.parse::<f64>() {
                        return Some(CoverageSnapshot {
                            line_pct: pct,
                            branch_pct: 0.0,
                            lines_hit: 0,
                            lines_total: 0,
                        });
                    }
                }
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_rust_output() {
        let output = r#"
running 3 tests
test auth::test_login ... ok
test auth::test_validate ... FAILED
test auth::test_logout ... ignored
"#;
        let results = parse_rust_test_output(output, TestRunKind::Unit);
        assert_eq!(results.len(), 3);
        assert_eq!(results[0].status, TestStatus::Passed);
        assert_eq!(results[1].status, TestStatus::Failed);
        assert_eq!(results[2].status, TestStatus::Skipped);
    }

    #[test]
    fn parse_pytest_output_test() {
        let output = r#"
test_auth.py::test_login PASSED
test_auth.py::test_validate FAILED
test_auth.py::test_admin SKIPPED
"#;
        let results = parse_pytest_output(output, TestRunKind::Unit);
        assert_eq!(results.len(), 3);
        assert_eq!(results[0].name, "test_login");
        assert_eq!(results[1].status, TestStatus::Failed);
    }

    #[test]
    fn parse_go_output() {
        let output = r#"
=== RUN   TestLogin
--- PASS: TestLogin (0.01s)
=== RUN   TestValidate
--- FAIL: TestValidate (0.02s)
"#;
        let results = parse_go_test_output(output, TestRunKind::Unit);
        assert_eq!(results.len(), 2);
        assert_eq!(results[0].status, TestStatus::Passed);
        assert_eq!(results[1].status, TestStatus::Failed);
    }
}
