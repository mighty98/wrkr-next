//! Test Management Integration — CRUD bridge to Zephyr Scale, TestRail, and similar tools.
//!
//! Syncs wrkr's test artifacts (generated tests, coverage gaps, quality reports)
//! with external test management systems. Supports:
//!
//! - **Push**: Create/update test cases from generated tests
//! - **Pull**: Import existing test cases for gap analysis
//! - **Sync**: Link test executions to coverage data
//! - **HITL**: Mark tests as approved/rejected/needs-edit in the TMS

use crate::test_impact::{CoverageGap, GapKind, GapSeverity, TestableSurface, SurfaceKind};
use crate::testgen::GeneratedTest;
use crate::unified_gate::UnifiedGateResult;
use wrkr_parser::Language;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

/// Supported test management systems.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TmsProvider {
    ZephyrScale,
    TestRail,
    Xray,
    QTest,
}

/// Configuration for TMS integration.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TmsConfig {
    pub provider: TmsProvider,
    pub project_key: String,
    pub base_url: Option<String>,
    pub api_token: Option<String>,
    pub auto_sync: bool,
    pub folder_name: Option<String>,
    pub default_priority: String,
    pub default_status: String,
}

impl Default for TmsConfig {
    fn default() -> Self {
        Self {
            provider: TmsProvider::ZephyrScale,
            project_key: String::new(),
            base_url: None,
            api_token: None,
            auto_sync: false,
            folder_name: Some("wrkr-generated".into()),
            default_priority: "Normal".into(),
            default_status: "Draft".into(),
        }
    }
}

/// A test case ready to be synced to a TMS.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TmsTestCase {
    pub external_id: Option<String>,
    pub name: String,
    pub objective: String,
    pub precondition: String,
    pub steps: Vec<TmsTestStep>,
    pub expected_result: String,
    pub priority: String,
    pub status: String,
    pub labels: Vec<String>,
    pub folder: Option<String>,
    pub source_surface: String,
    pub source_file: String,
    pub source_line: u32,
    pub generated_code: String,
    pub language: String,
    pub wrkr_hash: u64,
    pub hitl_status: HitlStatus,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TmsTestStep {
    pub description: String,
    pub expected_result: String,
    pub test_data: Option<String>,
}

/// HITL status for a generated test.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum HitlStatus {
    Pending,
    Approved,
    Rejected,
    NeedsEdit,
    AutoApproved,
}

impl Default for HitlStatus {
    fn default() -> Self { Self::Pending }
}

/// A test execution result to sync back.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TmsExecution {
    pub test_case_id: String,
    pub status: ExecutionStatus,
    pub duration_ms: u64,
    pub environment: String,
    pub comment: String,
    pub actual_result: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ExecutionStatus {
    Pass,
    Fail,
    Blocked,
    NotExecuted,
}

/// A test cycle grouping executions.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TmsCycle {
    pub name: String,
    pub description: String,
    pub test_case_ids: Vec<String>,
    pub environment: String,
    pub planned_start: Option<String>,
    pub planned_end: Option<String>,
}

/// Convert a generated test into a TMS test case.
pub fn generated_test_to_tms(
    test: &GeneratedTest,
    surface: &TestableSurface,
    config: &TmsConfig,
) -> TmsTestCase {
    let objective = match surface.kind {
        SurfaceKind::Function | SurfaceKind::Method => {
            format!("Verify {} behaves correctly for all inputs and edge cases", surface.name)
        }
        SurfaceKind::Route => format!("Verify API endpoint {} returns correct responses", surface.name),
        SurfaceKind::Component => format!("Verify UI component {} renders and interacts correctly", surface.name),
        SurfaceKind::ConfigEntry => format!("Verify config {} is properly validated", surface.name),
        SurfaceKind::Migration => format!("Verify migration {} applies and rolls back cleanly", surface.name),
    };

    let steps = extract_test_steps_from_code(&test.content, test.lang);

    TmsTestCase {
        external_id: None,
        name: format!("[wrkr] {}", surface.name),
        objective,
        precondition: format!("Source file: {} (line {})", surface.file_path, surface.line),
        steps,
        expected_result: "All assertions pass".into(),
        priority: config.default_priority.clone(),
        status: config.default_status.clone(),
        labels: vec!["wrkr-generated".into(), format!("{:?}", surface.kind).to_lowercase()],
        folder: config.folder_name.clone(),
        source_surface: surface.fqn.clone(),
        source_file: surface.file_path.clone(),
        source_line: surface.line,
        generated_code: test.content.clone(),
        language: format!("{:?}", test.lang),
        wrkr_hash: surface.hash,
        hitl_status: HitlStatus::Pending,
    }
}

