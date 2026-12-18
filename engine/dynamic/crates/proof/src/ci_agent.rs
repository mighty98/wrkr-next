//! CI Agent — runs wrkr testing in CI pipelines.
//! Handles: SARIF/JUnit output, exit codes, result ingestion, webhook receiver.

use crate::scenario::{TestScenario, TestType};
use crate::test_impact::{analyze_gaps, build_impact_matrix};
use crate::test_orchestrator::generate_scenarios_for_surface;
use crate::test_runner::{RunConfig, TestRunKind, TestStatus};
use wrkr_core::graph::Graph;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::time::Instant;

// ── Config types ─────────────────────────────────────────────────────────────

/// CI run configuration.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CiConfig {
    pub project_root: PathBuf,
    pub output_format: OutputFormat,
    pub output_dir: PathBuf,
    pub fail_on: FailCondition,
    pub test_types: Option<Vec<TestType>>,
    pub remote_target: Option<RemoteTargetConfig>,
    pub max_parallel: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum OutputFormat {
    Sarif,
    JUnit,
    Json,
    Badge,
    All,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FailCondition {
    pub on_test_failure: bool,
    pub on_coverage_below: Option<f64>,
    pub on_new_gaps: bool,
    pub on_quality_gate_fail: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RemoteTargetConfig {
    pub url: String,
    pub auth_header: Option<String>,
    pub health_check_path: Option<String>,
    pub timeout_secs: u64,
}

// ── Result types ─────────────────────────────────────────────────────────────

/// CI run result with all outputs.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CiResult {
    pub exit_code: i32,
    pub summary: CiSummary,
    pub outputs: Vec<CiOutput>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CiSummary {
    pub total_tests: usize,
    pub passed: usize,
    pub failed: usize,
    pub skipped: usize,
    pub coverage_pct: f64,
    pub scenarios_generated: usize,
    pub quality_gate: String,
    pub duration_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CiOutput {
    pub format: OutputFormat,
    pub path: PathBuf,
}

/// Per-test result for SARIF/JUnit output.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TestResult {
    pub passed: bool,
    pub duration_ms: u64,
    pub error: Option<String>,
    pub stdout: String,
    pub stderr: String,
}

/// Ingested result from external JUnit/SARIF.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IngestedResult {
    pub test_name: String,
    pub passed: bool,
    pub duration_ms: Option<u64>,
    pub error_message: Option<String>,
    pub file: Option<String>,
    pub line: Option<u32>,
}

// ── Main entry ───────────────────────────────────────────────────────────────

/// Run the CI agent — full pipeline.
pub fn run_ci(config: &CiConfig) -> CiResult {
    let start = Instant::now();

    // 1. If remote_target: health check first
    if let Some(ref target) = config.remote_target {
        if let Err(e) = health_check(target) {
            tracing::warn!(err = %e, "remote target health check failed");
            return CiResult {
                exit_code: 1,
                summary: CiSummary {
                    total_tests: 0,
                    passed: 0,
                    failed: 0,
                    skipped: 0,
                    coverage_pct: 0.0,
                    scenarios_generated: 0,
                    quality_gate: "failed".to_string(),
                    duration_ms: start.elapsed().as_millis() as u64,
                },
                outputs: vec![],
            };
        }
    }

    // 2. Load graph (try cache first)
    let graph = load_graph(&config.project_root);

    // 3. Build impact matrix, find gaps
    let matrix = build_impact_matrix(&graph);
    let gaps = analyze_gaps(&matrix, None);

    // 4. Generate scenarios for gaps
    let scenarios: Vec<TestScenario> = gaps
        .iter()
        .flat_map(|g| generate_scenarios_for_surface(&g.surface))
        .collect();

    // 5–6. Execute project tests (scenarios inform gap count; we run existing test suite)
    let (results, coverage_pct) = run_project_tests(config);

    // 7. Collect results
    let passed = results.iter().filter(|(_, r)| r.passed).count();
    let failed = results.iter().filter(|(_, r)| !r.passed).count();
    let skipped = results.len().saturating_sub(passed + failed);

    // 8. Generate outputs (SARIF, JUnit, JSON, badge)
    let _ = std::fs::create_dir_all(&config.output_dir);
    let mut outputs = Vec::new();

    let formats = match config.output_format {
        OutputFormat::All => vec![
            OutputFormat::Sarif,
            OutputFormat::JUnit,
            OutputFormat::Json,
            OutputFormat::Badge,
        ],
        _ => vec![config.output_format.clone()],
    };

    let summary = CiSummary {
        total_tests: results.len(),
        passed,
        failed,
        skipped,
        coverage_pct,
        scenarios_generated: scenarios.len(),
        quality_gate: if failed == 0
            && coverage_pct >= config.fail_on.on_coverage_below.unwrap_or(0.0)
        {
            "passed"
        } else {
            "failed"
        }
        .to_string(),
        duration_ms: start.elapsed().as_millis() as u64,
    };

    for fmt in formats {
        let (content, ext) = match &fmt {
            OutputFormat::Sarif => (to_sarif(&results), "sarif.json"),
            OutputFormat::JUnit => (to_junit_xml(&results), "junit.xml"),
            OutputFormat::Json => (
                serde_json::to_string_pretty(&serde_json::json!({
                    "summary": &summary,
                    "results": results.iter().map(|(s, r)| serde_json::json!({
                        "name": s.name,
                        "passed": r.passed,
                        "duration_ms": r.duration_ms,
                        "error": r.error,
                    })).collect::<Vec<_>>(),
                }))
                .unwrap_or_else(|_| "{}".to_string()),
                "json",
            ),
            OutputFormat::Badge => (to_badge_json(&summary), "badge.json"),
            OutputFormat::All => continue,
        };

        let path = config.output_dir.join(format!("results.{}", ext));
        if std::fs::write(&path, &content).is_ok() {
            outputs.push(CiOutput {
                format: fmt,
                path,
            });
        }
    }

    // 9. Determine exit code based on fail_on conditions
    let mut exit_code = 0i32;
    if config.fail_on.on_test_failure && failed > 0 {
        exit_code = 1;
    }
    if let Some(threshold) = config.fail_on.on_coverage_below {
        if coverage_pct < threshold {
            exit_code = 1;
        }
    }
    if config.fail_on.on_new_gaps && !gaps.is_empty() {
        exit_code = 1;
    }
    if config.fail_on.on_quality_gate_fail && summary.quality_gate == "failed" {
        exit_code = 1;
    }

    CiResult {
        exit_code,
        summary,
        outputs,
    }
}

fn load_graph(project_root: &Path) -> Graph {
    let cache_path = project_root.join(".wrkr").join("graph.bin");
    if cache_path.exists() {
        if let Ok(g) = Graph::load(&cache_path, 512) {
            return g;
        }
    }
    Graph::new(64)
}

fn run_project_tests(config: &CiConfig) -> (Vec<(TestScenario, TestResult)>, f64) {
    let lang = if config.project_root.join("Cargo.toml").exists() {
        wrkr_parser::Language::Rust
    } else if config.project_root.join("package.json").exists() {
        wrkr_parser::Language::TypeScript
    } else if config.project_root.join("pyproject.toml").exists()
        || config.project_root.join("setup.py").exists()
    {
        wrkr_parser::Language::Python
    } else if config.project_root.join("go.mod").exists() {
        wrkr_parser::Language::Go
    } else {
        wrkr_parser::Language::Rust
    };

    let run_config = RunConfig {
        project_root: config.project_root.clone(),
        lang,
        kind: TestRunKind::Unit,
        timeout_secs: 120,
        collect_coverage: true,
        test_filter: None,
        env_vars: std::collections::HashMap::new(),
        e2e_base_url: None,
    };

    let run_result = crate::test_runner::run_tests(&run_config);

    let results: Vec<(TestScenario, TestResult)> = run_result
        .tests
        .iter()
        .map(|t| {
            let scenario = TestScenario {
                name: t.name.clone(),
                test_type: TestType::Unit,
                target: None,
                steps: vec![],
                meta: None,
            };
            let tr = TestResult {
                passed: t.status == TestStatus::Passed,
                duration_ms: t.duration_ms,
                error: t.error_message.clone(),
                stdout: t.stdout.clone(),
                stderr: t.stderr.clone(),
            };
            (scenario, tr)
        })
        .collect();

    let coverage_pct = run_result
        .coverage
        .as_ref()
        .map(|c| c.line_pct)
        .unwrap_or(0.0);

    (results, coverage_pct)
}

// ── Health check ─────────────────────────────────────────────────────────────

/// Check if remote target is reachable.
pub fn health_check(target: &RemoteTargetConfig) -> Result<bool, String> {
    let path = target.health_check_path.as_deref().unwrap_or("/health");
    let url = format!("{}{}", target.url.trim_end_matches('/'), path);

    let client = reqwest::blocking::Client::builder()
        .timeout(std::time::Duration::from_secs(target.timeout_secs))
        .build()
        .map_err(|e| e.to_string())?;

    let mut req = client.get(&url);
    if let Some(ref auth) = target.auth_header {
        req = req.header("Authorization", auth);
    }

    let resp = req.send().map_err(|e| e.to_string())?;
    let status = resp.status();
    Ok(status.is_success())
}

// ── Output generators ────────────────────────────────────────────────────────

/// Generate SARIF output from test results.
pub fn to_sarif(results: &[(TestScenario, TestResult)]) -> String {
    let failed: Vec<_> = results.iter().filter(|(_, r)| !r.passed).collect();

    let results_json: Vec<serde_json::Value> = failed
        .iter()
        .map(|(scenario, tr)| {
            serde_json::json!({
                "ruleId": "WRKR-TEST-FAIL",
                "level": "error",
                "message": {
                    "text": tr.error.as_deref().unwrap_or("Test failed")
                },
                "locations": [{
                    "physicalLocation": {
                        "artifactLocation": {
                            "uri": scenario.target.as_ref()
                                .and_then(|t| t.file_path.as_ref())
                                .map(|p| format!("file:///{}", p.replace('\\', "/")))
                                .unwrap_or_else(|| "file:///unknown".to_string())
                        },
                        "region": {
                            "startLine": scenario.target.as_ref().and_then(|t| t.line).unwrap_or(1),
                            "startColumn": 1
                        }
                    }
                }]
            })
        })
        .collect();

    let report = serde_json::json!({
        "$schema": "https://json.schemastore.org/sarif-2.1.0.json",
        "version": "2.1.0",
        "runs": [{
            "tool": {
                "driver": {
                    "name": "wrkr",
                    "version": env!("CARGO_PKG_VERSION", "0.1.0"),
                    "informationUri": "https://github.com/wrkr-ai/wrkr",
                    "rules": [{
                        "id": "WRKR-TEST-FAIL",
                        "name": "Test failure",
                        "shortDescription": { "text": "A test failed" },
                        "helpUri": "https://github.com/wrkr-ai/wrkr"
                    }]
                }
            },
            "results": results_json
        }]
    });

    serde_json::to_string_pretty(&report).unwrap_or_else(|_| "{}".to_string())
}

/// Generate JUnit XML from test results.
pub fn to_junit_xml(results: &[(TestScenario, TestResult)]) -> String {
    let total = results.len();
    let failures = results.iter().filter(|(_, r)| !r.passed).count();
    let time: f64 = results.iter().map(|(_, r)| r.duration_ms as f64).sum::<f64>() / 1000.0;

    let mut cases = String::new();
    for (scenario, tr) in results {
        let classname = scenario
            .target
            .as_ref()
            .and_then(|t| t.file_path.as_ref())
            .map(|p| p.replace('/', ".").trim_end_matches(|c| c == '.').to_string())
            .unwrap_or_else(|| "wrkr".to_string());

        if tr.passed {
            cases.push_str(&format!(
                r#"    <testcase name="{}" classname="{}" time="{:.3}"/>"#,
                escape_xml(&scenario.name),
                escape_xml(&classname),
                tr.duration_ms as f64 / 1000.0
            ));
        } else {
            let msg = tr.error.as_deref().unwrap_or("Test failed");
            cases.push_str(&format!(
                r#"    <testcase name="{}" classname="{}" time="{:.3}">
      <failure message="{}" type="AssertionError">{}</failure>
    </testcase>"#,
                escape_xml(&scenario.name),
                escape_xml(&classname),
                tr.duration_ms as f64 / 1000.0,
                escape_xml(msg),
                escape_xml(&tr.stdout)
            ));
        }
        cases.push('\n');
    }

    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<testsuites>
  <testsuite name="wrkr" tests="{}" failures="{}" time="{:.3}">
{}
  </testsuite>
</testsuites>"#,
        total,
        failures,
        time,
        cases
    )
}

