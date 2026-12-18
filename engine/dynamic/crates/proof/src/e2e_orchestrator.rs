//! E2E Test Orchestrator — spawn browsers, manage services, execute E2E tests.
//!
//! This module bridges wrkr's test intelligence with real browser automation.
//! It can:
//!   - Detect and spawn Playwright/Cypress
//!   - Start application services (dev servers)
//!   - Run E2E tests against live applications
//!   - Collect results and screenshots on failure
//!   - Tear down everything cleanly

use crate::sandbox::{self, SandboxConfig};
use crate::test_runner::{RunResult, RunConfig, TestRunKind, TestResult, TestStatus};
use wrkr_parser::Language;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};
use tracing::{info, warn};

/// E2E framework detected in the project.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum E2EFramework {
    Playwright,
    Cypress,
    Puppeteer,
    Selenium,
    Custom,
}

/// Configuration for E2E orchestration.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct E2EConfig {
    pub project_root: PathBuf,
    pub framework: Option<E2EFramework>,
    pub base_url: Option<String>,
    pub start_server_command: Option<String>,
    pub server_ready_url: Option<String>,
    pub server_ready_timeout_secs: u64,
    pub test_timeout_secs: u64,
    pub headless: bool,
    pub env_vars: HashMap<String, String>,
}

impl Default for E2EConfig {
    fn default() -> Self {
        Self {
            project_root: PathBuf::from("."),
            framework: None,
            base_url: None,
            start_server_command: None,
            server_ready_url: None,
            server_ready_timeout_secs: 30,
            test_timeout_secs: 120,
            headless: true,
            env_vars: HashMap::new(),
        }
    }
}

/// Result of an E2E orchestration run.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct E2EResult {
    pub framework: E2EFramework,
    pub server_started: bool,
    pub server_url: String,
    pub run_result: RunResult,
    pub screenshots: Vec<String>,
    pub errors: Vec<String>,
}

/// Detect which E2E framework is configured in the project.
pub fn detect_framework(project_root: &Path) -> Option<E2EFramework> {
    let pw_config_names = [
        "playwright.config.ts", "playwright.config.js", "playwright.config.mjs",
    ];
    for name in &pw_config_names {
        if project_root.join(name).exists() {
            return Some(E2EFramework::Playwright);
        }
    }

    let cy_config_names = [
        "cypress.config.ts", "cypress.config.js", "cypress.json",
    ];
    for name in &cy_config_names {
        if project_root.join(name).exists() {
            return Some(E2EFramework::Cypress);
        }
    }

    if project_root.join("package.json").exists() {
        if let Ok(content) = std::fs::read_to_string(project_root.join("package.json")) {
            if content.contains("\"playwright\"") || content.contains("\"@playwright/test\"") {
                return Some(E2EFramework::Playwright);
            }
            if content.contains("\"cypress\"") {
                return Some(E2EFramework::Cypress);
            }
            if content.contains("\"puppeteer\"") {
                return Some(E2EFramework::Puppeteer);
            }
            if content.contains("\"selenium\"") {
                return Some(E2EFramework::Selenium);
            }
        }
    }

    None
}

/// Detect the dev server start command from project files.
pub fn detect_server_command(project_root: &Path) -> Option<String> {
    if let Ok(content) = std::fs::read_to_string(project_root.join("package.json")) {
        if let Ok(pkg) = serde_json::from_str::<serde_json::Value>(&content) {
            if let Some(scripts) = pkg.get("scripts").and_then(|s| s.as_object()) {
                for key in &["dev", "start", "serve"] {
                    if scripts.contains_key(*key) {
                        return Some(format!("npm run {}", key));
                    }
                }
            }
        }
    }

    if project_root.join("Cargo.toml").exists() {
        return Some("cargo run".into());
    }

    if project_root.join("manage.py").exists() {
        return Some("python manage.py runserver 0.0.0.0:8000".into());
    }

    None
}