/// Convert a coverage gap into a TMS test case placeholder.
pub fn gap_to_tms_placeholder(gap: &CoverageGap, config: &TmsConfig) -> TmsTestCase {
    let name = format!("[wrkr-gap] {} — {:?}", gap.surface.name, gap.gap_kind);
    let objective = format!(
        "Address coverage gap: {} ({})",
        gap.description, format!("{:?}", gap.severity)
    );

    TmsTestCase {
        external_id: None,
        name,
        objective,
        precondition: format!("Source: {} line {}", gap.surface.file_path, gap.surface.line),
        steps: vec![TmsTestStep {
            description: format!("Implement test for: {}", gap.description),
            expected_result: "Gap is covered".into(),
            test_data: None,
        }],
        expected_result: "Coverage gap addressed".into(),
        priority: match gap.severity {
            GapSeverity::Critical => "Critical".into(),
            GapSeverity::High => "High".into(),
            GapSeverity::Medium => "Normal".into(),
            GapSeverity::Low => "Low".into(),
        },
        status: "Draft".into(),
        labels: vec!["wrkr-gap".into(), format!("{:?}", gap.gap_kind).to_lowercase()],
        folder: config.folder_name.clone(),
        source_surface: gap.surface.fqn.clone(),
        source_file: gap.surface.file_path.clone(),
        source_line: gap.surface.line,
        generated_code: String::new(),
        language: String::new(),
        wrkr_hash: gap.surface.hash,
        hitl_status: HitlStatus::Pending,
    }
}

/// Build a Zephyr Scale createTestCase payload.
pub fn to_zephyr_create_payload(tc: &TmsTestCase, project_key: &str) -> serde_json::Value {
    let steps: Vec<serde_json::Value> = tc.steps.iter().map(|s| {
        let mut step = serde_json::json!({
            "inline": {
                "description": s.description,
                "expectedResult": s.expected_result,
            }
        });
        if let Some(data) = &s.test_data {
            step["inline"]["testData"] = serde_json::json!(data);
        }
        step
    }).collect();

    serde_json::json!({
        "projectKey": project_key,
        "name": tc.name,
        "objective": tc.objective,
        "precondition": tc.precondition,
        "labels": tc.labels,
        "folder": tc.folder.as_deref().map(|f| format!("/{}", f)),
        "status": tc.status,
        "priority": tc.priority,
        "testScript": {
            "type": "STEP_BY_STEP",
            "steps": steps,
        },
        "customFields": {
            "wrkr_hash": tc.wrkr_hash.to_string(),
            "wrkr_source_file": tc.source_file,
            "wrkr_source_line": tc.source_line,
            "wrkr_language": tc.language,
            "wrkr_hitl_status": format!("{:?}", tc.hitl_status),
        },
    })
}

/// Build a Zephyr Scale createTestExecution payload.
pub fn to_zephyr_execution_payload(
    exec: &TmsExecution,
    project_key: &str,
) -> serde_json::Value {
    let status = match exec.status {
        ExecutionStatus::Pass => "Pass",
        ExecutionStatus::Fail => "Fail",
        ExecutionStatus::Blocked => "Blocked",
        ExecutionStatus::NotExecuted => "Not Executed",
    };

    serde_json::json!({
        "projectKey": project_key,
        "testCaseKey": exec.test_case_id,
        "statusName": status,
        "environmentName": exec.environment,
        "executionTime": exec.duration_ms,
        "comment": exec.comment,
        "actualResult": exec.actual_result,
    })
}

/// Build a Zephyr Scale createTestCycle payload.
pub fn to_zephyr_cycle_payload(
    cycle: &TmsCycle,
    project_key: &str,
) -> serde_json::Value {
    serde_json::json!({
        "projectKey": project_key,
        "name": cycle.name,
        "description": cycle.description,
        "items": cycle.test_case_ids.iter().map(|id| {
            serde_json::json!({ "testCaseKey": id })
        }).collect::<Vec<_>>(),
    })
}

