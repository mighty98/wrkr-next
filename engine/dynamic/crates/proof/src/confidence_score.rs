//! Confidence Score — the single metric that tells a developer "how safe is this commit."
//!
//! Unlike the unified gate (pass/fail), the confidence score is:
//! 1. **Quantified**: 0-100 with Bayesian confidence intervals
//! 2. **Decomposed**: each dimension (requirements, branches, mutations, contracts,
//!    security, regression, visual, performance, a11y) has its own score
//! 3. **Explainable**: the remaining gap is explicitly enumerated
//!    ("2 requirements untraced, 1 branch untested, 3 mutations surviving")
//! 4. **Adaptive**: dimension weights adjust based on project history via learning system
//!
//! The goal: a dev sees "94% ± 3% safe to ship" and knows exactly what the 6% is.

use crate::confidence_model::BetaDist;
use crate::adaptive_weights::AdaptiveWeights;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

// ─── Core types ─────────────────────────────────────────────────────────────

/// The complete confidence score for a commit/change.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CommitConfidence {
    /// Overall confidence: 0.0–1.0 (displayed as percentage)
    pub score: f64,
    /// Bayesian confidence interval (95%)
    pub interval: ConfidenceInterval,
    /// Per-dimension breakdown
    pub dimensions: Vec<DimensionScore>,
    /// Explicit list of what's NOT covered (the gap)
    pub gaps: Vec<ConfidenceGap>,
    /// Human-readable verdict
    pub verdict: String,
    /// Ship recommendation
    pub recommendation: ShipRecommendation,
    /// Timestamp
    pub computed_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConfidenceInterval {
    pub lower: f64,
    pub upper: f64,
    pub width: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DimensionScore {
    pub name: String,
    pub dimension: Dimension,
    pub score: f64,
    pub weight: f64,
    pub weighted_contribution: f64,
    /// What's covered
    pub covered: usize,
    /// What's total
    pub total: usize,
    /// Bayesian confidence in this dimension's score
    pub confidence: BetaDist,
    /// Specific gaps in this dimension
    pub gaps: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum Dimension {
    RequirementCoverage,
    BranchCoverage,
    MutationScore,
    ContractVerification,
    SecurityPosture,
    RegressionSafety,
    VisualIntegrity,
    PerformanceBudget,
    Accessibility,
}

impl Dimension {
    pub fn as_str(&self) -> &'static str {
        match self {
            Dimension::RequirementCoverage => "Requirement Coverage",
            Dimension::BranchCoverage => "Branch Coverage",
            Dimension::MutationScore => "Mutation Score",
            Dimension::ContractVerification => "Contract Verification",
            Dimension::SecurityPosture => "Security Posture",
            Dimension::RegressionSafety => "Regression Safety",
            Dimension::VisualIntegrity => "Visual Integrity",
            Dimension::PerformanceBudget => "Performance Budget",
            Dimension::Accessibility => "Accessibility",
        }
    }

    pub fn default_weight(&self) -> f64 {
        match self {
            Dimension::RequirementCoverage => 0.20,
            Dimension::BranchCoverage => 0.15,
            Dimension::MutationScore => 0.15,
            Dimension::ContractVerification => 0.10,
            Dimension::SecurityPosture => 0.15,
            Dimension::RegressionSafety => 0.10,
            Dimension::VisualIntegrity => 0.05,
            Dimension::PerformanceBudget => 0.05,
            Dimension::Accessibility => 0.05,
        }
    }
}

/// What's explicitly NOT covered.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConfidenceGap {
    pub dimension: Dimension,
    pub severity: GapSeverity,
    pub description: String,
    pub location: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum GapSeverity {
    Critical,
    High,
    Medium,
    Low,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ShipRecommendation {
    Ship,
    ShipWithCaution,
    BlockUntilFixed,
}

// ─── Input ──────────────────────────────────────────────────────────────────

/// All data needed to compute the confidence score.
#[derive(Debug, Clone, Default)]
pub struct ConfidenceInput {
    pub requirements_total: usize,
    pub requirements_traced: usize,
    pub requirements_untraced: Vec<String>,

    pub branches_total: usize,
    pub branches_covered: usize,
    pub uncovered_branches: Vec<String>,

    pub mutations_total: usize,
    pub mutations_killed: usize,
    pub surviving_mutations: Vec<String>,

    pub contracts_total: usize,
    pub contracts_proven: usize,
    pub contracts_violated: usize,
    pub violated_contracts: Vec<String>,

    pub security_critical: usize,
    pub security_high: usize,
    pub security_findings: Vec<String>,

    pub tests_total: usize,
    pub tests_passed: usize,
    pub tests_failed: usize,
    pub new_test_failures: Vec<String>,
    pub flaky_tests: Vec<String>,

    pub visual_baselines: usize,
    pub visual_passing: usize,
    pub visual_drifts: Vec<String>,

    pub perf_budgets: usize,
    pub perf_within_budget: usize,
    pub perf_violations: Vec<String>,

    pub a11y_rules: usize,
    pub a11y_passing: usize,
    pub a11y_violations: Vec<String>,
}

// ─── Computation ────────────────────────────────────────────────────────────

/// Compute the confidence score from all available data.
pub fn compute_confidence(
    input: &ConfidenceInput,
    weights: Option<&AdaptiveWeights>,
) -> CommitConfidence {
    let mut dimensions = Vec::new();
    let mut all_gaps = Vec::new();

    // 1. Requirement Coverage
    let req = compute_dimension(
        Dimension::RequirementCoverage,
        input.requirements_traced, input.requirements_total,
        &input.requirements_untraced,
        weights,
    );
    all_gaps.extend(req.gaps.iter().map(|g| ConfidenceGap {
        dimension: Dimension::RequirementCoverage,
        severity: GapSeverity::High,
        description: g.clone(),
        location: None,
    }));
    dimensions.push(req);

    // 2. Branch Coverage
    let branch = compute_dimension(
        Dimension::BranchCoverage,
        input.branches_covered, input.branches_total,
        &input.uncovered_branches,
        weights,
    );
    all_gaps.extend(branch.gaps.iter().map(|g| ConfidenceGap {
        dimension: Dimension::BranchCoverage,
        severity: GapSeverity::Medium,
        description: g.clone(),
        location: None,
    }));
    dimensions.push(branch);

    // 3. Mutation Score
    let mutation = compute_dimension(
        Dimension::MutationScore,
        input.mutations_killed, input.mutations_total,
        &input.surviving_mutations,
        weights,
    );
    all_gaps.extend(mutation.gaps.iter().map(|g| ConfidenceGap {
        dimension: Dimension::MutationScore,
        severity: GapSeverity::Medium,
        description: g.clone(),
        location: None,
    }));
    dimensions.push(mutation);

    // 4. Contract Verification
    let contract_covered = input.contracts_proven;
    let contract_total = input.contracts_total.max(1);
    let contract = compute_dimension(
        Dimension::ContractVerification,
        contract_covered, contract_total,
        &input.violated_contracts,
        weights,
    );
    all_gaps.extend(input.violated_contracts.iter().map(|g| ConfidenceGap {
        dimension: Dimension::ContractVerification,
        severity: GapSeverity::Critical,
        description: g.clone(),
        location: None,
    }));
    dimensions.push(contract);

    // 5. Security Posture (inverted: fewer findings = higher score)
    let sec_total = input.security_critical + input.security_high + 1;
    let sec_clean = if input.security_critical + input.security_high == 0 { 1 } else { 0 };
    let security = compute_dimension(
        Dimension::SecurityPosture,
        sec_clean, 1,
        &input.security_findings,
        weights,
    );
    all_gaps.extend(input.security_findings.iter().map(|g| ConfidenceGap {
        dimension: Dimension::SecurityPosture,
        severity: if input.security_critical > 0 { GapSeverity::Critical } else { GapSeverity::High },
        description: g.clone(),
        location: None,
    }));
    dimensions.push(security);

    // 6. Regression Safety
    let reg_total = input.tests_total.max(1);
    let reg_passing = input.tests_passed;
    let mut reg_gaps: Vec<String> = input.new_test_failures.clone();
    reg_gaps.extend(input.flaky_tests.iter().map(|t| format!("Flaky: {}", t)));
    let regression = compute_dimension(
        Dimension::RegressionSafety,
        reg_passing, reg_total,
        &reg_gaps,
        weights,
    );
    all_gaps.extend(input.new_test_failures.iter().map(|g| ConfidenceGap {
        dimension: Dimension::RegressionSafety,
        severity: GapSeverity::Critical,
        description: g.clone(),
        location: None,
    }));
    dimensions.push(regression);

    // 7. Visual Integrity
    let visual = compute_dimension(
        Dimension::VisualIntegrity,
        input.visual_passing, input.visual_baselines.max(1),
        &input.visual_drifts,
        weights,
    );
    all_gaps.extend(visual.gaps.iter().map(|g| ConfidenceGap {
        dimension: Dimension::VisualIntegrity,
        severity: GapSeverity::Low,
        description: g.clone(),
        location: None,
    }));
    dimensions.push(visual);

    // 8. Performance Budget
    let perf = compute_dimension(
        Dimension::PerformanceBudget,
        input.perf_within_budget, input.perf_budgets.max(1),
        &input.perf_violations,
        weights,
    );
    all_gaps.extend(perf.gaps.iter().map(|g| ConfidenceGap {
        dimension: Dimension::PerformanceBudget,
        severity: GapSeverity::Medium,
        description: g.clone(),
        location: None,
    }));
    dimensions.push(perf);

    // 9. Accessibility
    let a11y = compute_dimension(
        Dimension::Accessibility,
        input.a11y_passing, input.a11y_rules.max(1),
        &input.a11y_violations,
        weights,
    );
    all_gaps.extend(a11y.gaps.iter().map(|g| ConfidenceGap {
        dimension: Dimension::Accessibility,
        severity: GapSeverity::Medium,
        description: g.clone(),
        location: None,
    }));
    dimensions.push(a11y);

    // Compute weighted overall score
    let total_weight: f64 = dimensions.iter().map(|d| d.weight).sum();
    let weighted_score: f64 = dimensions.iter()
        .map(|d| d.score * d.weight)
        .sum::<f64>() / total_weight.max(0.01);

    // Compute Bayesian confidence interval for the overall score
    let interval = compute_overall_interval(&dimensions);

    let recommendation = if weighted_score >= 0.90 && !all_gaps.iter().any(|g| g.severity == GapSeverity::Critical) {
        ShipRecommendation::Ship
    } else if weighted_score >= 0.70 && !all_gaps.iter().any(|g| g.severity == GapSeverity::Critical) {
        ShipRecommendation::ShipWithCaution
    } else {
        ShipRecommendation::BlockUntilFixed
    };

    let critical_gaps = all_gaps.iter().filter(|g| g.severity == GapSeverity::Critical).count();
    let total_gaps = all_gaps.len();

    let verdict = format!(
        "{:.0}% ± {:.0}% confident. {} gaps ({} critical). {}",
        weighted_score * 100.0,
        (interval.width / 2.0) * 100.0,
        total_gaps,
        critical_gaps,
        match recommendation {
            ShipRecommendation::Ship => "Safe to ship.",
            ShipRecommendation::ShipWithCaution => "Ship with caution — review gaps.",
            ShipRecommendation::BlockUntilFixed => "Block — fix critical gaps first.",
        }
    );

    CommitConfidence {
        score: weighted_score,
        interval,
        dimensions,
        gaps: all_gaps,
        verdict,
        recommendation,
        computed_at_ms: epoch_ms(),
    }
}

fn compute_dimension(
    dimension: Dimension,
    covered: usize,
    total: usize,
    gap_descriptions: &[String],
    weights: Option<&AdaptiveWeights>,
) -> DimensionScore {
    let total_safe = total.max(1);
    let ratio = covered as f64 / total_safe as f64;

    let weight = if let Some(w) = weights {
        w.quality_weight(dimension.as_str()).max(0.01)
            / 100.0 // Adaptive weights are in 0-15 range, normalize
    } else {
        dimension.default_weight()
    };

    // Bayesian confidence: how sure are we about this ratio?
    let mut beta = BetaDist::moderate(0.5);
    beta.observe_batch(covered as u64, total_safe as u64);

    DimensionScore {
        name: dimension.as_str().to_string(),
        dimension,
        score: ratio,
        weight,
        weighted_contribution: ratio * weight,
        covered,
        total,
        confidence: beta,
        gaps: gap_descriptions.to_vec(),
    }
}

fn compute_overall_interval(dimensions: &[DimensionScore]) -> ConfidenceInterval {
    // Weighted variance from per-dimension confidence intervals
    let total_weight: f64 = dimensions.iter().map(|d| d.weight).sum();
    if total_weight < 0.01 {
        return ConfidenceInterval { lower: 0.0, upper: 1.0, width: 1.0 };
    }

    let weighted_mean: f64 = dimensions.iter()
        .map(|d| d.score * d.weight)
        .sum::<f64>() / total_weight;

    let weighted_variance: f64 = dimensions.iter()
        .map(|d| d.confidence.variance() * d.weight * d.weight)
        .sum::<f64>() / (total_weight * total_weight);

    let stddev = weighted_variance.sqrt();
    let lower = (weighted_mean - 1.96 * stddev).max(0.0);
    let upper = (weighted_mean + 1.96 * stddev).min(1.0);

    ConfidenceInterval {
        lower,
        upper,
        width: upper - lower,
    }
}

impl CommitConfidence {
    pub fn display(&self) -> String {
        let mut lines = Vec::new();
        let icon = match self.recommendation {
            ShipRecommendation::Ship => "SHIP",
            ShipRecommendation::ShipWithCaution => "CAUTION",
            ShipRecommendation::BlockUntilFixed => "BLOCK",
        };

        lines.push(format!("=== Confidence Score: {:.0}% [{icon}] ===", self.score * 100.0));
        lines.push(format!("Interval: [{:.0}%, {:.0}%] (95% CI)", self.interval.lower * 100.0, self.interval.upper * 100.0));
        lines.push(String::new());

        for dim in &self.dimensions {
            let bar = progress_bar(dim.score, 20);
            lines.push(format!(
                "  {:<25} {} {:.0}% ({}/{})",
                dim.name, bar, dim.score * 100.0, dim.covered, dim.total,
            ));
        }

        if !self.gaps.is_empty() {
            lines.push(String::new());
            let critical: Vec<_> = self.gaps.iter().filter(|g| g.severity == GapSeverity::Critical).collect();
            let high: Vec<_> = self.gaps.iter().filter(|g| g.severity == GapSeverity::High).collect();

            if !critical.is_empty() {
                lines.push(format!("CRITICAL GAPS ({}):", critical.len()));
                for g in critical.iter().take(5) {
                    lines.push(format!("  [{}] {}", g.dimension.as_str(), g.description));
                }
            }
            if !high.is_empty() {
                lines.push(format!("HIGH GAPS ({}):", high.len()));
                for g in high.iter().take(5) {
                    lines.push(format!("  [{}] {}", g.dimension.as_str(), g.description));
                }
            }
        }

        lines.push(String::new());
        lines.push(self.verdict.clone());
        lines.join("\n")
    }

    /// Generate a compact JSON-friendly summary for APIs/dashboards.
    pub fn to_summary(&self) -> ConfidenceSummary {
        let mut dim_scores = HashMap::new();
        for dim in &self.dimensions {
            dim_scores.insert(dim.name.clone(), dim.score);
        }

        ConfidenceSummary {
            score: self.score,
            lower: self.interval.lower,
            upper: self.interval.upper,
            recommendation: match self.recommendation {
                ShipRecommendation::Ship => "ship",
                ShipRecommendation::ShipWithCaution => "caution",
                ShipRecommendation::BlockUntilFixed => "block",
            }.to_string(),
            total_gaps: self.gaps.len(),
            critical_gaps: self.gaps.iter().filter(|g| g.severity == GapSeverity::Critical).count(),
            dimensions: dim_scores,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConfidenceSummary {
    pub score: f64,
    pub lower: f64,
    pub upper: f64,
    pub recommendation: String,
    pub total_gaps: usize,
    pub critical_gaps: usize,
    pub dimensions: HashMap<String, f64>,
}

fn progress_bar(ratio: f64, width: usize) -> String {
    let filled = (ratio * width as f64).round() as usize;
    let empty = width.saturating_sub(filled);
    format!("[{}{}]", "█".repeat(filled), "░".repeat(empty))
}

fn epoch_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

// ─── Tests ──────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn perfect_score() {
        let input = ConfidenceInput {
            requirements_total: 10, requirements_traced: 10,
            branches_total: 50, branches_covered: 50,
            mutations_total: 30, mutations_killed: 30,
            contracts_total: 20, contracts_proven: 20, contracts_violated: 0,
            security_critical: 0, security_high: 0,
            tests_total: 100, tests_passed: 100, tests_failed: 0,
            visual_baselines: 5, visual_passing: 5,
            perf_budgets: 10, perf_within_budget: 10,
            a11y_rules: 20, a11y_passing: 20,
            ..Default::default()
        };

        let result = compute_confidence(&input, None);
        assert!(result.score > 0.95, "Perfect input should score high: {}", result.score);
        assert!(result.gaps.is_empty());
        assert_eq!(result.recommendation, ShipRecommendation::Ship);
    }

    #[test]
    fn critical_security_blocks() {
        let input = ConfidenceInput {
            requirements_total: 10, requirements_traced: 10,
            branches_total: 50, branches_covered: 45,
            tests_total: 100, tests_passed: 98, tests_failed: 2,
            security_critical: 1, security_high: 0,
            security_findings: vec!["SQL injection in auth.rs:42".into()],
            ..Default::default()
        };

        let result = compute_confidence(&input, None);
        assert_eq!(result.recommendation, ShipRecommendation::BlockUntilFixed);
        assert!(result.gaps.iter().any(|g| g.severity == GapSeverity::Critical));
    }

    #[test]
    fn partial_coverage_shows_gaps() {
        let input = ConfidenceInput {
            requirements_total: 10, requirements_traced: 7,
            requirements_untraced: vec!["Password reset with expired token".into(), "Rate limiting on login".into(), "GDPR deletion flow".into()],
            branches_total: 50, branches_covered: 35,
            uncovered_branches: vec!["auth.rs:42 else branch".into()],
            tests_total: 50, tests_passed: 48, tests_failed: 2,
            ..Default::default()
        };

        let result = compute_confidence(&input, None);
        assert!(result.score < 0.90);
        assert!(!result.gaps.is_empty());
        assert!(result.gaps.iter().any(|g| g.description.contains("Password reset")));
    }

    #[test]
    fn confidence_interval_narrows_with_data() {
        let small = ConfidenceInput {
            branches_total: 5, branches_covered: 4,
            tests_total: 5, tests_passed: 5,
            ..Default::default()
        };
        let large = ConfidenceInput {
            branches_total: 500, branches_covered: 400,
            tests_total: 500, tests_passed: 500,
            ..Default::default()
        };

        let small_result = compute_confidence(&small, None);
        let large_result = compute_confidence(&large, None);

        assert!(large_result.interval.width < small_result.interval.width,
            "More data should narrow interval: {} vs {}",
            large_result.interval.width, small_result.interval.width);
    }

    #[test]
    fn display_is_readable() {
        let input = ConfidenceInput {
            requirements_total: 10, requirements_traced: 8,
            requirements_untraced: vec!["Req A".into(), "Req B".into()],
            branches_total: 50, branches_covered: 40,
            tests_total: 100, tests_passed: 95, tests_failed: 5,
            new_test_failures: vec!["test_login_expired".into()],
            ..Default::default()
        };

        let result = compute_confidence(&input, None);
        let display = result.display();
        assert!(display.contains("Confidence Score"));
        assert!(display.contains("Requirement Coverage"));
        assert!(display.contains("test_login_expired"));
    }

    #[test]
    fn summary_for_api() {
        let input = ConfidenceInput {
            tests_total: 50, tests_passed: 45, tests_failed: 5,
            ..Default::default()
        };

        let result = compute_confidence(&input, None);
        let summary = result.to_summary();
        assert!(summary.score >= 0.0 && summary.score <= 1.0);
        assert!(!summary.dimensions.is_empty());
    }
}