/// Full E2E orchestration: detect → start server → run tests → collect results → teardown.
pub fn run_e2e(config: &E2EConfig) -> E2EResult {
    let framework = config.framework
        .or_else(|| detect_framework(&config.project_root))
        .unwrap_or(E2EFramework::Custom);

    info!(framework = ?framework, "E2E orchestration starting");

    let mut errors = Vec::new();
    let mut server_process: Option<Child> = None;
    let mut server_started = false;
    let base_url;

    // Phase 1: Start the application server if needed
    if let Some(ref url) = config.base_url {
        base_url = url.clone();
        server_started = true;
    } else if let Some(ref cmd) = config.start_server_command {
        match start_server(cmd, &config.project_root, &config.env_vars) {
            Ok((child, url)) => {
                server_process = Some(child);
                base_url = url.clone();

                let ready_url = config.server_ready_url.as_deref().unwrap_or(&url);
                match wait_for_server(ready_url, config.server_ready_timeout_secs) {
                    Ok(_) => {
                        info!(url = %base_url, "server is ready");
                        server_started = true;
                    }
                    Err(e) => {
                        errors.push(format!("Server failed to start: {}", e));
                        warn!(err = %e, "server not ready within timeout");
                    }
                }
            }
            Err(e) => {
                errors.push(format!("Failed to start server: {}", e));
                base_url = "http://localhost:3000".into();
            }
        }
    } else if let Some(detected_cmd) = detect_server_command(&config.project_root) {
        match start_server(&detected_cmd, &config.project_root, &config.env_vars) {
            Ok((child, url)) => {
                server_process = Some(child);
                base_url = url;
                match wait_for_server(&base_url, config.server_ready_timeout_secs) {
                    Ok(_) => { server_started = true; }
                    Err(e) => { errors.push(format!("Auto-detected server not ready: {}", e)); }
                }
            }
            Err(e) => {
                errors.push(format!("Failed to start auto-detected server: {}", e));
                base_url = "http://localhost:3000".into();
            }
        }
    } else {
        base_url = "http://localhost:3000".into();
        errors.push("No server command configured or detected".into());
    }

    // Phase 2: Run E2E tests
    let run_result = if server_started || config.base_url.is_some() {
        run_e2e_tests(framework, &config.project_root, &base_url, config)
    } else {
        RunResult {
            total: 0, passed: 0, failed: 0, errors: 1, skipped: 0, timed_out: 0,
            duration_ms: 0, tests: vec![], coverage: None,
            raw_stdout: String::new(), raw_stderr: "Server not available".into(),
        }
    };

    // Phase 3: Collect screenshots on failure
    let screenshots = collect_failure_screenshots(&config.project_root, framework);

    // Phase 4: Teardown
    if let Some(mut child) = server_process {
        info!("stopping server");
        let _ = child.kill();
        let _ = child.wait();
    }

    E2EResult {
        framework,
        server_started,
        server_url: base_url,
        run_result,
        screenshots,
        errors,
    }
}

fn start_server(
    cmd: &str,
    project_root: &Path,
    env_vars: &HashMap<String, String>,
) -> Result<(Child, String), String> {
    let parts: Vec<&str> = cmd.split_whitespace().collect();
    if parts.is_empty() {
        return Err("empty server command".into());
    }

    let mut command = Command::new(parts[0]);
    command
        .args(&parts[1..])
        .current_dir(project_root)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env("NODE_ENV", "test")
        .env("PORT", "0");

    for (k, v) in env_vars {
        command.env(k, v);
    }

    let mut child = command.spawn().map_err(|e| format!("spawn failed: {}", e))?;

    let url = detect_server_url(&mut child);
    Ok((child, url))
}

