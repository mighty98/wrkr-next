//! Safety Score — normalized metric based on actual test coverage, crash rates,
//! and vulnerability counts. No arbitrary penalties — purely ratio-driven.

use serde::{Deserialize, Serialize};

use crate::store::ProofStore;
use wrkr_core::graph::Graph;
use wrkr_core::symbol::Kind;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RiskLevel {
    Low,
    Medium,
    High,
    Critical,
}

impl RiskLevel {
    pub fn as_str(&self) -> &'static str {
        match self {
            RiskLevel::Low => "low",
            RiskLevel::Medium => "medium",
            RiskLevel::High => "high",
            RiskLevel::Critical => "critical",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SafetyScore {
    pub score: u8,
    pub risk_level: RiskLevel,
    pub ai_functions_total: u32,
    pub ai_functions_tested: u32,
    pub ai_functions_proven: u32,
    pub ai_functions_failed: u32,
    pub coverage_pct: f32,
    pub invariant_coverage: f32,
    pub vuln_count: u32,
    pub crash_count: u32,
    pub functions_with_invariants: u32,
    pub recommendations: Vec<String>,
}

/// Calculate the safety score from actual metrics.
///
/// Formula (normalized, no arbitrary weights):
///
///   score = tested_ratio × 40
///         + safe_ratio × 30
///         + coverage × 20
///         + vuln_component (0–10)
///
/// Where:
///   tested_ratio  = (proven + failed) / total_functions  [0.0–1.0]
///   safe_ratio    = proven / (proven + failed)            [0.0–1.0]
///   coverage      = avg_branch_coverage from proof state  [0.0–1.0]
///   vuln_component = max(0, 10 − vuln_count × 2)         [0–10]
///
/// Each component is proportional to real data. No per-function penalties.
pub fn calculate_safety_score(graph: &Graph, store: &ProofStore, vuln_count: u32) -> SafetyScore {
    let summary = store.summary();

    let mut ai_total = 0u32;
    let mut ai_tested = 0u32;
    let mut ai_proven = 0u32;
    let mut ai_failed = 0u32;

    for sym in graph.all_symbols() {
        if !matches!(sym.kind, Kind::Function | Kind::Method) {
            continue;
        }
        if !store.is_ai_generated(sym.hash) {
            continue;
        }
        ai_total += 1;
        match store.get_status(sym.hash).as_ref().map(|s| s.state) {
            Some(crate::status::ProofState::Proven) => {
                ai_tested += 1;
                ai_proven += 1;
            }
            Some(crate::status::ProofState::Failed) => {
                ai_tested += 1;
                ai_failed += 1;
            }
            _ => {}
        }
    }

    let total_tested = summary.proven + summary.failed;
    let total_funcs = total_tested + summary.untested + summary.stale;

    // Component 1: What fraction of code is tested (0–40 points)
    let tested_ratio = if total_funcs > 0 {
        (total_tested as f32 / total_funcs as f32).min(1.0)
    } else {
        0.0
    };
    let tested_points = tested_ratio * 40.0;

    // Component 2: Of tested code, what fraction passes (0–30 points)
    let safe_ratio = if total_tested > 0 {
        summary.proven as f32 / total_tested as f32
    } else {
        1.0 // no tests = no crashes = not penalized here (tested_ratio handles it)
    };
    let safe_points = safe_ratio * 30.0;

    // Component 3: Average branch coverage (0–20 points)
    let coverage = if total_tested > 0 {
        summary.avg_coverage.min(1.0)
    } else {
        0.0
    };
    let coverage_points = coverage * 20.0;

    // Component 4: Vulnerability penalty (0–10 points, loses 2 per vuln)
    let vuln_points = (10.0 - (vuln_count as f32 * 2.0)).max(0.0);

    let raw_score = tested_points + safe_points + coverage_points + vuln_points;
    let score = (raw_score.round() as u8).min(100);

    let risk_level = match score {
        80..=100 => RiskLevel::Low,
        60..=79 => RiskLevel::Medium,
        40..=59 => RiskLevel::High,
        _ => RiskLevel::Critical,
    };

    let coverage_pct = coverage * 100.0;
    let invariant_coverage = if total_funcs > 0 {
        (store.contracts_with_invariants_count() as f32 / total_funcs as f32) * 100.0
    } else {
        0.0
    };

    let mut recommendations = Vec::new();
    if tested_ratio < 0.5 {
        let untested = total_funcs.saturating_sub(total_tested);
        recommendations.push(format!(
            "{} of {} functions untested ({:.0}% tested) — run wrkr fuzz",
            untested, total_funcs, tested_ratio * 100.0
        ));
    }
    if safe_ratio < 0.9 && total_tested > 0 {
        recommendations.push(format!(
            "{} function(s) have crashes — review generated crash tests",
            summary.failed
        ));
    }
    if coverage < 0.5 && total_tested > 0 {
        recommendations.push(format!(
            "Average coverage is {:.0}% — aim for >50%",
            coverage_pct
        ));
    }
    if vuln_count > 0 {
        recommendations.push(format!(
            "{} known vulnerability(ies) — update dependencies",
            vuln_count
        ));
    }
    if recommendations.is_empty() {
        recommendations.push("No critical issues — maintain current practices".into());
    }

    SafetyScore {
        score,
        risk_level,
        ai_functions_total: ai_total,
        ai_functions_tested: ai_tested,
        ai_functions_proven: ai_proven,
        ai_functions_failed: ai_failed,
        coverage_pct,
        invariant_coverage,
        vuln_count,
        crash_count: summary.total_crashes,
        functions_with_invariants: store.contracts_with_invariants_count() as u32,
        recommendations,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::ProofStore;
    use wrkr_core::graph::Graph;

    #[test]
    fn empty_graph_scores_forty() {
        let graph = Graph::new(16);
        let store = ProofStore::new();
        let score = calculate_safety_score(&graph, &store, 0);
        // No functions → tested_ratio=0 (0pts), safe_ratio=1.0 (30pts), coverage=0 (0pts), vulns=0 (10pts)
        assert_eq!(score.score, 40);
        assert_eq!(score.risk_level, RiskLevel::High);
    }

    #[test]
    fn vulns_reduce_score() {
        let graph = Graph::new(16);
        let store = ProofStore::new();
        let no_vulns = calculate_safety_score(&graph, &store, 0);
        let with_vulns = calculate_safety_score(&graph, &store, 3);
        assert!(with_vulns.score < no_vulns.score);
        assert_eq!(with_vulns.vuln_count, 3);
    }

    #[test]
    fn score_never_exceeds_100() {
        let graph = Graph::new(16);
        let store = ProofStore::new();
        let score = calculate_safety_score(&graph, &store, 0);
        assert!(score.score <= 100);
    }
}
