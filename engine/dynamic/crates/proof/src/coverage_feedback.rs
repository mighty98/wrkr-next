//! Coverage-guided feedback for the fuzzer.
//!
//! Uses build_cfg and enumerate_branches from testgen to predict which branches
//! would be exercised by given inputs, enabling coverage-guided corpus management.

use std::collections::{HashMap, HashSet};

use crate::cfg::{Constraint, ConstraintValue, CmpOp, VarRef};
use crate::coverage::CoverageReport;
use crate::seeds::SeedValue;
use crate::testgen::{enumerate_branches, Branch, BranchKind};
use wrkr_parser::Language;
use serde::{Deserialize, Serialize};

/// Unique identifier for a branch (line + kind discriminator).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct BranchId {
    pub line: u32,
    pub kind_disc: u8, // 0=IfTrue, 1=IfFalse, 2+=MatchArm index
}

/// Result of coverage analysis: which branches an input would exercise.
#[derive(Debug, Clone, Default)]
pub struct CoverageInfo {
    pub branch_ids: HashSet<BranchId>,
}

/// Evaluate a constraint against concrete input values.
/// Returns Some(true/false) if we can determine the result, None if unknown.
fn evaluate_constraint(
    constraint: &Constraint,
    inputs: &[SeedValue],
    param_names: &[String],
) -> Option<bool> {
    match constraint {
        Constraint::Compare { var, op, value } => {
            let input_val = var_to_value(var, inputs, param_names)?;
            let target = constraint_value_to_comparable(value, inputs, param_names)?;
            Some(compare_values(&input_val, *op, &target))
        }
        Constraint::NotNull(var) => {
            let v = var_to_value(var, inputs, param_names)?;
            Some(!is_null(&v))
        }
        Constraint::IsNull(var) => {
            let v = var_to_value(var, inputs, param_names)?;
            Some(is_null(&v))
        }
        Constraint::NonEmpty(var) => {
            let v = var_to_value(var, inputs, param_names)?;
            Some(is_non_empty(&v))
        }
        Constraint::TypeCheck { var, expected_type } => {
            let v = var_to_value(var, inputs, param_names)?;
            Some(matches_type(&v, expected_type))
        }
        Constraint::Not(inner) => evaluate_constraint(inner, inputs, param_names).map(|b| !b),
        Constraint::And(a, b) => {
            let va = evaluate_constraint(a, inputs, param_names);
            let vb = evaluate_constraint(b, inputs, param_names);
            match (va, vb) {
                (Some(false), _) | (_, Some(false)) => Some(false),
                (Some(true), Some(true)) => Some(true),
                _ => None,
            }
        }
        Constraint::Or(a, b) => {
            let va = evaluate_constraint(a, inputs, param_names);
            let vb = evaluate_constraint(b, inputs, param_names);
            match (va, vb) {
                (Some(true), _) | (_, Some(true)) => Some(true),
                (Some(false), Some(false)) => Some(false),
                _ => None,
            }
        }
    }
}

fn var_to_value(var: &VarRef, inputs: &[SeedValue], param_names: &[String]) -> Option<SeedValue> {
    let name = var.base_name();
    let idx = param_names.iter().position(|p| p == name)?;
    inputs.get(idx).cloned()
}

fn constraint_value_to_comparable(
    v: &ConstraintValue,
    inputs: &[SeedValue],
    param_names: &[String],
) -> Option<SeedValue> {
    match v {
        ConstraintValue::Int(n) => Some(SeedValue::I64(*n)),
        ConstraintValue::Float(f) => Some(SeedValue::F64(*f)),
        ConstraintValue::Str(s) => Some(SeedValue::String(s.clone())),
        ConstraintValue::Bool(b) => Some(SeedValue::Bool(*b)),
        ConstraintValue::Null => Some(SeedValue::Null),
        ConstraintValue::Var(var) => var_to_value(var, inputs, param_names),
    }
}

fn is_null(v: &SeedValue) -> bool {
    matches!(v, SeedValue::Null | SeedValue::Option(None))
}

fn is_non_empty(v: &SeedValue) -> bool {
    match v {
        SeedValue::String(s) => !s.is_empty(),
        SeedValue::Vec(vec) => !vec.is_empty(),
        SeedValue::Bytes(b) => !b.is_empty(),
        _ => true,
    }
}