/// Parse the real port from dev server stdout/stderr output.
/// Most frameworks print something like "listening on http://localhost:3456" or
/// "Local: http://localhost:5173" or "started server on 0.0.0.0:8000".
/// We read output for up to 15 seconds looking for a port pattern.
fn detect_server_url(child: &mut Child) -> String {
    use std::io::{BufRead, BufReader};
    use std::sync::mpsc;

    let fallback = "http://localhost:3000".to_string();

    // Read from both stdout and stderr — different frameworks print to different streams
    let stdout = match child.stdout.take() {
        Some(s) => s,
        None => return fallback,
    };
    let stderr = match child.stderr.take() {
        Some(s) => s,
        None => return fallback,
    };

    let (tx, rx) = mpsc::channel::<String>();
    let tx2 = tx.clone();

    // Spawn readers for both streams
    std::thread::spawn(move || {
        let reader = BufReader::new(stdout);
        for line in reader.lines().map_while(Result::ok) {
            if let Some(url) = extract_url_from_output(&line) {
                let _ = tx.send(url);
                return;
            }
        }
    });

    std::thread::spawn(move || {
        let reader = BufReader::new(stderr);
        for line in reader.lines().map_while(Result::ok) {
            if let Some(url) = extract_url_from_output(&line) {
                let _ = tx2.send(url);
                return;
            }
        }
    });

    match rx.recv_timeout(Duration::from_secs(15)) {
        Ok(url) => url,
        Err(_) => fallback,
    }
}

/// Public wrapper around detect_server_url for use by pentest auto-target.
pub fn extract_url_from_child_output(child: &mut Child) -> Option<String> {
    let url = detect_server_url(child);
    if url == "http://localhost:3000" { None } else { Some(url) }
}

/// Start a dev server and detect its real port from stdout/stderr.
/// Returns the detected base URL. Server process stays alive in the background.
pub fn start_server_with_port_detect(
    cmd: &str,
    project_root: &Path,
    env_vars: &HashMap<String, String>,
    timeout_secs: u64,
) -> Result<String, String> {
    let (_, url) = start_server(cmd, project_root, env_vars)?;
    match wait_for_server(&url, timeout_secs) {
        Ok(_) => Ok(url),
        Err(e) => Err(format!("server started but not ready: {}", e)),
    }
}

/// Extract a localhost URL from a line of dev server output.
pub fn extract_url_from_output(line: &str) -> Option<String> {
    // Pattern 1: explicit URL — "http://localhost:1234" or "http://127.0.0.1:5678"
    // Covers Vite, Next.js, Angular CLI, Django, Rails, Go, Rust, etc.
    for prefix in &["http://localhost:", "http://127.0.0.1:", "http://0.0.0.0:"] {
        if let Some(pos) = line.find(prefix) {
            let after = &line[pos + prefix.len()..];
            let port_str: String = after.chars().take_while(|c| c.is_ascii_digit()).collect();
            if let Ok(port) = port_str.parse::<u16>() {
                if port > 0 {
                    return Some(format!("http://localhost:{}", port));
                }
            }
        }
    }

    // Pattern 2: "on port 1234" or "port: 1234"
    let lower = line.to_lowercase();
    if let Some(pos) = lower.find("port") {
        let after = &line[pos + 4..];
        let port_str: String = after.chars()
            .skip_while(|c| !c.is_ascii_digit())
            .take_while(|c| c.is_ascii_digit())
            .collect();
        if let Ok(port) = port_str.parse::<u16>() {
            if port > 0 {
                return Some(format!("http://localhost:{}", port));
            }
        }
    }

    // Pattern 3: "listening on :1234" or "started on :8080"
    if let Some(pos) = line.find("on :") {
        let after = &line[pos + 4..];
        let port_str: String = after.chars().take_while(|c| c.is_ascii_digit()).collect();
        if let Ok(port) = port_str.parse::<u16>() {
            if port > 0 {
                return Some(format!("http://localhost:{}", port));
            }
        }
    }

    None
}