/// Build a TestRail add_case payload (POST /api/v2/add_case/{section_id}).
pub fn to_testrail_create_payload(tc: &TmsTestCase, section_id: u32) -> serde_json::Value {
    let steps: Vec<serde_json::Value> = tc.steps.iter().map(|s| {
        serde_json::json!({
            "content": s.description,
            "expected": s.expected_result,
        })
    }).collect();

    serde_json::json!({
        "title": tc.name,
        "custom_preconds": tc.precondition,
        "custom_steps_separated": steps,
        "custom_expected": tc.expected_result,
        "priority_id": testrail_priority(&tc.priority),
        "type_id": 1,
        "refs": tc.source_surface,
        "custom_wrkr_hash": tc.wrkr_hash.to_string(),
        "custom_wrkr_source": format!("{}:{}", tc.source_file, tc.source_line),
    })
}

fn testrail_priority(p: &str) -> u32 {
    match p.to_lowercase().as_str() {
        "critical" => 4,
        "high" => 3,
        "normal" | "medium" => 2,
        "low" => 1,
        _ => 2,
    }
}

/// Build a TestRail add_result payload (POST /api/v2/add_result/{test_id}).
pub fn to_testrail_execution_payload(exec: &TmsExecution) -> serde_json::Value {
    let status_id = match exec.status {
        ExecutionStatus::Pass => 1,
        ExecutionStatus::Blocked => 2,
        ExecutionStatus::Fail => 5,
        ExecutionStatus::NotExecuted => 3,
    };

    serde_json::json!({
        "status_id": status_id,
        "comment": exec.comment,
        "elapsed": format!("{}ms", exec.duration_ms),
        "custom_actual": exec.actual_result,
    })
}

/// Build a TestRail add_run payload (POST /api/v2/add_run/{project_id}).
pub fn to_testrail_cycle_payload(cycle: &TmsCycle, project_id: u32) -> serde_json::Value {
    serde_json::json!({
        "name": cycle.name,
        "description": cycle.description,
        "include_all": false,
        "case_ids": cycle.test_case_ids.iter().filter_map(|id| id.parse::<u32>().ok()).collect::<Vec<_>>(),
    })
}

/// Build an Xray import test payload (POST /rest/raven/1.0/import/test).
pub fn to_xray_create_payload(tc: &TmsTestCase, project_key: &str) -> serde_json::Value {
    let steps: Vec<serde_json::Value> = tc.steps.iter().enumerate().map(|(i, s)| {
        serde_json::json!({
            "index": i + 1,
            "action": s.description,
            "result": s.expected_result,
            "data": s.test_data.as_deref().unwrap_or(""),
        })
    }).collect();

    serde_json::json!({
        "fields": {
            "project": { "key": project_key },
            "summary": tc.name,
            "description": tc.objective,
            "issuetype": { "name": "Test" },
            "labels": tc.labels,
        },
        "xpiDefinition": {
            "steps": steps,
        },
    })
}

/// Build an Xray test execution import payload.
pub fn to_xray_execution_payload(
    exec: &TmsExecution,
    project_key: &str,
    test_plan_key: Option<&str>,
) -> serde_json::Value {
    let status = match exec.status {
        ExecutionStatus::Pass => "PASS",
        ExecutionStatus::Fail => "FAIL",
        ExecutionStatus::Blocked => "ABORTED",
        ExecutionStatus::NotExecuted => "TODO",
    };

    let mut payload = serde_json::json!({
        "info": {
            "project": project_key,
            "summary": format!("wrkr execution — {}", exec.environment),
            "description": exec.comment,
        },
        "tests": [{
            "testKey": exec.test_case_id,
            "status": status,
            "comment": exec.comment,
            "actualResult": exec.actual_result,
        }],
    });

    if let Some(plan) = test_plan_key {
        payload["info"]["testPlanKey"] = serde_json::json!(plan);
    }
    payload
}

/// Build a qTest create test case payload (POST /api/v3/projects/{project_id}/test-cases).
pub fn to_qtest_create_payload(tc: &TmsTestCase, module_id: u64) -> serde_json::Value {
    let steps: Vec<serde_json::Value> = tc.steps.iter().enumerate().map(|(i, s)| {
        serde_json::json!({
            "order": i + 1,
            "description": s.description,
            "expected_result": s.expected_result,
        })
    }).collect();

    serde_json::json!({
        "name": tc.name,
        "description": tc.objective,
        "precondition": tc.precondition,
        "test_steps": steps,
        "parent_id": module_id,
        "properties": [{
            "field_name": "Automation",
            "field_value": "wrkr-generated",
        }],
    })
}

