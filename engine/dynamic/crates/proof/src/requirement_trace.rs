//! Requirement Traceability — the full chain from Jira ticket to deployed code.
//!
//! Traces: Requirement → Test → Code → Coverage → Gate
//!
//! Each requirement from a Jira ticket is linked to:
//! 1. The code symbols that implement it (via keyword matching + semantic analysis)
//! 2. The tests that verify it (via test name matching + assertion analysis)
//! 3. The coverage data proving those tests run the implementation
//! 4. The gate verdict for deployment readiness

use crate::jira::{TestScenario, TicketRequirements, ScenarioPriority};
use crate::test_impact::{TestImpactMatrix, TestMapping, TestableSurface, SurfaceKind};
use crate::unified_gate::TraceabilityData;
use wrkr_core::graph::Graph;
use wrkr_core::symbol::Kind;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

/// A single traced requirement with its full chain.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TracedRequirement {
    pub requirement_id: String,
    pub requirement_text: String,
    pub priority: String,
    pub implementing_symbols: Vec<ImplementingSymbol>,
    pub covering_tests: Vec<CoveringTest>,
    pub coverage_status: CoverageStatus,
    pub confidence: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImplementingSymbol {
    pub name: String,
    pub fqn: String,
    pub file_path: String,
    pub line: u32,
    pub match_confidence: f64,
    pub match_reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CoveringTest {
    pub test_name: String,
    pub test_file: String,
    pub covers_happy_path: bool,
    pub covers_error_path: bool,
    pub covers_edge_cases: bool,
    pub assertion_count: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum CoverageStatus {
    FullyTraced,
    PartiallyTraced,
    CodeOnly,
    TestOnly,
    Untraced,
}

/// Full traceability matrix for a ticket.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TraceabilityMatrix {
    pub ticket_key: String,
    pub summary: String,
    pub requirements: Vec<TracedRequirement>,
    pub overall_coverage: f64,
    pub fully_traced: usize,
    pub partially_traced: usize,
    pub untraced: usize,
}

/// Build the traceability matrix from requirements, graph, and test impact data.
pub fn build_traceability_matrix(
    requirements: &TicketRequirements,
    graph: &Graph,
    impact_matrix: &TestImpactMatrix,
    changed_files: &[String],
    all_source: &HashMap<String, String>,
) -> TraceabilityMatrix {
    let mut traced_reqs = Vec::new();

    let all_requirements = collect_all_requirements(requirements);

    for (idx, (text, priority)) in all_requirements.iter().enumerate() {
        let req_id = format!("{}:REQ-{}", requirements.ticket_key, idx + 1);
        let keywords = extract_requirement_keywords(text);

        let implementing = find_implementing_symbols(
            &keywords, text, graph, changed_files, all_source,
        );

        let covering = find_covering_tests(
            &keywords, text, &implementing, impact_matrix,
        );

        let status = determine_coverage_status(&implementing, &covering);
        let confidence = compute_trace_confidence(&implementing, &covering);

        traced_reqs.push(TracedRequirement {
            requirement_id: req_id,
            requirement_text: text.clone(),
            priority: priority.clone(),
            implementing_symbols: implementing,
            covering_tests: covering,
            coverage_status: status,
            confidence,
        });
    }

    let fully_traced = traced_reqs.iter()
        .filter(|r| r.coverage_status == CoverageStatus::FullyTraced)
        .count();
    let partially_traced = traced_reqs.iter()
        .filter(|r| r.coverage_status == CoverageStatus::PartiallyTraced || r.coverage_status == CoverageStatus::CodeOnly)
        .count();
    let untraced = traced_reqs.iter()
        .filter(|r| r.coverage_status == CoverageStatus::Untraced)
        .count();

    let total = traced_reqs.len();
    let overall = if total > 0 {
        (fully_traced as f64 + partially_traced as f64 * 0.5) / total as f64
    } else { 1.0 };

    TraceabilityMatrix {
        ticket_key: requirements.ticket_key.clone(),
        summary: requirements.summary.clone(),
        requirements: traced_reqs,
        overall_coverage: overall,
        fully_traced,
        partially_traced,
        untraced,
    }
}

/// Convert a traceability matrix into the format needed by the unified gate.
pub fn matrix_to_gate_data(matrix: &TraceabilityMatrix) -> TraceabilityData {
    TraceabilityData {
        total_requirements: matrix.requirements.len(),
        covered_by_test: matrix.requirements.iter()
            .filter(|r| !r.covering_tests.is_empty())
            .count(),
        covered_by_code: matrix.requirements.iter()
            .filter(|r| !r.implementing_symbols.is_empty())
            .count(),
        fully_traced: matrix.fully_traced,
        untraced: matrix.requirements.iter()
            .filter(|r| r.coverage_status == CoverageStatus::Untraced)
            .map(|r| r.requirement_text.clone())
            .collect(),
    }
}

/// Generate tests for untraced requirements.
pub fn generate_tests_for_untraced(
    matrix: &TraceabilityMatrix,
    requirements: &TicketRequirements,
    graph: &Graph,
) -> Vec<TestSuggestion> {
    let mut suggestions = Vec::new();

    for req in &matrix.requirements {
        if req.coverage_status == CoverageStatus::Untraced
            || req.coverage_status == CoverageStatus::CodeOnly
        {
            let target_fn = req.implementing_symbols.first()
                .map(|s| s.name.clone())
                .unwrap_or_else(|| infer_target_function(&req.requirement_text));

            let scenario = requirements.test_scenarios.iter()
                .find(|s| s.description.contains(&req.requirement_text) || req.requirement_text.contains(&s.description))
                .cloned();

            suggestions.push(TestSuggestion {
                requirement_id: req.requirement_id.clone(),
                requirement_text: req.requirement_text.clone(),
                target_function: target_fn,
                scenario,
                suggested_assertions: derive_assertions_from_requirement(&req.requirement_text),
                priority: req.priority.clone(),
            });
        }
    }

    suggestions
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TestSuggestion {
    pub requirement_id: String,
    pub requirement_text: String,
    pub target_function: String,
    pub scenario: Option<TestScenario>,
    pub suggested_assertions: Vec<String>,
    pub priority: String,
}

fn collect_all_requirements(reqs: &TicketRequirements) -> Vec<(String, String)> {
    let mut all = Vec::new();
    for fr in &reqs.functional_requirements {
        all.push((fr.clone(), "Functional".into()));
    }
    for ac in &reqs.acceptance_criteria {
        all.push((ac.clone(), "Acceptance".into()));
    }
    for ec in &reqs.edge_cases {
        all.push((ec.clone(), "EdgeCase".into()));
    }
    all
}

fn extract_requirement_keywords(text: &str) -> Vec<String> {
    let stop_words = ["the", "a", "an", "is", "are", "was", "were", "be", "been",
        "and", "or", "not", "but", "in", "on", "at", "to", "for", "of", "with",
        "that", "this", "it", "from", "by", "as", "can", "should", "must", "shall",
        "will", "when", "if", "then", "given", "have", "has", "had", "user", "system"];

    text.split(|c: char| !c.is_alphanumeric() && c != '_')
        .map(|w| w.to_lowercase())
        .filter(|w| w.len() >= 3 && !stop_words.contains(&w.as_str()))
        .collect()
}

fn find_implementing_symbols(
    keywords: &[String],
    req_text: &str,
    graph: &Graph,
    changed_files: &[String],
    all_source: &HashMap<String, String>,
) -> Vec<ImplementingSymbol> {
    let mut results = Vec::new();

    for sym in graph.all_symbols() {
        if !matches!(sym.kind, Kind::Function | Kind::Method) {
            continue;
        }
        let file = graph.file_path(sym.file_id).unwrap_or_default();
        if !changed_files.is_empty() && !changed_files.iter().any(|f| file.contains(f.as_str())) {
            continue;
        }

        let name_lower = sym.name.to_lowercase();
        let fqn_lower = sym.fqn.to_lowercase();
        let name_parts: Vec<&str> = name_lower.split(|c: char| c == '_' || c.is_uppercase()).collect();

        let name_hits = keywords.iter()
            .filter(|kw| name_lower.contains(kw.as_str()) || fqn_lower.contains(kw.as_str())
                || name_parts.iter().any(|p| p.contains(kw.as_str())))
            .count();

        let source = sym.source();
        let source_lower = source.to_lowercase();
        let source_hits = keywords.iter()
            .filter(|kw| source_lower.contains(kw.as_str()))
            .count();

        let total_keywords = keywords.len().max(1) as f64;
        let name_score = name_hits as f64 / total_keywords;
        let source_score = source_hits as f64 / total_keywords;
        let combined = name_score * 0.6 + source_score * 0.4;

        if combined > 0.15 {
            let reason = if name_hits > 0 && source_hits > 0 {
                "name + source match".into()
            } else if name_hits > 0 {
                "name match".into()
            } else {
                "source match".into()
            };

            results.push(ImplementingSymbol {
                name: sym.name.clone(),
                fqn: sym.fqn.clone(),
                file_path: file,
                line: sym.start as u32,
                match_confidence: combined.min(1.0),
                match_reason: reason,
            });
        }
    }

    results.sort_by(|a, b| b.match_confidence.partial_cmp(&a.match_confidence).unwrap_or(std::cmp::Ordering::Equal));
    results.truncate(10);
    results
}

fn find_covering_tests(
    keywords: &[String],
    _req_text: &str,
    implementing: &[ImplementingSymbol],
    impact_matrix: &TestImpactMatrix,
) -> Vec<CoveringTest> {
    let mut tests = Vec::new();

    for (surface_hash, surface) in &impact_matrix.surfaces {
        let impl_match = implementing.iter().any(|s| s.name == surface.name);

        if let Some(mappings) = impact_matrix.coverage_map.get(surface_hash) {
            let test_name_lower: Vec<String> = mappings.iter()
                .map(|t| t.test_name.to_lowercase())
                .collect();
            let keyword_match = keywords.iter()
                .any(|kw| test_name_lower.iter().any(|tn| tn.contains(kw.as_str())));

            if impl_match || keyword_match {
                for t in mappings {
                    let name_lower = t.test_name.to_lowercase();
                    tests.push(CoveringTest {
                        test_name: t.test_name.clone(),
                        test_file: t.test_file.clone(),
                        covers_happy_path: !name_lower.contains("error") && !name_lower.contains("fail"),
                        covers_error_path: name_lower.contains("error") || name_lower.contains("fail") || name_lower.contains("invalid"),
                        covers_edge_cases: name_lower.contains("edge") || name_lower.contains("boundary"),
                        assertion_count: 1,
                    });
                }
            }
        }
    }

    tests
}

fn determine_coverage_status(
    implementing: &[ImplementingSymbol],
    covering: &[CoveringTest],
) -> CoverageStatus {
    let has_code = !implementing.is_empty();
    let has_tests = !covering.is_empty();

    match (has_code, has_tests) {
        (true, true) => {
            let has_happy = covering.iter().any(|t| t.covers_happy_path);
            let has_error = covering.iter().any(|t| t.covers_error_path);
            if has_happy && has_error {
                CoverageStatus::FullyTraced
            } else {
                CoverageStatus::PartiallyTraced
            }
        }
        (true, false) => CoverageStatus::CodeOnly,
        (false, true) => CoverageStatus::TestOnly,
        (false, false) => CoverageStatus::Untraced,
    }
}

fn compute_trace_confidence(
    implementing: &[ImplementingSymbol],
    covering: &[CoveringTest],
) -> f64 {
    let code_confidence = implementing.iter()
        .map(|s| s.match_confidence)
        .max_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal))
        .unwrap_or(0.0);

    let test_coverage = if covering.is_empty() { 0.0 } else {
        let happy = covering.iter().any(|t| t.covers_happy_path) as i32 as f64;
        let error = covering.iter().any(|t| t.covers_error_path) as i32 as f64;
        let edge = covering.iter().any(|t| t.covers_edge_cases) as i32 as f64;
        (happy * 0.5 + error * 0.3 + edge * 0.2).min(1.0)
    };

    (code_confidence * 0.5 + test_coverage * 0.5).min(1.0)
}

