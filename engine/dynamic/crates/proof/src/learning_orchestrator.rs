//! Learning Orchestrator — the central integration layer that ensures every QA run
//! both reads from and writes back to the learning system.
//!
//! This module is the bridge between the conductor (which orchestrates QA) and
//! the 5 learning modules (feedback, weights, patterns, confidence, trends).
//!
//! Before a run: load all learned state → configure the run accordingly
//! After a run: extract signals → update all models → persist
//!
//! The orchestrator itself is stateless — all state lives in the 5 modules.

use crate::conductor::{Finding, FindingKind, FindingSeverity, QaRun, Verdict};
use crate::learning_feedback::{self, LearningState, Signal};
use crate::adaptive_weights::{self, AdaptiveWeights};
use crate::pattern_learner::{self, PatternStore, ContextFingerprint};
use crate::confidence_model::{self, ConfidenceModel};
use crate::trend_engine::{self, TrendStore};
use serde::{Deserialize, Serialize};
use std::path::Path;

// ─── Learned context (loaded before a run) ──────────────────────────────────

/// Everything the conductor needs from the learning system, pre-loaded.
#[derive(Debug, Clone)]
pub struct LearnedContext {
    pub learning_state: LearningState,
    pub weights: AdaptiveWeights,
    pub patterns: PatternStore,
    pub confidence: ConfidenceModel,
    pub trends: TrendStore,
}

impl LearnedContext {
    /// Load all learned state from disk.
    pub fn load(project_root: &Path) -> Self {
        Self {
            learning_state: learning_feedback::load_learning_state(project_root),
            weights: adaptive_weights::load_weights(project_root),
            patterns: pattern_learner::load_patterns(project_root),
            confidence: confidence_model::load_confidence(project_root),
            trends: trend_engine::load_trends(project_root),
        }
    }

    /// Save all learned state to disk.
    pub fn save(&self, project_root: &Path) {
        let _ = learning_feedback::save_learning_state(project_root, &self.learning_state);
        let _ = adaptive_weights::save_weights(project_root, &self.weights);
        let _ = pattern_learner::save_patterns(project_root, &self.patterns);
        let _ = confidence_model::save_confidence(project_root, &self.confidence);
        let _ = trend_engine::save_trends(project_root, &self.trends);
    }

    /// Generate context lines for LLM injection.
    pub fn to_context_lines(&self) -> Vec<String> {
        let mut lines = Vec::new();
        lines.extend(self.learning_state.to_context_lines());
        lines.extend(self.weights.to_context_lines());
        lines.extend(self.patterns.to_context_lines());
        lines.extend(self.confidence.to_context_lines());
        lines.extend(self.trends.to_context_lines(10));
        lines
    }

    /// Apply learned adjustments to findings (filter predicted FPs, adjust severity).
    pub fn filter_findings(&self, findings: &[Finding]) -> Vec<FilteredFinding> {
        findings.iter().map(|f| {
            let rule_confidence = self.confidence.rule_confidence(&f.code);
            let weight = self.weights.rule_weight(&f.code);
            let fp_predicted = weight < 0.3 || self.learning_state.fp_rate(&f.code).unwrap_or(0.0) > 0.7;

            FilteredFinding {
                finding: f.clone(),
                confidence: rule_confidence,
                weight,
                fp_predicted,
                reason: if fp_predicted {
                    Some(format!(
                        "Predicted FP: rule weight {:.2}, FP rate {:.0}%",
                        weight,
                        self.learning_state.fp_rate(&f.code).unwrap_or(0.0) * 100.0
                    ))
                } else {
                    None
                },
            }
        }).collect()
    }

    /// Get the preferred test generation method based on past success.
    pub fn preferred_generation_method(&self) -> Option<String> {
        self.learning_state.ranked_generation_methods()
            .first()
            .map(|(method, _)| method.clone())
    }

    /// Should we auto-approve generated tests based on track record?
    pub fn should_auto_approve(&self, method: &str, quality_score: f64) -> bool {
        self.confidence.should_auto_approve(method, quality_score)
    }

    /// Health score for reporting.
    pub fn quality_health(&self) -> f64 {
        self.trends.health_score(10)
    }
}

#[derive(Debug, Clone)]
pub struct FilteredFinding {
    pub finding: Finding,
    pub confidence: f64,
    pub weight: f64,
    pub fp_predicted: bool,
    pub reason: Option<String>,
}

// ─── Post-run learning (after a QA run completes) ───────────────────────────