fn wait_for_server(url: &str, timeout_secs: u64) -> Result<(), String> {
    let start = Instant::now();
    let timeout = Duration::from_secs(timeout_secs);

    loop {
        if start.elapsed() > timeout {
            return Err(format!("server not ready after {}s", timeout_secs));
        }

        let cfg = SandboxConfig {
            timeout: Duration::from_millis(2000),
            max_output_bytes: 4096,
            ..SandboxConfig::default()
        };
        let result = sandbox::exec_sandboxed(
            "curl", &["-s", "-o", "/dev/null", "-w", "%{http_code}", url],
            ".", &cfg, &[],
        );

        let code = result.stdout.trim();
        if code == "200" || code == "301" || code == "302" || code == "304" {
            return Ok(());
        }

        std::thread::sleep(Duration::from_millis(500));
    }
}

fn run_e2e_tests(
    framework: E2EFramework,
    project_root: &Path,
    base_url: &str,
    config: &E2EConfig,
) -> RunResult {
    let sandbox_cfg = SandboxConfig {
        timeout: Duration::from_secs(config.test_timeout_secs),
        max_output_bytes: 10 * 1024 * 1024,
        ..SandboxConfig::default()
    };

    let mut env: Vec<(&str, &str)> = vec![
        ("BASE_URL", base_url),
        ("PLAYWRIGHT_BASE_URL", base_url),
        ("CYPRESS_BASE_URL", base_url),
    ];
    if config.headless {
        env.push(("HEADED", "0"));
        env.push(("CI", "true"));
    }

    let extra_env: Vec<(String, String)> = config.env_vars.iter()
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    let env_refs: Vec<(&str, &str)> = env.iter().copied()
        .chain(extra_env.iter().map(|(k, v)| (k.as_str(), v.as_str())))
        .collect();

    let (cmd, args): (&str, Vec<&str>) = match framework {
        E2EFramework::Playwright => {
            ("npx", vec!["playwright", "test", "--reporter=list"])
        }
        E2EFramework::Cypress => {
            ("npx", vec!["cypress", "run", "--reporter", "spec"])
        }
        E2EFramework::Puppeteer => {
            ("npx", vec!["jest", "--config", "jest.e2e.config.js", "--verbose"])
        }
        E2EFramework::Selenium | E2EFramework::Custom => {
            ("npm", vec!["run", "test:e2e"])
        }
    };

    let result = sandbox::exec_sandboxed(
        cmd, &args,
        project_root.to_str().unwrap_or("."),
        &sandbox_cfg,
        &env_refs,
    );

    let combined = format!("{}\n{}", result.stdout, result.stderr);
    let tests = parse_e2e_output(&combined, framework);

    let passed = tests.iter().filter(|t| t.status == TestStatus::Passed).count();
    let failed = tests.iter().filter(|t| t.status == TestStatus::Failed).count();
    let errors = tests.iter().filter(|t| t.status == TestStatus::Error).count();

    RunResult {
        total: tests.len(),
        passed,
        failed,
        errors,
        skipped: 0,
        timed_out: if result.timed_out { 1 } else { 0 },
        duration_ms: 0,
        tests,
        coverage: None,
        raw_stdout: result.stdout,
        raw_stderr: result.stderr,
    }
}