fn matches_type(v: &SeedValue, expected: &str) -> bool {
    let exp = expected.to_lowercase();
    match v {
        SeedValue::String(_) => exp.contains("str") || exp.contains("string"),
        SeedValue::I64(_) | SeedValue::U64(_) => {
            exp.contains("int") || exp.contains("i64") || exp.contains("i32") || exp.contains("number")
        }
        SeedValue::Bool(_) => exp.contains("bool"),
        SeedValue::F64(_) => exp.contains("float") || exp.contains("f64"),
        SeedValue::Vec(_) => exp.contains("vec") || exp.contains("array") || exp.contains("list"),
        SeedValue::Option(_) => exp.contains("option"),
        _ => false,
    }
}

fn compare_values(lhs: &SeedValue, op: CmpOp, rhs: &SeedValue) -> bool {
    match (lhs, rhs) {
        (SeedValue::I64(a), SeedValue::I64(b)) => match op {
            CmpOp::Eq => a == b,
            CmpOp::Ne => a != b,
            CmpOp::Lt => a < b,
            CmpOp::Le => a <= b,
            CmpOp::Gt => a > b,
            CmpOp::Ge => a >= b,
        },
        (SeedValue::U64(a), SeedValue::U64(b)) => match op {
            CmpOp::Eq => a == b,
            CmpOp::Ne => a != b,
            CmpOp::Lt => a < b,
            CmpOp::Le => a <= b,
            CmpOp::Gt => a > b,
            CmpOp::Ge => a >= b,
        },
        (SeedValue::F64(a), SeedValue::F64(b)) => match op {
            CmpOp::Eq => (*a - *b).abs() < 1e-10,
            CmpOp::Ne => (*a - *b).abs() >= 1e-10,
            CmpOp::Lt => a < b,
            CmpOp::Le => a <= b,
            CmpOp::Gt => a > b,
            CmpOp::Ge => a >= b,
        },
        (SeedValue::String(a), SeedValue::String(b)) => match op {
            CmpOp::Eq => a == b,
            CmpOp::Ne => a != b,
            CmpOp::Lt => a < b,
            CmpOp::Le => a <= b,
            CmpOp::Gt => a > b,
            CmpOp::Ge => a >= b,
        },
        (SeedValue::Bool(a), SeedValue::Bool(b)) => match op {
            CmpOp::Eq => a == b,
            CmpOp::Ne => a != b,
            _ => false,
        },
        _ => {
            // Cross-type: try to coerce
            if let (Some(a), Some(b)) = (as_i64(lhs), as_i64(rhs)) {
                match op {
                    CmpOp::Eq => a == b,
                    CmpOp::Ne => a != b,
                    CmpOp::Lt => a < b,
                    CmpOp::Le => a <= b,
                    CmpOp::Gt => a > b,
                    CmpOp::Ge => a >= b,
                }
            } else {
                false
            }
        }
    }
}

fn as_i64(v: &SeedValue) -> Option<i64> {
    match v {
        SeedValue::I64(n) => Some(*n),
        SeedValue::U64(n) => (*n).try_into().ok(),
        SeedValue::String(s) => s.parse().ok(),
        _ => None,
    }
}

fn branch_to_id(branch: &Branch, idx: usize) -> BranchId {
    let kind_disc = match &branch.kind {
        BranchKind::IfTrue => 0,
        BranchKind::IfFalse => 1,
        _ => 2u8.saturating_add(idx as u8),
    };
    BranchId {
        line: branch.line,
        kind_disc,
    }
}

/// Compute which branches would be exercised by the given inputs.
/// Uses constraint evaluation where available; for branches without constraints
/// (e.g. match arms), we conservatively include them if we cannot rule them out.
pub fn compute_predicted_branches(
    source: &str,
    fn_name: &str,
    lang: Language,
    inputs: &[SeedValue],
    param_names: &[String],
) -> CoverageInfo {
    let branches = enumerate_branches(source, fn_name, lang);
    let mut branch_ids = HashSet::new();

    for (idx, branch) in branches.iter().enumerate() {
        let id = branch_to_id(branch, idx);
        let taken = match &branch.constraint {
            Some(c) => evaluate_constraint(c, inputs, param_names),
            None => {
                // No constraint: we cannot statically determine. Include for diversity.
                None
            }
        };
        match taken {
            Some(true) => {
                branch_ids.insert(id);
            }
            Some(false) => {}
            None => {
                // Unknown: include to avoid missing coverage
                branch_ids.insert(id);
            }
        }
    }

    CoverageInfo { branch_ids }
}

/// Count how many corpus entries cover each branch. Used for energy scheduling.
pub fn branch_coverage_counts(
    corpus: &[Vec<SeedValue>],
    source: &str,
    fn_name: &str,
    lang: Language,
    param_names: &[String],
) -> HashMap<BranchId, usize> {
    let mut counts: HashMap<BranchId, usize> = HashMap::new();
    for inputs in corpus {
        let info = compute_predicted_branches(source, fn_name, lang, inputs, param_names);
        for id in info.branch_ids {
            *counts.entry(id).or_insert(0) += 1;
        }
    }
    counts
}

