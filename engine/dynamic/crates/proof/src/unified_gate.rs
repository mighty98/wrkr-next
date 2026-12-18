//! Unified Quality Gate — the single source of truth for deployment readiness.
//!
//! Unlike the original quality_gate.rs (which only checks static analysis issues),
//! this gate aggregates ALL quality dimensions:
//!
//! 1. Static analysis issues (from IssueStore)
//! 2. Code coverage (line + branch, per-module thresholds)
//! 3. Test quality (assertion strength, mutation gap survival)
//! 4. Test impact (coverage gaps, untested surfaces)
//! 5. Contract verification (proven/violated ratio)
//! 6. Security posture (pentest findings, taint flows)
//! 7. Requirement traceability (Jira → test → coverage chain)
//!
//! Returns a single PASS/FAIL with a comprehensive breakdown.

use crate::coverage::CoverageReport;
use crate::proof_engine::ProofSummary;
use crate::quality_gate::{self, CategoryScore, GateSummary, GateThresholds, Grade, QualityGateResult};
use crate::test_impact::{CoverageGap, GapKind, GapSeverity, ImpactSummary};
use crate::test_quality::TestQualityReport;
use wrkr_core::issue::IssueStore;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

/// Unified gate configuration: thresholds across all dimensions.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UnifiedGateConfig {
    pub static_thresholds: GateThresholds,
    pub coverage: CoverageThresholds,
    pub test_quality: TestQualityThresholds,
    pub test_impact: TestImpactThresholds,
    pub contracts: ContractThresholds,
    pub security: SecurityThresholds,
    pub requirements: RequirementThresholds,
    pub proof: ProofThresholds,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProofThresholds {
    pub min_behavior_proof_ratio: f64,
    pub max_violated_behaviors: usize,
    pub max_surviving_mutants: usize,
    pub max_incomplete_changes: usize,
    pub max_cross_boundary_flows: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CoverageThresholds {
    pub min_line_coverage: f64,
    pub min_branch_coverage: f64,
    pub max_uncovered_critical_lines: u32,
    pub per_module: HashMap<String, f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TestQualityThresholds {
    pub min_assertion_strength: f64,
    pub min_coverage_quality: f64,
    pub max_mutation_gap_score: f64,
    pub min_grade: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TestImpactThresholds {
    pub max_critical_gaps: u32,
    pub max_high_gaps: u32,
    pub min_coverage_ratio: f64,
    pub min_health_grade: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ContractThresholds {
    pub min_proven_ratio: f64,
    pub max_violated: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SecurityThresholds {
    pub max_critical_findings: u32,
    pub max_high_findings: u32,
    pub max_unresolved_taint_flows: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RequirementThresholds {
    pub min_coverage: f64,
    pub require_traceability: bool,
}

impl Default for UnifiedGateConfig {
    fn default() -> Self {
        Self {
            static_thresholds: GateThresholds::default(),
            coverage: CoverageThresholds {
                min_line_coverage: 0.80,
                min_branch_coverage: 0.60,
                max_uncovered_critical_lines: 0,
                per_module: HashMap::new(),
            },
            test_quality: TestQualityThresholds {
                min_assertion_strength: 0.6,
                min_coverage_quality: 0.5,
                max_mutation_gap_score: 0.3,
                min_grade: "C".into(),
            },
            test_impact: TestImpactThresholds {
                max_critical_gaps: 0,
                max_high_gaps: 5,
                min_coverage_ratio: 0.7,
                min_health_grade: "C".into(),
            },
            contracts: ContractThresholds {
                min_proven_ratio: 0.5,
                max_violated: 0,
            },
            security: SecurityThresholds {
                max_critical_findings: 0,
                max_high_findings: 0,
                max_unresolved_taint_flows: 0,
            },
            requirements: RequirementThresholds {
                min_coverage: 0.8,
                require_traceability: false,
            },
            proof: ProofThresholds {
                min_behavior_proof_ratio: 0.5,
                max_violated_behaviors: 0,
                max_surviving_mutants: 10,
                max_incomplete_changes: 5,
                max_cross_boundary_flows: 0,
            },
        }
    }
}

/// Input data for the unified gate.
pub struct UnifiedGateInput<'a> {
    pub issue_store: &'a IssueStore,
    pub functions_analyzed: usize,
    pub contracts_proven: usize,
    pub contracts_violated: usize,
    pub coverage: Option<&'a CoverageReport>,
    pub test_quality: Option<&'a TestQualityReport>,
    pub impact_summary: Option<&'a ImpactSummary>,
    pub coverage_gaps: &'a [CoverageGap],
    pub security_findings: SecurityFindings,
    pub requirement_coverage: Option<f64>,
    pub traceability_data: Option<&'a TraceabilityData>,
    /// Average design fidelity (0-100) across DesignMappings if any exist.
    pub design_fidelity_score: Option<f64>,
    /// If set, only issues and gaps in these files are considered.
    /// Empty = whole project (existing behavior).
    pub changed_files: Vec<String>,
    /// Output from the unified proof engine (behavior-level analysis).
    pub proof_summary: Option<&'a ProofSummary>,
}

#[derive(Debug, Default)]
pub struct SecurityFindings {
    pub critical: u32,
    pub high: u32,
    pub medium: u32,
    pub low: u32,
    pub unresolved_taint_flows: u32,
}

/// Traceability chain: requirement → test → coverage.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TraceabilityData {
    pub total_requirements: usize,
    pub covered_by_test: usize,
    pub covered_by_code: usize,
    pub fully_traced: usize,
    pub untraced: Vec<String>,
}

/// Comprehensive unified gate result.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UnifiedGateResult {
    pub passed: bool,
    pub grade: Grade,
    pub score: f64,
    pub dimensions: Vec<DimensionResult>,
    pub blocking_reasons: Vec<String>,
    pub static_result: QualityGateResult,
    pub summary: UnifiedSummary,
    /// Structured actions an agent can take to fix each blocker.
    pub remediation_actions: Vec<RemediationAction>,
}

/// A concrete action an agent/developer can take to resolve a gate blocker.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RemediationAction {
    pub dimension: String,
    pub action: String,
    pub target_file: Option<String>,
    pub target_symbol: Option<String>,
    pub priority: u8,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DimensionResult {
    pub name: String,
    pub score: f64,
    pub grade: Grade,
    pub passed: bool,
    pub weight: f64,
    pub details: Vec<String>,
    pub blockers: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UnifiedSummary {
    pub line_coverage: Option<f64>,
    pub branch_coverage: Option<f64>,
    pub test_quality_grade: Option<String>,
    pub impact_health_grade: Option<String>,
    pub proven_ratio: f64,
    pub critical_gaps: u32,
    pub high_gaps: u32,
    pub security_critical: u32,
    pub requirement_coverage: Option<f64>,
    pub traceability_ratio: Option<f64>,
    pub behavior_proof_ratio: Option<f64>,
    pub total_behaviors: Option<usize>,
    pub violated_behaviors: Option<usize>,
    pub surviving_mutants: Option<usize>,
    pub incomplete_changes: Option<usize>,
    pub cross_boundary_flows: Option<usize>,
}

/// Evaluate the unified quality gate across all dimensions.
///
/// When `input.changed_files` is non-empty, static analysis counts and coverage
/// gaps are scoped to those files only. This enables "gate the diff, not the
/// world" behavior for both on-demand dev checks and PR reviews.
pub fn evaluate_unified_gate(
    input: &UnifiedGateInput,
    config: &UnifiedGateConfig,
) -> UnifiedGateResult {
    let scoped = !input.changed_files.is_empty();

    let static_result = if scoped {
        let scoped_store = input.issue_store.filter_by_files(&input.changed_files);
        quality_gate::evaluate_quality_gate(
            &scoped_store,
            &config.static_thresholds,
            input.functions_analyzed,
            input.contracts_proven,
            input.contracts_violated,
            input.design_fidelity_score,
        )
    } else {
        quality_gate::evaluate_quality_gate(
            input.issue_store,
            &config.static_thresholds,
            input.functions_analyzed,
            input.contracts_proven,
            input.contracts_violated,
            input.design_fidelity_score,
        )
    };

    let mut dimensions = Vec::new();
    let mut blocking = Vec::new();

    // Dimension 1: Static Analysis
    let static_dim = DimensionResult {
        name: "Static Analysis".into(),
        score: static_result.score,
        grade: static_result.grade,
        passed: static_result.passed,
        weight: 0.25,
        details: vec![
            format!("{} errors, {} warnings", static_result.summary.errors, static_result.summary.warnings),
        ],
        blockers: if !static_result.passed {
            vec!["Static analysis thresholds exceeded".into()]
        } else { vec![] },
    };
    if !static_dim.passed {
        blocking.push("Static analysis: thresholds exceeded".into());
    }
    dimensions.push(static_dim);

    // Dimension 2: Code Coverage
    let cov_dim = evaluate_coverage_dimension(input.coverage, &config.coverage);
    if !cov_dim.passed {
        for b in &cov_dim.blockers {
            blocking.push(format!("Coverage: {}", b));
        }
    }
    dimensions.push(cov_dim);

    // Dimension 3: Test Quality
    let tq_dim = evaluate_test_quality_dimension(input.test_quality, &config.test_quality);
    if !tq_dim.passed {
        for b in &tq_dim.blockers {
            blocking.push(format!("Test Quality: {}", b));
        }
    }
    dimensions.push(tq_dim);

    // Dimension 4: Test Impact (Coverage Gaps) — scoped to changed files if set
    let scoped_gaps: Vec<CoverageGap>;
    let gaps_to_check = if scoped {
        scoped_gaps = input.coverage_gaps.iter()
            .filter(|g| input.changed_files.iter().any(|f| g.surface.file_path.contains(f.as_str())))
            .cloned()
            .collect();
        &scoped_gaps[..]
    } else {
        input.coverage_gaps
    };
    let ti_dim = evaluate_test_impact_dimension(
        input.impact_summary, gaps_to_check, &config.test_impact,
    );
    if !ti_dim.passed {
        for b in &ti_dim.blockers {
            blocking.push(format!("Test Impact: {}", b));
        }
    }
    dimensions.push(ti_dim);

    // Dimension 5: Contracts
    let contract_dim = evaluate_contract_dimension(
        input.contracts_proven, input.contracts_violated,
        input.functions_analyzed, &config.contracts,
    );
    if !contract_dim.passed {
        for b in &contract_dim.blockers {
            blocking.push(format!("Contracts: {}", b));
        }
    }
    dimensions.push(contract_dim);

    // Dimension 6: Security
    let sec_dim = evaluate_security_dimension(&input.security_findings, &config.security);
    if !sec_dim.passed {
        for b in &sec_dim.blockers {
            blocking.push(format!("Security: {}", b));
        }
    }
    dimensions.push(sec_dim);

    // Dimension 7: Requirements
    let req_dim = evaluate_requirements_dimension(
        input.requirement_coverage, input.traceability_data, &config.requirements,
    );
    if !req_dim.passed {
        for b in &req_dim.blockers {
            blocking.push(format!("Requirements: {}", b));
        }
    }
    dimensions.push(req_dim);

    // Dimension 8: Behavioral Proof (from unified proof engine)
    let proof_dim = evaluate_proof_dimension(input.proof_summary, &config.proof);
    if !proof_dim.passed {
        for b in &proof_dim.blockers {
            blocking.push(format!("Proof: {}", b));
        }
    }
    dimensions.push(proof_dim);

    let total_weight: f64 = dimensions.iter().map(|d| d.weight).sum();
    let weighted_score: f64 = dimensions.iter()
        .map(|d| d.score * d.weight)
        .sum::<f64>() / total_weight;

    let grade = score_to_grade(weighted_score);
    let passed = blocking.is_empty();

    let critical_gaps = input.coverage_gaps.iter()
        .filter(|g| g.severity == GapSeverity::Critical)
        .count() as u32;
    let high_gaps = input.coverage_gaps.iter()
        .filter(|g| g.severity == GapSeverity::High)
        .count() as u32;

    let proven_ratio = if input.functions_analyzed > 0 {
        input.contracts_proven as f64 / input.functions_analyzed as f64
    } else { 0.0 };

    let mut remediation_actions = Vec::new();

    // Generate actionable remediation from coverage gaps (scoped if applicable)
    for gap in gaps_to_check.iter().take(20) {
        if gap.severity == GapSeverity::Critical || gap.severity == GapSeverity::High {
            remediation_actions.push(RemediationAction {
                dimension: "Test Impact".into(),
                action: format!("Write tests for {} ({:?})", gap.surface.name, gap.gap_kind),
                target_file: Some(gap.surface.file_path.clone()),
                target_symbol: Some(gap.surface.fqn.clone()),
                priority: if gap.severity == GapSeverity::Critical { 1 } else { 2 },
            });
        }
    }

    // Generate remediation for missing coverage
    if input.coverage.is_none() {
        remediation_actions.push(RemediationAction {
            dimension: "Code Coverage".into(),
            action: "Run test suite with coverage enabled (e.g. --coverage, pytest-cov, cargo-tarpaulin)".into(),
            target_file: None,
            target_symbol: None,
            priority: 1,
        });
    }

    // Generate remediation for missing test quality
    if input.test_quality.is_none() {
        remediation_actions.push(RemediationAction {
            dimension: "Test Quality".into(),
            action: "Add assertion-rich test files to the project".into(),
            target_file: None,
            target_symbol: None,
            priority: 2,
        });
    }

    // Security remediations
    if input.security_findings.critical > 0 {
        remediation_actions.push(RemediationAction {
            dimension: "Security".into(),
            action: format!("Fix {} critical security findings (run wrkr_pentest for details)", input.security_findings.critical),
            target_file: None,
            target_symbol: None,
            priority: 1,
        });
    }

    // Contract remediations
    if input.contracts_violated > 0 {
        remediation_actions.push(RemediationAction {
            dimension: "Contracts".into(),
            action: format!("Fix {} violated contracts (run wrkr_contract_check for details)", input.contracts_violated),
            target_file: None,
            target_symbol: None,
            priority: 2,
        });
    }

    // Proof engine remediations
    if let Some(ps) = input.proof_summary {
        if ps.violated_behaviors > 0 {
            remediation_actions.push(RemediationAction {
                dimension: "Proof".into(),
                action: format!("{} behaviors have proven violations — run wrkr_proof_engine for details", ps.violated_behaviors),
                target_file: None,
                target_symbol: None,
                priority: 1,
            });
        }
        if ps.surviving_semantic_mutants > 0 {
            remediation_actions.push(RemediationAction {
                dimension: "Proof".into(),
                action: format!("{} semantic mutants survive — tests don't verify actual behavior", ps.surviving_semantic_mutants),
                target_file: None,
                target_symbol: None,
                priority: 2,
            });
        }
        if ps.incomplete_change_count > 0 {
            remediation_actions.push(RemediationAction {
                dimension: "Proof".into(),
                action: format!("{} co-change partners missing from diff — review for completeness", ps.incomplete_change_count),
                target_file: None,
                target_symbol: None,
                priority: 2,
            });
        }
        if ps.cross_boundary_flow_count > 0 {
            remediation_actions.push(RemediationAction {
                dimension: "Proof".into(),
                action: format!("{} unsanitized taint flows cross service boundaries", ps.cross_boundary_flow_count),
                target_file: None,
                target_symbol: None,
                priority: 1,
            });
        }
    }

    remediation_actions.sort_by_key(|a| a.priority);

    UnifiedGateResult {
        passed,
        grade,
        score: weighted_score,
        dimensions,
        blocking_reasons: blocking,
        static_result,
        remediation_actions,
        summary: UnifiedSummary {
            line_coverage: input.coverage.map(|c| c.line_coverage as f64),
            branch_coverage: input.coverage.map(|c| c.branch_coverage as f64),
            test_quality_grade: input.test_quality.map(|q| format!("{}", q.grade)),
            impact_health_grade: input.impact_summary.map(|s| format!("{}", s.health_grade)),
            proven_ratio,
            critical_gaps,
            high_gaps,
            security_critical: input.security_findings.critical,
            requirement_coverage: input.requirement_coverage,
            traceability_ratio: input.traceability_data.as_ref().map(|t| {
                if t.total_requirements > 0 {
                    t.fully_traced as f64 / t.total_requirements as f64
                } else { 1.0 }
            }),
            behavior_proof_ratio: input.proof_summary.map(|p| p.behavior_proof_ratio),
            total_behaviors: input.proof_summary.map(|p| p.total_behaviors),
            violated_behaviors: input.proof_summary.map(|p| p.violated_behaviors),
            surviving_mutants: input.proof_summary.map(|p| p.surviving_semantic_mutants),
            incomplete_changes: input.proof_summary.map(|p| p.incomplete_change_count),
            cross_boundary_flows: input.proof_summary.map(|p| p.cross_boundary_flow_count),
        },
    }
}

fn evaluate_coverage_dimension(
    coverage: Option<&CoverageReport>,
    thresholds: &CoverageThresholds,
) -> DimensionResult {
    let Some(cov) = coverage else {
        return DimensionResult {
            name: "Code Coverage".into(),
            score: 0.0,
            grade: Grade::F,
            passed: false,
            weight: 0.20,
            details: vec!["No coverage data — run tests with coverage to pass this dimension".into()],
            blockers: vec!["Coverage data missing (fail-closed: unknown coverage = FAIL)".into()],
        };
    };

    let mut blockers = Vec::new();
    let line_pct = cov.line_coverage as f64 * 100.0;
    let branch_pct = cov.branch_coverage as f64 * 100.0;

    if (cov.line_coverage as f64) < thresholds.min_line_coverage {
        blockers.push(format!("Line coverage {:.1}% < {:.1}% minimum",
            line_pct, thresholds.min_line_coverage * 100.0));
    }
    if (cov.branch_coverage as f64) < thresholds.min_branch_coverage {
        blockers.push(format!("Branch coverage {:.1}% < {:.1}% minimum",
            branch_pct, thresholds.min_branch_coverage * 100.0));
    }

    let score = (line_pct * 0.6 + branch_pct * 0.4).min(100.0);

    DimensionResult {
        name: "Code Coverage".into(),
        score,
        grade: score_to_grade(score),
        passed: blockers.is_empty(),
        weight: 0.20,
        details: vec![
            format!("Line: {:.1}%, Branch: {:.1}%", line_pct, branch_pct),
            format!("Uncovered lines: {}", cov.uncovered_lines.len()),
        ],
        blockers,
    }
}

fn evaluate_test_quality_dimension(
    quality: Option<&TestQualityReport>,
    thresholds: &TestQualityThresholds,
) -> DimensionResult {
    let Some(q) = quality else {
        return DimensionResult {
            name: "Test Quality".into(),
            score: 0.0,
            grade: Grade::F,
            passed: false,
            weight: 0.15,
            details: vec!["No test quality data — write tests with assertions to pass this dimension".into()],
            blockers: vec!["Test quality data missing (fail-closed: unknown quality = FAIL)".into()],
        };
    };

    let mut blockers = Vec::new();
    let assertion_str = q.assertion_score as f64;
    let coverage_qual = q.coverage_quality as f64;

    if assertion_str < thresholds.min_assertion_strength {
        blockers.push(format!("Assertion strength {:.2} < {:.2} minimum",
            assertion_str, thresholds.min_assertion_strength));
    }
    if coverage_qual < thresholds.min_coverage_quality {
        blockers.push(format!("Coverage quality {:.2} < {:.2} minimum",
            coverage_qual, thresholds.min_coverage_quality));
    }

    if !q.mutation_gaps.is_empty() {
        let mutation_gap_ratio = q.mutation_gaps.len() as f64
            / (q.mutation_gaps.len() as f64 + 1.0).max(1.0);
        if mutation_gap_ratio > thresholds.max_mutation_gap_score {
            blockers.push(format!("{} mutation gaps surviving (ratio {:.2} > {:.2} max)",
                q.mutation_gaps.len(), mutation_gap_ratio, thresholds.max_mutation_gap_score));
        }
    }

    let score = ((assertion_str + coverage_qual) / 2.0 * 100.0).min(100.0);

    DimensionResult {
        name: "Test Quality".into(),
        score,
        grade: score_to_grade(score),
        passed: blockers.is_empty(),
        weight: 0.15,
        details: vec![
            format!("Assertion strength: {:.2}", assertion_str),
            format!("Coverage quality: {:.2}", coverage_qual),
            format!("Grade: {}", q.grade),
        ],
        blockers,
    }
}

fn evaluate_test_impact_dimension(
    summary: Option<&ImpactSummary>,
    gaps: &[CoverageGap],
    thresholds: &TestImpactThresholds,
) -> DimensionResult {
    let critical = gaps.iter().filter(|g| g.severity == GapSeverity::Critical).count() as u32;
    let high = gaps.iter().filter(|g| g.severity == GapSeverity::High).count() as u32;

    let mut blockers = Vec::new();
    if critical > thresholds.max_critical_gaps {
        blockers.push(format!("{} critical coverage gaps (max: {})", critical, thresholds.max_critical_gaps));
    }
    if high > thresholds.max_high_gaps {
        blockers.push(format!("{} high coverage gaps (max: {})", high, thresholds.max_high_gaps));
    }

    let coverage_ratio = summary.map(|s| s.coverage_ratio as f64).unwrap_or(1.0);
    let has_surfaces = summary.map(|s| s.total_surfaces > 0).unwrap_or(false);
    if has_surfaces && coverage_ratio < thresholds.min_coverage_ratio {
        blockers.push(format!("Coverage ratio {:.1}% < {:.1}% minimum",
            coverage_ratio * 100.0, thresholds.min_coverage_ratio * 100.0));
    }

    let score = (coverage_ratio * 100.0).min(100.0);

    DimensionResult {
        name: "Test Impact".into(),
        score,
        grade: score_to_grade(score),
        passed: blockers.is_empty(),
        weight: 0.15,
        details: vec![
            format!("Coverage ratio: {:.1}%", coverage_ratio * 100.0),
            format!("Critical gaps: {}, High gaps: {}", critical, high),
        ],
        blockers,
    }
}

fn evaluate_contract_dimension(
    proven: usize,
    violated: usize,
    total: usize,
    thresholds: &ContractThresholds,
) -> DimensionResult {
    let ratio = if total > 0 { proven as f64 / total as f64 } else { 0.0 };
    let mut blockers = Vec::new();

    if ratio < thresholds.min_proven_ratio && total > 0 {
        blockers.push(format!("Proven ratio {:.1}% < {:.1}% minimum",
            ratio * 100.0, thresholds.min_proven_ratio * 100.0));
    }
    if violated as u32 > thresholds.max_violated {
        blockers.push(format!("{} violated contracts (max: {})", violated, thresholds.max_violated));
    }

    let score = (ratio * 100.0).min(100.0);

    DimensionResult {
        name: "Contracts".into(),
        score,
        grade: score_to_grade(score),
        passed: blockers.is_empty(),
        weight: 0.10,
        details: vec![
            format!("Proven: {}/{} ({:.1}%)", proven, total, ratio * 100.0),
            format!("Violated: {}", violated),
        ],
        blockers,
    }
}

fn evaluate_security_dimension(
    findings: &SecurityFindings,
    thresholds: &SecurityThresholds,
) -> DimensionResult {
    let mut blockers = Vec::new();
    if findings.critical > thresholds.max_critical_findings {
        blockers.push(format!("{} critical security findings (max: {})",
            findings.critical, thresholds.max_critical_findings));
    }
    if findings.high > thresholds.max_high_findings {
        blockers.push(format!("{} high security findings (max: {})",
            findings.high, thresholds.max_high_findings));
    }
    if findings.unresolved_taint_flows > thresholds.max_unresolved_taint_flows {
        blockers.push(format!("{} unresolved taint flows (max: {})",
            findings.unresolved_taint_flows, thresholds.max_unresolved_taint_flows));
    }

    let total = findings.critical + findings.high + findings.medium + findings.low;
    let penalty = findings.critical as f64 * 20.0 + findings.high as f64 * 10.0
        + findings.medium as f64 * 3.0 + findings.low as f64 * 1.0;
    let score = (100.0 - penalty).max(0.0).min(100.0);

    DimensionResult {
        name: "Security".into(),
        score,
        grade: score_to_grade(score),
        passed: blockers.is_empty(),
        weight: 0.10,
        details: vec![
            format!("Findings: {} critical, {} high, {} medium, {} low",
                findings.critical, findings.high, findings.medium, findings.low),
            format!("Taint flows: {}", findings.unresolved_taint_flows),
        ],
        blockers,
    }
}

fn evaluate_requirements_dimension(
    coverage: Option<f64>,
    traceability: Option<&TraceabilityData>,
    thresholds: &RequirementThresholds,
) -> DimensionResult {
    let mut blockers = Vec::new();

    if let Some(cov) = coverage {
        if cov < thresholds.min_coverage {
            blockers.push(format!("Requirement coverage {:.1}% < {:.1}% minimum",
                cov * 100.0, thresholds.min_coverage * 100.0));
        }
    }

    if thresholds.require_traceability {
        if let Some(trace) = traceability {
            if trace.total_requirements > 0 {
                let ratio = trace.fully_traced as f64 / trace.total_requirements as f64;
                if ratio < 0.8 {
                    blockers.push(format!("Traceability {:.1}% < 80% ({}  untraced requirements)",
                        ratio * 100.0, trace.untraced.len()));
                }
            }
        } else {
            blockers.push("Traceability required but no data provided".into());
        }
    }

    let score = coverage.map(|c| c * 100.0).unwrap_or(100.0);

    DimensionResult {
        name: "Requirements".into(),
        score,
        grade: score_to_grade(score),
        passed: blockers.is_empty(),
        weight: 0.05,
        details: vec![
            format!("Coverage: {}", coverage.map(|c| format!("{:.1}%", c * 100.0)).unwrap_or("N/A".into())),
            format!("Traceability: {}", traceability.as_ref().map(|t| {
                format!("{}/{} traced", t.fully_traced, t.total_requirements)
            }).unwrap_or("N/A".into())),
        ],
        blockers,
    }
}

fn evaluate_proof_dimension(
    proof: Option<&ProofSummary>,
    thresholds: &ProofThresholds,
) -> DimensionResult {
    let Some(ps) = proof else {
        return DimensionResult {
            name: "Behavioral Proof".into(),
            score: 100.0,
            grade: Grade::A,
            passed: true,
            weight: 0.10,
            details: vec!["No proof engine data — dimension skipped (pass-open when no data)".into()],
            blockers: vec![],
        };
    };

    let mut blockers = Vec::new();
    let mut details = Vec::new();

    details.push(format!("{} behaviors: {} proven, {} violated, {} unproven",
        ps.total_behaviors, ps.proven_behaviors, ps.violated_behaviors, ps.unproven_behaviors));

    if ps.total_behaviors > 0 {
        details.push(format!("Proof ratio: {:.1}%", ps.behavior_proof_ratio * 100.0));
    }
    if ps.total_semantic_mutants > 0 {
        details.push(format!("Semantic mutants: {}/{} surviving",
            ps.surviving_semantic_mutants, ps.total_semantic_mutants));
    }
    if ps.incomplete_change_count > 0 {
        details.push(format!("Incomplete changes: {}", ps.incomplete_change_count));
    }
    if ps.cross_boundary_flow_count > 0 {
        details.push(format!("Cross-boundary flows: {}", ps.cross_boundary_flow_count));
    }

    if ps.violated_behaviors > thresholds.max_violated_behaviors {
        blockers.push(format!("{} violated behaviors (max: {})",
            ps.violated_behaviors, thresholds.max_violated_behaviors));
    }
    if ps.total_behaviors > 0 && ps.behavior_proof_ratio < thresholds.min_behavior_proof_ratio {
        blockers.push(format!("Proof ratio {:.1}% < {:.1}% minimum",
            ps.behavior_proof_ratio * 100.0, thresholds.min_behavior_proof_ratio * 100.0));
    }
    if ps.surviving_semantic_mutants > thresholds.max_surviving_mutants {
        blockers.push(format!("{} surviving semantic mutants (max: {})",
            ps.surviving_semantic_mutants, thresholds.max_surviving_mutants));
    }
    if ps.incomplete_change_count > thresholds.max_incomplete_changes {
        blockers.push(format!("{} incomplete changes detected (max: {})",
            ps.incomplete_change_count, thresholds.max_incomplete_changes));
    }
    if ps.cross_boundary_flow_count > thresholds.max_cross_boundary_flows {
        blockers.push(format!("{} unsanitized cross-boundary flows (max: {})",
            ps.cross_boundary_flow_count, thresholds.max_cross_boundary_flows));
    }

    let score = ps.behavior_proof_ratio * 100.0;

    DimensionResult {
        name: "Behavioral Proof".into(),
        score,
        grade: score_to_grade(score),
        passed: blockers.is_empty(),
        weight: 0.15,
        details,
        blockers,
    }
}

fn score_to_grade(score: f64) -> Grade {
    if score >= 90.0 { Grade::A }
    else if score >= 80.0 { Grade::B }
    else if score >= 70.0 { Grade::C }
    else if score >= 50.0 { Grade::D }
    else { Grade::F }
}

impl UnifiedGateResult {
    pub fn display(&self) -> String {
        let status = if self.passed { "PASSED" } else { "FAILED" };
        let mut lines = Vec::new();

        lines.push(format!("=== Unified Quality Gate: {} (Grade: {}, Score: {:.1}/100) ===\n",
            status, self.grade, self.score));

        for dim in &self.dimensions {
            let dim_status = if dim.passed { "PASS" } else { "FAIL" };
            lines.push(format!("  [{dim_status}] {} — {:.1}/100 ({}), weight {:.0}%",
                dim.name, dim.score, dim.grade, dim.weight * 100.0));
            for detail in &dim.details {
                lines.push(format!("        {}", detail));
            }
        }

        if !self.blocking_reasons.is_empty() {
            lines.push(String::new());
            lines.push("Blocking Reasons:".into());
            for reason in &self.blocking_reasons {
                lines.push(format!("  - {}", reason));
            }
        }

        lines.join("\n")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_data_fails_closed() {
        let store = IssueStore::new();
        let input = UnifiedGateInput {
            issue_store: &store,
            functions_analyzed: 50,
            contracts_proven: 40,
            contracts_violated: 0,
            coverage: None,
            test_quality: None,
            impact_summary: None,
            coverage_gaps: &[],
            security_findings: SecurityFindings::default(),
            requirement_coverage: None,
            traceability_data: None,
            design_fidelity_score: None,
            changed_files: vec![],
            proof_summary: None,
        };
        let result = evaluate_unified_gate(&input, &UnifiedGateConfig::default());
        assert!(!result.passed, "missing coverage+test quality should fail (fail-closed): {:?}", result.blocking_reasons);
        assert!(result.blocking_reasons.iter().any(|r| r.contains("Coverage")));
        assert!(result.blocking_reasons.iter().any(|r| r.contains("Test Quality")));
        assert!(!result.remediation_actions.is_empty(), "should provide remediation actions");
    }

    #[test]
    fn security_findings_block_gate() {
        let store = IssueStore::new();
        let input = UnifiedGateInput {
            issue_store: &store,
            functions_analyzed: 50,
            contracts_proven: 40,
            contracts_violated: 0,
            coverage: None,
            test_quality: None,
            impact_summary: None,
            coverage_gaps: &[],
            security_findings: SecurityFindings {
                critical: 1, high: 0, medium: 0, low: 0, unresolved_taint_flows: 0,
            },
            requirement_coverage: None,
            traceability_data: None,
            design_fidelity_score: None,
            changed_files: vec![],
            proof_summary: None,
        };
        let result = evaluate_unified_gate(&input, &UnifiedGateConfig::default());
        assert!(!result.passed, "critical security finding should block gate");
    }

    #[test]
    fn all_dimensions_evaluated() {
        let store = IssueStore::new();
        let input = UnifiedGateInput {
            issue_store: &store,
            functions_analyzed: 50,
            contracts_proven: 40,
            contracts_violated: 0,
            coverage: None,
            test_quality: None,
            impact_summary: None,
            coverage_gaps: &[],
            security_findings: SecurityFindings::default(),
            requirement_coverage: Some(0.9),
            traceability_data: None,
            design_fidelity_score: None,
            changed_files: vec![],
            proof_summary: None,
        };
        let result = evaluate_unified_gate(&input, &UnifiedGateConfig::default());
        assert_eq!(result.dimensions.len(), 8, "should evaluate all 8 dimensions");
    }
}