/// Extract learning signals from a completed QA run and update all models.
pub fn learn_from_run(ctx: &mut LearnedContext, run: &QaRun) {
    let signals = extract_signals(run);
    ctx.learning_state.ingest_batch(&signals);
    ctx.weights.update_from_learning(&ctx.learning_state);

    // Update confidence model from findings
    for finding in &run.findings {
        // Each finding that makes it to the final report is treated as a positive
        // signal for that rule's accuracy (it wasn't filtered).
        ctx.confidence.rule_true_positive(&finding.code);
    }

    // Update confidence from test outcomes
    for iteration in &run.iterations {
        if iteration.tests_generated > 0 {
            let pass_rate = if iteration.tests_passed + iteration.tests_failed > 0 {
                iteration.tests_passed as f64 / (iteration.tests_passed + iteration.tests_failed) as f64
            } else {
                1.0
            };
            ctx.confidence.test_gen_outcome("conductor", pass_rate > 0.8);
        }
    }

    // Update trends
    let total_tests = run.tests_passed + run.tests_failed;
    let flaky_count = run.findings.iter()
        .filter(|f| matches!(f.kind, FindingKind::FlakyTest))
        .count();
    let critical_count = run.findings.iter()
        .filter(|f| matches!(f.severity, FindingSeverity::Critical | FindingSeverity::High))
        .count();
    let qa_score = match &run.verdict {
        Verdict::Pass { score } => *score,
        Verdict::Warning { .. } => 60.0,
        Verdict::Fail { .. } => 30.0,
        Verdict::PendingApproval { .. } => 50.0,
    };

    ctx.trends.record_run(
        run.coverage_after,
        total_tests,
        run.tests_failed,
        flaky_count,
        run.findings.len(),
        critical_count,
        qa_score,
        run.tests_generated,
        run.tests_passed, // approximate approved as passed
    );
}

/// Extract signals from a completed QA run.
fn extract_signals(run: &QaRun) -> Vec<Signal> {
    let mut signals = Vec::new();

    // Coverage delta signal
    signals.push(Signal::CoverageDelta {
        before: run.coverage_before,
        after: run.coverage_after,
        action: format!("{:?}", run.mode),
    });

    // Test outcome signals
    for finding in &run.findings {
        match finding.kind {
            FindingKind::TestFailure => {
                signals.push(Signal::TestOutcome {
                    test_name: finding.message.clone(),
                    passed: false,
                    was_generated: true,
                    generation_method: "conductor".into(),
                });
            }
            FindingKind::FlakyTest => {
                signals.push(Signal::TestOutcome {
                    test_name: finding.message.clone(),
                    passed: false,
                    was_generated: true,
                    generation_method: "conductor".into(),
                });
            }
            _ => {}
        }
    }

    // Bug classification signals
    for finding in &run.findings {
        let predicted = match finding.kind {
            FindingKind::CodeBug => "CodeBug",
            FindingKind::FlakyTest => "Flaky",
            FindingKind::TestFailure => "TestFailure",
            _ => continue,
        };
        signals.push(Signal::BugClassification {
            predicted: predicted.into(),
            actual: None, // will be filled when HITL reviews
        });
    }

    signals
}

/// Learn from HITL decisions — the most valuable signal.
pub fn learn_from_hitl(
    ctx: &mut LearnedContext,
    decisions: &[(String, bool, bool, f64)], // (test_name, approved, edited, quality_score)
) {
    for (test_name, approved, edited, quality_score) in decisions {
        ctx.learning_state.ingest(&Signal::HitlDecision {
            test_name: test_name.clone(),
            approved: *approved,
            edited: *edited,
            quality_score: *quality_score,
        });

        ctx.confidence.auto_approve_reliability
            .observe_batch(if *approved { 1 } else { 0 }, 1);
    }

    ctx.weights.update_from_learning(&ctx.learning_state);
}

/// Learn from a finding dismissal.
pub fn learn_from_dismissal(
    ctx: &mut LearnedContext,
    rule_id: &str,
    file_path: &str,
    parent_fn: Option<&str>,
    language: &str,
    surrounding_code: &str,
) {
    // Update learning state
    ctx.learning_state.ingest(&Signal::FpDismissal {
        rule_id: rule_id.to_string(),
        context_hash: hash_context(file_path, parent_fn),
    });

    // Update confidence model
    ctx.confidence.rule_false_positive(rule_id);

    // Update pattern learner with context fingerprint
    let fingerprint = ContextFingerprint::fingerprint_from_context(
        rule_id, file_path, parent_fn, language, surrounding_code,
    );
    ctx.patterns.record_dismissal(fingerprint);

    // Refresh weights
    ctx.weights.update_from_learning(&ctx.learning_state);
}