fn infer_target_function(req_text: &str) -> String {
    let keywords = extract_requirement_keywords(req_text);
    let verbs = ["create", "update", "delete", "get", "fetch", "validate", "check",
        "send", "process", "handle", "submit", "login", "logout", "register",
        "authenticate", "authorize", "reset", "verify", "calculate", "compute"];

    let verb = keywords.iter().find(|kw| verbs.contains(&kw.as_str())).cloned();
    let noun = keywords.iter().find(|kw| !verbs.contains(&kw.as_str())).cloned();

    match (verb, noun) {
        (Some(v), Some(n)) => format!("{}_{}", v, n),
        (Some(v), None) => v,
        (None, Some(n)) => format!("handle_{}", n),
        (None, None) => "target_function".into(),
    }
}

fn derive_assertions_from_requirement(text: &str) -> Vec<String> {
    let lower = text.to_lowercase();
    let mut assertions = Vec::new();

    if lower.contains("return") || lower.contains("produce") || lower.contains("output") {
        assertions.push("Result should not be null/undefined".into());
    }
    if lower.contains("error") || lower.contains("invalid") || lower.contains("reject") {
        assertions.push("Should throw/return error for invalid input".into());
    }
    if lower.contains("save") || lower.contains("store") || lower.contains("persist") {
        assertions.push("Data should be persisted after operation".into());
    }
    if lower.contains("email") || lower.contains("notification") || lower.contains("send") {
        assertions.push("Side effect (email/notification) should be triggered".into());
    }
    if lower.contains("redirect") || lower.contains("navigate") {
        assertions.push("Navigation should occur to the expected destination".into());
    }
    if lower.contains("display") || lower.contains("show") || lower.contains("render") {
        assertions.push("UI element should be visible/rendered".into());
    }
    if lower.contains("secure") || lower.contains("auth") || lower.contains("permission") {
        assertions.push("Unauthorized access should be denied".into());
    }
    if assertions.is_empty() {
        assertions.push("Requirement should be satisfied".into());
    }

    assertions
}

