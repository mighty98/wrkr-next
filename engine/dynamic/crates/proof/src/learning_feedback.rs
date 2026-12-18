//! Learning Feedback Loop — closes the data→learning→adaptation cycle.
//!
//! Unlike the test-gen feedback_loop.rs which iterates on test generation,
//! this module collects signals from *all* QA activities and translates them
//! into weight updates that alter future behavior.
//!
//! Signal sources:
//! - HITL decisions (approve/reject/edit) — what humans think of our output
//! - Test outcomes (pass/fail/flaky) — how reliable our tests are
//! - FP dismissals — what we report that users ignore
//! - Coverage deltas — whether our actions actually improved coverage
//! - Bug classifier verdicts — accuracy of our code-vs-test distinction
//!
//! All signals feed into exponential moving averages (EMAs) that smooth noise
//! while tracking genuine trends.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};

const LEARNING_STATE_FILE: &str = ".wrkr/learning-state.json";

// ─── Signal types ───────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum Signal {
    HitlDecision {
        test_name: String,
        approved: bool,
        edited: bool,
        quality_score: f64,
    },
    TestOutcome {
        test_name: String,
        passed: bool,
        was_generated: bool,
        generation_method: String,
    },
    FpDismissal {
        rule_id: String,
        context_hash: u64,
    },
    CoverageDelta {
        before: f64,
        after: f64,
        action: String,
    },
    BugClassification {
        predicted: String,
        actual: Option<String>,
    },
    FindingSeverityOverride {
        rule_id: String,
        original_severity: String,
        user_severity: String,
    },
}

// ─── EMA tracker ────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Ema {
    pub value: f64,
    pub count: u64,
    alpha: f64,
}

impl Ema {
    pub fn new(alpha: f64) -> Self {
        Self { value: 0.5, count: 0, alpha }
    }

    pub fn with_initial(initial: f64, alpha: f64) -> Self {
        Self { value: initial, count: 0, alpha }
    }

    pub fn update(&mut self, sample: f64) {
        if self.count == 0 {
            self.value = sample;
        } else {
            self.value = self.alpha * sample + (1.0 - self.alpha) * self.value;
        }
        self.count += 1;
    }

    pub fn get(&self) -> f64 {
        self.value
    }

    pub fn is_warm(&self) -> bool {
        self.count >= 5
    }
}

// ─── Learning state ─────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LearningState {
    /// EMA of HITL approval rate — tracks how often humans approve our tests
    pub hitl_approval_rate: Ema,
    /// EMA of test pass rate for generated tests
    pub generated_test_pass_rate: Ema,
    /// EMA of coverage improvement per QA run
    pub coverage_improvement_rate: Ema,
    /// Per-rule FP rate: rule_id → EMA of dismissal rate
    pub rule_fp_rates: HashMap<String, Ema>,
    /// Per-rule severity accuracy: rule_id → EMA of override rate
    pub rule_severity_accuracy: HashMap<String, Ema>,
    /// Bug classifier accuracy: predicted_class → EMA of correct prediction
    pub classifier_accuracy: HashMap<String, Ema>,
    /// Per-method generation success rate: method → EMA
    pub generation_method_success: HashMap<String, Ema>,
    /// Accumulated signal count for staleness tracking
    pub total_signals: u64,
    /// Last update timestamp
    pub last_updated_ms: u64,
    pub version: u32,
}

impl Default for LearningState {
    fn default() -> Self {
        Self {
            hitl_approval_rate: Ema::new(0.1),
            generated_test_pass_rate: Ema::new(0.1),
            coverage_improvement_rate: Ema::new(0.15),
            rule_fp_rates: HashMap::new(),
            rule_severity_accuracy: HashMap::new(),
            classifier_accuracy: HashMap::new(),
            generation_method_success: HashMap::new(),
            total_signals: 0,
            last_updated_ms: 0,
            version: 1,
        }
    }
}