// ─── Coverage feedback loop (test generation → measure → gaps → iterate) ─────

/// Configuration for a coverage feedback iteration.
#[derive(Debug, Clone)]
pub struct CoverageFeedbackConfig {
    pub target_line_coverage: f32,
    pub target_branch_coverage: f32,
    pub max_iterations: u32,
    pub min_improvement_per_iter: f32,
}

impl Default for CoverageFeedbackConfig {
    fn default() -> Self {
        Self {
            target_line_coverage: 0.80,
            target_branch_coverage: 0.70,
            max_iterations: 5,
            min_improvement_per_iter: 0.02,
        }
    }
}

/// Result of a single feedback iteration.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FeedbackIteration {
    pub iteration: u32,
    pub tests_generated: u32,
    pub tests_passed: u32,
    pub line_coverage_before: f32,
    pub line_coverage_after: f32,
    pub branch_coverage_before: f32,
    pub branch_coverage_after: f32,
    pub uncovered_lines_targeted: Vec<u32>,
    pub improvement: f32,
}

/// Overall result of the coverage feedback loop.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CoverageFeedbackResult {
    pub iterations: Vec<FeedbackIteration>,
    pub final_line_coverage: f32,
    pub final_branch_coverage: f32,
    pub target_reached: bool,
    pub total_tests_generated: u32,
    pub total_tests_passed: u32,
    pub reason_stopped: String,
}

/// A specific uncovered code target.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GapTarget {
    pub line: u32,
    pub text: String,
    pub kind: GapKind,
    pub priority: f32,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub enum GapKind {
    ErrorPath,
    BranchFalse,
    BranchTrue,
    EdgeCase,
    NormalPath,
}

fn classify_gap(line: &str, _lang: Language) -> GapKind {
    let lower = line.to_lowercase();
    if lower.contains("err") || lower.contains("error") || lower.contains("catch")
        || lower.contains("except") || lower.contains("panic")
    {
        GapKind::ErrorPath
    } else if lower.contains("else") || lower.contains("elif") || lower.contains("} else") {
        GapKind::BranchFalse
    } else if lower.contains("if ") || lower.contains("match ") || lower.contains("case ") {
        GapKind::BranchTrue
    } else if lower.contains("none") || lower.contains("null") || lower.contains("empty")
        || lower.contains("zero") || lower.contains("boundary")
    {
        GapKind::EdgeCase
    } else {
        GapKind::NormalPath
    }
}

fn gap_priority(kind: &GapKind) -> f32 {
    match kind {
        GapKind::ErrorPath => 0.95,
        GapKind::EdgeCase => 0.85,
        GapKind::BranchFalse => 0.75,
        GapKind::BranchTrue => 0.65,
        GapKind::NormalPath => 0.50,
    }
}

fn is_trivial_line(line: &str, lang: Language) -> bool {
    let trimmed = line.trim();
    if trimmed.is_empty() || trimmed == "}" || trimmed == ")" || trimmed == "]" { return true; }
    match lang {
        Language::Python => trimmed.starts_with('#') || trimmed.starts_with("import ") || trimmed.starts_with("from ") || trimmed == "pass" || trimmed.starts_with("def ") || trimmed.starts_with("class "),
        Language::Rust => trimmed.starts_with("//") || trimmed.starts_with("use ") || trimmed.starts_with("mod "),
        Language::TypeScript | Language::Tsx => trimmed.starts_with("//") || trimmed.starts_with("import ") || trimmed.starts_with("export "),
        Language::Go => trimmed.starts_with("//") || trimmed.starts_with("import "),
        _ => trimmed.starts_with("//") || trimmed.starts_with('#'),
    }
}

/// Determine which lines need coverage and should be targeted for test generation.
pub fn identify_gaps(
    coverage: &CoverageReport,
    source: &str,
    lang: Language,
) -> Vec<GapTarget> {
    let lines: Vec<&str> = source.lines().collect();
    let mut gaps = Vec::new();

    for &uncovered_line in &coverage.uncovered_lines {
        let idx = uncovered_line.saturating_sub(1) as usize;
        if idx >= lines.len() { continue; }
        let line_text = lines[idx].trim();

        // Skip blank lines, comments, import/use statements
        if line_text.is_empty() { continue; }
        if is_trivial_line(line_text, lang) { continue; }

        let kind = classify_gap(line_text, lang);
        gaps.push(GapTarget {
            line: uncovered_line,
            text: line_text.to_string(),
            kind,
            priority: gap_priority(&kind),
        });
    }

    gaps.sort_by(|a, b| b.priority.partial_cmp(&a.priority).unwrap_or(std::cmp::Ordering::Equal));
    gaps
}

