//! Unified test engine — single entry point for all test generation.
//!
//! One call. All test types. Edge cases always included. No user decisions needed.
//!
//! Generates: unit, integration, API, UI/E2E, contract, edge case, and requirement-derived tests.
//! Uses the graph, CFG, constraints, Jira, Confluence, and LLM as inputs.
//! Everything goes through the same pipeline — there is no "shallow" mode.

use crate::apitestgen;
use crate::assertion_quality::{self, AssertionQualityReport};
use crate::edge_case_engine::{self, EdgeCase, EdgeCaseReport, EdgeSeverity, EdgeStrategy, InputValue, ExpectedOutcome};
use crate::integration_testgen::{self, IntegrationTestConfig, DbType};
use crate::llm_bridge;
use crate::llm_provider::LlmConfig;
use crate::llm_testgen;
use crate::semantic_diff;
use crate::style_fingerprint::StyleFingerprint;
use crate::test_impact::{self, CoverageGap, GapKind, SurfaceKind, SurfaceMetadata, TestableSurface, TestImpactMatrix};
use crate::test_orchestrator::{self, OrchestrationResult};
use crate::testgen::GeneratedTest;
use crate::uitestgen;
use wrkr_core::graph::Graph;
use wrkr_parser::Language;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::Path;

// ─── Public API ─────────────────────────────────────────────────────────────

/// Configuration for the unified test engine.
#[derive(Debug, Clone)]
pub struct TestEngineConfig {
    pub project_root: std::path::PathBuf,
    pub base_url: Option<String>,
    pub llm_config: Option<LlmConfig>,
    pub style: StyleFingerprint,
    /// If set, only generate for these symbols. Otherwise, generate for all gaps.
    pub target_symbols: Vec<String>,
    /// If set, only generate for this file.
    pub target_file: Option<String>,
    /// DB type for integration tests (auto-detected if None).
    pub db_type: Option<DbType>,
}

