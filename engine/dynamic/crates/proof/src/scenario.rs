//! TestScenario IR — universal intermediate representation for ALL test types in wrkr.
//!
//! Every generator produces scenarios; every interpreter consumes them.
//! Framework-agnostic: describes *what* to test and *what to expect*.

use serde::{Deserialize, Serialize};

// ── Test types (15) ──

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum TestType {
    Unit,
    Contract,
    EdgeCase,
    API,
    UI,
    Integration,
    Regression,
    Property,
    MutationKiller,
    Security,
    Accessibility,
    Visual,
    Performance,
    Smoke,
    Config,
}

// ── ScenarioValue: all literal types ──

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub enum ScenarioValue {
    Int(i64),
    UInt(u64),
    Float(f64),
    String(String),
    Bool(bool),
    Null,
    Array(Vec<ScenarioValue>),
    Object(std::collections::HashMap<String, ScenarioValue>),
    /// Expression string (e.g. "x + 1", "JSON.parse(...)")
    Expression(String),
}

// ── Expectation: what we expect from a step ──

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub enum Expectation {
    /// Returns a specific value
    ReturnsValue(ScenarioValue),
    /// Throws an error (optionally matching type/message)
    Throws { message: Option<String>, type_name: Option<String> },
    /// Result::Ok or Result::Err
    ReturnsOk(Option<ScenarioValue>),
    ReturnsErr(Option<ScenarioValue>),
    /// Property-based check (e.g. forall x, f(x) >= 0)
    PropertyCheck { property: String, description: Option<String> },
    /// Does not panic
    DoesNotPanic,
    /// Matches a snapshot (visual, output, etc.)
    MatchesSnapshot { snapshot_id: String, kind: SnapshotKind },
    /// HTTP status code (for API tests)
    StatusCode(u16),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum SnapshotKind {
    Visual,
    Output,
    Json,
}

/// HTTP-specific expectation (status, headers, body).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HttpExpectation {
    pub status_code: Option<u16>,
    pub headers: Option<std::collections::HashMap<String, String>>,
    pub body_matches: Option<ScenarioValue>,
}

// ── Browser actions ──

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub enum BrowserAction {
    Navigate { url: String },
    Click { selector: String },
    Fill { selector: String, value: String },
    Hover { selector: String },
    Screenshot { name: Option<String> },
    CheckA11y { rules: Option<Vec<String>> },
}

