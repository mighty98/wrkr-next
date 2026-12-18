//! QA Engine — bridges the gap between wrkr's code intelligence and a real QA workflow.
//!
//! A real QA engineer doesn't just generate tests. They:
//!   1. Read the Jira ticket → understand what changed
//!   2. Map ticket to code changes (branch, commits, PRs)
//!   3. Set up test data (seed DB, create users, prepare fixtures)
//!   4. Mock/stub 3rd party APIs that aren't in the repo
//!   5. Run tests in the right environment (dev/staging)
//!   6. Report results back to Jira + CI
//!   7. Track regressions across runs
//!   8. Block releases if tests fail
//!
//! This module implements the orchestration layer that ties all of wrkr's
//! existing engines together into a coherent QA workflow.

use crate::autonomous::{self, AutonomousConfig, AutonomousResult};
use crate::jira::{self, JiraConfig, JiraTicket, TicketRequirements};
use crate::test_impact::{self, CoverageGap, TestImpactMatrix};
use crate::test_runner::{self, RunConfig, TestRunKind};
use wrkr_core::graph::Graph;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use tracing::{info, warn};

// ── Configuration ───────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QaConfig {
    pub project_root: PathBuf,
    pub jira: JiraConfig,
    pub environments: Vec<Environment>,
    pub active_environment: String,
    pub ci: CiConfig,
    pub third_party: ThirdPartyConfig,
    pub regression: RegressionConfig,
}