fn parse_e2e_output(output: &str, _framework: E2EFramework) -> Vec<TestResult> {
    let mut results = Vec::new();

    for line in output.lines() {
        let trimmed = line.trim();

        // Playwright list reporter: "✓  1 [chromium] › tests/login.spec.ts:5:1 › should login (2.3s)"
        // Playwright failure:       "✘  2 [chromium] › tests/login.spec.ts:12:1 › should fail"
        if (trimmed.contains('✓') || trimmed.contains('✘') || trimmed.contains("passed") || trimmed.contains("failed"))
            && trimmed.contains('›')
        {
            let is_pass = trimmed.contains('✓') || (trimmed.contains("passed") && !trimmed.contains("failed"));
            let name = trimmed
                .rsplit('›')
                .next()
                .unwrap_or(trimmed)
                .trim()
                .split(" (")
                .next()
                .unwrap_or("")
                .trim()
                .to_string();

            if !name.is_empty() && name.len() >= 3 {
                results.push(TestResult {
                    name,
                    file_path: extract_file_from_playwright_line(trimmed),
                    status: if is_pass { TestStatus::Passed } else { TestStatus::Failed },
                    duration_ms: 0,
                    stdout: String::new(),
                    stderr: String::new(),
                    error_message: None,
                    error_line: None,
                    assertion_failures: vec![],
                    test_kind: TestRunKind::E2E,
                });
            }
        }

        // Cypress: "✓ should login successfully (1234ms)"
        if (trimmed.starts_with('✓') || trimmed.starts_with('✗'))
            && !trimmed.contains('›')
        {
            let is_pass = trimmed.starts_with('✓');
            let name = trimmed[3..].trim()
                .split(" (")
                .next()
                .unwrap_or("")
                .to_string();

            if !name.is_empty() {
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
                    test_kind: TestRunKind::E2E,
                });
            }
        }
    }

    results
}

fn extract_file_from_playwright_line(line: &str) -> String {
    // "✓  1 [chromium] › tests/login.spec.ts:5:1 › should login"
    if let Some(after_bracket) = line.split(']').nth(1) {
        let parts: Vec<&str> = after_bracket.split('›').collect();
        if !parts.is_empty() {
            let file_part = parts[0].trim();
            if let Some(colon_idx) = file_part.find(':') {
                return file_part[..colon_idx].to_string();
            }
            return file_part.to_string();
        }
    }
    String::new()
}

fn collect_failure_screenshots(project_root: &Path, framework: E2EFramework) -> Vec<String> {
    let dirs = match framework {
        E2EFramework::Playwright => vec!["test-results", "playwright-report"],
        E2EFramework::Cypress => vec!["cypress/screenshots", "cypress/videos"],
        _ => vec![],
    };

    let mut screenshots = Vec::new();
    for dir in dirs {
        let path = project_root.join(dir);
        if path.is_dir() {
            if let Ok(entries) = std::fs::read_dir(&path) {
                for entry in entries.flatten() {
                    let p = entry.path();
                    if let Some(ext) = p.extension() {
                        if ext == "png" || ext == "jpg" || ext == "mp4" {
                            screenshots.push(p.to_string_lossy().to_string());
                        }
                    }
                }
            }
        }
    }
    screenshots
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detect_playwright_from_config() {
        let tmp = std::env::temp_dir().join("wrkr_e2e_test_pw");
        let _ = std::fs::create_dir_all(&tmp);
        std::fs::write(tmp.join("playwright.config.ts"), "export default {}").unwrap();
        assert_eq!(detect_framework(&tmp), Some(E2EFramework::Playwright));
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn detect_cypress_from_config() {
        let tmp = std::env::temp_dir().join("wrkr_e2e_test_cy");
        let _ = std::fs::create_dir_all(&tmp);
        std::fs::write(tmp.join("cypress.config.ts"), "export default {}").unwrap();
        assert_eq!(detect_framework(&tmp), Some(E2EFramework::Cypress));
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn parse_playwright_output() {
        let output = r#"
  ✓  1 [chromium] › tests/auth.spec.ts:5:1 › should login successfully (2.3s)
  ✓  2 [chromium] › tests/auth.spec.ts:15:1 › should show error on bad password (1.1s)
  ✘  3 [chromium] › tests/auth.spec.ts:25:1 › should redirect after login
"#;
        let results = parse_e2e_output(output, E2EFramework::Playwright);
        assert_eq!(results.len(), 3);
        assert_eq!(results[0].status, TestStatus::Passed);
        assert_eq!(results[0].name, "should login successfully");
        assert_eq!(results[2].status, TestStatus::Failed);
    }
}