// ── ScenarioStep: function calls, HTTP, browser, assertions, waits, DB, setup/teardown ──

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub enum ScenarioStep {
    /// Call a function with args
    FunctionCall {
        name: String,
        args: Vec<ScenarioValue>,
        expectation: Option<Expectation>,
    },
    /// HTTP request
    HttpRequest {
        method: String,
        url: String,
        headers: Option<std::collections::HashMap<String, String>>,
        body: Option<ScenarioValue>,
        expectation: Option<HttpExpectation>,
    },
    /// Browser action (navigate, click, fill, etc.)
    Browser(BrowserAction),
    /// Assertion (generic)
    Assert { expression: String, expectation: Expectation },
    /// Wait for condition
    Wait {
        condition: WaitCondition,
        timeout_ms: Option<u64>,
    },
    /// Database operation
    DbOperation {
        op: DbOpKind,
        table: Option<String>,
        query: Option<String>,
        data: Option<ScenarioValue>,
    },
    /// Setup step (fixture, mock, etc.)
    Setup(SetupStep),
    /// Teardown step
    Teardown(TeardownStep),
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum WaitCondition {
    Timeout,
    Selector(String),
    NetworkIdle,
    UrlContains(String),
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum DbOpKind {
    Insert,
    Update,
    Delete,
    Query,
    Truncate,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub enum SetupStep {
    Fixture { name: String, data: Option<ScenarioValue> },
    Mock { target: String, response: ScenarioValue },
    ServerStart { command: String, port: Option<u16> },
    DbSeed { table: String, data: ScenarioValue },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub enum TeardownStep {
    ServerStop,
    DbClean { table: Option<String> },
    MockRestore { target: String },
}

// ── TargetInfo: what's being tested ──

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TargetInfo {
    pub kind: TargetKind,
    pub name: String,
    pub file_path: Option<String>,
    pub line: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum TargetKind {
    Function,
    Route,
    Component,
}

// ── ScenarioMeta: provenance ──

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ScenarioMeta {
    pub generator: Option<String>,
    pub confidence: Option<f64>,
    pub tags: Vec<String>,
}

// ── TestScenario: the root IR ──

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TestScenario {
    pub name: String,
    pub test_type: TestType,
    pub target: Option<TargetInfo>,
    pub steps: Vec<ScenarioStep>,
    pub meta: Option<ScenarioMeta>,
}

// ── Bridge: from GeneratedTest (best-effort parse) ──

/// Parse a GeneratedTest back into TestScenarios (best-effort).
/// Extracts test structure from source code by heuristics.
pub fn from_generated_test(test: &crate::testgen::GeneratedTest) -> Vec<TestScenario> {
    let mut scenarios = Vec::new();
    let test_type = infer_test_type_from_path(&test.file_path);

    // Infer language-specific test function patterns
    let test_names = extract_test_names(&test.content, test.lang);

    for (_i, name) in test_names.iter().enumerate() {
        scenarios.push(TestScenario {
            name: name.clone(),
            test_type,
            target: infer_target_from_content(&test.content, name),
            steps: vec![], // Best-effort: we don't parse full AST for steps
            meta: Some(ScenarioMeta {
                generator: Some("from_generated_test".to_string()),
                confidence: Some(0.5),
                tags: vec!["parsed".to_string()],
            }),
        });
    }

    // If no test names found, create one placeholder
    if scenarios.is_empty() {
        scenarios.push(TestScenario {
            name: format!("unknown_test_{}", test.test_count),
            test_type,
            target: None,
            steps: vec![],
            meta: Some(ScenarioMeta {
                generator: Some("from_generated_test".to_string()),
                confidence: Some(0.3),
                tags: vec!["parsed".to_string(), "fallback".to_string()],
            }),
        });
    }

    scenarios
}

fn infer_test_type_from_path(path: &str) -> TestType {
    let path_lower = path.to_lowercase();
    if path_lower.contains("integration") || path_lower.contains("e2e") {
        TestType::Integration
    } else if path_lower.contains("api") || path_lower.contains("http") {
        TestType::API
    } else if path_lower.contains("ui") || path_lower.contains("component") {
        TestType::UI
    } else if path_lower.contains("contract") {
        TestType::Contract
    } else if path_lower.contains("security") {
        TestType::Security
    } else if path_lower.contains("a11y") || path_lower.contains("accessibility") {
        TestType::Accessibility
    } else if path_lower.contains("visual") || path_lower.contains("screenshot") {
        TestType::Visual
    } else if path_lower.contains("perf") || path_lower.contains("benchmark") {
        TestType::Performance
    } else if path_lower.contains("smoke") {
        TestType::Smoke
    } else {
        TestType::Unit
    }
}

fn extract_test_names(content: &str, lang: wrkr_parser::Language) -> Vec<String> {
    let mut names = Vec::new();
    match lang {
        wrkr_parser::Language::Rust => {
            let re = match regex::Regex::new(r"#\[test\]\s*(?:#\[ignore\])?\s*fn\s+(\w+)") {
                Ok(r) => r,
                Err(_) => return names,
            };
            for cap in re.captures_iter(content) {
                if let Some(m) = cap.get(1) {
                    names.push(m.as_str().to_string());
                }
            }
        }
        wrkr_parser::Language::Python => {
            let re = match regex::Regex::new(r"def\s+(test_\w+)\s*\(") {
                Ok(r) => r,
                Err(_) => return names,
            };
            for cap in re.captures_iter(content) {
                if let Some(m) = cap.get(1) {
                    names.push(m.as_str().to_string());
                }
            }
        }
        wrkr_parser::Language::TypeScript | wrkr_parser::Language::Tsx => {
            // Match it('...') or test("...") or it(`...`)
            let re = match regex::Regex::new(r#"(?:it|test)\s*\(\s*["']([^"']+)["']"#) {
                Ok(r) => r,
                Err(_) => return names,
            };
            for cap in re.captures_iter(content) {
                if let Some(m) = cap.get(1) {
                    names.push(sanitize_test_name(m.as_str()));
                }
            }
        }
        _ => {}
    }
    names
}

fn sanitize_test_name(s: &str) -> String {
    s.chars()
        .map(|c| if c.is_alphanumeric() || c == '_' { c } else { '_' })
        .collect()
}

fn infer_target_from_content(_content: &str, _test_name: &str) -> Option<TargetInfo> {
    // Best-effort: could parse for function/route/component references
    None
}

// ── Bridge: to GeneratedTest (placeholder) ──

/// Convert TestScenarios to GeneratedTest (placeholder implementation).
/// Delegates to interpreter when available; for now returns a stub.
pub fn to_generated_test(scenarios: &[TestScenario], lang: wrkr_parser::Language) -> crate::testgen::GeneratedTest {
    let ext = match lang {
        wrkr_parser::Language::Rust => "rs",
        wrkr_parser::Language::Python => "py",
        wrkr_parser::Language::TypeScript => "ts",
        wrkr_parser::Language::Tsx => "tsx",
        wrkr_parser::Language::Go => "go",
        wrkr_parser::Language::Java => "java",
        _ => "rs",
    };
    let file_path = format!("generated_tests.{}", ext);
    let content = format!(
        "// Placeholder: {} scenario(s) — interpreter not yet implemented\n",
        scenarios.len()
    );

    crate::testgen::GeneratedTest {
        file_path,
        content,
        lang,
        test_count: scenarios.len(),
        covers_crashes: false,
    }
}
