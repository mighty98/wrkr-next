//! Quality Gate — aggregates all analysis layers into a single pass/fail score.
//!
//! Produces a grade (A-F), a numeric score (0-100), and a pass/fail verdict
//! based on configurable thresholds per category.

use wrkr_core::issue::{Category, IssueStore, Severity};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

/// Overall quality gate result.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QualityGateResult {
    pub score: f64,
    pub grade: Grade,
    pub passed: bool,
    pub category_scores: HashMap<String, CategoryScore>,
    pub summary: GateSummary,
    pub thresholds: GateThresholds,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum Grade {
    A,
    B,
    C,
    D,
    F,
}

impl std::fmt::Display for Grade {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Grade::A => write!(f, "A"),
            Grade::B => write!(f, "B"),
            Grade::C => write!(f, "C"),
            Grade::D => write!(f, "D"),
            Grade::F => write!(f, "F"),
        }
    }
}

/// Score breakdown per category.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CategoryScore {
    pub category: String,
    pub score: f64,
    pub error_count: u64,
    pub warning_count: u64,
    pub info_count: u64,
    pub weight: f64,
}

/// Summary statistics.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GateSummary {
    pub total_issues: u64,
    pub errors: u64,
    pub warnings: u64,
    pub infos: u64,
    pub hints: u64,
    pub files_analyzed: usize,
    pub functions_analyzed: usize,
    pub contracts_proven: usize,
    pub contracts_violated: usize,
    pub layers_active: Vec<String>,
}

/// Configurable thresholds for pass/fail.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GateThresholds {
    pub max_errors: u64,
    pub max_warnings: u64,
    pub min_score: f64,
    pub max_critical_security: u64,
    pub max_blocker_bugs: u64,
    /// Minimum design fidelity (0-100). Only enforced if design mappings exist.
    #[serde(default)]
    pub min_design_fidelity: Option<f64>,
    pub category_overrides: HashMap<String, CategoryThreshold>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CategoryThreshold {
    pub max_errors: u64,
    pub max_warnings: u64,
}

impl Default for GateThresholds {
    fn default() -> Self {
        Self {
            max_errors: 0,
            max_warnings: 50,
            min_score: 70.0,
            max_critical_security: 0,
            max_blocker_bugs: 0,
            min_design_fidelity: None,
            category_overrides: HashMap::new(),
        }
    }
}

/// Category weights for scoring (higher = more important).
fn category_weights() -> HashMap<Category, f64> {
    let mut w = HashMap::new();
    w.insert(Category::Security, 15.0);
    w.insert(Category::Vulnerability, 15.0);
    w.insert(Category::Bug, 12.0);
    w.insert(Category::Contract, 10.0);
    w.insert(Category::Concurrency, 10.0);
    w.insert(Category::ResourceLeak, 8.0);
    w.insert(Category::ErrorHandling, 8.0);
    w.insert(Category::SecurityPosture, 7.0);
    w.insert(Category::Performance, 5.0);
    w.insert(Category::TypeSafety, 4.0);
    w.insert(Category::ProtocolViolation, 4.0);
    w.insert(Category::Complexity, 3.0);
    w.insert(Category::DeadCode, 2.0);
    w.insert(Category::Duplication, 2.0);
    w.insert(Category::CodeSmell, 1.0);
    w.insert(Category::SecretLeak, 15.0);
    w.insert(Category::DependencyVuln, 12.0);
    w.insert(Category::LicenseRisk, 5.0);
    w.insert(Category::FunctionalBug, 11.0);
    w.insert(Category::DesignFidelity, 10.0);
    w
}

fn category_name(cat: Category) -> &'static str {
    match cat {
        Category::Security => "Security",
        Category::Vulnerability => "Vulnerability",
        Category::Bug => "Bug",
        Category::Contract => "Contract",
        Category::Concurrency => "Concurrency",
        Category::ResourceLeak => "ResourceLeak",
        Category::ErrorHandling => "ErrorHandling",
        Category::SecurityPosture => "SecurityPosture",
        Category::Performance => "Performance",
        Category::TypeSafety => "TypeSafety",
        Category::ProtocolViolation => "ProtocolViolation",
        Category::Complexity => "Complexity",
        Category::DeadCode => "DeadCode",
        Category::Duplication => "Duplication",
        Category::CodeSmell => "CodeSmell",
        Category::SecretLeak => "SecretLeak",
        Category::DependencyVuln => "DependencyVuln",
        Category::LicenseRisk => "LicenseRisk",
        Category::FunctionalBug => "FunctionalBug",
        Category::DesignFidelity => "DesignFidelity",
    }
}