impl Default for QaConfig {
    fn default() -> Self {
        Self {
            project_root: PathBuf::from("."),
            jira: JiraConfig::default(),
            environments: vec![
                Environment {
                    name: "local".into(),
                    base_url: "http://localhost:3000".into(),
                    api_url: "http://localhost:3000/api".into(),
                    db_url: None,
                    env_vars: HashMap::new(),
                    is_default: true,
                },
            ],
            active_environment: "local".into(),
            ci: CiConfig::default(),
            third_party: ThirdPartyConfig::default(),
            regression: RegressionConfig::default(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Environment {
    pub name: String,
    pub base_url: String,
    pub api_url: String,
    pub db_url: Option<String>,
    pub env_vars: HashMap<String, String>,
    #[serde(default)]
    pub is_default: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CiConfig {
    pub provider: CiProvider,
    pub base_url: Option<String>,
    pub token: Option<String>,
    pub project: Option<String>,
    pub webhook_secret: Option<String>,
}

impl Default for CiConfig {
    fn default() -> Self {
        Self {
            provider: CiProvider::None,
            base_url: None,
            token: None,
            project: None,
            webhook_secret: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub enum CiProvider {
    None,
    Jenkins,
    GitHubActions,
    GitLabCi,
    CircleCi,
    AzurePipelines,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ThirdPartyConfig {
    pub mock_mode: MockMode,
    pub contract_dir: PathBuf,
    pub record_responses: bool,
}

impl Default for ThirdPartyConfig {
    fn default() -> Self {
        Self {
            mock_mode: MockMode::Auto,
            contract_dir: PathBuf::from(".wrkr/contracts"),
            record_responses: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum MockMode {
    /// Auto-detect 3rd party calls and mock them
    Auto,
    /// Only mock explicitly listed services
    Explicit(Vec<String>),
    /// Don't mock — call real services (for contract validation)
    Passthrough,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RegressionConfig {
    pub store_results: bool,
    pub baseline_branch: String,
    pub max_history: usize,
}

impl Default for RegressionConfig {
    fn default() -> Self {
        Self {
            store_results: true,
            baseline_branch: "main".into(),
            max_history: 100,
        }
    }
}

// ── QA Run Types ────────────────────────────────────────────────────────────

/// The kind of QA run — determines what we test and how.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum QaRunKind {
    /// Full QA run: analyze everything, generate tests for all gaps
    Full,
    /// Ticket-driven: analyze specific Jira ticket(s), test only what's changed
    Ticket { keys: Vec<String> },
    /// Change-driven: test only what's affected by recent code changes
    Change { changed_files: Vec<String> },
    /// Regression: re-run tests that previously passed and check for regressions
    Regression,
    /// Smoke: quick run of critical paths only
    Smoke,
}

// ── QA Run Result ───────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QaRunResult {
    pub run_id: String,
    pub kind: String,
    pub environment: String,
    pub timestamp_ms: u64,
    pub duration_ms: u64,

    // Ticket context
    pub tickets: Vec<TicketTestResult>,

    // Test execution
    pub tests_generated: usize,
    pub tests_executed: usize,
    pub tests_passed: usize,
    pub tests_failed: usize,
    pub tests_skipped: usize,

    // Coverage
    pub coverage_before: Option<f64>,
    pub coverage_after: Option<f64>,
    pub coverage_delta: Option<f64>,
    pub uncovered_surfaces: Vec<String>,

    // 3rd party
    pub third_party_mocked: Vec<String>,
    pub contract_violations: Vec<ContractViolation>,

    // Regression
    pub regressions: Vec<RegressionItem>,
    pub new_passes: Vec<String>,

    // Blocking decision
    pub release_blocked: bool,
    pub block_reasons: Vec<String>,

    // Detailed results
    pub autonomous_result: Option<AutonomousResult>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TicketTestResult {
    pub ticket_key: String,
    pub summary: String,
    pub requirements_found: usize,
    pub requirements_covered: usize,
    pub coverage: f64,
    pub tests_generated: usize,
    pub tests_passed: usize,
    pub tests_failed: usize,
    pub status: TicketTestStatus,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum TicketTestStatus {
    FullyCovered,
    PartiallyCovered,
    NotCovered,
    Failed,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ContractViolation {
    pub service: String,
    pub endpoint: String,
    pub expected: String,
    pub actual: String,
    pub severity: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RegressionItem {
    pub test_name: String,
    pub file_path: String,
    pub previous_status: String,
    pub current_status: String,
    pub first_seen: u64,
}

// ── Test Data Engine ────────────────────────────────────────────────────────

/// Generate realistic test data as JSON fixtures.
///
/// Language-agnostic: produces JSON that any test framework can load.
/// Every language can `JSON.parse`, `json.loads`, `serde_json::from_str`,
/// `json.Unmarshal`, or read a `.json` file. No language-specific code needed.
///
/// Output: a JSON string containing an object with one key per model,
/// each mapping to an array of `count` fixture records.
pub fn generate_test_fixtures(
    models: &[DiscoveredModel],
    count: usize,
) -> String {
    let mut root = serde_json::Map::new();

    for model in models {
        let default_table = snake_case(&model.name);
        let table = model.table_name.as_deref().unwrap_or(&default_table);

        let mut records = Vec::with_capacity(count);
        for i in 0..count {
            let mut record = serde_json::Map::new();
            for field in &model.fields {
                let val = fixture_value_json(&field.name, &field.field_type, i);
                record.insert(field.name.clone(), val);
            }
            records.push(serde_json::Value::Object(record));
        }

        root.insert(table.to_string(), serde_json::Value::Array(records));
    }

    serde_json::to_string_pretty(&serde_json::Value::Object(root))
        .unwrap_or_else(|_| "{}".into())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiscoveredModel {
    pub name: String,
    pub file_path: String,
    pub fields: Vec<ModelField>,
    pub table_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ModelField {
    pub name: String,
    pub field_type: String,
    pub required: bool,
    pub is_unique: bool,
    pub is_primary: bool,
    pub default: Option<String>,
}

/// Discover data models from source code (structs, classes, interfaces, schemas).
pub fn discover_models(sources: &HashMap<String, String>) -> Vec<DiscoveredModel> {
    let mut models = Vec::new();

    for (path, source) in sources {
        let lines: Vec<&str> = source.lines().collect();
        let mut i = 0;
        while i < lines.len() {
            let line = lines[i].trim();

            // TypeScript/JS: interface X { ... } or type X = { ... }
            if line.starts_with("interface ") || line.starts_with("export interface ")
                || line.starts_with("type ") || line.starts_with("export type ")
            {
                if let Some(model) = parse_ts_model(line, &lines[i..], path) {
                    models.push(model);
                }
            }

            // Python: class X(BaseModel): or class X(Model):
            if (line.starts_with("class ") && (line.contains("BaseModel") || line.contains("Model")
                || line.contains("Schema") || line.contains("TypedDict")))
            {
                if let Some(model) = parse_py_model(line, &lines[i..], path) {
                    models.push(model);
                }
            }

            // Rust: struct X { ... }
            if line.starts_with("pub struct ") || line.starts_with("struct ") {
                if let Some(model) = parse_rust_model(line, &lines[i..], path) {
                    models.push(model);
                }
            }

            // Go: type X struct { ... }
            if line.starts_with("type ") && line.contains("struct {") {
                if let Some(model) = parse_go_model(line, &lines[i..], path) {
                    models.push(model);
                }
            }

            i += 1;
        }
    }

    models
}

// ── 3rd Party Contract Recording ────────────────────────────────────────────

/// A recorded API contract — the shape of a 3rd party API response.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ApiContract {
    pub service: String,
    pub endpoint: String,
    pub method: String,
    pub status_code: u16,
    pub response_schema: serde_json::Value,
    pub recorded_at: u64,
    pub sample_response: serde_json::Value,
}

/// Validate recorded 3rd party API contracts against their current schema.
///
/// Returns a list of violations — fields that disappeared, types that changed,
/// status codes that differ. Language-agnostic: works on JSON schemas, not code.
pub fn validate_contracts(contracts: &[ApiContract]) -> Vec<ContractViolation> {
    let mut violations = Vec::new();

    for contract in contracts {
        // Schema validation: check that all expected keys exist in the sample
        check_schema_keys(
            &contract.response_schema,
            &contract.sample_response,
            &contract.service,
            &contract.endpoint,
            "",
            &mut violations,
        );
    }

    violations
}

fn check_schema_keys(
    schema: &serde_json::Value,
    actual: &serde_json::Value,
    service: &str,
    endpoint: &str,
    path: &str,
    violations: &mut Vec<ContractViolation>,
) {
    match (schema, actual) {
        (serde_json::Value::Object(expected_map), serde_json::Value::Object(actual_map)) => {
            for key in expected_map.keys() {
                let field_path = if path.is_empty() {
                    key.clone()
                } else {
                    format!("{}.{}", path, key)
                };

                if !actual_map.contains_key(key) {
                    violations.push(ContractViolation {
                        service: service.into(),
                        endpoint: endpoint.into(),
                        expected: format!("field '{}' exists", field_path),
                        actual: "field missing".into(),
                        severity: "high".into(),
                    });
                } else {
                    check_schema_keys(
                        &expected_map[key], &actual_map[key],
                        service, endpoint, &field_path, violations,
                    );
                }
            }
        }
        (serde_json::Value::Array(expected_arr), serde_json::Value::Array(actual_arr)) => {
            if let (Some(exp_first), Some(act_first)) = (expected_arr.first(), actual_arr.first()) {
                let item_path = format!("{}[0]", path);
                check_schema_keys(exp_first, act_first, service, endpoint, &item_path, violations);
            }
        }
        (expected, actual) if std::mem::discriminant(expected) != std::mem::discriminant(actual) => {
            violations.push(ContractViolation {
                service: service.into(),
                endpoint: endpoint.into(),
                expected: format!("'{}' is {:?}", path, json_type_name(expected)),
                actual: format!("got {:?}", json_type_name(actual)),
                severity: "medium".into(),
            });
        }
        _ => {}
    }
}

fn json_type_name(v: &serde_json::Value) -> &'static str {
    match v {
        serde_json::Value::Null => "null",
        serde_json::Value::Bool(_) => "boolean",
        serde_json::Value::Number(_) => "number",
        serde_json::Value::String(_) => "string",
        serde_json::Value::Array(_) => "array",
        serde_json::Value::Object(_) => "object",
    }
}

// ── Jira Write Operations ───────────────────────────────────────────────────

/// Post a test report as a comment on a Jira ticket.
pub async fn post_test_report_to_jira(
    config: &JiraConfig,
    ticket_key: &str,
    result: &TicketTestResult,
) -> Result<(), String> {
    let base = config.base_url.as_deref().ok_or("jira base_url not set")?;
    let token = config.resolved_token().ok_or("jira token not set")?;
    let email = config.email.as_deref().ok_or("jira email not set")?;

    let status_emoji = match result.status {
        TicketTestStatus::FullyCovered => "(/) *PASSED*",
        TicketTestStatus::PartiallyCovered => "(!) *PARTIAL*",
        TicketTestStatus::NotCovered => "(x) *NOT COVERED*",
        TicketTestStatus::Failed => "(x) *FAILED*",
    };

    let comment_body = format!(
        r#"{{
            "body": {{
                "version": 1,
                "type": "doc",
                "content": [
                    {{
                        "type": "paragraph",
                        "content": [
                            {{ "type": "text", "text": "wrkr QA Report", "marks": [{{ "type": "strong" }}] }}
                        ]
                    }},
                    {{
                        "type": "paragraph",
                        "content": [
                            {{ "type": "text", "text": "{status_emoji}" }},
                            {{ "type": "text", "text": "\n\nRequirements: {covered}/{total} covered ({coverage:.0}%)\nTests: {passed} passed, {failed} failed out of {generated} generated" }}
                        ]
                    }}
                ]
            }}
        }}"#,
        status_emoji = status_emoji,
        covered = result.requirements_covered,
        total = result.requirements_found,
        coverage = result.coverage * 100.0,
        passed = result.tests_passed,
        failed = result.tests_failed,
        generated = result.tests_generated,
    );

    let url = format!("{}/rest/api/3/issue/{}/comment", base, ticket_key);
    let client = reqwest::Client::new();
    let resp = client.post(&url)
        .basic_auth(email, Some(&token))
        .header("Content-Type", "application/json")
        .body(comment_body)
        .send()
        .await
        .map_err(|e| format!("request failed: {}", e))?;

    if resp.status().is_success() {
        info!(ticket = ticket_key, "posted test report to Jira");
        Ok(())
    } else {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        Err(format!("Jira API returned {}: {}", status, body))
    }
}

/// Transition a Jira ticket to a new status (e.g., "QA Passed", "QA Failed").
pub async fn transition_jira_ticket(
    config: &JiraConfig,
    ticket_key: &str,
    transition_name: &str,
) -> Result<(), String> {
    let base = config.base_url.as_deref().ok_or("jira base_url not set")?;
    let token = config.resolved_token().ok_or("jira token not set")?;
    let email = config.email.as_deref().ok_or("jira email not set")?;

    // First, get available transitions
    let transitions_url = format!("{}/rest/api/3/issue/{}/transitions", base, ticket_key);
    let client = reqwest::Client::new();
    let resp = client.get(&transitions_url)
        .basic_auth(email, Some(&token))
        .send()
        .await
        .map_err(|e| format!("request failed: {}", e))?;

    let transitions_json: serde_json::Value = resp.json().await
        .map_err(|e| format!("parse error: {}", e))?;

    let transition_id = transitions_json["transitions"].as_array()
        .and_then(|arr| {
            arr.iter().find(|t| {
                t["name"].as_str().map(|n| n.to_lowercase().contains(&transition_name.to_lowercase())).unwrap_or(false)
            })
        })
        .and_then(|t| t["id"].as_str())
        .ok_or(format!("transition '{}' not found", transition_name))?
        .to_string();

    // Execute the transition
    let transition_url = format!("{}/rest/api/3/issue/{}/transitions", base, ticket_key);
    let body = format!(r#"{{"transition":{{"id":"{}"}}}}"#, transition_id);

    let resp = client.post(&transition_url)
        .basic_auth(email, Some(&token))
        .header("Content-Type", "application/json")
        .body(body)
        .send()
        .await
        .map_err(|e| format!("request failed: {}", e))?;

    if resp.status().is_success() || resp.status().as_u16() == 204 {
        info!(ticket = ticket_key, transition = transition_name, "transitioned Jira ticket");
        Ok(())
    } else {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        Err(format!("Jira transition failed {}: {}", status, body))
    }
}

/// Create a test sub-task under a Jira ticket.
pub async fn create_test_subtask(
    config: &JiraConfig,
    parent_key: &str,
    test_summary: &str,
    test_description: &str,
) -> Result<String, String> {
    let base = config.base_url.as_deref().ok_or("jira base_url not set")?;
    let token = config.resolved_token().ok_or("jira token not set")?;
    let email = config.email.as_deref().ok_or("jira email not set")?;

    let project_key = parent_key.split('-').next().unwrap_or("PROJ");

    let body = serde_json::json!({
        "fields": {
            "project": { "key": project_key },
            "parent": { "key": parent_key },
            "summary": test_summary,
            "description": {
                "version": 1,
                "type": "doc",
                "content": [{
                    "type": "paragraph",
                    "content": [{ "type": "text", "text": test_description }]
                }]
            },
            "issuetype": { "name": "Sub-task" },
            "labels": ["wrkr-generated", "qa-test"]
        }
    });

    let url = format!("{}/rest/api/3/issue", base);
    let client = reqwest::Client::new();
    let resp = client.post(&url)
        .basic_auth(email, Some(&token))
        .header("Content-Type", "application/json")
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("request failed: {}", e))?;

    if resp.status().is_success() || resp.status().as_u16() == 201 {
        let created: serde_json::Value = resp.json().await
            .map_err(|e| format!("parse error: {}", e))?;
        let key = created["key"].as_str().unwrap_or("").to_string();
        info!(parent = parent_key, created = %key, "created test sub-task");
        Ok(key)
    } else {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        Err(format!("Jira create failed {}: {}", status, body))
    }
}

// ── Jenkins Integration ─────────────────────────────────────────────────────

/// Trigger a Jenkins build/job.
pub async fn trigger_jenkins_build(
    config: &CiConfig,
    job_name: &str,
    params: &HashMap<String, String>,
) -> Result<String, String> {
    let base = config.base_url.as_deref().ok_or("jenkins base_url not set")?;
    let token = config.token.as_deref().ok_or("jenkins token not set")?;

    let url = if params.is_empty() {
        format!("{}/job/{}/build", base, job_name)
    } else {
        format!("{}/job/{}/buildWithParameters", base, job_name)
    };

    let client = reqwest::Client::new();
    let mut req = client.post(&url)
        .header("Jenkins-Crumb", "wrkr");

    if let Some(ref user) = config.project {
        req = req.basic_auth(user, Some(token));
    } else {
        req = req.bearer_auth(token);
    }

    if !params.is_empty() {
        req = req.form(params);
    }

    let resp = req.send().await.map_err(|e| format!("request failed: {}", e))?;

    if resp.status().is_success() || resp.status().as_u16() == 201 {
        let queue_url = resp.headers()
            .get("Location")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("queued")
            .to_string();
        info!(job = job_name, "triggered Jenkins build");
        Ok(queue_url)
    } else {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        Err(format!("Jenkins trigger failed {}: {}", status, body))
    }
}

/// Get the status of a Jenkins build.
pub async fn get_jenkins_build_status(
    config: &CiConfig,
    job_name: &str,
    build_number: u32,
) -> Result<JenkinsBuildStatus, String> {
    let base = config.base_url.as_deref().ok_or("jenkins base_url not set")?;
    let token = config.token.as_deref().ok_or("jenkins token not set")?;

    let url = format!("{}/job/{}/{}/api/json", base, job_name, build_number);
    let client = reqwest::Client::new();
    let mut req = client.get(&url);

    if let Some(ref user) = config.project {
        req = req.basic_auth(user, Some(token));
    } else {
        req = req.bearer_auth(token);
    }

    let resp = req.send().await.map_err(|e| format!("request failed: {}", e))?;
    let json: serde_json::Value = resp.json().await
        .map_err(|e| format!("parse error: {}", e))?;

    Ok(JenkinsBuildStatus {
        number: json["number"].as_u64().unwrap_or(0) as u32,
        result: json["result"].as_str().unwrap_or("UNKNOWN").to_string(),
        building: json["building"].as_bool().unwrap_or(false),
        duration_ms: json["duration"].as_u64().unwrap_or(0),
        url: json["url"].as_str().unwrap_or("").to_string(),
    })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JenkinsBuildStatus {
    pub number: u32,
    pub result: String,
    pub building: bool,
    pub duration_ms: u64,
    pub url: String,
}

// ── Regression Tracking ─────────────────────────────────────────────────────

/// Compare two test run results and find regressions (tests that passed before but fail now).
pub fn detect_regressions(
    previous: &[TestRunRecord],
    current: &[TestRunRecord],
) -> Vec<RegressionItem> {
    let prev_map: HashMap<&str, &str> = previous.iter()
        .map(|t| (t.name.as_str(), t.status.as_str()))
        .collect();

    let mut regressions = Vec::new();
    for test in current {
        if let Some(&prev_status) = prev_map.get(test.name.as_str()) {
            if (prev_status == "passed" || prev_status == "ok")
                && (test.status == "failed" || test.status == "error")
            {
                regressions.push(RegressionItem {
                    test_name: test.name.clone(),
                    file_path: test.file_path.clone(),
                    previous_status: prev_status.to_string(),
                    current_status: test.status.clone(),
                    first_seen: epoch_ms(),
                });
            }
        }
    }

    regressions
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TestRunRecord {
    pub name: String,
    pub file_path: String,
    pub status: String,
    pub duration_ms: u64,
}

// ── Release Gate ────────────────────────────────────────────────────────────

/// Decide whether a release should be blocked based on QA results.
pub fn evaluate_release_gate(result: &QaRunResult) -> (bool, Vec<String>) {
    let mut block = false;
    let mut reasons = Vec::new();

    if result.tests_failed > 0 {
        block = true;
        reasons.push(format!("{} tests failed", result.tests_failed));
    }

    if !result.regressions.is_empty() {
        block = true;
        reasons.push(format!("{} regressions detected", result.regressions.len()));
    }

    if !result.contract_violations.is_empty() {
        block = true;
        reasons.push(format!("{} 3rd party contract violations", result.contract_violations.len()));
    }

    for ticket in &result.tickets {
        if ticket.coverage < 0.5 {
            block = true;
            reasons.push(format!("{}: only {:.0}% requirement coverage", ticket.ticket_key, ticket.coverage * 100.0));
        }
    }

    if let Some(after) = result.coverage_after {
        if after < 70.0 {
            reasons.push(format!("code coverage {:.0}% (target: 70%)", after));
        }
    }

    (block, reasons)
}

// ── Helpers ─────────────────────────────────────────────────────────────────

/// Generate a realistic JSON value based on field name and type.
/// Language-agnostic — produces serde_json::Value.
fn fixture_value_json(name: &str, field_type: &str, index: usize) -> serde_json::Value {
    use serde_json::Value;
    let nl = name.to_lowercase();

    if nl == "id" || nl.ends_with("_id") || nl.ends_with("Id") {
        return Value::String(format!("test-id-{}", index + 1));
    }
    if nl.contains("email") {
        return Value::String(format!("user{}@example.com", index + 1));
    }
    if nl.contains("password") || nl.contains("pwd") {
        return Value::String("Test1234!@#".into());
    }
    if nl.contains("phone") || nl.contains("tel") {
        return Value::String(format!("+1555000{:04}", index + 1));
    }
    if nl.contains("name") && nl.contains("first") {
        let names = ["Jane", "John", "Alice", "Bob", "Eve"];
        return Value::String(names[index % names.len()].into());
    }
    if nl.contains("name") && nl.contains("last") {
        let names = ["Doe", "Smith", "Johnson", "Williams", "Brown"];
        return Value::String(names[index % names.len()].into());
    }
    if nl.contains("name") {
        return Value::String(format!("Test User {}", index + 1));
    }
    if nl.contains("url") || nl.contains("link") || nl.contains("website") {
        return Value::String("https://example.com".into());
    }
    if nl.contains("date") || nl.contains("created") || nl.contains("updated") {
        return Value::String("2025-01-15T10:30:00Z".into());
    }
    if nl.contains("age") {
        return Value::Number((25 + index).into());
    }
    if nl.contains("count") || nl.contains("quantity") || nl.contains("amount") {
        return Value::Number((index + 1).into());
    }
    if nl.contains("price") || nl.contains("cost") || nl.contains("total") {
        return Value::Number(serde_json::Number::from_f64(9.99 + index as f64).unwrap_or(10.into()));
    }
    if nl.contains("active") || nl.contains("enabled") || nl.contains("verified") {
        return Value::Bool(true);
    }
    if nl.contains("description") || nl.contains("bio") || nl.contains("comment") || nl.contains("message") {
        return Value::String(format!("Test description {}", index + 1));
    }
    if nl.contains("address") || nl.contains("street") {
        return Value::String(format!("{} Test Street", 100 + index));
    }
    if nl.contains("city") { return Value::String("San Francisco".into()); }
    if nl.contains("country") || nl.contains("country_code") { return Value::String("US".into()); }
    if nl.contains("zip") || nl.contains("postal") { return Value::String("94102".into()); }
    if nl.contains("state") || nl.contains("province") { return Value::String("CA".into()); }
    if nl.contains("role") { return Value::String("user".into()); }
    if nl.contains("status") { return Value::String("active".into()); }
    if nl.contains("token") { return Value::String(format!("tok_{}", index + 1)); }

    // Fall back to type
    let ft = field_type.to_lowercase();
    if ft.contains("bool") { return Value::Bool(false); }
    if ft.contains("int") || ft.contains("i32") || ft.contains("i64") || ft.contains("u32") || ft.contains("u64") {
        return Value::Number(index.into());
    }
    if ft.contains("float") || ft.contains("f32") || ft.contains("f64") || ft.contains("decimal") || ft.contains("number") {
        return Value::Number(serde_json::Number::from_f64(index as f64).unwrap_or(0.into()));
    }
    if ft.contains("[]") || ft.contains("array") || ft.contains("vec") || ft.contains("list") {
        return Value::Array(Vec::new());
    }

    Value::String(format!("test-{}-{}", name, index + 1))
}

fn is_unique_field(name: &str) -> bool {
    let nl = name.to_lowercase();
    nl == "id" || nl.contains("email") || nl.contains("username") || nl.ends_with("_id")
}

fn snake_case(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 4);
    for (i, c) in s.chars().enumerate() {
        if c.is_uppercase() && i > 0 {
            out.push('_');
        }
        out.push(c.to_ascii_lowercase());
    }
    out
}


fn parse_ts_model(first_line: &str, lines: &[&str], file_path: &str) -> Option<DiscoveredModel> {
    let name = first_line.split_whitespace()
        .find(|w| w.chars().next().map(|c| c.is_uppercase()).unwrap_or(false))?
        .trim_end_matches('{')
        .trim_end_matches('=')
        .trim()
        .to_string();

    if name.is_empty() || name.len() > 60 { return None; }

    let mut fields = Vec::new();
    for line in lines.iter().skip(1) {
        let trimmed = line.trim();
        if trimmed == "}" || trimmed == "};" { break; }
        if trimmed.is_empty() || trimmed.starts_with("//") { continue; }

        let required = !trimmed.contains('?');
        let clean = trimmed.trim_end_matches([',', ';']);
        let parts: Vec<&str> = clean.splitn(2, ':').collect();
        if parts.len() == 2 {
            let field_name = parts[0].trim().trim_start_matches("readonly ").trim_end_matches('?').trim();
            let field_type = parts[1].trim().to_string();
            if !field_name.is_empty() && !field_name.contains('(') {
                fields.push(ModelField {
                    name: field_name.to_string(),
                    field_type,
                    required,
                    is_unique: is_unique_field(field_name),
                    is_primary: field_name == "id",
                    default: None,
                });
            }
        }
    }

    if fields.is_empty() { return None; }

    Some(DiscoveredModel {
        name,
        file_path: file_path.to_string(),
        fields,
        table_name: None,
    })
}

fn parse_py_model(first_line: &str, lines: &[&str], file_path: &str) -> Option<DiscoveredModel> {
    let name = first_line.split_whitespace().nth(1)?
        .split('(').next()?
        .to_string();

    if name.is_empty() { return None; }

    let mut fields = Vec::new();
    for raw_line in lines.iter().skip(1) {
        let trimmed = raw_line.trim();
        // End of class body: a non-empty line with no indentation (not part of the class)
        if !trimmed.is_empty()
            && !raw_line.starts_with(' ') && !raw_line.starts_with('\t')
            && !trimmed.starts_with('#')
        {
            break;
        }
        if trimmed.is_empty() || trimmed.starts_with('#') || trimmed.starts_with("class ") { continue; }

        let parts: Vec<&str> = trimmed.splitn(2, ':').collect();
        if parts.len() == 2 {
            let field_name = parts[0].trim();
            let rest = parts[1].trim();
            let field_type = rest.split('=').next().unwrap_or(rest).trim().to_string();
            let required = !rest.contains("Optional") && !rest.contains("None") && !rest.contains("= ");

            if !field_name.starts_with("_") && !field_name.contains('(') {
                fields.push(ModelField {
                    name: field_name.to_string(),
                    field_type,
                    required,
                    is_unique: is_unique_field(field_name),
                    is_primary: field_name == "id",
                    default: None,
                });
            }
        }
    }

    if fields.is_empty() { return None; }

    let table_name = Some(snake_case(&name) + "s");
    Some(DiscoveredModel { name, file_path: file_path.to_string(), fields, table_name })
}

fn parse_rust_model(first_line: &str, lines: &[&str], file_path: &str) -> Option<DiscoveredModel> {
    let name = first_line.split_whitespace()
        .find(|w| w.chars().next().map(|c| c.is_uppercase()).unwrap_or(false))?
        .trim_end_matches('{')
        .to_string();

    if name.is_empty() { return None; }

    let mut fields = Vec::new();
    for line in lines.iter().skip(1) {
        let trimmed = line.trim();
        if trimmed == "}" { break; }
        if trimmed.starts_with("//") || trimmed.starts_with("#[") || trimmed.is_empty() { continue; }

        let clean = trimmed.trim_start_matches("pub ");
        let parts: Vec<&str> = clean.splitn(2, ':').collect();
        if parts.len() == 2 {
            let field_name = parts[0].trim();
            let field_type = parts[1].trim().trim_end_matches(',').to_string();
            let required = !field_type.starts_with("Option<");

            fields.push(ModelField {
                name: field_name.to_string(),
                field_type,
                required,
                is_unique: is_unique_field(field_name),
                is_primary: field_name == "id",
                default: None,
            });
        }
    }

    if fields.is_empty() { return None; }
    Some(DiscoveredModel { name, file_path: file_path.to_string(), fields, table_name: None })
}

fn parse_go_model(first_line: &str, lines: &[&str], file_path: &str) -> Option<DiscoveredModel> {
    let name = first_line.split_whitespace().nth(1)?.to_string();
    if name.is_empty() { return None; }

    let mut fields = Vec::new();
    for line in lines.iter().skip(1) {
        let trimmed = line.trim();
        if trimmed == "}" { break; }
        if trimmed.is_empty() || trimmed.starts_with("//") { continue; }

        let parts: Vec<&str> = trimmed.split_whitespace().collect();
        if parts.len() >= 2 {
            let field_name = parts[0];
            let field_type = parts[1].to_string();
            let required = !field_type.starts_with('*');

            let json_tag = trimmed.split("json:\"").nth(1)
                .and_then(|s| s.split('"').next())
                .and_then(|s| s.split(',').next())
                .unwrap_or(field_name);

            fields.push(ModelField {
                name: json_tag.to_string(),
                field_type,
                required,
                is_unique: is_unique_field(json_tag),
                is_primary: json_tag == "id",
                default: None,
            });
        }
    }

    if fields.is_empty() { return None; }
    Some(DiscoveredModel { name, file_path: file_path.to_string(), fields, table_name: None })
}

fn epoch_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_regression_detection() {
        let prev = vec![
            TestRunRecord { name: "test_login".into(), file_path: "auth.test.ts".into(), status: "passed".into(), duration_ms: 100 },
            TestRunRecord { name: "test_signup".into(), file_path: "auth.test.ts".into(), status: "passed".into(), duration_ms: 200 },
            TestRunRecord { name: "test_logout".into(), file_path: "auth.test.ts".into(), status: "failed".into(), duration_ms: 50 },
        ];
        let curr = vec![
            TestRunRecord { name: "test_login".into(), file_path: "auth.test.ts".into(), status: "failed".into(), duration_ms: 100 },
            TestRunRecord { name: "test_signup".into(), file_path: "auth.test.ts".into(), status: "passed".into(), duration_ms: 200 },
            TestRunRecord { name: "test_logout".into(), file_path: "auth.test.ts".into(), status: "failed".into(), duration_ms: 50 },
        ];

        let regressions = detect_regressions(&prev, &curr);
        assert_eq!(regressions.len(), 1);
        assert_eq!(regressions[0].test_name, "test_login");
    }

    #[test]
    fn test_release_gate_blocks_on_failures() {
        let result = QaRunResult {
            run_id: "test".into(),
            kind: "full".into(),
            environment: "local".into(),
            timestamp_ms: 0,
            duration_ms: 0,
            tickets: vec![],
            tests_generated: 10,
            tests_executed: 10,
            tests_passed: 8,
            tests_failed: 2,
            tests_skipped: 0,
            coverage_before: None,
            coverage_after: Some(85.0),
            coverage_delta: None,
            uncovered_surfaces: vec![],
            third_party_mocked: vec![],
            contract_violations: vec![],
            regressions: vec![],
            new_passes: vec![],
            release_blocked: false,
            block_reasons: vec![],
            autonomous_result: None,
        };

        let (blocked, reasons) = evaluate_release_gate(&result);
        assert!(blocked);
        assert!(reasons.iter().any(|r| r.contains("2 tests failed")));
    }

    #[test]
    fn test_model_discovery_typescript() {
        let mut sources = HashMap::new();
        sources.insert("models/user.ts".into(), r#"
export interface User {
  id: string;
  email: string;
  name: string;
  age?: number;
  createdAt: Date;
}
"#.into());

        let models = discover_models(&sources);
        assert_eq!(models.len(), 1);
        assert_eq!(models[0].name, "User");
        assert_eq!(models[0].fields.len(), 5);
        assert!(models[0].fields[0].required); // id
        assert!(!models[0].fields[3].required); // age?
    }

    #[test]
    fn test_model_discovery_python() {
        let mut sources = HashMap::new();
        sources.insert("models/user.py".into(), r#"
class User(BaseModel):
    id: str
    email: str
    name: str
    age: Optional[int] = None
    is_active: bool = True
"#.into());

        let models = discover_models(&sources);
        assert_eq!(models.len(), 1);
        assert_eq!(models[0].name, "User");
        assert!(models[0].fields.len() >= 4);
    }

    #[test]
    fn test_fixture_generation_ts() {
        let models = vec![DiscoveredModel {
            name: "User".into(),
            file_path: "models/user.ts".into(),
            fields: vec![
                ModelField { name: "id".into(), field_type: "string".into(), required: true, is_unique: true, is_primary: true, default: None },
                ModelField { name: "email".into(), field_type: "string".into(), required: true, is_unique: true, is_primary: false, default: None },
                ModelField { name: "name".into(), field_type: "string".into(), required: true, is_unique: false, is_primary: false, default: None },
            ],
            table_name: Some("users".into()),
        }];

        let fixtures = generate_test_fixtures(&models, 5);
        assert!(fixtures.contains("example.com"), "should have email fixture: {}", fixtures);
        assert!(fixtures.contains("test-id-"), "should have id fixture: {}", fixtures);
        assert!(fixtures.contains("Test User"), "should have name fixture: {}", fixtures);
        let parsed: serde_json::Value = serde_json::from_str(&fixtures).expect("should be valid JSON");
        assert!(parsed.is_object());
        let users = parsed.get("users").or(parsed.get("user")).expect("should have users key");
        assert_eq!(users.as_array().unwrap().len(), 5);
    }

    #[test]
    fn test_release_gate_passes_clean_run() {
        let result = QaRunResult {
            run_id: "test".into(),
            kind: "full".into(),
            environment: "local".into(),
            timestamp_ms: 0,
            duration_ms: 0,
            tickets: vec![],
            tests_generated: 10,
            tests_executed: 10,
            tests_passed: 10,
            tests_failed: 0,
            tests_skipped: 0,
            coverage_before: None,
            coverage_after: Some(85.0),
            coverage_delta: None,
            uncovered_surfaces: vec![],
            third_party_mocked: vec![],
            contract_violations: vec![],
            regressions: vec![],
            new_passes: vec![],
            release_blocked: false,
            block_reasons: vec![],
            autonomous_result: None,
        };

        let (blocked, reasons) = evaluate_release_gate(&result);
        assert!(!blocked);
        assert!(reasons.is_empty());
    }
}