/// Learn from a finding that was acknowledged (user acted on it).
pub fn learn_from_acknowledgement(ctx: &mut LearnedContext, rule_id: &str) {
    ctx.learning_state.record_rule_kept(rule_id);
    ctx.confidence.rule_true_positive(rule_id);
}

/// Apply periodic maintenance: decay old observations, prune stale patterns.
pub fn periodic_maintenance(ctx: &mut LearnedContext) {
    // Decay confidence model (prevent stale observations from dominating)
    ctx.confidence.periodic_decay(0.05);
    ctx.learning_state.last_updated_ms = epoch_ms();
}

fn hash_context(file_path: &str, parent_fn: Option<&str>) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    file_path.hash(&mut hasher);
    parent_fn.hash(&mut hasher);
    hasher.finish()
}

fn epoch_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

// ─── Summary report ─────────────────────────────────────────────────────────

/// Generate a learning system status report.
pub fn status_report(ctx: &LearnedContext) -> LearningReport {
    let health = ctx.quality_health();
    let total_signals = ctx.learning_state.total_signals;
    let active_patterns = ctx.patterns.active_patterns().len();
    let tracked_rules = ctx.confidence.rule_accuracy.len();
    let trend_direction = ctx.trends.coverage.trend(10);
    let anomalies = ctx.trends.detect_anomalies(10);

    LearningReport {
        health_score: health,
        total_signals_ingested: total_signals,
        active_fp_patterns: active_patterns,
        tracked_rules,
        coverage_trend: trend_direction.as_str().to_string(),
        anomaly_count: anomalies.len(),
        context_lines: ctx.to_context_lines(),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LearningReport {
    pub health_score: f64,
    pub total_signals_ingested: u64,
    pub active_fp_patterns: usize,
    pub tracked_rules: usize,
    pub coverage_trend: String,
    pub anomaly_count: usize,
    pub context_lines: Vec<String>,
}

impl LearningReport {
    pub fn display(&self) -> String {
        let mut lines = vec![
            format!("=== Learning System Status ==="),
            format!("Quality health: {:.0}/100", self.health_score),
            format!("Total signals ingested: {}", self.total_signals_ingested),
            format!("Active FP patterns: {}", self.active_fp_patterns),
            format!("Tracked rules: {}", self.tracked_rules),
            format!("Coverage trend: {}", self.coverage_trend),
            format!("Anomalies detected: {}", self.anomaly_count),
        ];

        if !self.context_lines.is_empty() {
            lines.push(String::new());
            lines.push("Learned context:".into());
            for line in &self.context_lines {
                lines.push(format!("  {}", line));
            }
        }

        lines.join("\n")
    }
}

// ─── Tests ──────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use crate::conductor::{Trigger, RunMode, Scope, Iteration, Verdict};

    fn make_run(findings: Vec<Finding>, coverage_after: f64, score: f64) -> QaRun {
        QaRun {
            id: "test-run".into(),
            trigger: Trigger::Manual { scope: None },
            mode: RunMode::Full,
            scope: Scope { changed_files: vec![], affected_symbols: vec![], blast_radius: 0 },
            iterations: vec![Iteration {
                number: 0, gaps_targeted: 5, tests_generated: 10,
                tests_passed: 8, tests_failed: 2, coverage_after, duration_ms: 1000,
            }],
            findings,
            coverage_before: 60.0,
            coverage_after,
            tests_generated: 10,
            tests_passed: 8,
            tests_failed: 2,
            duration_ms: 5000,
            timestamp: 0,
            verdict: Verdict::Pass { score },
            proposal_id: None,
        }
    }

    #[test]
    fn learn_from_run_updates_all_models() {
        let mut ctx = LearnedContext {
            learning_state: LearningState::default(),
            weights: AdaptiveWeights::default(),
            patterns: PatternStore::default(),
            confidence: ConfidenceModel::default(),
            trends: TrendStore::default(),
        };

        let run = make_run(vec![
            Finding {
                kind: FindingKind::StaticAnalysis,
                file: "src/main.rs".into(), line: 10,
                message: "unused var".into(),
                evidence: vec![], severity: FindingSeverity::Low,
                code: "DIM100".into(),
            }
        ], 75.0, 80.0);

        learn_from_run(&mut ctx, &run);

        assert!(ctx.learning_state.total_signals > 0, "Should have ingested signals");
        assert!(!ctx.trends.coverage.is_empty(), "Should have recorded coverage");
        assert!(ctx.confidence.rule_accuracy.contains_key("DIM100"), "Should track rule");
    }

    #[test]
    fn learn_from_dismissal_updates_all() {
        let mut ctx = LearnedContext {
            learning_state: LearningState::default(),
            weights: AdaptiveWeights::default(),
            patterns: PatternStore::default(),
            confidence: ConfidenceModel::default(),
            trends: TrendStore::default(),
        };

        for i in 0..5 {
            learn_from_dismissal(
                &mut ctx, "DIM200", &format!("tests/test_{}.py", i),
                Some(&format!("test_func_{}", i)), "python", "def test_func(): pass",
            );
        }

        assert!(ctx.learning_state.fp_rate("DIM200").is_some());
        let rule_weight = ctx.weights.rule_weight("DIM200");
        assert!(rule_weight < 1.0, "Dismissed rule should be downweighted: {}", rule_weight);
        assert!(!ctx.patterns.patterns.is_empty(), "Should have learned pattern");
    }

    #[test]
    fn filter_findings_predicts_fp() {
        let mut ctx = LearnedContext {
            learning_state: LearningState::default(),
            weights: AdaptiveWeights::default(),
            patterns: PatternStore::default(),
            confidence: ConfidenceModel::default(),
            trends: TrendStore::default(),
        };

        // Train: dismiss DIM200 many times
        for i in 0..15 {
            learn_from_dismissal(
                &mut ctx, "DIM200", &format!("tests/test_{}.py", i),
                Some(&format!("test_func_{}", i)), "python", "",
            );
        }

        let findings = vec![
            Finding {
                kind: FindingKind::StaticAnalysis,
                file: "src/main.rs".into(), line: 10,
                message: "finding".into(), evidence: vec![],
                severity: FindingSeverity::Medium,
                code: "DIM200".into(),
            },
            Finding {
                kind: FindingKind::SecurityIssue,
                file: "src/main.rs".into(), line: 20,
                message: "real issue".into(), evidence: vec![],
                severity: FindingSeverity::Critical,
                code: "CWE-89".into(),
            },
        ];

        let filtered = ctx.filter_findings(&findings);
        assert!(filtered[0].fp_predicted, "DIM200 should be predicted FP");
        assert!(!filtered[1].fp_predicted, "CWE-89 should NOT be predicted FP");
    }

    #[test]
    fn quality_health_reflects_trends() {
        let mut ctx = LearnedContext {
            learning_state: LearningState::default(),
            weights: AdaptiveWeights::default(),
            patterns: PatternStore::default(),
            confidence: ConfidenceModel::default(),
            trends: TrendStore::default(),
        };

        // Simulate improving project
        for i in 0..10 {
            let run = make_run(vec![], 60.0 + i as f64 * 3.0, 70.0 + i as f64 * 2.0);
            learn_from_run(&mut ctx, &run);
        }

        let health = ctx.quality_health();
        assert!(health > 50.0, "Improving project should have good health: {}", health);
    }

    #[test]
    fn hitl_learning_updates_auto_approve() {
        let mut ctx = LearnedContext {
            learning_state: LearningState::default(),
            weights: AdaptiveWeights::default(),
            patterns: PatternStore::default(),
            confidence: ConfidenceModel::default(),
            trends: TrendStore::default(),
        };

        let decisions: Vec<_> = (0..20).map(|i| {
            (format!("test_{}", i), true, false, 0.9)
        }).collect();

        learn_from_hitl(&mut ctx, &decisions);

        assert!(ctx.learning_state.hitl_approval_rate.get() > 0.8);
        assert!(ctx.confidence.auto_approve_reliability.mean() > 0.7);
    }

    #[test]
    fn status_report_works() {
        let ctx = LearnedContext {
            learning_state: LearningState::default(),
            weights: AdaptiveWeights::default(),
            patterns: PatternStore::default(),
            confidence: ConfidenceModel::default(),
            trends: TrendStore::default(),
        };

        let report = status_report(&ctx);
        assert!(report.display().contains("Learning System Status"));
    }

    #[test]
    fn persistence_roundtrip() {
        let dir = std::env::temp_dir().join("wrkr-orchestrator-test");
        let _ = std::fs::create_dir_all(&dir);

        let mut ctx = LearnedContext::load(&dir);
        learn_from_acknowledgement(&mut ctx, "DIM200");
        ctx.save(&dir);

        let reloaded = LearnedContext::load(&dir);
        assert!(reloaded.confidence.rule_accuracy.contains_key("DIM200"));

        let _ = std::fs::remove_dir_all(&dir);
    }
}