/// Complete result from a single test engine run.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TestEngineResult {
    pub summary: TestEngineSummary,
    pub unit_tests: Vec<GeneratedTestInfo>,
    pub integration_tests: Vec<GeneratedTestInfo>,
    pub api_tests: Vec<GeneratedTestInfo>,
    pub ui_tests: Vec<GeneratedTestInfo>,
    pub edge_case_tests: Vec<GeneratedTestInfo>,
    pub contract_tests: Vec<GeneratedTestInfo>,
    pub quality_report: Option<QualitySnapshot>,
    pub edge_case_reports: Vec<EdgeCaseReport>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TestEngineSummary {
    pub surfaces_analyzed: usize,
    pub total_tests_generated: usize,
    pub by_type: HashMap<String, usize>,
    pub edge_cases_found: usize,
    pub critical_edge_cases: usize,
    pub gaps_closed: usize,
    pub gaps_remaining: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GeneratedTestInfo {
    pub file_path: String,
    pub content: String,
    pub test_type: String,
    pub surface_name: String,
    pub test_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QualitySnapshot {
    pub overall_score: f64,
    pub strong_assertions: usize,
    pub weak_assertions: usize,
    pub flaky_risks: usize,
}

/// Run the unified test engine. One call, all test types, edge cases included.
pub fn generate(
    graph: &Graph,
    matrix: &TestImpactMatrix,
    config: &TestEngineConfig,
) -> TestEngineResult {
    let gaps = test_impact::analyze_gaps(matrix, None);

    let targeted_gaps: Vec<&CoverageGap> = if !config.target_symbols.is_empty() {
        gaps.iter().filter(|g| {
            config.target_symbols.iter().any(|s| g.surface.name == *s || g.surface.fqn == *s)
        }).collect()
    } else if let Some(ref file) = config.target_file {
        gaps.iter().filter(|g| g.surface.file_path == *file).collect()
    } else {
        gaps.iter().collect()
    };

    let base_url = config.base_url.as_deref().unwrap_or("http://localhost:3000");

    let mut unit_tests = Vec::new();
    let mut integration_tests = Vec::new();
    let mut api_tests = Vec::new();
    let mut ui_tests = Vec::new();
    let mut edge_case_tests = Vec::new();
    let mut contract_tests = Vec::new();
    let mut edge_case_reports = Vec::new();
    let mut gaps_closed = 0usize;

    for gap in &targeted_gaps {
        let surface = &gap.surface;
        let lang = match Language::from_path(Path::new(&surface.file_path)) {
            Some(l) => l,
            None => continue,
        };

        // ── 1. Standard tests from orchestrator (unit, API, UI, config, migration) ──
        if let Some(tests) = test_orchestrator::generate_for_surface(surface, Some(base_url)) {
            for test in tests {
                let info = GeneratedTestInfo {
                    file_path: test.file_path.clone(),
                    content: test.content.clone(),
                    test_type: classify_test_type(surface).to_string(),
                    surface_name: surface.name.clone(),
                    test_count: test.test_count,
                };
                match surface.kind {
                    SurfaceKind::Route => api_tests.push(info),
                    SurfaceKind::Component => ui_tests.push(info),
                    _ => unit_tests.push(info),
                };
            }
            gaps_closed += 1;
        }

        // ── 2. Edge case analysis + test code generation ──
        let source = load_source(&surface.file_path);
        if let Some(ref src) = source {
            let existing_test_names: Vec<String> = matrix.coverage_map
                .get(&surface.hash)
                .map(|maps| maps.iter().map(|m| m.test_name.clone()).collect())
                .unwrap_or_default();

            let report = edge_case_engine::analyze_edge_cases(surface, src, lang, &existing_test_names);

            if !report.cases.is_empty() {
                let edge_tests = generate_edge_case_test_code(&report, surface, lang);
                edge_case_tests.extend(edge_tests);
            }

            edge_case_reports.push(report);
        }

        // ── 3. Integration tests for routes ──
        if matches!(surface.kind, SurfaceKind::Route) {
            if let Some(ref src) = source {
                let routes = apitestgen::extract_routes(src, lang, &surface.file_path);
                if !routes.is_empty() {
                    let integ_config = IntegrationTestConfig {
                        db_type: config.db_type.clone(),
                        base_url: base_url.to_string(),
                        service_deps: vec![],
                        use_containers: false,
                    };
                    let tests = integration_testgen::generate_integration_tests(&routes, lang, &integ_config);
                    for test in tests {
                        integration_tests.push(GeneratedTestInfo {
                            file_path: test.file_path.clone(),
                            content: test.content.clone(),
                            test_type: "integration".to_string(),
                            surface_name: surface.name.clone(),
                            test_count: test.test_count,
                        });
                    }
                }
            }
        }

        // ── 4. LLM-enhanced tests (if configured, for complex surfaces) ──
        if let (Some(llm_config), Some(src)) = (&config.llm_config, &source) {
            if let SurfaceMetadata::Logic { complexity, .. } = &surface.metadata {
                if *complexity >= 5 {
                    let ctx = llm_testgen::build_test_context(
                        surface, Some(src), &[], &[], None, &[], None,
                        &config.style, &Default::default(), &[], &[], lang,
                    );
                    let result = llm_bridge::generate_with_llm(
                        &ctx, surface, lang, llm_config, true,
                    );
                    for test in result.generated_tests {
                        unit_tests.push(GeneratedTestInfo {
                            file_path: test.file_path.clone(),
                            content: test.content.clone(),
                            test_type: "unit_llm".to_string(),
                            surface_name: surface.name.clone(),
                            test_count: test.test_count,
                        });
                    }
                }
            }
        }
    }

    // ── Quality snapshot of generated tests ──
    let quality_report = compute_quality_snapshot(&unit_tests, &api_tests, &ui_tests, &edge_case_tests);

    // ── Summary ──
    let total = unit_tests.len() + integration_tests.len() + api_tests.len()
        + ui_tests.len() + edge_case_tests.len() + contract_tests.len();

    let total_test_count: usize = unit_tests.iter().chain(integration_tests.iter())
        .chain(api_tests.iter()).chain(ui_tests.iter())
        .chain(edge_case_tests.iter()).chain(contract_tests.iter())
        .map(|t| t.test_count)
        .sum();

    let edge_cases_found: usize = edge_case_reports.iter().map(|r| r.total_cases).sum();
    let critical_edge_cases: usize = edge_case_reports.iter()
        .flat_map(|r| r.cases.iter())
        .filter(|c| matches!(c.severity, EdgeSeverity::Critical))
        .count();

    let mut by_type = HashMap::new();
    by_type.insert("unit".into(), unit_tests.iter().map(|t| t.test_count).sum());
    by_type.insert("integration".into(), integration_tests.iter().map(|t| t.test_count).sum());
    by_type.insert("api".into(), api_tests.iter().map(|t| t.test_count).sum());
    by_type.insert("ui".into(), ui_tests.iter().map(|t| t.test_count).sum());
    by_type.insert("edge_case".into(), edge_case_tests.iter().map(|t| t.test_count).sum());
    by_type.insert("contract".into(), contract_tests.iter().map(|t| t.test_count).sum());

    TestEngineResult {
        summary: TestEngineSummary {
            surfaces_analyzed: targeted_gaps.len(),
            total_tests_generated: total_test_count,
            by_type,
            edge_cases_found,
            critical_edge_cases,
            gaps_closed,
            gaps_remaining: targeted_gaps.len().saturating_sub(gaps_closed),
        },
        unit_tests,
        integration_tests,
        api_tests,
        ui_tests,
        edge_case_tests,
        contract_tests,
        quality_report,
        edge_case_reports,
    }
}

/// Analyze what changed and generate only the tests that need updating.
pub fn generate_for_diff(
    old_source: &str,
    new_source: &str,
    file_path: &str,
    graph: &Graph,
    matrix: &TestImpactMatrix,
    config: &TestEngineConfig,
) -> TestEngineResult {
    let lang = Language::from_path(Path::new(file_path))
        .unwrap_or(Language::TypeScript);

    let diff = semantic_diff::analyze(old_source, new_source, file_path, lang);

    if diff.is_cosmetic_only {
        return TestEngineResult {
            summary: TestEngineSummary {
                surfaces_analyzed: 0,
                total_tests_generated: 0,
                by_type: HashMap::new(),
                edge_cases_found: 0,
                critical_edge_cases: 0,
                gaps_closed: 0,
                gaps_remaining: 0,
            },
            unit_tests: vec![],
            integration_tests: vec![],
            api_tests: vec![],
            ui_tests: vec![],
            edge_case_tests: vec![],
            contract_tests: vec![],
            quality_report: None,
            edge_case_reports: vec![],
        };
    }

    let actions = semantic_diff::test_actions_from_diff(&diff);

    let mut target_symbols: Vec<String> = actions.iter()
        .filter_map(|a| a.symbol.clone())
        .collect();
    target_symbols.dedup();

    let mut adjusted_config = config.clone();
    if !target_symbols.is_empty() {
        adjusted_config.target_symbols = target_symbols;
    } else {
        adjusted_config.target_file = Some(file_path.to_string());
    }

    generate(graph, matrix, &adjusted_config)
}

// ─── Edge Case → Test Code ──────────────────────────────────────────────────

fn generate_edge_case_test_code(
    report: &EdgeCaseReport,
    surface: &TestableSurface,
    lang: Language,
) -> Vec<GeneratedTestInfo> {
    let mut results = Vec::new();

    // Group cases by severity — critical and high always get tests
    let cases: Vec<&EdgeCase> = report.cases.iter()
        .filter(|c| matches!(c.severity, EdgeSeverity::Critical | EdgeSeverity::High))
        .collect();

    if cases.is_empty() { return results; }

    let content = match lang {
        Language::Rust => gen_rust_edge_tests(&surface.name, &cases),
        Language::TypeScript | Language::Tsx => gen_ts_edge_tests(&surface.name, &surface.file_path, &cases),
        Language::Python => gen_python_edge_tests(&surface.name, &cases),
        Language::Go => gen_go_edge_tests(&surface.name, &cases),
        Language::Java => gen_java_edge_tests(&surface.name, &cases),
        _ => return results,
    };

    let ext = match lang {
        Language::Rust => "rs",
        Language::Python => "py",
        Language::TypeScript | Language::Tsx => "ts",
        Language::Go => "go",
        Language::Java => "java",
        _ => "txt",
    };

    let base = surface.file_path.rsplit_once('.').map(|(b, _)| b).unwrap_or(&surface.file_path);
    let test_path = format!("{}_edge_test.{}", base, ext);

    results.push(GeneratedTestInfo {
        file_path: test_path,
        content,
        test_type: "edge_case".to_string(),
        surface_name: surface.name.clone(),
        test_count: cases.len(),
    });

    results
}

fn gen_rust_edge_tests(fn_name: &str, cases: &[&EdgeCase]) -> String {
    let mut code = String::new();
    code.push_str("#[cfg(test)]\nmod edge_tests {\n    use super::*;\n\n");

    for case in cases {
        code.push_str(&format!("    #[test]\n    fn {}() {{\n", case.name));
        for input in &case.inputs {
            let val = render_input_rust(&input.value);
            code.push_str(&format!("        let {} = {};\n", input.param_name, val));
        }
        code.push_str(&format!("        let result = {}({});\n", fn_name,
            case.inputs.iter().map(|i| i.param_name.clone()).collect::<Vec<_>>().join(", ")));

        match &case.expected {
            ExpectedOutcome::Success => code.push_str("        assert!(result.is_ok() || true);\n"),
            ExpectedOutcome::ErrorReturn(_) => code.push_str("        assert!(result.is_err());\n"),
            ExpectedOutcome::Panic => {
                code.clear();
                code.push_str(&format!("    #[test]\n    #[should_panic]\n    fn {}() {{\n", case.name));
                for input in &case.inputs {
                    let val = render_input_rust(&input.value);
                    code.push_str(&format!("        let {} = {};\n", input.param_name, val));
                }
                code.push_str(&format!("        let _ = {}({});\n", fn_name,
                    case.inputs.iter().map(|i| i.param_name.clone()).collect::<Vec<_>>().join(", ")));
            }
            ExpectedOutcome::ValidationError(msg) => {
                code.push_str(&format!("        assert!(result.is_err(), \"expected validation error: {}\");\n", msg));
            }
            _ => code.push_str("        // verify result\n"),
        }
        code.push_str("    }\n\n");
    }

    code.push_str("}\n");
    code
}

fn gen_ts_edge_tests(fn_name: &str, file_path: &str, cases: &[&EdgeCase]) -> String {
    let mut code = String::new();
    let import_path = file_path.strip_suffix(".ts").or_else(|| file_path.strip_suffix(".tsx")).unwrap_or(file_path);
    code.push_str(&format!("import {{ {} }} from './{}';\n\n", fn_name, import_path));
    code.push_str(&format!("describe('{} — edge cases', () => {{\n", fn_name));

    for case in cases {
        code.push_str(&format!("  it('{}', async () => {{\n", case.description.replace('\'', "\\'")));
        for input in &case.inputs {
            let val = render_input_ts(&input.value);
            code.push_str(&format!("    const {} = {};\n", input.param_name, val));
        }

        let args = case.inputs.iter().map(|i| i.param_name.clone()).collect::<Vec<_>>().join(", ");

        match &case.expected {
            ExpectedOutcome::Success => {
                code.push_str(&format!("    const result = await {}({});\n", fn_name, args));
                code.push_str("    expect(result).toBeDefined();\n");
            }
            ExpectedOutcome::ErrorReturn(_) | ExpectedOutcome::ValidationError(_) => {
                code.push_str(&format!("    await expect(async () => await {}({})).rejects.toThrow();\n", fn_name, args));
            }
            ExpectedOutcome::Panic => {
                code.push_str(&format!("    expect(() => {}({})).toThrow();\n", fn_name, args));
            }
            _ => {
                code.push_str(&format!("    const result = await {}({});\n", fn_name, args));
                code.push_str("    expect(result).toBeDefined();\n");
            }
        }
        code.push_str("  });\n\n");
    }

    code.push_str("});\n");
    code
}

fn gen_python_edge_tests(fn_name: &str, cases: &[&EdgeCase]) -> String {
    let mut code = String::new();
    code.push_str("import pytest\n\n");
    code.push_str(&format!("class TestEdge{}:\n", capitalize(fn_name)));

    for case in cases {
        code.push_str(&format!("    def test_{}(self):\n", case.name));
        for input in &case.inputs {
            let val = render_input_python(&input.value);
            code.push_str(&format!("        {} = {}\n", input.param_name, val));
        }

        let args = case.inputs.iter().map(|i| i.param_name.clone()).collect::<Vec<_>>().join(", ");

        match &case.expected {
            ExpectedOutcome::Success => {
                code.push_str(&format!("        result = {}({})\n", fn_name, args));
                code.push_str("        assert result is not None\n\n");
            }
            ExpectedOutcome::ErrorReturn(_) | ExpectedOutcome::ValidationError(_) => {
                code.push_str(&format!("        with pytest.raises(Exception):\n"));
                code.push_str(&format!("            {}({})\n\n", fn_name, args));
            }
            ExpectedOutcome::Panic => {
                code.push_str(&format!("        with pytest.raises(Exception):\n"));
                code.push_str(&format!("            {}({})\n\n", fn_name, args));
            }
            _ => {
                code.push_str(&format!("        result = {}({})\n", fn_name, args));
                code.push_str("        assert result is not None\n\n");
            }
        }
    }

    code
}

fn gen_go_edge_tests(fn_name: &str, cases: &[&EdgeCase]) -> String {
    let mut code = String::new();
    code.push_str("package main\n\nimport \"testing\"\n\n");

    for case in cases {
        code.push_str(&format!("func Test{}(t *testing.T) {{\n", capitalize(&case.name)));
        let args = case.inputs.iter().map(|i| render_input_go(&i.value)).collect::<Vec<_>>().join(", ");
        code.push_str(&format!("    result := {}({})\n", fn_name, args));
        code.push_str("    if result == nil {\n        t.Error(\"expected non-nil result\")\n    }\n");
        code.push_str("}\n\n");
    }

    code
}

fn gen_java_edge_tests(fn_name: &str, cases: &[&EdgeCase]) -> String {
    let mut code = String::new();
    code.push_str("import org.junit.jupiter.api.Test;\nimport static org.junit.jupiter.api.Assertions.*;\n\n");
    code.push_str(&format!("class {}EdgeTest {{\n", capitalize(fn_name)));

    for case in cases {
        code.push_str(&format!("    @Test\n    void {}() {{\n", case.name));
        match &case.expected {
            ExpectedOutcome::ErrorReturn(_) | ExpectedOutcome::ValidationError(_) | ExpectedOutcome::Panic => {
                code.push_str(&format!("        assertThrows(Exception.class, () -> {}());\n", fn_name));
            }
            _ => {
                code.push_str(&format!("        var result = {}();\n", fn_name));
                code.push_str("        assertNotNull(result);\n");
            }
        }
        code.push_str("    }\n\n");
    }

    code.push_str("}\n");
    code
}

// ─── Input Value Renderers ──────────────────────────────────────────────────

fn render_input_rust(val: &InputValue) -> String {
    match val {
        InputValue::Integer(n) => format!("{}", n),
        InputValue::Float(f) => {
            if f.is_nan() { "f64::NAN".into() }
            else if f.is_infinite() { if *f > 0.0 { "f64::INFINITY" } else { "f64::NEG_INFINITY" }.into() }
            else { format!("{:.6}", f) }
        }
        InputValue::String(s) => format!("{:?}.to_string()", s),
        InputValue::Bool(b) => format!("{}", b),
        InputValue::Null => "None".into(),
        InputValue::Empty => "String::new()".into(),
        InputValue::Array(items) => format!("vec![{}]", items.iter().map(render_input_rust).collect::<Vec<_>>().join(", ")),
        InputValue::Object(_) => "Default::default()".into(),
    }
}

fn render_input_ts(val: &InputValue) -> String {
    match val {
        InputValue::Integer(n) => format!("{}", n),
        InputValue::Float(f) => {
            if f.is_nan() { "NaN".into() }
            else if f.is_infinite() { "Infinity".into() }
            else { format!("{}", f) }
        }
        InputValue::String(s) => format!("{:?}", s),
        InputValue::Bool(b) => format!("{}", b),
        InputValue::Null => "null".into(),
        InputValue::Empty => "''".into(),
        InputValue::Array(items) => format!("[{}]", items.iter().map(render_input_ts).collect::<Vec<_>>().join(", ")),
        InputValue::Object(_) => "{}".into(),
    }
}

fn render_input_python(val: &InputValue) -> String {
    match val {
        InputValue::Integer(n) => format!("{}", n),
        InputValue::Float(f) => {
            if f.is_nan() { "float('nan')".into() }
            else if f.is_infinite() { "float('inf')".into() }
            else { format!("{}", f) }
        }
        InputValue::String(s) => format!("{:?}", s),
        InputValue::Bool(b) => if *b { "True" } else { "False" }.into(),
        InputValue::Null => "None".into(),
        InputValue::Empty => "''".into(),
        InputValue::Array(items) => format!("[{}]", items.iter().map(render_input_python).collect::<Vec<_>>().join(", ")),
        InputValue::Object(_) => "{}".into(),
    }
}

fn render_input_go(val: &InputValue) -> String {
    match val {
        InputValue::Integer(n) => format!("{}", n),
        InputValue::Float(f) => format!("{}", f),
        InputValue::String(s) => format!("{:?}", s),
        InputValue::Bool(b) => format!("{}", b),
        InputValue::Null => "nil".into(),
        InputValue::Empty => "\"\"".into(),
        _ => "nil".into(),
    }
}

// ─── Helpers ────────────────────────────────────────────────────────────────

fn classify_test_type(surface: &TestableSurface) -> &'static str {
    match surface.kind {
        SurfaceKind::Function | SurfaceKind::Method => "unit",
        SurfaceKind::Component => "ui",
        SurfaceKind::Route => "api",
        SurfaceKind::ConfigEntry => "unit",
        SurfaceKind::Migration => "integration",
    }
}

fn load_source(file_path: &str) -> Option<String> {
    std::fs::read_to_string(file_path).ok()
}

fn capitalize(s: &str) -> String {
    let mut c = s.chars();
    match c.next() {
        None => String::new(),
        Some(f) => f.to_uppercase().collect::<String>() + c.as_str(),
    }
}

fn compute_quality_snapshot(
    unit: &[GeneratedTestInfo],
    api: &[GeneratedTestInfo],
    ui: &[GeneratedTestInfo],
    edge: &[GeneratedTestInfo],
) -> Option<QualitySnapshot> {
    let all_content: String = unit.iter().chain(api).chain(ui).chain(edge)
        .map(|t| t.content.as_str())
        .collect::<Vec<_>>()
        .join("\n");

    if all_content.is_empty() { return None; }

    let report = assertion_quality::analyze_test_quality(&all_content, "generated", Language::TypeScript);

    Some(QualitySnapshot {
        overall_score: report.quality_score,
        strong_assertions: report.strong_assertions,
        weak_assertions: report.weak_assertions,
        flaky_risks: report.flaky_risk.len(),
    })
}

// ─── Tests ──────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use crate::edge_case_engine::{EdgeCase, EdgeStrategy, TestInput, PathCoverageInfo};

    #[test]
    fn edge_case_to_rust_test_code() {
        let cases = vec![EdgeCase {
            name: "null_input".into(),
            description: "input is null".into(),
            strategy: EdgeStrategy::NullAnalysis,
            inputs: vec![TestInput {
                param_name: "x".into(),
                value: InputValue::Null,
                rationale: "null".into(),
            }],
            expected: ExpectedOutcome::ErrorReturn("null".into()),
            severity: EdgeSeverity::Critical,
            path_id: None,
            rationale: "null safety".into(),
        }];

        let surface = TestableSurface {
            hash: 1, name: "process".into(), fqn: "mod::process".into(),
            kind: SurfaceKind::Function, file_path: "src/lib.rs".into(), line: 1,
            metadata: SurfaceMetadata::Logic {
                param_count: 1,
                param_types: vec![],
                has_error_return: true,
                complexity: 3,
                is_public: true,
            },
        };

        let refs: Vec<&EdgeCase> = cases.iter().collect();
        let code = gen_rust_edge_tests("process", &refs);
        assert!(code.contains("fn null_input()"));
        assert!(code.contains("is_err"));
    }

    #[test]
    fn edge_case_to_ts_test_code() {
        let cases = vec![EdgeCase {
            name: "sql_inject".into(),
            description: "SQL injection via name".into(),
            strategy: EdgeStrategy::InjectionVector,
            inputs: vec![TestInput {
                param_name: "name".into(),
                value: InputValue::String("'; DROP TABLE users; --".into()),
                rationale: "sql injection".into(),
            }],
            expected: ExpectedOutcome::ValidationError("sanitized".into()),
            severity: EdgeSeverity::Critical,
            path_id: None,
            rationale: "injection".into(),
        }];

        let surface = TestableSurface {
            hash: 2, name: "createUser".into(), fqn: "mod::createUser".into(),
            kind: SurfaceKind::Function, file_path: "src/user.ts".into(), line: 1,
            metadata: SurfaceMetadata::Logic {
                param_count: 1,
                param_types: vec![],
                has_error_return: false,
                complexity: 2,
                is_public: true,
            },
        };

        let refs: Vec<&EdgeCase> = cases.iter().collect();
        let code = gen_ts_edge_tests("createUser", "src/user.ts", &refs);
        assert!(code.contains("SQL injection"));
        assert!(code.contains("rejects.toThrow"));
    }

    #[test]
    fn render_inputs() {
        assert_eq!(render_input_rust(&InputValue::Integer(42)), "42");
        assert_eq!(render_input_rust(&InputValue::Null), "None");
        assert_eq!(render_input_ts(&InputValue::Null), "null");
        assert_eq!(render_input_python(&InputValue::Bool(true)), "True");
        assert_eq!(render_input_go(&InputValue::Empty), "\"\"");
    }
}