fn escape_xml(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

/// Generate badge JSON (shields.io format).
pub fn to_badge_json(summary: &CiSummary) -> String {
    serde_json::json!({
        "schemaVersion": 1,
        "label": "tests",
        "message": format!("{}/{} passed", summary.passed, summary.total_tests),
        "color": if summary.failed == 0 { "brightgreen" } else { "red" },
    })
    .to_string()
}

// ── Ingestion ────────────────────────────────────────────────────────────────

/// Parse JUnit XML from external CI to ingest results.
pub fn ingest_junit(xml: &str) -> Vec<IngestedResult> {
    let mut out = Vec::new();
    let re = regex::Regex::new(
        r#"<testcase\s+name="([^"]*)"(?:\s+classname="[^"]*")?(?:\s+time="([^"]*)")?[^>]*>(?:\s*<failure(?:\s+message="([^"]*)")?[^>]*>([^<]*)</failure>)?\s*</testcase>"#,
    )
    .ok();
    let re_alt = regex::Regex::new(
        r#"<testcase\s+name="([^"]*)"(?:\s+classname="[^"]*")?(?:\s+time="([^"]*)")?[^>]*/>"#,
    )
    .ok();

    if let Some(re) = re {
        for cap in re.captures_iter(xml) {
            let name = cap.get(1).map(|m| m.as_str().to_string()).unwrap_or_default();
            let time_str = cap.get(2).map(|m| m.as_str());
            let duration_ms =
                time_str.and_then(|t| t.parse::<f64>().ok()).map(|s| (s * 1000.0) as u64);
            let fail_msg = cap.get(3).map(|m| m.as_str().to_string());
            let fail_body = cap.get(4).map(|m| m.as_str().to_string());
            let passed = fail_msg.is_none() && fail_body.is_none();
            out.push(IngestedResult {
                test_name: name,
                passed,
                duration_ms,
                error_message: fail_msg.or(fail_body),
                file: None,
                line: None,
            });
        }
    }
    if out.is_empty() {
        if let Some(re) = re_alt {
            for cap in re.captures_iter(xml) {
                let name = cap.get(1).map(|m| m.as_str().to_string()).unwrap_or_default();
                let time_str = cap.get(2).map(|m| m.as_str());
                let duration_ms =
                    time_str.and_then(|t| t.parse::<f64>().ok()).map(|s| (s * 1000.0) as u64);
                out.push(IngestedResult {
                    test_name: name,
                    passed: true,
                    duration_ms,
                    error_message: None,
                    file: None,
                    line: None,
                });
            }
        }
    }
    out
}

/// Parse SARIF from external tools.
pub fn ingest_sarif(json: &str) -> Vec<IngestedResult> {
    let v: serde_json::Value = match serde_json::from_str(json) {
        Ok(x) => x,
        Err(_) => return vec![],
    };

    let mut out = Vec::new();
    let empty: Vec<serde_json::Value> = vec![];
    let runs = v.get("runs").and_then(|r| r.as_array()).unwrap_or(&empty);
    for run in runs {
        let results = run
            .get("results")
            .and_then(|r| r.as_array())
            .unwrap_or(&empty);
        for r in results {
            let rule_id = r.get("ruleId").and_then(|x| x.as_str()).unwrap_or("unknown");
            let msg = r
                .get("message")
                .and_then(|m| m.get("text"))
                .and_then(|t| t.as_str())
                .map(String::from);
            let (file, line) = r
                .get("locations")
                .and_then(|l| l.as_array())
                .and_then(|a| a.first())
                .and_then(|loc| {
                    let pl = loc.get("physicalLocation")?;
                    let al = pl.get("artifactLocation")?;
                    let uri = al.get("uri").and_then(|u| u.as_str())?;
                    let region = pl.get("region");
                    let line = region
                        .and_then(|r| r.get("startLine"))
                        .and_then(|l| l.as_u64())
                        .map(|l| l as u32);
                    Some((uri.to_string(), line))
                })
                .unwrap_or(("".to_string(), None));

            out.push(IngestedResult {
                test_name: rule_id.to_string(),
                passed: false,
                duration_ms: None,
                error_message: msg,
                file: if file.is_empty() { None } else { Some(file) },
                line,
            });
        }
    }
    out
}
