//! Test Generation Feedback Loop — generate → run → analyze → regenerate.
//!
//! This engine implements the continuous improvement cycle for tests:
//!
//! 1. Generate tests (deterministic + LLM-enhanced)
//! 2. Run tests and collect results (pass/fail + coverage)
//! 3. Analyze: which gaps remain? which tests are weak?
//! 4. Regenerate: feed failures + coverage gaps back into generation
//! 5. Remember: store what worked and what didn't
//!
//! The loop terminates when coverage targets are met, max iterations reached,
//! or no further improvement is observed.

use crate::coverage::CoverageReport;
use crate::llm_testgen::{TestFeedback, TestGenContext};
use crate::memory::{ConversationEvent, EventKind};
use crate::test_impact::{CoverageGap, GapKind};
use crate::test_quality::TestQualityReport;
use crate::testgen::GeneratedTest;
use wrkr_parser::Language;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};

/// Configuration for the feedback loop.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FeedbackConfig {
    pub max_iterations: u32,
    pub target_line_coverage: f64,
    pub target_branch_coverage: f64,
    pub target_assertion_strength: f64,
    pub min_improvement_pct: f64,
    pub run_tests_command: Option<String>,
    pub coverage_command: Option<String>,
    pub project_root: PathBuf,
    pub use_llm: bool,
    pub dry_run: bool,
}

impl Default for FeedbackConfig {
    fn default() -> Self {
        Self {
            max_iterations: 3,
            target_line_coverage: 0.80,
            target_branch_coverage: 0.60,
            target_assertion_strength: 0.7,
            min_improvement_pct: 2.0,
            run_tests_command: None,
            coverage_command: None,
            project_root: PathBuf::from("."),
            use_llm: false,
            dry_run: false,
        }
    }
}