impl TraceabilityMatrix {
    pub fn display(&self) -> String {
        let mut lines = Vec::new();
        lines.push(format!("=== Traceability: {} — {} ===\n", self.ticket_key, self.summary));
        lines.push(format!("Overall coverage: {:.1}% ({} fully traced, {} partial, {} untraced)\n",
            self.overall_coverage * 100.0, self.fully_traced, self.partially_traced, self.untraced));

        for req in &self.requirements {
            let status = match req.coverage_status {
                CoverageStatus::FullyTraced => "[TRACED]",
                CoverageStatus::PartiallyTraced => "[PARTIAL]",
                CoverageStatus::CodeOnly => "[CODE-ONLY]",
                CoverageStatus::TestOnly => "[TEST-ONLY]",
                CoverageStatus::Untraced => "[UNTRACED]",
            };
            lines.push(format!("  {} {} (confidence: {:.0}%)", status, req.requirement_text, req.confidence * 100.0));
            for sym in &req.implementing_symbols {
                lines.push(format!("    → code: {} ({})", sym.fqn, sym.match_reason));
            }
            for test in &req.covering_tests {
                lines.push(format!("    → test: {} in {}", test.test_name, test.test_file));
            }
        }

        lines.join("\n")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extract_keywords_works() {
        let kw = extract_requirement_keywords("User can register with email and password");
        assert!(kw.contains(&"register".to_string()));
        assert!(kw.contains(&"email".to_string()));
        assert!(kw.contains(&"password".to_string()));
        assert!(!kw.contains(&"and".to_string()));
    }

    #[test]
    fn infer_function_name() {
        assert_eq!(infer_target_function("User can register with email"), "register_email");
        assert_eq!(infer_target_function("Validate the payment amount"), "validate_payment");
    }

    #[test]
    fn derive_assertions_from_text() {
        let assertions = derive_assertions_from_requirement("User receives a password reset email");
        assert!(!assertions.is_empty());
        assert!(assertions.iter().any(|a| a.contains("email") || a.contains("triggered")));
    }

    #[test]
    fn coverage_status_determination() {
        let impl_sym = vec![ImplementingSymbol {
            name: "register".into(), fqn: "auth::register".into(),
            file_path: "auth.rs".into(), line: 1, match_confidence: 0.8,
            match_reason: "name match".into(),
        }];
        let tests = vec![CoveringTest {
            test_name: "test_register_happy".into(), test_file: "auth_test.rs".into(),
            covers_happy_path: true, covers_error_path: false,
            covers_edge_cases: false, assertion_count: 3,
        }];

        assert_eq!(determine_coverage_status(&impl_sym, &tests), CoverageStatus::PartiallyTraced);

        let tests_full = vec![
            CoveringTest { test_name: "test_register_happy".into(), test_file: "auth_test.rs".into(),
                covers_happy_path: true, covers_error_path: false, covers_edge_cases: false, assertion_count: 3 },
            CoveringTest { test_name: "test_register_error".into(), test_file: "auth_test.rs".into(),
                covers_happy_path: false, covers_error_path: true, covers_edge_cases: false, assertion_count: 2 },
        ];
        assert_eq!(determine_coverage_status(&impl_sym, &tests_full), CoverageStatus::FullyTraced);
    }
}