/// Build a qTest test log (execution) payload.
pub fn to_qtest_execution_payload(exec: &TmsExecution) -> serde_json::Value {
    let status = match exec.status {
        ExecutionStatus::Pass => "PASS",
        ExecutionStatus::Fail => "FAIL",
        ExecutionStatus::Blocked => "BLOCKED",
        ExecutionStatus::NotExecuted => "UNEXECUTED",
    };

    serde_json::json!({
        "status": { "name": status },
        "exe_start_date": "",
        "exe_end_date": "",
        "note": exec.comment,
        "actual_result": exec.actual_result,
        "properties": [{
            "field_name": "Automation Status",
            "field_value": "wrkr-automated",
        }],
    })
}

/// Extract structured test steps from generated test code.
fn extract_test_steps_from_code(code: &str, lang: Language) -> Vec<TmsTestStep> {
    let mut steps = Vec::new();
    let test_markers = ["#[test]", "def test_", "it('", "it(\"", "test('", "test(\"",
        "func Test", "@Test"];

    let mut current_name = String::new();
    let mut current_body = String::new();
    let mut in_test = false;
    let mut brace_depth = 0i32;

    for line in code.lines() {
        let trimmed = line.trim();
        if test_markers.iter().any(|m| trimmed.contains(m)) {
            if in_test && !current_name.is_empty() {
                let expected = extract_expected_from_body(&current_body);
                steps.push(TmsTestStep {
                    description: format!("Execute: {}", current_name),
                    expected_result: expected,
                    test_data: None,
                });
            }
            current_name = extract_test_name(trimmed);
            current_body.clear();
            in_test = true;
            brace_depth = 0;
        }

        if in_test {
            brace_depth += trimmed.matches('{').count() as i32;
            brace_depth -= trimmed.matches('}').count() as i32;
            current_body.push_str(line);
            current_body.push('\n');

            if brace_depth <= 0 && current_body.len() > 10 {
                let expected = extract_expected_from_body(&current_body);
                steps.push(TmsTestStep {
                    description: format!("Execute: {}", current_name),
                    expected_result: expected,
                    test_data: None,
                });
                current_name.clear();
                current_body.clear();
                in_test = false;
            }
        }
    }

    if in_test && !current_name.is_empty() {
        let expected = extract_expected_from_body(&current_body);
        steps.push(TmsTestStep {
            description: format!("Execute: {}", current_name),
            expected_result: expected,
            test_data: None,
        });
    }

    if steps.is_empty() {
        steps.push(TmsTestStep {
            description: "Run generated test suite".into(),
            expected_result: "All assertions pass".into(),
            test_data: None,
        });
    }

    steps
}

fn extract_test_name(line: &str) -> String {
    if let Some(start) = line.find("fn test_") {
        let rest = &line[start + 3..];
        let end = rest.find('(').unwrap_or(rest.len());
        return rest[..end].to_string();
    }
    if let Some(start) = line.find("def test_") {
        let rest = &line[start + 4..];
        let end = rest.find('(').unwrap_or(rest.len());
        return rest[..end].to_string();
    }
    for delim in ["it('", "it(\"", "test('", "test(\""] {
        if let Some(start) = line.find(delim) {
            let rest = &line[start + delim.len()..];
            let close = if delim.contains('\'') { '\'' } else { '"' };
            let end = rest.find(close).unwrap_or(rest.len());
            return rest[..end].to_string();
        }
    }
    if let Some(start) = line.find("func Test") {
        let rest = &line[start + 5..];
        let end = rest.find('(').unwrap_or(rest.len());
        return rest[..end].to_string();
    }
    "test".into()
}