/// Penalty per issue based on severity.
fn severity_penalty(severity: Severity) -> f64 {
    match severity {
        Severity::Error => 5.0,
        Severity::Warning => 2.0,
        Severity::Info => 0.5,
        Severity::Hint => 0.1,
    }
}

/// Run the quality gate against the issue store.
/// `design_fidelity_score`: average fidelity (0-100) across DesignMappings if any exist, or None if none configured.
pub fn evaluate_quality_gate(
    issue_store: &IssueStore,
    thresholds: &GateThresholds,
    functions_analyzed: usize,
    contracts_proven: usize,
    contracts_violated: usize,
    design_fidelity_score: Option<f64>,
) -> QualityGateResult {
    let all_issues = issue_store.query(None, None, None, None);
    let [errors, warnings, infos, hints] = issue_store.severity_counts();

    // Group issues by category
    let mut by_category: HashMap<Category, (u64, u64, u64)> = HashMap::new();
    for issue in &all_issues {
        let entry = by_category.entry(issue.category).or_insert((0, 0, 0));
        match issue.severity {
            Severity::Error => entry.0 += 1,
            Severity::Warning => entry.1 += 1,
            Severity::Info | Severity::Hint => entry.2 += 1,
        }
    }

    let weights = category_weights();
    let total_weight: f64 = weights.values().sum();

    // Compute per-category scores
    let mut category_scores = HashMap::new();
    let mut weighted_sum = 0.0;

    for (cat, weight) in &weights {
        let name = category_name(*cat).to_string();
        let (cat_score, errs, warns, info_count) = if *cat == Category::DesignFidelity {
            let score = design_fidelity_score.unwrap_or(100.0);
            (score.max(0.0).min(100.0), 0, 0, 0)
        } else {
            let (errs, warns, info_count) = by_category.get(cat).copied().unwrap_or((0, 0, 0));
            let penalty = errs as f64 * severity_penalty(Severity::Error)
                + warns as f64 * severity_penalty(Severity::Warning)
                + info_count as f64 * severity_penalty(Severity::Info);
            let scale = if functions_analyzed > 0 {
                (functions_analyzed as f64 / 10.0).max(1.0)
            } else {
                1.0
            };
            let cat_score = (100.0 - penalty / scale).max(0.0).min(100.0);
            (cat_score, errs, warns, info_count)
        };

        category_scores.insert(name.clone(), CategoryScore {
            category: name,
            score: cat_score,
            error_count: errs,
            warning_count: warns,
            info_count,
            weight: *weight,
        });

        weighted_sum += cat_score * weight;
    }

    // Bonus for proven contracts
    let proof_bonus = if functions_analyzed > 0 {
        let proven_ratio = contracts_proven as f64 / functions_analyzed as f64;
        proven_ratio * 5.0 // Up to 5 bonus points
    } else {
        0.0
    };

    let base_score = weighted_sum / total_weight;
    let score = (base_score + proof_bonus).min(100.0);

    let grade = score_to_grade(score);

    // Determine pass/fail
    let security_errors = by_category.get(&Category::Security).map(|s| s.0).unwrap_or(0)
        + by_category.get(&Category::Vulnerability).map(|s| s.0).unwrap_or(0);

    let mut passed = true;
    if errors > thresholds.max_errors { passed = false; }
    if warnings > thresholds.max_warnings { passed = false; }
    if score < thresholds.min_score { passed = false; }
    if security_errors > thresholds.max_critical_security { passed = false; }

    // Check category overrides
    for (cat_name, cat_threshold) in &thresholds.category_overrides {
        if let Some(cs) = category_scores.get(cat_name) {
            if cs.error_count > cat_threshold.max_errors { passed = false; }
            if cs.warning_count > cat_threshold.max_warnings { passed = false; }
        }
    }

    // Check min_design_fidelity (only when design mappings exist)
    if let (Some(min_fid), Some(score)) = (thresholds.min_design_fidelity, design_fidelity_score) {
        if score < min_fid {
            passed = false;
        }
    }

    // Determine active layers
    let mut layers = Vec::new();
    for cat in by_category.keys() {
        layers.push(category_name(*cat).to_string());
    }
    layers.sort();
    // Always include core layers
    for core in &["Contract", "Security", "Vulnerability"] {
        if !layers.contains(&core.to_string()) {
            layers.push(core.to_string());
        }
    }

    // Count unique files
    let files: std::collections::HashSet<&str> = all_issues.iter().map(|i| i.file.as_str()).collect();

    QualityGateResult {
        score,
        grade,
        passed,
        category_scores,
        summary: GateSummary {
            total_issues: errors + warnings + infos + hints,
            errors,
            warnings,
            infos,
            hints,
            files_analyzed: files.len(),
            functions_analyzed,
            contracts_proven,
            contracts_violated,
            layers_active: layers,
        },
        thresholds: thresholds.clone(),
    }
}

