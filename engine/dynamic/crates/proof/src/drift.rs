//! Convention Drift Detection (Layer 5)
//!
//! Detects when the codebase style is drifting from established patterns.
//! Compares recent changes against the style fingerprint to flag erosion.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;

use crate::style_fingerprint::StyleFingerprint;
use wrkr_core::graph::Graph;
use wrkr_core::symbol::{Kind, Symbol};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DriftReport {
    pub drifts: Vec<Drift>,
    pub overall_drift_score: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Drift {
    pub kind: DriftKind,
    pub description: String,
    pub severity: DriftSeverity,
    pub affected_symbols: Vec<u64>,
    pub recommendation: String,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub enum DriftKind {
    NamingConvention,
    FunctionSize,
    ErrorHandling,
    AsyncPattern,
    TestCoverage,
    ModuleStructure,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub enum DriftSeverity {
    Low,
    Medium,
    High,
}

/// Detect convention drift by comparing recent changes against the baseline fingerprint.
/// `recent_symbols` are symbol hashes that were recently added or modified.
pub fn detect_drift(
    baseline: &StyleFingerprint,
    graph: &Graph,
    recent_symbols: &[u64],
) -> DriftReport {
    let mut drifts = Vec::new();

    if recent_symbols.is_empty() {
        return DriftReport { drifts, overall_drift_score: 0.0 };
    }

    let recent: Vec<Symbol> = recent_symbols.iter()
        .filter_map(|&h| graph.get(h).map(|s| s.clone()))
        .collect();

    if recent.is_empty() {
        return DriftReport { drifts, overall_drift_score: 0.0 };
    }

    // Check naming convention drift
    check_naming_drift(baseline, &recent, &mut drifts);

    // Check function size drift
    check_size_drift(baseline, &recent, &mut drifts);

    // Check error handling drift
    check_error_handling_drift(baseline, &recent, &mut drifts);

    // Check async pattern drift
    check_async_drift(baseline, &recent, &mut drifts);

    let score = if drifts.is_empty() {
        0.0
    } else {
        let total: f32 = drifts.iter().map(|d| match d.severity {
            DriftSeverity::High => 1.0,
            DriftSeverity::Medium => 0.5,
            DriftSeverity::Low => 0.2,
        }).sum();
        (total / drifts.len() as f32).min(1.0)
    };

    DriftReport { drifts, overall_drift_score: score }
}

fn check_naming_drift(baseline: &StyleFingerprint, recent: &[Symbol], drifts: &mut Vec<Drift>) {
    let dominant = &baseline.naming.dominant;
    if dominant.is_empty() { return; }

    let mut violations: Vec<u64> = Vec::new();
    for sym in recent {
        if matches!(sym.kind, Kind::Function | Kind::Method) {
            let expected_snake = dominant == "snake_case";
            let expected_camel = dominant == "camelCase";
            let name = &sym.name;

            if expected_snake && name.chars().any(|c| c.is_uppercase()) && !name.contains('_') {
                violations.push(sym.hash);
            } else if expected_camel && name.contains('_') {
                violations.push(sym.hash);
            }
        }
    }

    let total_fns = recent.iter().filter(|s| matches!(s.kind, Kind::Function | Kind::Method)).count();
    if !violations.is_empty() && total_fns > 0 {
        let ratio = violations.len() as f32 / total_fns as f32;
        if ratio > 0.3 {
            drifts.push(Drift {
                kind: DriftKind::NamingConvention,
                description: format!(
                    "{:.0}% of new functions use a different naming convention than the established '{}'",
                    ratio * 100.0, dominant
                ),
                severity: if ratio > 0.6 { DriftSeverity::High } else { DriftSeverity::Medium },
                affected_symbols: violations,
                recommendation: format!("Use {} for function names to match codebase convention", dominant),
            });
        }
    }
}

fn check_size_drift(baseline: &StyleFingerprint, recent: &[Symbol], drifts: &mut Vec<Drift>) {
    let p90 = baseline.function_size.p90_lines;
    if p90 == 0 { return; }

    let oversized: Vec<u64> = recent.iter()
        .filter(|s| matches!(s.kind, Kind::Function | Kind::Method))
        .filter(|s| s.end.saturating_sub(s.start) > p90 * 2)
        .map(|s| s.hash)
        .collect();

    if !oversized.is_empty() {
        drifts.push(Drift {
            kind: DriftKind::FunctionSize,
            description: format!(
                "{} new functions exceed 2x the codebase p90 ({} lines)",
                oversized.len(), p90
            ),
            severity: if oversized.len() > 3 { DriftSeverity::High } else { DriftSeverity::Medium },
            affected_symbols: oversized,
            recommendation: format!("Keep functions under {} lines (codebase p90)", p90),
        });
    }
}

fn check_error_handling_drift(baseline: &StyleFingerprint, recent: &[Symbol], drifts: &mut Vec<Drift>) {
    let dominant = &baseline.error_handling.dominant;
    if dominant.is_empty() || dominant == "minimal" { return; }

    let mut mismatches: Vec<u64> = Vec::new();
    for sym in recent {
        if !matches!(sym.kind, Kind::Function | Kind::Method) { continue; }
        let src = sym.source();
        let sig = sym.signature();

        let uses_result = sig.contains("Result<") || sig.contains("Result ");
        let uses_try_catch = src.contains("try {") || src.contains("catch(") || src.contains("except ");

        if dominant == "Result type" && !uses_result && src.contains(".unwrap()") {
            mismatches.push(sym.hash);
        } else if dominant == "try-catch" && !uses_try_catch && uses_result {
            mismatches.push(sym.hash);
        }
    }

    if mismatches.len() >= 2 {
        drifts.push(Drift {
            kind: DriftKind::ErrorHandling,
            description: format!(
                "{} new functions deviate from the established '{}' error handling pattern",
                mismatches.len(), dominant
            ),
            severity: DriftSeverity::Medium,
            affected_symbols: mismatches,
            recommendation: format!("Use '{}' for error handling to match codebase convention", dominant),
        });
    }
}

fn check_async_drift(baseline: &StyleFingerprint, recent: &[Symbol], drifts: &mut Vec<Drift>) {
    if baseline.async_patterns.total_async == 0 && baseline.async_patterns.total_sync == 0 {
        return;
    }

    let baseline_pct = baseline.async_patterns.async_fn_pct;
    let recent_fns: Vec<&Symbol> = recent.iter()
        .filter(|s| matches!(s.kind, Kind::Function | Kind::Method))
        .collect();

    if recent_fns.is_empty() { return; }

    let async_count = recent_fns.iter()
        .filter(|s| s.signature().contains("async ") || s.source().starts_with("async "))
        .count();
    let recent_pct = async_count as f32 / recent_fns.len() as f32;

    let diff = (recent_pct - baseline_pct).abs();
    if diff > 0.3 {
        let direction = if recent_pct > baseline_pct { "more async" } else { "more sync" };
        drifts.push(Drift {
            kind: DriftKind::AsyncPattern,
            description: format!(
                "New code is significantly {} than the codebase norm ({:.0}% vs {:.0}%)",
                direction, recent_pct * 100.0, baseline_pct * 100.0
            ),
            severity: DriftSeverity::Low,
            affected_symbols: Vec::new(),
            recommendation: format!(
                "Codebase is {:.0}% async; new code deviates significantly",
                baseline_pct * 100.0
            ),
        });
    }
}

/// Generate memory injection lines from drift report.
pub fn drift_to_memory_lines(report: &DriftReport) -> Vec<String> {
    if report.drifts.is_empty() { return Vec::new(); }

    let mut lines = Vec::new();
    for drift in &report.drifts {
        if drift.severity != DriftSeverity::Low {
            lines.push(format!("Convention drift: {}", drift.recommendation));
        }
    }
    lines
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn no_drift_on_empty() {
        let fp = StyleFingerprint::default();
        let graph = wrkr_core::graph::Graph::new(64);
        let report = detect_drift(&fp, &graph, &[]);
        assert!(report.drifts.is_empty());
        assert_eq!(report.overall_drift_score, 0.0);
    }
}