/// State tracked across iterations.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FeedbackState {
    pub iteration: u32,
    pub total_tests_generated: usize,
    pub total_tests_passed: usize,
    pub total_tests_failed: usize,
    pub coverage_history: Vec<CoveragePoint>,
    pub quality_history: Vec<QualityPoint>,
    pub dead_ends: Vec<DeadEnd>,
    pub improvements: Vec<Improvement>,
    pub generated_files: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CoveragePoint {
    pub iteration: u32,
    pub line_coverage: f64,
    pub branch_coverage: f64,
    pub uncovered_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QualityPoint {
    pub iteration: u32,
    pub assertion_strength: f64,
    pub coverage_quality: f64,
    pub mutation_gap_score: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeadEnd {
    pub iteration: u32,
    pub description: String,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Improvement {
    pub iteration: u32,
    pub metric: String,
    pub before: f64,
    pub after: f64,
    pub delta_pct: f64,
}

impl Default for FeedbackState {
    fn default() -> Self {
        Self {
            iteration: 0,
            total_tests_generated: 0,
            total_tests_passed: 0,
            total_tests_failed: 0,
            coverage_history: Vec::new(),
            quality_history: Vec::new(),
            dead_ends: Vec::new(),
            improvements: Vec::new(),
            generated_files: Vec::new(),
        }
    }
}

/// Result of one feedback iteration.
#[derive(Debug, Clone)]
pub struct IterationResult {
    pub iteration: u32,
    pub tests_generated: Vec<GeneratedTest>,
    pub tests_run: usize,
    pub tests_passed: usize,
    pub tests_failed: usize,
    pub coverage_before: Option<CoveragePoint>,
    pub coverage_after: Option<CoveragePoint>,
    pub remaining_gaps: Vec<GapDescription>,
    pub improvements_made: Vec<Improvement>,
    pub converged: bool,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GapDescription {
    pub name: String,
    pub kind: String,
    pub severity: String,
}

/// Overall feedback loop result.
#[derive(Debug, Clone)]
pub struct FeedbackResult {
    pub iterations_run: u32,
    pub total_tests_generated: usize,
    pub all_tests: Vec<GeneratedTest>,
    pub final_coverage: Option<CoveragePoint>,
    pub final_quality: Option<QualityPoint>,
    pub converged: bool,
    pub convergence_reason: String,
    pub state: FeedbackState,
    pub memory_events: Vec<MemoryEvent>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MemoryEvent {
    pub kind: String,
    pub summary: String,
    pub symbols: Vec<String>,
}

/// Plan a single feedback iteration based on current state.
/// Returns the gaps to target and the approach to use.
pub fn plan_iteration(
    state: &FeedbackState,
    gaps: &[CoverageGap],
    quality: Option<&TestQualityReport>,
    config: &FeedbackConfig,
) -> IterationPlan {
    let mut targets = Vec::new();
    let mut approach = IterationApproach::Deterministic;

    let critical_gaps: Vec<&CoverageGap> = gaps.iter()
        .filter(|g| matches!(g.gap_kind, GapKind::Untested | GapKind::MissingApiTest | GapKind::MissingSecurityTest))
        .collect();

    let coverage_gaps: Vec<&CoverageGap> = gaps.iter()
        .filter(|g| matches!(g.gap_kind, GapKind::MissingErrorPath | GapKind::MissingEdgeCase))
        .collect();

    let has_stalled = state.coverage_history.len() >= 2 && {
        let hist_len = state.coverage_history.len();
        let last = &state.coverage_history[hist_len - 1];
        let prev = &state.coverage_history[hist_len - 2];
        (last.line_coverage - prev.line_coverage).abs() < config.min_improvement_pct / 100.0
    };

    if state.iteration == 0 {
        for g in &critical_gaps {
            targets.push(g.surface.name.clone());
        }
        approach = IterationApproach::Deterministic;
    } else if has_stalled && config.use_llm {
        for g in &coverage_gaps {
            targets.push(g.surface.name.clone());
        }
        approach = IterationApproach::LlmEnhanced;
    } else {
        for g in coverage_gaps.iter().take(10) {
            targets.push(g.surface.name.clone());
        }
        if quality.map(|q| (q.assertion_score as f64) < config.target_assertion_strength).unwrap_or(false) {
            approach = IterationApproach::StrengthImprovement;
        } else {
            approach = IterationApproach::CoverageTargeted;
        }
    }

    let dead_end_names: Vec<&str> = state.dead_ends.iter()
        .map(|d| d.description.as_str())
        .collect();
    targets.retain(|t| !dead_end_names.iter().any(|d| d.contains(t.as_str())));

    IterationPlan { targets, approach }
}

#[derive(Debug, Clone)]
pub struct IterationPlan {
    pub targets: Vec<String>,
    pub approach: IterationApproach,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum IterationApproach {
    Deterministic,
    LlmEnhanced,
    CoverageTargeted,
    StrengthImprovement,
}

/// Check if the loop should terminate.
pub fn should_terminate(
    state: &FeedbackState,
    config: &FeedbackConfig,
) -> Option<String> {
    if state.iteration >= config.max_iterations {
        return Some(format!("Max iterations ({}) reached", config.max_iterations));
    }

    if let Some(last) = state.coverage_history.last() {
        if last.line_coverage >= config.target_line_coverage
            && last.branch_coverage >= config.target_branch_coverage
        {
            return Some(format!("Coverage targets met: line {:.1}% >= {:.1}%, branch {:.1}% >= {:.1}%",
                last.line_coverage * 100.0, config.target_line_coverage * 100.0,
                last.branch_coverage * 100.0, config.target_branch_coverage * 100.0));
        }
    }

    if state.coverage_history.len() >= 3 {
        let recent: Vec<f64> = state.coverage_history.iter()
            .rev()
            .take(3)
            .map(|p| p.line_coverage)
            .collect();
        let max_delta = recent.windows(2)
            .map(|w| (w[0] - w[1]).abs())
            .fold(0.0f64, f64::max);
        if max_delta < 0.001 {
            return Some("Coverage plateau detected (no improvement in 3 iterations)".into());
        }
    }

    None
}

/// Record the outcome of a failed test generation attempt.
pub fn record_dead_end(state: &mut FeedbackState, description: &str, reason: &str) {
    state.dead_ends.push(DeadEnd {
        iteration: state.iteration,
        description: description.into(),
        reason: reason.into(),
    });
}

/// Record a coverage improvement.
pub fn record_improvement(
    state: &mut FeedbackState,
    metric: &str,
    before: f64,
    after: f64,
) {
    let delta = if before > 0.0 {
        ((after - before) / before) * 100.0
    } else if after > 0.0 {
        100.0
    } else {
        0.0
    };

    state.improvements.push(Improvement {
        iteration: state.iteration,
        metric: metric.into(),
        before,
        after,
        delta_pct: delta,
    });
}

/// Generate memory events from the feedback loop results for persistence.
pub fn generate_memory_events(result: &FeedbackResult) -> Vec<ConversationEvent> {
    let mut events = Vec::new();

    let summary = format!(
        "Test feedback loop: {} iterations, {} tests generated, coverage {} → {}",
        result.iterations_run,
        result.total_tests_generated,
        result.state.coverage_history.first().map(|c| format!("{:.1}%", c.line_coverage * 100.0)).unwrap_or("N/A".into()),
        result.final_coverage.as_ref().map(|c| format!("{:.1}%", c.line_coverage * 100.0)).unwrap_or("N/A".into()),
    );

    events.push(ConversationEvent {
        id: 0,
        kind: EventKind::Insight,
        summary,
        symbols: vec![],
        tags: vec!["test-feedback".into()],
        timestamp_ms: epoch_ms(),
        session_id: "feedback-loop".into(),
    });

    for dead_end in &result.state.dead_ends {
        events.push(ConversationEvent {
            id: 0,
            kind: EventKind::Deadend,
            summary: format!("Test gen dead-end: {} — {}", dead_end.description, dead_end.reason),
            symbols: vec![],
            tags: vec!["test-feedback".into()],
            timestamp_ms: epoch_ms(),
            session_id: "feedback-loop".into(),
        });
    }

    if result.converged {
        events.push(ConversationEvent {
            id: 0,
            kind: EventKind::Decision,
            summary: format!("Test feedback converged: {}", result.convergence_reason),
            symbols: vec![],
            tags: vec!["test-feedback".into()],
            timestamp_ms: epoch_ms(),
            session_id: "feedback-loop".into(),
        });
    }

    events
}

fn epoch_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

impl FeedbackState {
    pub fn display(&self) -> String {
        let mut lines = Vec::new();
        lines.push(format!("Feedback Loop — Iteration {}", self.iteration));
        lines.push(format!("  Tests: {} generated, {} passed, {} failed",
            self.total_tests_generated, self.total_tests_passed, self.total_tests_failed));

        if let Some(last_cov) = self.coverage_history.last() {
            lines.push(format!("  Coverage: line {:.1}%, branch {:.1}%",
                last_cov.line_coverage * 100.0, last_cov.branch_coverage * 100.0));
        }

        if !self.improvements.is_empty() {
            lines.push("  Improvements:".into());
            for imp in &self.improvements {
                lines.push(format!("    i{}: {} {:.1} → {:.1} ({:+.1}%)",
                    imp.iteration, imp.metric, imp.before, imp.after, imp.delta_pct));
            }
        }

        if !self.dead_ends.is_empty() {
            lines.push(format!("  Dead ends: {}", self.dead_ends.len()));
        }

        lines.join("\n")
    }
}

impl FeedbackResult {
    pub fn display(&self) -> String {
        let mut lines = Vec::new();
        let status = if self.converged { "CONVERGED" } else { "STOPPED" };
        lines.push(format!("=== Test Feedback Loop: {} ===", status));
        lines.push(format!("Iterations: {}", self.iterations_run));
        lines.push(format!("Tests generated: {}", self.total_tests_generated));
        lines.push(format!("Reason: {}", self.convergence_reason));

        if let Some(cov) = &self.final_coverage {
            lines.push(format!("Final coverage: line {:.1}%, branch {:.1}%",
                cov.line_coverage * 100.0, cov.branch_coverage * 100.0));
        }

        lines.push(format!("\n{}", self.state.display()));
        lines.join("\n")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn should_terminate_on_max_iterations() {
        let mut state = FeedbackState::default();
        state.iteration = 3;
        let config = FeedbackConfig { max_iterations: 3, ..Default::default() };
        assert!(should_terminate(&state, &config).is_some());
    }

    #[test]
    fn should_terminate_on_coverage_met() {
        let mut state = FeedbackState::default();
        state.coverage_history.push(CoveragePoint {
            iteration: 0, line_coverage: 0.85, branch_coverage: 0.65, uncovered_count: 5,
        });
        let config = FeedbackConfig::default();
        assert!(should_terminate(&state, &config).is_some());
    }

    #[test]
    fn should_not_terminate_early() {
        let mut state = FeedbackState::default();
        state.iteration = 1;
        state.coverage_history.push(CoveragePoint {
            iteration: 0, line_coverage: 0.50, branch_coverage: 0.30, uncovered_count: 50,
        });
        let config = FeedbackConfig::default();
        assert!(should_terminate(&state, &config).is_none());
    }

    #[test]
    fn record_dead_end_persists() {
        let mut state = FeedbackState::default();
        record_dead_end(&mut state, "auth::validate", "generates invalid import");
        assert_eq!(state.dead_ends.len(), 1);
        assert!(state.dead_ends[0].description.contains("validate"));
    }

    #[test]
    fn plan_iteration_first_targets_critical() {
        let state = FeedbackState::default();
        let gap = CoverageGap {
            surface: crate::test_impact::TestableSurface {
                hash: 1, name: "login".into(), fqn: "auth::login".into(),
                kind: crate::test_impact::SurfaceKind::Function,
                file_path: "auth.rs".into(), line: 1,
                metadata: crate::test_impact::SurfaceMetadata::Logic {
                    param_count: 1, param_types: vec![],
                    has_error_return: true, complexity: 3, is_public: true,
                },
            },
            gap_kind: GapKind::Untested,
            severity: crate::test_impact::GapSeverity::Critical,
            description: "untested".into(),
            suggested_test_types: vec![],
        };
        let plan = plan_iteration(&state, &[gap], None, &FeedbackConfig::default());
        assert!(plan.targets.contains(&"login".to_string()));
        assert_eq!(plan.approach, IterationApproach::Deterministic);
    }
}