impl LearningState {
    /// Ingest a signal and update the relevant EMAs.
    pub fn ingest(&mut self, signal: &Signal) {
        match signal {
            Signal::HitlDecision { approved, quality_score, .. } => {
                self.hitl_approval_rate.update(if *approved { 1.0 } else { 0.0 });
                self.generated_test_pass_rate.update(*quality_score);
            }
            Signal::TestOutcome { passed, was_generated, generation_method, .. } => {
                if *was_generated {
                    self.generated_test_pass_rate.update(if *passed { 1.0 } else { 0.0 });
                    let entry = self.generation_method_success
                        .entry(generation_method.clone())
                        .or_insert_with(|| Ema::new(0.1));
                    entry.update(if *passed { 1.0 } else { 0.0 });
                }
            }
            Signal::FpDismissal { rule_id, .. } => {
                let entry = self.rule_fp_rates
                    .entry(rule_id.clone())
                    .or_insert_with(|| Ema::new(0.15));
                entry.update(1.0); // Each dismissal is a positive FP signal
            }
            Signal::CoverageDelta { before, after, .. } => {
                let delta = if *before > 0.0 { (after - before) / before } else { 0.0 };
                self.coverage_improvement_rate.update(delta);
            }
            Signal::BugClassification { predicted, actual } => {
                if let Some(actual_class) = actual {
                    let correct = predicted == actual_class;
                    let entry = self.classifier_accuracy
                        .entry(predicted.clone())
                        .or_insert_with(|| Ema::new(0.1));
                    entry.update(if correct { 1.0 } else { 0.0 });
                }
            }
            Signal::FindingSeverityOverride { rule_id, original_severity, user_severity } => {
                let correct = original_severity == user_severity;
                let entry = self.rule_severity_accuracy
                    .entry(rule_id.clone())
                    .or_insert_with(|| Ema::new(0.1));
                entry.update(if correct { 1.0 } else { 0.0 });
            }
        }
        self.total_signals += 1;
        self.last_updated_ms = epoch_ms();
    }

    /// Ingest a batch of signals.
    pub fn ingest_batch(&mut self, signals: &[Signal]) {
        for signal in signals {
            self.ingest(signal);
        }
    }

    /// Record that a rule fired but was NOT dismissed (reduces FP rate for that rule).
    pub fn record_rule_kept(&mut self, rule_id: &str) {
        let entry = self.rule_fp_rates
            .entry(rule_id.to_string())
            .or_insert_with(|| Ema::new(0.15));
        entry.update(0.0);
    }

    /// Get the FP rate for a rule. Returns None if insufficient data.
    pub fn fp_rate(&self, rule_id: &str) -> Option<f64> {
        self.rule_fp_rates.get(rule_id).filter(|e| e.is_warm()).map(|e| e.get())
    }

    /// Get generation method ranking by success rate.
    pub fn ranked_generation_methods(&self) -> Vec<(String, f64)> {
        let mut methods: Vec<_> = self.generation_method_success.iter()
            .filter(|(_, ema)| ema.is_warm())
            .map(|(k, v)| (k.clone(), v.get()))
            .collect();
        methods.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
        methods
    }

    /// Summary of learning state for injection into LLM context.
    pub fn to_context_lines(&self) -> Vec<String> {
        let mut lines = Vec::new();
        if self.hitl_approval_rate.is_warm() {
            lines.push(format!(
                "HITL approval rate: {:.0}% ({}+ reviews)",
                self.hitl_approval_rate.get() * 100.0, self.hitl_approval_rate.count
            ));
        }
        if self.generated_test_pass_rate.is_warm() {
            lines.push(format!(
                "Generated test pass rate: {:.0}%",
                self.generated_test_pass_rate.get() * 100.0
            ));
        }
        if self.coverage_improvement_rate.is_warm() {
            let rate = self.coverage_improvement_rate.get();
            let direction = if rate > 0.0 { "improving" } else { "declining" };
            lines.push(format!("Coverage trend: {} ({:+.1}% per run)", direction, rate * 100.0));
        }

        let high_fp_rules: Vec<_> = self.rule_fp_rates.iter()
            .filter(|(_, ema)| ema.is_warm() && ema.get() > 0.5)
            .map(|(k, v)| format!("{} ({:.0}%)", k, v.get() * 100.0))
            .collect();
        if !high_fp_rules.is_empty() {
            lines.push(format!("High FP rate rules: {}", high_fp_rules.join(", ")));
        }

        let methods = self.ranked_generation_methods();
        if !methods.is_empty() {
            let top: Vec<_> = methods.iter().take(3)
                .map(|(m, r)| format!("{} ({:.0}%)", m, r * 100.0))
                .collect();
            lines.push(format!("Best generation methods: {}", top.join(", ")));
        }

        lines
    }
}