fn score_to_grade(score: f64) -> Grade {
    if score >= 90.0 { Grade::A }
    else if score >= 80.0 { Grade::B }
    else if score >= 70.0 { Grade::C }
    else if score >= 50.0 { Grade::D }
    else { Grade::F }
}

/// Trend-based quality gate configuration.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TrendGateConfig {
    pub coverage_delta_min: f32,
    pub new_code_coverage_min: f32,
    pub max_new_issues: u32,
    pub max_regressions: u32,
}

impl Default for TrendGateConfig {
    fn default() -> Self {
        Self {
            coverage_delta_min: -0.02,
            new_code_coverage_min: 0.80,
            max_new_issues: 10,
            max_regressions: 0,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TrendGateResult {
    pub passed: bool,
    pub checks: Vec<TrendCheck>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TrendCheck {
    pub name: String,
    pub passed: bool,
    pub message: String,
    pub value: f32,
    pub threshold: f32,
}

/// Evaluate trend-based quality gate by comparing current scan with previous.
pub fn evaluate_trend_gate(
    current: &QualityGateResult,
    previous: Option<&QualityGateResult>,
    new_issues: u32,
    coverage_delta: f32,
    config: &TrendGateConfig,
) -> TrendGateResult {
    let mut checks = Vec::new();
    let mut passed = true;

    // Check 1: Coverage delta
    if coverage_delta < config.coverage_delta_min {
        checks.push(TrendCheck {
            name: "coverage_delta".to_string(),
            passed: false,
            message: format!("Coverage dropped by {:.1}% (minimum: {:.1}%)", coverage_delta * 100.0, config.coverage_delta_min * 100.0),
            value: coverage_delta,
            threshold: config.coverage_delta_min,
        });
        passed = false;
    } else {
        checks.push(TrendCheck {
            name: "coverage_delta".to_string(),
            passed: true,
            message: format!("Coverage delta: {:.1}%", coverage_delta * 100.0),
            value: coverage_delta,
            threshold: config.coverage_delta_min,
        });
    }

    // Check 2: New issues
    if new_issues > config.max_new_issues {
        checks.push(TrendCheck {
            name: "new_issues".to_string(),
            passed: false,
            message: format!("{} new issues introduced (max: {})", new_issues, config.max_new_issues),
            value: new_issues as f32,
            threshold: config.max_new_issues as f32,
        });
        passed = false;
    } else {
        checks.push(TrendCheck {
            name: "new_issues".to_string(),
            passed: true,
            message: format!("{} new issues (max: {})", new_issues, config.max_new_issues),
            value: new_issues as f32,
            threshold: config.max_new_issues as f32,
        });
    }

    // Check 3: Grade regression
    if let Some(prev) = previous {
        if (current.score as i32) < (prev.score as i32 - 5) {
            checks.push(TrendCheck {
                name: "grade_regression".to_string(),
                passed: false,
                message: format!("Score regressed from {} to {}", prev.score, current.score),
                value: current.score as f32,
                threshold: prev.score as f32,
            });
            passed = false;
        }
    }

    TrendGateResult { passed, checks }
}

impl QualityGateResult {
    pub fn grade_label(&self) -> String {
        format!("Grade {}", match self.grade {
            Grade::A => "A",
            Grade::B => "B",
            Grade::C => "C",
            Grade::D => "D",
            Grade::F => "F",
        })
    }

    pub fn summary_line(&self) -> String {
        let coverage = if self.summary.functions_analyzed > 0 {
            (self.summary.contracts_proven as f64 / self.summary.functions_analyzed as f64) * 100.0
        } else {
            0.0
        };
        format!("{} issues, {:.0}% coverage", self.summary.total_issues, coverage)
    }

    pub fn failure_reasons(&self) -> String {
        let mut reasons = Vec::new();
        if !self.passed {
            reasons.push(format!("score {:.0} below threshold", self.score));
        }
        if reasons.is_empty() {
            "quality gate failed".to_string()
        } else {
            reasons.join("; ")
        }
    }

    /// Format as a human-readable summary.
    pub fn display(&self) -> String {
        let status = if self.passed { "PASSED" } else { "FAILED" };
        let mut lines = Vec::new();

        lines.push(format!("Quality Gate: {} (Grade: {}, Score: {:.1}/100)", status, self.grade, self.score));
        lines.push(format!("Issues: {} errors, {} warnings, {} infos",
            self.summary.errors, self.summary.warnings, self.summary.infos));
        lines.push(format!("Coverage: {} functions analyzed, {} contracts proven, {} violated",
            self.summary.functions_analyzed, self.summary.contracts_proven, self.summary.contracts_violated));

        if !self.passed {
            lines.push(String::new());
            lines.push("Blocking conditions:".to_string());
            if self.summary.errors > self.thresholds.max_errors {
                lines.push(format!("  - {} errors (max: {})", self.summary.errors, self.thresholds.max_errors));
            }
            if self.summary.warnings > self.thresholds.max_warnings {
                lines.push(format!("  - {} warnings (max: {})", self.summary.warnings, self.thresholds.max_warnings));
            }
            if self.score < self.thresholds.min_score {
                lines.push(format!("  - Score {:.1} below minimum {:.1}", self.score, self.thresholds.min_score));
            }
        }

        lines.push(String::new());
        lines.push("Active Layers:".to_string());
        for layer in &self.summary.layers_active {
            let cat_score = self.category_scores.get(layer);
            let score_str = cat_score.map_or("N/A".to_string(), |cs| format!("{:.0}", cs.score));
            let issues_str = cat_score.map_or(String::new(), |cs| {
                if cs.error_count > 0 || cs.warning_count > 0 {
                    format!(" ({} err, {} warn)", cs.error_count, cs.warning_count)
                } else {
                    " (clean)".to_string()
                }
            });
            lines.push(format!("  [{}] {}{}", score_str, layer, issues_str));
        }

        lines.join("\n")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use wrkr_core::issue::{AnalysisLevel, Issue};

    fn make_issue(cat: Category, sev: Severity) -> Issue {
        Issue {
            file: "test.rs".into(),
            line: 1, col: 0, end_line: 1, end_col: 0,
            severity: sev,
            code: "TEST-001",
            message: "test".into(),
            category: cat,
            level: AnalysisLevel::AstPattern,
            fix: None,
        }
    }

    #[test]
    fn clean_project_gets_a() {
        let store = IssueStore::new();
        let result = evaluate_quality_gate(&store, &GateThresholds::default(), 50, 40, 0, None);
        assert_eq!(result.grade, Grade::A);
        assert!(result.passed);
        assert!(result.score >= 90.0, "clean project should score >=90, got {:.1}", result.score);
    }

    #[test]
    fn security_errors_fail_gate() {
        let store = IssueStore::new();
        store.set_file("vuln.rs".into(), vec![
            make_issue(Category::Security, Severity::Error),
        ]);
        let result = evaluate_quality_gate(&store, &GateThresholds::default(), 50, 40, 0, None);
        assert!(!result.passed, "security error should fail the gate");
    }

    #[test]
    fn many_warnings_lower_grade() {
        let store = IssueStore::new();
        let warnings: Vec<Issue> = (0..60).map(|i| {
            let mut issue = make_issue(Category::Complexity, Severity::Warning);
            issue.line = i;
            issue
        }).collect();
        store.set_file("complex.rs".into(), warnings);
        let result = evaluate_quality_gate(&store, &GateThresholds::default(), 50, 40, 0, None);
        assert!(!result.passed, "60 warnings should fail (max 50)");
    }

    #[test]
    fn grade_boundaries() {
        assert_eq!(score_to_grade(95.0), Grade::A);
        assert_eq!(score_to_grade(85.0), Grade::B);
        assert_eq!(score_to_grade(75.0), Grade::C);
        assert_eq!(score_to_grade(55.0), Grade::D);
        assert_eq!(score_to_grade(30.0), Grade::F);
    }
}