/// Evaluate whether to continue iterating.
pub fn should_continue(
    config: &CoverageFeedbackConfig,
    iterations: &[FeedbackIteration],
    current_coverage: f32,
) -> (bool, String) {
    if iterations.len() as u32 >= config.max_iterations {
        return (false, "max iterations reached".to_string());
    }
    if current_coverage >= config.target_line_coverage {
        return (false, "target coverage reached".to_string());
    }
    if let Some(last) = iterations.last() {
        if last.improvement < config.min_improvement_per_iter {
            return (false, format!("improvement {:.1}% below minimum {:.1}%",
                last.improvement * 100.0, config.min_improvement_per_iter * 100.0));
        }
    }
    (true, "continuing".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn evaluate_compare_gt() {
        use crate::cfg::Constraint;
        let c = Constraint::Compare {
            var: VarRef::Simple("x".into()),
            op: CmpOp::Gt,
            value: ConstraintValue::Int(100),
        };
        let params = vec!["x".into()];
        assert!(evaluate_constraint(&c, &[SeedValue::I64(101)], &params) == Some(true));
        assert!(evaluate_constraint(&c, &[SeedValue::I64(100)], &params) == Some(false));
        assert!(evaluate_constraint(&c, &[SeedValue::I64(99)], &params) == Some(false));
    }

    #[test]
    fn evaluate_not_null() {
        use crate::cfg::Constraint;
        let c = Constraint::NotNull(VarRef::Simple("x".into()));
        let params = vec!["x".into()];
        assert!(evaluate_constraint(&c, &[SeedValue::I64(1)], &params) == Some(true));
        assert!(evaluate_constraint(&c, &[SeedValue::Null], &params) == Some(false));
        assert!(evaluate_constraint(&c, &[SeedValue::Option(None)], &params) == Some(false));
    }

    #[test]
    fn compute_predicted_branches_simple() {
        let source = r#"
fn foo(x: i64) -> i64 {
    if x > 100 { 1 } else { 2 }
}
"#;
        let params = vec!["x".into()];
        let info = compute_predicted_branches(source, "foo", Language::Rust, &[SeedValue::I64(150)], &params);
        assert!(!info.branch_ids.is_empty(), "should predict branch coverage");
    }

    #[test]
    fn coverage_tracking_identifies_new_coverage() {
        let source = r#"
fn classify(x: i64) -> i64 {
    if x > 100 { 1 } else if x < 0 { -1 } else { 0 }
}
"#;
        let params = vec!["x".into()];
        let info_high = compute_predicted_branches(source, "classify", Language::Rust, &[SeedValue::I64(150)], &params);
        let info_low = compute_predicted_branches(source, "classify", Language::Rust, &[SeedValue::I64(-10)], &params);
        let info_mid = compute_predicted_branches(source, "classify", Language::Rust, &[SeedValue::I64(50)], &params);

        let mut all = info_high.branch_ids.clone();
        all.extend(&info_low.branch_ids);
        all.extend(&info_mid.branch_ids);
        assert!(all.len() >= 2, "different inputs should cover different branches");
    }

    #[test]
    fn branch_coverage_counts_aggregates() {
        let source = r#"fn f(x: i64) -> i64 { if x > 0 { 1 } else { 0 } }"#;
        let params = vec!["x".into()];
        let corpus = vec![
            vec![SeedValue::I64(1)],
            vec![SeedValue::I64(2)],
            vec![SeedValue::I64(-1)],
        ];
        let counts = branch_coverage_counts(&corpus, source, "f", Language::Rust, &params);
        assert!(!counts.is_empty());
    }

    #[test]
    fn identify_gaps_skips_trivial() {
        let coverage = CoverageReport {
            uncovered_lines: vec![1, 2, 3, 4],
            ..Default::default()
        };
        let source = "# comment\nimport os\ndef func():\n    x = 1";
        let gaps = identify_gaps(&coverage, source, Language::Python);
        assert_eq!(gaps.len(), 1); // only "x = 1" is non-trivial
    }

    #[test]
    fn classify_error_path() {
        assert!(matches!(classify_gap("    except ValueError:", Language::Python), GapKind::ErrorPath));
        assert!(matches!(classify_gap("    } else {", Language::Rust), GapKind::BranchFalse));
    }

    #[test]
    fn should_stop_at_target() {
        let config = CoverageFeedbackConfig { target_line_coverage: 0.8, ..Default::default() };
        let (cont, _) = should_continue(&config, &[], 0.85);
        assert!(!cont);
    }
}