// ─── Persistence ────────────────────────────────────────────────────────────

pub fn load_learning_state(project_root: &Path) -> LearningState {
    let path = project_root.join(LEARNING_STATE_FILE);
    match std::fs::read_to_string(&path) {
        Ok(content) => serde_json::from_str(&content).unwrap_or_default(),
        Err(_) => LearningState::default(),
    }
}

pub fn save_learning_state(project_root: &Path, state: &LearningState) -> std::io::Result<()> {
    let path = project_root.join(LEARNING_STATE_FILE);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let json = serde_json::to_string_pretty(state)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;
    std::fs::write(&path, json)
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
    fn ema_converges() {
        let mut ema = Ema::new(0.2);
        for _ in 0..20 {
            ema.update(0.8);
        }
        assert!((ema.get() - 0.8).abs() < 0.05, "EMA should converge to 0.8, got {}", ema.get());
    }

    #[test]
    fn ema_tracks_shift() {
        let mut ema = Ema::new(0.3);
        for _ in 0..10 { ema.update(0.2); }
        let low = ema.get();
        for _ in 0..10 { ema.update(0.9); }
        let high = ema.get();
        assert!(high > low + 0.3, "EMA should track shift: {} → {}", low, high);
    }

    #[test]
    fn hitl_approval_tracks() {
        let mut state = LearningState::default();
        for _ in 0..10 {
            state.ingest(&Signal::HitlDecision {
                test_name: "test_a".into(),
                approved: true,
                edited: false,
                quality_score: 0.9,
            });
        }
        assert!(state.hitl_approval_rate.get() > 0.8);
        assert!(state.hitl_approval_rate.is_warm());
    }

    #[test]
    fn fp_rate_accumulates() {
        let mut state = LearningState::default();
        for _ in 0..8 {
            state.ingest(&Signal::FpDismissal {
                rule_id: "DIM200".into(),
                context_hash: 123,
            });
        }
        state.record_rule_kept("DIM200");
        state.record_rule_kept("DIM200");

        let rate = state.fp_rate("DIM200");
        assert!(rate.is_some());
        assert!(rate.unwrap() > 0.5, "FP rate should be high after 8/10 dismissals");
    }

    #[test]
    fn generation_method_ranking() {
        let mut state = LearningState::default();
        for _ in 0..10 {
            state.ingest(&Signal::TestOutcome {
                test_name: "t".into(), passed: true,
                was_generated: true, generation_method: "deterministic".into(),
            });
        }
        for i in 0..10 {
            state.ingest(&Signal::TestOutcome {
                test_name: "t".into(), passed: i % 3 != 0,
                was_generated: true, generation_method: "llm".into(),
            });
        }

        let ranked = state.ranked_generation_methods();
        assert_eq!(ranked[0].0, "deterministic");
        assert!(ranked[0].1 > ranked[1].1);
    }

    #[test]
    fn context_lines_informative() {
        let mut state = LearningState::default();
        for _ in 0..10 {
            state.ingest(&Signal::HitlDecision {
                test_name: "t".into(), approved: true, edited: false, quality_score: 0.85,
            });
            state.ingest(&Signal::CoverageDelta {
                before: 70.0, after: 73.0, action: "gen".into(),
            });
        }
        let lines = state.to_context_lines();
        assert!(!lines.is_empty());
        assert!(lines.iter().any(|l| l.contains("HITL")));
    }

    #[test]
    fn persistence_roundtrip() {
        let dir = std::env::temp_dir().join("wrkr-learning-test");
        let _ = std::fs::create_dir_all(&dir);

        let mut state = LearningState::default();
        state.ingest(&Signal::FpDismissal { rule_id: "R1".into(), context_hash: 42 });

        save_learning_state(&dir, &state).unwrap();
        let loaded = load_learning_state(&dir);
        assert_eq!(loaded.total_signals, 1);
        assert!(loaded.rule_fp_rates.contains_key("R1"));

        let _ = std::fs::remove_dir_all(&dir);
    }
}
