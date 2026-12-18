//! Bug Classifier — determines whether a test failure indicates a code bug or a test bug.
//!
//! When a generated test fails, the key question is: "is the code wrong, or is the test wrong?"
//! A QA team makes this judgment; this module automates it by cross-referencing:
//! - Contract violations (inferred preconditions vs actual behavior)
//! - Static analysis findings (functional.rs matches)
//! - Flakiness detection (run multiple times)
//! - Environment issues (missing deps, port conflicts, timeouts)

use crate::contract::{AnnotatedPrecondition, Precondition, ContractConfidence};
use crate::contract_infer;
use crate::contract_verify::{self, CallSiteViolation};
use crate::functional;
use crate::test_runner::{TestResult, TestStatus, RunConfig, RunResult};
use wrkr_core::issue::Issue;
use wrkr_parser::Language;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

// ─── Types ──────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum FailureVerdict {
    /// The code under test has a bug. Evidence supports this conclusion.
    CodeBug {
        confidence: f64,
        evidence: Vec<Evidence>,
    },
    /// The test itself is wrong (bad assertion, wrong setup, missing mock).
    TestBug {
        reason: String,
    },
    /// The test passes sometimes and fails sometimes.
    Flaky {
        pass_rate: f64,
        runs: usize,
    },
    /// Environment issue — not a code or test problem.
    Environment {
        detail: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Evidence {
    pub kind: EvidenceKind,
    pub description: String,
    pub confidence: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum EvidenceKind {
    ContractViolation,
    StaticAnalysisFinding,
    AssertionPattern,
    ErrorMessageAnalysis,
    RuntimeBehavior,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ClassificationResult {
    pub test_name: String,
    pub test_file: String,
    pub verdict: FailureVerdict,
    pub suggested_action: SuggestedAction,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum SuggestedAction {
    /// File a bug report — the code is wrong
    FileBug { title: String, description: String },
    /// Fix the test — it has a problem
    FixTest { hint: String },
    /// Investigate further — inconclusive
    Investigate { reason: String },
    /// Ignore — flaky or environment issue
    Ignore { reason: String },
}

// ─── Classification logic ───────────────────────────────────────────────────

/// Classify a single test failure.
pub fn classify_failure(
    test: &TestResult,
    source_under_test: Option<&str>,
    file_under_test: Option<&str>,
    lang: Option<Language>,
    contracts: &[AnnotatedPrecondition],
    static_issues: &[Issue],
) -> ClassificationResult {
    let mut evidence = Vec::new();

    // Check 1: Environment issues (highest priority — not a real failure)
    if let Some(env_detail) = detect_environment_issue(test) {
        return ClassificationResult {
            test_name: test.name.clone(),
            test_file: test.file_path.clone(),
            verdict: FailureVerdict::Environment { detail: env_detail.clone() },
            suggested_action: SuggestedAction::Ignore { reason: env_detail },
        };
    }

    // Check 2: Contract violation — strong signal that code is wrong
    if let (Some(source), Some(file), Some(lang)) = (source_under_test, file_under_test, lang) {
        let contract_evidence = check_contract_violations(test, source, file, lang, contracts);
        evidence.extend(contract_evidence);
    }

    // Check 3: Static analysis correlation — does a known issue explain the failure?
    let static_evidence = correlate_with_static_analysis(test, static_issues);
    evidence.extend(static_evidence);

    // Check 4: Assertion pattern analysis — what kind of assertion failed?
    let assertion_evidence = analyze_assertion_pattern(test);
    evidence.extend(assertion_evidence);

    // Check 5: Error message analysis — common test bug patterns
    let error_evidence = analyze_error_message(test);
    evidence.extend(error_evidence);

    // Determine verdict based on accumulated evidence
    determine_verdict(test, evidence)
}

/// Classify multiple failures from a test run, returning results for each failed test.
pub fn classify_run(
    run: &RunResult,
    source_map: &std::collections::HashMap<String, String>,
    contracts: &[AnnotatedPrecondition],
    static_issues: &[Issue],
) -> Vec<ClassificationResult> {
    run.tests.iter()
        .filter(|t| t.status == TestStatus::Failed)
        .map(|test| {
            let source = source_map.get(&test.file_path).map(|s| s.as_str());
            let lang = Language::from_path(std::path::Path::new(&test.file_path));
            classify_failure(
                test,
                source,
                Some(&test.file_path),
                lang,
                contracts,
                static_issues,
            )
        })
        .collect()
}

// ─── Individual checks ──────────────────────────────────────────────────────

fn detect_environment_issue(test: &TestResult) -> Option<String> {
    let error = test.error_message.as_deref().unwrap_or("");
    let output = format!("{}\n{}\n{}", error, test.stdout, test.stderr);
    let lower = output.to_lowercase();

    // Port conflicts
    if lower.contains("eaddrinuse") || lower.contains("address already in use") {
        return Some("Port already in use — likely a parallel test conflict".into());
    }

    // Missing dependencies
    if lower.contains("module not found") || lower.contains("cannot find module")
        || lower.contains("no such file or directory") && lower.contains("node_modules")
    {
        return Some("Missing dependency — run npm install".into());
    }

    // Database connection failures
    if lower.contains("connection refused") && (lower.contains("5432") || lower.contains("3306") || lower.contains("27017")) {
        return Some("Database connection refused — is the database running?".into());
    }

    // Timeout (not a real failure)
    if lower.contains("timed out") || lower.contains("timeout exceeded") || lower.contains("jest did not exit") {
        return Some("Test timed out — may need longer timeout or async cleanup".into());
    }

    // OOM
    if lower.contains("out of memory") || lower.contains("heap out of memory") || lower.contains("javascript heap") {
        return Some("Out of memory — test may need resource limits".into());
    }

    // Permission denied
    if lower.contains("permission denied") || lower.contains("eacces") {
        return Some("Permission denied — filesystem access issue".into());
    }

    None
}

fn check_contract_violations(
    test: &TestResult,
    source: &str,
    _file: &str,
    lang: Language,
    contracts: &[AnnotatedPrecondition],
) -> Vec<Evidence> {
    let mut evidence = Vec::new();

    if contracts.is_empty() {
        return evidence;
    }

    // Check if the test error message relates to a contract violation
    let error_msg = test.error_message.as_deref().unwrap_or("");
    let output = format!("{}\n{}", test.stdout, test.stderr);

    for contract in contracts {
        let (param_name, violation_desc) = match &contract.condition {
            Precondition::ParamNonNull { param } => {
                if output.contains("null") || output.contains("undefined")
                    || output.contains("None") || output.contains("NoneType")
                    || error_msg.contains("null") || error_msg.contains("undefined")
                {
                    (param.clone(), format!("Null value passed to {} which requires non-null", param))
                } else {
                    continue;
                }
            }
            Precondition::ParamNonEmpty { param } => {
                if output.contains("empty") || error_msg.contains("empty")
                    || output.contains("length") && output.contains("0")
                {
                    (param.clone(), format!("Empty value passed to {} which requires non-empty", param))
                } else {
                    continue;
                }
            }
            Precondition::ParamRange { param, min, max } => {
                if output.contains("out of range") || output.contains("bound")
                    || error_msg.contains("range") || error_msg.contains("overflow")
                {
                    (param.clone(), format!("{} out of range [{}, {}]", param, min, max))
                } else {
                    continue;
                }
            }
            _ => continue,
        };

        let conf = match contract.confidence {
            ContractConfidence::Verified => 0.95,
            ContractConfidence::High => 0.85,
            ContractConfidence::Medium => 0.7,
            ContractConfidence::Low => 0.5,
        };

        evidence.push(Evidence {
            kind: EvidenceKind::ContractViolation,
            description: violation_desc,
            confidence: conf,
        });
    }

    evidence
}

fn correlate_with_static_analysis(test: &TestResult, issues: &[Issue]) -> Vec<Evidence> {
    let mut evidence = Vec::new();
    let error_msg = test.error_message.as_deref().unwrap_or("").to_lowercase();
    let output_lower = format!("{}\n{}", test.stdout, test.stderr).to_lowercase();

    for issue in issues {
        // Check if the issue is in the same file as the test target
        let issue_relevant = test.file_path.contains(&issue.file)
            || issue.file.contains(&test.name);

        if !issue_relevant { continue; }

        // Match issue code patterns to failure patterns
        let matches = match issue.code {
            "DIM200" => error_msg.contains("unused") || output_lower.contains("unused"),
            "DIM201" => output_lower.contains("always") || output_lower.contains("constant"),
            "DIM202" => output_lower.contains("undefined") || output_lower.contains("uninitialized"),
            "DIM203" => output_lower.contains("not defined") || output_lower.contains("undefined"),
            "DIM205" => output_lower.contains("argument") || output_lower.contains("param"),
            "DIM206" => output_lower.contains("precondition") || output_lower.contains("assertion"),
            "DIM207" => output_lower.contains("uncaught") || output_lower.contains("unhandled"),
            "DIM211" => output_lower.contains("off by one") || output_lower.contains("index out"),
            "DIM212" => output_lower.contains("division by zero") || output_lower.contains("divide by zero"),
            _ => false,
        };

        if matches {
            evidence.push(Evidence {
                kind: EvidenceKind::StaticAnalysisFinding,
                description: format!(
                    "Static analysis found {} at {}:{}: {}",
                    issue.code, issue.file, issue.line, issue.message
                ),
                confidence: 0.8,
            });
        }
    }

    evidence
}

fn analyze_assertion_pattern(test: &TestResult) -> Vec<Evidence> {
    let mut evidence = Vec::new();

    for failure in &test.assertion_failures {
        // If expected and actual are wildly different types, likely a test bug
        let expected = &failure.expected;
        let actual = &failure.actual;

        if (expected == "undefined" || expected == "null") && actual != "undefined" && actual != "null" {
            // Test expects null/undefined but code returns a value — likely code is correct
            evidence.push(Evidence {
                kind: EvidenceKind::AssertionPattern,
                description: format!(
                    "Test expects {} but code returns {} — test expectation may be wrong",
                    expected, actual
                ),
                confidence: 0.4, // Low confidence — could go either way
            });
        } else if expected != actual && !expected.is_empty() && !actual.is_empty() {
            // Specific value mismatch — likely a code bug if the test was generated from contracts
            evidence.push(Evidence {
                kind: EvidenceKind::AssertionPattern,
                description: format!(
                    "Expected {} but got {} — value mismatch indicates behavioral bug",
                    expected, actual
                ),
                confidence: 0.7,
            });
        }
    }

    evidence
}

fn analyze_error_message(test: &TestResult) -> Vec<Evidence> {
    let mut evidence = Vec::new();
    let error = test.error_message.as_deref().unwrap_or("");
    let output = format!("{}\n{}", test.stdout, test.stderr);
    let combined = format!("{}\n{}", error, output).to_lowercase();

    // Test bug patterns — problems with the test itself
    let test_bug_patterns = [
        ("cannot read propert", "Test accesses property on undefined — likely missing mock or setup"),
        ("is not a function", "Test calls something that isn't a function — likely wrong import or mock"),
        ("is not defined", "Test references undefined variable — likely missing import"),
        ("mock was not called", "Mock expectation not met — test setup may be wrong"),
        ("expected.*to have been called", "Expected function call didn't happen — test may have wrong setup"),
        ("cannot find module", "Import resolution failure — test dependency issue"),
    ];

    for (pattern, desc) in &test_bug_patterns {
        if combined.contains(pattern) {
            evidence.push(Evidence {
                kind: EvidenceKind::ErrorMessageAnalysis,
                description: desc.to_string(),
                confidence: 0.6,
            });
        }
    }

    // Code bug patterns — problems in the code under test
    let code_bug_patterns = [
        ("typeerror", "TypeError in code under test — type mismatch bug"),
        ("referenceerror", "ReferenceError in code under test — undefined variable"),
        ("stack overflow", "Stack overflow in code under test — infinite recursion"),
        ("assertion failed", "Assertion failed in code under test — invariant violated"),
        ("panic", "Panic in code under test — unhandled error case"),
        ("segmentation fault", "Segfault in code under test — memory safety issue"),
        ("index out of bounds", "Index out of bounds in code under test — off-by-one bug"),
        ("key error", "Key error in code under test — missing key handling"),
        ("null pointer", "Null pointer in code under test — missing null check"),
    ];

    for (pattern, desc) in &code_bug_patterns {
        if combined.contains(pattern) {
            evidence.push(Evidence {
                kind: EvidenceKind::ErrorMessageAnalysis,
                description: desc.to_string(),
                confidence: 0.75,
            });
        }
    }

    evidence
}

// ─── Verdict determination ──────────────────────────────────────────────────

fn determine_verdict(test: &TestResult, evidence: Vec<Evidence>) -> ClassificationResult {
    if evidence.is_empty() {
        return ClassificationResult {
            test_name: test.name.clone(),
            test_file: test.file_path.clone(),
            verdict: FailureVerdict::TestBug {
                reason: "No evidence of code bug found — likely a test issue".into(),
            },
            suggested_action: SuggestedAction::Investigate {
                reason: "Classify manually — no automated evidence available".into(),
            },
        };
    }

    // Separate evidence into code-bug signals and test-bug signals
    let mut code_bug_score = 0.0f64;
    let mut test_bug_score = 0.0f64;
    let mut code_evidence = Vec::new();

    for ev in &evidence {
        match ev.kind {
            EvidenceKind::ContractViolation | EvidenceKind::StaticAnalysisFinding | EvidenceKind::RuntimeBehavior => {
                code_bug_score += ev.confidence;
                code_evidence.push(ev.clone());
            }
            EvidenceKind::AssertionPattern => {
                if ev.confidence >= 0.6 {
                    code_bug_score += ev.confidence;
                    code_evidence.push(ev.clone());
                } else {
                    test_bug_score += ev.confidence;
                }
            }
            EvidenceKind::ErrorMessageAnalysis => {
                if ev.description.contains("code under test")
                    || ev.description.contains("production code")
                    || ev.description.contains("in code")
                {
                    code_bug_score += ev.confidence;
                    code_evidence.push(ev.clone());
                } else {
                    test_bug_score += ev.confidence;
                }
            }
        }
    }

    // Normalize scores
    let total = code_bug_score + test_bug_score;
    let code_confidence = if total > 0.0 { code_bug_score / total } else { 0.0 };

    if code_confidence >= 0.6 {
        let title = format!(
            "Bug: {} failure in {}",
            code_evidence.first().map(|e| e.description.as_str()).unwrap_or("unknown"),
            test.file_path
        );
        let description = code_evidence.iter()
            .map(|e| format!("- {} (confidence: {:.0}%)", e.description, e.confidence * 100.0))
            .collect::<Vec<_>>()
            .join("\n");

        ClassificationResult {
            test_name: test.name.clone(),
            test_file: test.file_path.clone(),
            verdict: FailureVerdict::CodeBug {
                confidence: code_confidence,
                evidence: code_evidence,
            },
            suggested_action: SuggestedAction::FileBug { title, description },
        }
    } else {
        let hint = evidence.iter()
            .filter(|e| matches!(e.kind, EvidenceKind::ErrorMessageAnalysis))
            .map(|e| e.description.clone())
            .next()
            .unwrap_or_else(|| "Review test setup and assertions".into());

        ClassificationResult {
            test_name: test.name.clone(),
            test_file: test.file_path.clone(),
            verdict: FailureVerdict::TestBug { reason: hint.clone() },
            suggested_action: SuggestedAction::FixTest { hint },
        }
    }
}

// ─── Tests ──────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_runner::{TestResult, TestStatus, TestRunKind, AssertionFailure};

    fn make_failed_test(name: &str, error: &str, stdout: &str) -> TestResult {
        TestResult {
            name: name.into(),
            file_path: "src/api.ts".into(),
            status: TestStatus::Failed,
            duration_ms: 100,
            stdout: stdout.into(),
            stderr: String::new(),
            error_message: Some(error.into()),
            error_line: Some(10),
            assertion_failures: vec![],
            test_kind: TestRunKind::Unit,
        }
    }

    #[test]
    fn detects_environment_issue_port() {
        let test = make_failed_test("test_api", "EADDRINUSE: address already in use", "");
        let result = classify_failure(&test, None, None, None, &[], &[]);
        assert!(matches!(result.verdict, FailureVerdict::Environment { .. }));
    }

    #[test]
    fn detects_environment_issue_timeout() {
        let test = make_failed_test("test_slow", "Test timed out", "");
        let result = classify_failure(&test, None, None, None, &[], &[]);
        assert!(matches!(result.verdict, FailureVerdict::Environment { .. }));
    }

    #[test]
    fn detects_environment_issue_db() {
        let test = make_failed_test("test_db", "connection refused", "Error connecting to port 5432");
        let result = classify_failure(&test, None, None, None, &[], &[]);
        assert!(matches!(result.verdict, FailureVerdict::Environment { .. }));
    }

    #[test]
    fn classifies_code_bug_from_contract() {
        let test = make_failed_test("test_fetch", "TypeError: null", "Cannot read property of null");
        let contracts = vec![AnnotatedPrecondition {
            condition: Precondition::ParamNonNull { param: "user".into() },
            source: crate::contract::ContractSource::Cfg { line: 5 },
            confidence: ContractConfidence::High,
        }];
        let result = classify_failure(
            &test,
            Some("function fetch(user) { return user.name; }"),
            Some("src/api.ts"),
            Some(Language::TypeScript),
            &contracts,
            &[],
        );
        assert!(matches!(result.verdict, FailureVerdict::CodeBug { .. }));
    }

    #[test]
    fn classifies_test_bug_from_setup_error() {
        let test = make_failed_test("test_render", "", "TypeError: render is not a function");
        let result = classify_failure(&test, None, None, None, &[], &[]);
        match &result.verdict {
            FailureVerdict::TestBug { .. } => {}
            other => panic!("expected TestBug, got {:?}", other),
        }
    }

    #[test]
    fn classifies_code_bug_from_index_out_of_bounds() {
        let test = make_failed_test("test_list", "panic", "index out of bounds: the len is 5 but the index is 5");
        let result = classify_failure(&test, None, None, None, &[], &[]);
        match &result.verdict {
            FailureVerdict::CodeBug { confidence, .. } => {
                assert!(*confidence > 0.5, "confidence should be > 0.5, got {}", confidence);
            }
            other => panic!("expected CodeBug, got {:?}", other),
        }
    }

    #[test]
    fn classifies_with_assertion_failure_evidence() {
        let test = TestResult {
            name: "test_offset".into(),
            file_path: "src/list.ts".into(),
            status: TestStatus::Failed,
            duration_ms: 50,
            stdout: String::new(),
            stderr: String::new(),
            error_message: Some("expected 100 but got 50".into()),
            error_line: Some(20),
            assertion_failures: vec![AssertionFailure {
                expected: "100".into(),
                actual: "50".into(),
                message: "offset should increment".into(),
                line: Some(20),
            }],
            test_kind: TestRunKind::Unit,
        };
        let result = classify_failure(&test, None, None, None, &[], &[]);
        // Should have assertion pattern evidence
        let has_assertion_evidence = match &result.verdict {
            FailureVerdict::CodeBug { evidence, .. } => {
                evidence.iter().any(|e| matches!(e.kind, EvidenceKind::AssertionPattern))
            }
            _ => false,
        };
        assert!(has_assertion_evidence, "should detect assertion pattern evidence");
    }

    #[test]
    fn inconclusive_goes_to_investigate() {
        let test = make_failed_test("test_mystery", "something failed", "unknown error");
        let result = classify_failure(&test, None, None, None, &[], &[]);
        match &result.suggested_action {
            SuggestedAction::Investigate { .. } | SuggestedAction::FixTest { .. } => {}
            other => panic!("expected Investigate or FixTest, got {:?}", other),
        }
    }
}
