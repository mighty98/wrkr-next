//! Adaptive Weights — replaces hardcoded weights with learned weights.
//!
//! Every scoring system in wrkr (quality gate, safety score, bug classifier,
//! gap prioritization) uses fixed weights. This module provides a layer that:
//!
//! 1. Starts with the same defaults as the hardcoded values
//! 2. Adjusts weights based on feedback (FP dismissals, severity overrides,
//!    HITL decisions, coverage outcomes)
//! 3. Decays toward defaults when feedback is sparse (prevents overfitting)
//!
//! Weights are clamped to [0.1× default, 5× default] to prevent runaway values.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};

use crate::learning_feedback::LearningState;

const WEIGHTS_FILE: &str = ".wrkr/adaptive-weights.json";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AdaptiveWeights {
    /// Category weights for quality gate scoring (replaces hardcoded category_weights())
    pub quality_gate_weights: HashMap<String, WeightEntry>,
    /// Component weights for safety score (tested=40, safe=30, coverage=20, vuln=10)
    pub safety_score_weights: SafetyWeights,
    /// Severity multipliers: how much each severity level penalizes the score
    pub severity_multipliers: SeverityMultipliers,
    /// Per-rule weight adjustments: rules with high FP rates get downweighted
    pub rule_adjustments: HashMap<String, f64>,
    /// Bug classifier confidence thresholds per verdict type
    pub classifier_thresholds: ClassifierThresholds,
    /// Metadata
    pub feedback_count: u64,
    pub last_updated_ms: u64,
    pub version: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WeightEntry {
    pub default: f64,
    pub current: f64,
    pub feedback_count: u64,
}

impl WeightEntry {
    fn new(default: f64) -> Self {
        Self { default, current: default, feedback_count: 0 }
    }

    fn adjust(&mut self, factor: f64) {
        self.current *= factor;
        let min = self.default * 0.1;
        let max = self.default * 5.0;
        self.current = self.current.clamp(min, max);
        self.feedback_count += 1;
    }

    fn decay_toward_default(&mut self, rate: f64) {
        self.current = self.current * (1.0 - rate) + self.default * rate;
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SafetyWeights {
    pub tested_ratio: WeightEntry,
    pub safe_ratio: WeightEntry,
    pub coverage: WeightEntry,
    pub vuln_penalty: WeightEntry,
}

impl Default for SafetyWeights {
    fn default() -> Self {
        Self {
            tested_ratio: WeightEntry::new(40.0),
            safe_ratio: WeightEntry::new(30.0),
            coverage: WeightEntry::new(20.0),
            vuln_penalty: WeightEntry::new(10.0),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SeverityMultipliers {
    pub error: WeightEntry,
    pub warning: WeightEntry,
    pub info: WeightEntry,
    pub hint: WeightEntry,
}

impl Default for SeverityMultipliers {
    fn default() -> Self {
        Self {
            error: WeightEntry::new(5.0),
            warning: WeightEntry::new(2.0),
            info: WeightEntry::new(0.5),
            hint: WeightEntry::new(0.1),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ClassifierThresholds {
    pub code_bug_min_confidence: WeightEntry,
    pub test_bug_min_confidence: WeightEntry,
    pub flaky_min_pass_rate_variance: WeightEntry,
}

impl Default for ClassifierThresholds {
    fn default() -> Self {
        Self {
            code_bug_min_confidence: WeightEntry::new(0.6),
            test_bug_min_confidence: WeightEntry::new(0.5),
            flaky_min_pass_rate_variance: WeightEntry::new(0.2),
        }
    }
}

impl Default for AdaptiveWeights {
    fn default() -> Self {
        let mut quality_gate_weights = HashMap::new();
        let defaults = [
            ("Security", 15.0), ("Vulnerability", 15.0), ("Bug", 12.0),
            ("Contract", 10.0), ("Concurrency", 10.0), ("ResourceLeak", 8.0),
            ("ErrorHandling", 8.0), ("SecurityPosture", 7.0), ("Performance", 5.0),
            ("TypeSafety", 4.0), ("ProtocolViolation", 4.0), ("Complexity", 3.0),
            ("DeadCode", 2.0), ("Duplication", 2.0), ("CodeSmell", 1.0),
            ("SecretLeak", 15.0), ("DependencyVuln", 12.0), ("LicenseRisk", 5.0),
            ("FunctionalBug", 11.0),
        ];
        for (cat, weight) in defaults {
            quality_gate_weights.insert(cat.to_string(), WeightEntry::new(weight));
        }

        Self {
            quality_gate_weights,
            safety_score_weights: SafetyWeights::default(),
            severity_multipliers: SeverityMultipliers::default(),
            rule_adjustments: HashMap::new(),
            classifier_thresholds: ClassifierThresholds::default(),
            feedback_count: 0,
            last_updated_ms: 0,
            version: 1,
        }
    }
}

impl AdaptiveWeights {
    /// Update weights from the accumulated learning state.
    /// Call this after ingesting a batch of signals.
    pub fn update_from_learning(&mut self, learning: &LearningState) {
        // 1. Downweight rules with high FP rates
        for (rule_id, ema) in &learning.rule_fp_rates {
            if ema.is_warm() {
                let fp_rate = ema.get();
                // High FP → reduce the weight of that rule's findings
                // FP rate 0.0 → factor 1.0 (no change)
                // FP rate 0.5 → factor 0.5
                // FP rate 0.9 → factor 0.1
                let factor = (1.0 - fp_rate).max(0.1);
                self.rule_adjustments.insert(rule_id.clone(), factor);
            }
        }

        // 2. Adjust severity multipliers based on override patterns
        for (rule_id, ema) in &learning.rule_severity_accuracy {
            if ema.is_warm() && ema.get() < 0.5 {
                // Rule's severity is frequently overridden — we're miscalibrated.
                // For now, note it. In future, track which direction overrides go.
                self.rule_adjustments.entry(rule_id.clone())
                    .and_modify(|f| *f *= 0.8)
                    .or_insert(0.8);
            }
        }

        // 3. Adjust bug classifier thresholds based on accuracy
        if let Some(code_bug_acc) = learning.classifier_accuracy.get("CodeBug") {
            if code_bug_acc.is_warm() && code_bug_acc.get() < 0.7 {
                // Low accuracy → raise the confidence threshold (be more conservative)
                self.classifier_thresholds.code_bug_min_confidence
                    .adjust(1.05);
            } else if code_bug_acc.is_warm() && code_bug_acc.get() > 0.9 {
                // High accuracy → lower the threshold (be more aggressive)
                self.classifier_thresholds.code_bug_min_confidence
                    .adjust(0.98);
            }
        }

        // 4. Adjust quality gate category weights based on which categories
        //    produce the most actionable findings (kept, not dismissed)
        for (rule_id, fp_factor) in &self.rule_adjustments {
            // Map rule prefixes to categories (DIM2xx → FunctionalBug, CWE → Security, etc.)
            let category = rule_to_category(rule_id);
            if let Some(entry) = self.quality_gate_weights.get_mut(&category) {
                // Blend: reduce category weight if its rules have high FP
                let blend = 0.95 * entry.current + 0.05 * (entry.default * fp_factor);
                entry.current = blend.clamp(entry.default * 0.1, entry.default * 5.0);
                entry.feedback_count += 1;
            }
        }

        // 5. Decay all weights slightly toward defaults (prevents drift)
        let decay_rate = 0.01;
        for entry in self.quality_gate_weights.values_mut() {
            entry.decay_toward_default(decay_rate);
        }
        self.severity_multipliers.error.decay_toward_default(decay_rate);
        self.severity_multipliers.warning.decay_toward_default(decay_rate);
        self.severity_multipliers.info.decay_toward_default(decay_rate);
        self.severity_multipliers.hint.decay_toward_default(decay_rate);

        self.feedback_count = learning.total_signals;
        self.last_updated_ms = epoch_ms();
    }

    /// Get the adjusted weight for a quality gate category.
    pub fn quality_weight(&self, category: &str) -> f64 {
        self.quality_gate_weights.get(category)
            .map(|e| e.current)
            .unwrap_or(1.0)
    }

    /// Get the adjustment factor for a rule (1.0 = no change, <1.0 = downweighted).
    pub fn rule_weight(&self, rule_id: &str) -> f64 {
        self.rule_adjustments.get(rule_id).copied().unwrap_or(1.0)
    }

    /// Get severity penalty, adjusted.
    pub fn severity_penalty(&self, severity: &str) -> f64 {
        match severity {
            "Error" | "error" => self.severity_multipliers.error.current,
            "Warning" | "warning" => self.severity_multipliers.warning.current,
            "Info" | "info" => self.severity_multipliers.info.current,
            "Hint" | "hint" => self.severity_multipliers.hint.current,
            _ => 1.0,
        }
    }

    /// Get safety score component weights.
    pub fn safety_weights(&self) -> (f64, f64, f64, f64) {
        (
            self.safety_score_weights.tested_ratio.current,
            self.safety_score_weights.safe_ratio.current,
            self.safety_score_weights.coverage.current,
            self.safety_score_weights.vuln_penalty.current,
        )
    }

    /// Summary for context injection.
    pub fn to_context_lines(&self) -> Vec<String> {
        let mut lines = Vec::new();

        let adjusted_categories: Vec<_> = self.quality_gate_weights.iter()
            .filter(|(_, e)| (e.current - e.default).abs() > 0.5)
            .map(|(k, e)| format!("{}: {:.1} (was {:.1})", k, e.current, e.default))
            .collect();
        if !adjusted_categories.is_empty() {
            lines.push(format!("Adjusted category weights: {}", adjusted_categories.join(", ")));
        }

        let downweighted_rules: Vec<_> = self.rule_adjustments.iter()
            .filter(|(_, f)| **f < 0.7)
            .map(|(k, f)| format!("{} ({:.0}%)", k, f * 100.0))
            .collect();
        if !downweighted_rules.is_empty() {
            lines.push(format!("Downweighted rules (high FP): {}", downweighted_rules.join(", ")));
        }

        lines
    }
}

fn rule_to_category(rule_id: &str) -> String {
    if rule_id.starts_with("DIM2") { "FunctionalBug".into() }
    else if rule_id.starts_with("CWE") { "Security".into() }
    else if rule_id.starts_with("DIM1") { "Bug".into() }
    else if rule_id.starts_with("DIM3") { "Contract".into() }
    else if rule_id.starts_with("QA") { "Bug".into() }
    else { "CodeSmell".into() }
}

// ─── Persistence ────────────────────────────────────────────────────────────

pub fn load_weights(project_root: &Path) -> AdaptiveWeights {
    let path = project_root.join(WEIGHTS_FILE);
    match std::fs::read_to_string(&path) {
        Ok(content) => serde_json::from_str(&content).unwrap_or_default(),
        Err(_) => AdaptiveWeights::default(),
    }
}

pub fn save_weights(project_root: &Path, weights: &AdaptiveWeights) -> std::io::Result<()> {
    let path = project_root.join(WEIGHTS_FILE);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let json = serde_json::to_string_pretty(weights)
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
    use crate::learning_feedback::{LearningState, Signal, Ema};

    #[test]
    fn defaults_match_hardcoded() {
        let w = AdaptiveWeights::default();
        assert_eq!(w.quality_weight("Security"), 15.0);
        assert_eq!(w.quality_weight("Bug"), 12.0);
        assert_eq!(w.severity_penalty("Error"), 5.0);
    }

    #[test]
    fn high_fp_downweights_rule() {
        let mut learning = LearningState::default();
        for _ in 0..10 {
            learning.ingest(&Signal::FpDismissal {
                rule_id: "DIM200".into(),
                context_hash: 1,
            });
        }

        let mut weights = AdaptiveWeights::default();
        weights.update_from_learning(&learning);

        let factor = weights.rule_weight("DIM200");
        assert!(factor < 0.5, "High FP rule should be downweighted: {}", factor);
    }

    #[test]
    fn weights_decay_toward_defaults() {
        let mut weights = AdaptiveWeights::default();

        if let Some(entry) = weights.quality_gate_weights.get_mut("Security") {
            entry.current = 30.0; // 2× default
        }

        let learning = LearningState::default();
        weights.update_from_learning(&learning);

        let security_weight = weights.quality_weight("Security");
        assert!(security_weight < 30.0, "Should decay toward default 15.0: {}", security_weight);
        assert!(security_weight > 15.0, "Should not fully snap back: {}", security_weight);
    }

    #[test]
    fn weights_clamped() {
        let mut weights = AdaptiveWeights::default();
        if let Some(entry) = weights.quality_gate_weights.get_mut("CodeSmell") {
            for _ in 0..100 {
                entry.adjust(0.5); // repeatedly halve
            }
            assert!(entry.current >= entry.default * 0.1, "Should be clamped at 10% of default");
        }
    }

    #[test]
    fn persistence_roundtrip() {
        let dir = std::env::temp_dir().join("wrkr-weights-test");
        let _ = std::fs::create_dir_all(&dir);

        let mut weights = AdaptiveWeights::default();
        weights.rule_adjustments.insert("TEST".into(), 0.5);
        save_weights(&dir, &weights).unwrap();

        let loaded = load_weights(&dir);
        assert_eq!(loaded.rule_weight("TEST"), 0.5);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