fn extract_expected_from_body(body: &str) -> String {
    let assertion_patterns = [
        ("assert_eq!", "Values are equal"),
        ("assert_ne!", "Values differ"),
        ("assert!(", "Condition is true"),
        ("is_ok()", "Returns Ok"),
        ("is_err()", "Returns Err"),
        ("toEqual(", "Value equals expected"),
        ("toThrow(", "Throws an error"),
        ("not.toThrow(", "Does not throw"),
        ("toBeDefined(", "Value is defined"),
        ("pytest.raises", "Raises exception"),
        ("assert result", "Result is valid"),
        ("t.Error(", "No error occurs"),
        ("assertThrows", "Throws exception"),
        ("assertDoesNotThrow", "Does not throw"),
        ("assertNotNull", "Not null"),
        ("assertEquals", "Values are equal"),
    ];

    let mut expectations = Vec::new();
    for (pattern, meaning) in assertion_patterns {
        if body.contains(pattern) {
            expectations.push(meaning.to_string());
        }
    }

    if expectations.is_empty() {
        "Test completes without failure".into()
    } else {
        expectations.dedup();
        expectations.join("; ")
    }
}

/// HITL review batch — a set of generated tests awaiting human review.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HitlReviewBatch {
    pub batch_id: String,
    pub created_at: u64,
    pub tests: Vec<HitlReviewItem>,
    pub overall_status: HitlBatchStatus,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HitlReviewItem {
    pub id: String,
    pub test_case: TmsTestCase,
    pub status: HitlStatus,
    pub reviewer_comment: Option<String>,
    pub edited_code: Option<String>,
    pub reviewed_at: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum HitlBatchStatus {
    PendingReview,
    PartiallyReviewed,
    FullyReviewed,
    Applied,
}

/// Create a HITL review batch from generated tests.
pub fn create_review_batch(
    tests: &[GeneratedTest],
    surfaces: &[TestableSurface],
    config: &TmsConfig,
) -> HitlReviewBatch {
    let batch_id = format!("batch-{}", epoch_ms());
    let mut items = Vec::new();

    for (i, test) in tests.iter().enumerate() {
        let surface = surfaces.get(i).or(surfaces.first());
        let tc = if let Some(s) = surface {
            generated_test_to_tms(test, s, config)
        } else {
            continue;
        };

        items.push(HitlReviewItem {
            id: format!("{}-{}", batch_id, i),
            test_case: tc,
            status: HitlStatus::Pending,
            reviewer_comment: None,
            edited_code: None,
            reviewed_at: None,
        });
    }

    HitlReviewBatch {
        batch_id,
        created_at: epoch_ms(),
        tests: items,
        overall_status: HitlBatchStatus::PendingReview,
    }
}

/// Apply HITL review decisions to a batch.
pub fn apply_review(batch: &mut HitlReviewBatch, reviews: &[HitlReviewDecision]) {
    for review in reviews {
        if let Some(item) = batch.tests.iter_mut().find(|t| t.id == review.item_id) {
            item.status = review.status;
            item.reviewer_comment = review.comment.clone();
            item.edited_code = review.edited_code.clone();
            item.reviewed_at = Some(epoch_ms());

            if let Some(edited) = &review.edited_code {
                item.test_case.generated_code = edited.clone();
            }
        }
    }

    let all_reviewed = batch.tests.iter().all(|t| t.status != HitlStatus::Pending);
    let any_reviewed = batch.tests.iter().any(|t| t.status != HitlStatus::Pending);
    batch.overall_status = if all_reviewed {
        HitlBatchStatus::FullyReviewed
    } else if any_reviewed {
        HitlBatchStatus::PartiallyReviewed
    } else {
        HitlBatchStatus::PendingReview
    };
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HitlReviewDecision {
    pub item_id: String,
    pub status: HitlStatus,
    pub comment: Option<String>,
    pub edited_code: Option<String>,
}

/// Get only approved tests from a batch (for writing to disk or syncing to TMS).
pub fn approved_tests(batch: &HitlReviewBatch) -> Vec<&HitlReviewItem> {
    batch.tests.iter()
        .filter(|t| t.status == HitlStatus::Approved || t.status == HitlStatus::AutoApproved)
        .collect()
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
    use crate::test_impact::*;
    use crate::signature_parser::ParamInfo;

    fn make_surface() -> TestableSurface {
        TestableSurface {
            hash: 42,
            name: "validate_email".into(),
            fqn: "auth::validate_email".into(),
            kind: SurfaceKind::Function,
            file_path: "src/auth.rs".into(),
            line: 10,
            metadata: SurfaceMetadata::Logic {
                param_count: 1,
                param_types: vec![],
                has_error_return: true,
                complexity: 5,
                is_public: true,
            },
        }
    }

    fn make_test() -> GeneratedTest {
        GeneratedTest {
            file_path: "src/auth_test.rs".into(),
            content: "#[test]\nfn test_validate_email_valid() {\n    assert!(validate_email(\"a@b.com\").is_ok());\n}\n#[test]\nfn test_validate_email_invalid() {\n    assert!(validate_email(\"\").is_err());\n}".into(),
            lang: Language::Rust,
            test_count: 2,
            covers_crashes: false,
        }
    }

    #[test]
    fn generated_test_converts_to_tms() {
        let tc = generated_test_to_tms(&make_test(), &make_surface(), &TmsConfig::default());
        assert!(tc.name.contains("validate_email"));
        assert!(!tc.steps.is_empty());
        assert_eq!(tc.hitl_status, HitlStatus::Pending);
    }

    #[test]
    fn zephyr_payload_has_required_fields() {
        let tc = generated_test_to_tms(&make_test(), &make_surface(), &TmsConfig::default());
        let payload = to_zephyr_create_payload(&tc, "PROJ");
        assert_eq!(payload["projectKey"], "PROJ");
        assert!(payload["name"].as_str().unwrap().contains("validate_email"));
        assert!(payload["testScript"]["steps"].as_array().unwrap().len() > 0);
    }

    #[test]
    fn hitl_review_batch_lifecycle() {
        let tests = vec![make_test()];
        let surfaces = vec![make_surface()];
        let mut batch = create_review_batch(&tests, &surfaces, &TmsConfig::default());
        assert_eq!(batch.overall_status, HitlBatchStatus::PendingReview);
        assert_eq!(batch.tests.len(), 1);

        let reviews = vec![HitlReviewDecision {
            item_id: batch.tests[0].id.clone(),
            status: HitlStatus::Approved,
            comment: Some("Looks good".into()),
            edited_code: None,
        }];
        apply_review(&mut batch, &reviews);
        assert_eq!(batch.overall_status, HitlBatchStatus::FullyReviewed);
        assert_eq!(batch.tests[0].status, HitlStatus::Approved);

        let approved = approved_tests(&batch);
        assert_eq!(approved.len(), 1);
    }

    #[test]
    fn extract_steps_from_rust_test() {
        let code = "#[test]\nfn test_valid() {\n    assert!(validate_email(\"a@b.com\").is_ok());\n}";
        let steps = extract_test_steps_from_code(code, Language::Rust);
        assert!(!steps.is_empty());
        assert!(steps[0].expected_result.contains("Ok") || steps[0].expected_result.contains("true"));
    }

    #[test]
    fn gap_to_placeholder_sets_priority() {
        let gap = CoverageGap {
            surface: make_surface(),
            gap_kind: GapKind::Untested,
            severity: GapSeverity::Critical,
            description: "untested function".into(),
            suggested_test_types: vec![],
        };
        let tc = gap_to_tms_placeholder(&gap, &TmsConfig::default());
        assert_eq!(tc.priority, "Critical");
        assert!(tc.labels.contains(&"wrkr-gap".to_string()));
    }

    #[test]
    fn testrail_payload_structure() {
        let tc = generated_test_to_tms(&make_test(), &make_surface(), &TmsConfig::default());
        let payload = to_testrail_create_payload(&tc, 1);
        assert!(payload["title"].as_str().unwrap().contains("validate_email"));
        assert!(payload["custom_steps_separated"].as_array().unwrap().len() > 0);
    }

    #[test]
    fn xray_payload_structure() {
        let tc = generated_test_to_tms(&make_test(), &make_surface(), &TmsConfig::default());
        let payload = to_xray_create_payload(&tc, "PROJ");
        assert_eq!(payload["fields"]["project"]["key"], "PROJ");
        assert!(payload["xpiDefinition"]["steps"].as_array().unwrap().len() > 0);
    }

    #[test]
    fn qtest_payload_structure() {
        let tc = generated_test_to_tms(&make_test(), &make_surface(), &TmsConfig::default());
        let payload = to_qtest_create_payload(&tc, 100);
        assert!(payload["name"].as_str().unwrap().contains("validate_email"));
        assert_eq!(payload["parent_id"], 100);
    }
}
